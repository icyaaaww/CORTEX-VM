import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { spawn, execFile as nodeExecFile } from 'node:child_process';
import { promisify, isDeepStrictEqual } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { registerHooks } from 'node:module';
import ts from 'typescript';

const execFile = promisify(nodeExecFile);
const RUNNER_FILE = fileURLToPath(import.meta.url);
const MAX_REQUEST_CONTEXT_BYTES = 64 * 1024;
const MAX_MODULE_SOURCE_BYTES = 32 * 1024;
const MAX_SPEC_BYTES = 64 * 1024;
const MAX_CASES = 32;
const MAX_NESTING = 16;
const MAX_DIAGNOSTIC_BYTES = 4096;
const SPEC_NAME = 'cortex-behavior-reproduction';
const ENV_SECRET = /(?:OPENAI|API[_-]?KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|(?:HTTP|HTTPS|ALL)_PROXY|NODE_TEST_CONTEXT)/i;

export const REPRODUCTION_SCHEMA_VERSION = 1;

export class ReproductionSpecError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ReproductionSpecError';
  }
}

function withinPath(parent, child) {
  const relative = path.relative(parent, child);
  const normalized = process.platform === 'win32' ? relative.toLowerCase() : relative;
  return normalized === '' || (!path.isAbsolute(relative) && normalized !== '..' && !normalized.startsWith(`..${path.sep}`));
}

function rejectExtraKeys(value, required, where) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ReproductionSpecError(`${where} must be an object.`);
  const keys = Object.keys(value);
  if (keys.length !== required.length || required.some((key) => !Object.hasOwn(value, key))) {
    throw new ReproductionSpecError(`${where} must contain exactly: ${required.join(', ')}.`);
  }
}

function validateJsonValue(value, where, depth = 0) {
  if (depth > MAX_NESTING) throw new ReproductionSpecError(`${where} exceeds the maximum JSON nesting depth.`);
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new ReproductionSpecError(`${where} contains a non-finite number.`);
    return;
  }
  if (Array.isArray(value)) {
    if (value.length > 256) throw new ReproductionSpecError(`${where} contains an oversized array.`);
    for (let index = 0; index < value.length; index += 1) validateJsonValue(value[index], `${where}[${index}]`, depth + 1);
    return;
  }
  if (typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    const entries = Object.entries(value);
    if (entries.length > 256) throw new ReproductionSpecError(`${where} contains an oversized object.`);
    for (const [key, item] of entries) {
      if (Buffer.byteLength(key, 'utf8') > 4096) throw new ReproductionSpecError(`${where} contains an oversized key.`);
      validateJsonValue(item, `${where}.${key}`, depth + 1);
    }
    return;
  }
  throw new ReproductionSpecError(`${where} must contain only JSON values.`);
}

function validateModulePath(moduleName) {
  if (typeof moduleName !== 'string' || !moduleName || moduleName.length > 512 ||
      moduleName.includes('\\') || moduleName.includes('\0') || moduleName.startsWith('/') ||
      /^[A-Za-z]:/.test(moduleName) || moduleName.split('/').some((part) => !part || part === '.' || part === '..') ||
      !/\.(?:ts|mts|tsx)$/i.test(moduleName) || /\.d\.ts$/i.test(moduleName)) {
    throw new ReproductionSpecError('Each module must be a repository-relative .ts, .mts, or .tsx path using forward slashes.');
  }
}

export function validateReproductionSpec(spec) {
  rejectExtraKeys(spec, ['version', 'cases'], 'spec');
  if (spec.version !== REPRODUCTION_SCHEMA_VERSION) throw new ReproductionSpecError(`spec.version must be ${REPRODUCTION_SCHEMA_VERSION}.`);
  if (!Array.isArray(spec.cases) || spec.cases.length < 1 || spec.cases.length > MAX_CASES) {
    throw new ReproductionSpecError(`spec.cases must contain 1 to ${MAX_CASES} cases.`);
  }
  for (let index = 0; index < spec.cases.length; index += 1) {
    const testCase = spec.cases[index];
    rejectExtraKeys(testCase, ['module', 'export', 'input', 'expected'], `case ${index + 1}`);
    validateModulePath(testCase.module);
    if (typeof testCase.export !== 'string' || !/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(testCase.export)) {
      throw new ReproductionSpecError(`case ${index + 1}.export must be an exported function name.`);
    }
    if (!Array.isArray(testCase.input) || testCase.input.length > 32) {
      throw new ReproductionSpecError(`case ${index + 1}.input must be an array of at most 32 positional JSON arguments.`);
    }
    validateJsonValue(testCase.input, `case ${index + 1}.input`);
    validateJsonValue(testCase.expected, `case ${index + 1}.expected`);
  }
  if (Buffer.byteLength(JSON.stringify(spec), 'utf8') > MAX_SPEC_BYTES) throw new ReproductionSpecError(`spec must not exceed ${MAX_SPEC_BYTES} bytes.`);
  return spec;
}

export function parseReproductionSpec(content) {
  if (typeof content !== 'string' || Buffer.byteLength(content, 'utf8') > MAX_SPEC_BYTES) {
    throw new ReproductionSpecError(`Model response must be JSON no larger than ${MAX_SPEC_BYTES} bytes.`);
  }
  let spec;
  try { spec = JSON.parse(content); }
  catch (error) { throw new ReproductionSpecError(`Model response is not valid JSON: ${error.message}`); }
  return validateReproductionSpec(spec);
}

export function buildReproductionMessages({ goal, baselineFailure, modules = [] } = {}) {
  if (typeof goal !== 'string' || !goal.trim() || Buffer.byteLength(goal, 'utf8') > 4096) throw new TypeError('goal must be non-empty and at most 4 KiB.');
  if (baselineFailure !== undefined && baselineFailure !== null &&
      (typeof baselineFailure !== 'string' || !baselineFailure.trim() || Buffer.byteLength(baselineFailure, 'utf8') > 8192)) {
    throw new TypeError('baselineFailure must be null or a non-empty string no larger than 8 KiB.');
  }
  if (!Array.isArray(modules) || modules.length > 16) throw new TypeError('modules must be up to 16 repository-relative source entries.');
  let sourceBytes = 0;
  const sourceEntries = modules.map((entry, index) => {
    const value = typeof entry === 'string' ? { path: entry } : entry;
    if (!value || typeof value !== 'object' || Array.isArray(value) ||
        Object.keys(value).some((key) => !['path', 'source'].includes(key)) ||
        typeof value.path !== 'string') {
      throw new TypeError(`modules[${index}] must be a path string or {path,source} entry.`);
    }
    validateModulePath(value.path);
    if (value.source === undefined) return { path: value.path };
    if (typeof value.source !== 'string') throw new TypeError(`modules[${index}].source must be a string.`);
    const bytes = Buffer.byteLength(value.source, 'utf8');
    sourceBytes += bytes;
    if (bytes > MAX_MODULE_SOURCE_BYTES || sourceBytes > MAX_REQUEST_CONTEXT_BYTES / 2) {
      throw new RangeError('Module source context exceeds the bounded prompt size.');
    }
    return { path: value.path, source: value.source };
  });
  const context = { goal, baselineFailure: baselineFailure ?? null, ...(sourceEntries.length ? { modules: sourceEntries } : {}) };
  if (Buffer.byteLength(JSON.stringify(context), 'utf8') > MAX_REQUEST_CONTEXT_BYTES) throw new RangeError('Reproduction request context exceeds 64 KiB.');
  const sourceGuidance = baselineFailure == null
    ? 'No baseline test has run yet. Do not claim any behavior was observed. Derive expected values only from the stated goal and supplied module source; if neither supports a precise expected result, do not invent one and do not produce a valid spec.'
    : 'A baseline failure was observed; use it only as evidence of current behavior, not as a requirement. Derive expected values from the stated goal and supplied module source, and do not invent unsupported behavior.';
  return [
    {
      role: 'system',
      content: `Create a regression oracle as JSON only; never emit JavaScript, TypeScript, commands, or prose. The exact schema is {"version":1,"cases":[{"module":"repo/relative/file.ts","export":"publicFunctionName","input":[/* positional JSON arguments */],"expected":/* JSON return value */}]}. Include 1 to 32 cases. Each module must be a tracked repository-relative .ts, .mts, or .tsx source file, each export must name a public function, input is an argument array, and expected is the exact JSON value returned. ${sourceGuidance} Do not encode expected exceptions. Do not add keys.`
    },
    { role: 'user', content: JSON.stringify(context) },
  ];
}

export async function requestReproductionSpec({ callProvider, goal, baselineFailure, modules = [], signal, fetchImpl } = {}) {
  if (typeof callProvider !== 'function') throw new TypeError('callProvider must be a function.');
  const response = await callProvider({ tier: 'tier2', messages: buildReproductionMessages({ goal, baselineFailure, modules }), signal, fetchImpl });
  return { spec: parseReproductionSpec(response?.content), model: response?.model, payload: response?.payload };
}

async function findGitRoot(directory) {
  const { stdout } = await execFile('git', ['rev-parse', '--show-toplevel'], { cwd: directory, windowsHide: true, timeout: 5000, encoding: 'utf8' });
  return await fs.realpath(stdout.trim());
}

function checkTimeout(timeoutMs) {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 120_000) {
    throw new TypeError('timeoutMs must be an integer from 1000 to 120000.');
  }
}

export async function freezeReproductionSpec({ spec, repo, evidenceDir, timeoutMs = 30_000 } = {}) {
  validateReproductionSpec(spec);
  checkTimeout(timeoutMs);
  if (typeof repo !== 'string' || !repo || typeof evidenceDir !== 'string' || !evidenceDir) {
    throw new TypeError('repo and an existing external evidenceDir are required.');
  }
  const repoRoot = await findGitRoot(path.resolve(repo));
  const evidenceRoot = await fs.realpath(path.resolve(evidenceDir));
  const runnerPath = await fs.realpath(RUNNER_FILE);
  if (withinPath(repoRoot, evidenceRoot)) throw new Error('Reproduction evidence must be stored outside the target repository.');
  if (withinPath(repoRoot, runnerPath)) throw new Error('The trusted reproduction runner must be outside the target repository.');

  const verifiedModules = [];
  for (const moduleName of [...new Set(spec.cases.map((testCase) => testCase.module))].sort()) {
    const moduleFile = await verifyTrackedModule(repoRoot, moduleName);
    const moduleHash = createHash('sha256').update(await fs.readFile(moduleFile)).digest('hex');
    verifiedModules.push({ path: moduleName, sha256: moduleHash });
  }
  const specFile = path.join(evidenceRoot, `${SPEC_NAME}-${randomUUID()}.json`);
  const serialized = `${JSON.stringify(spec, null, 2)}\n`;
  await fs.writeFile(specFile, serialized, { encoding: 'utf8', flag: 'wx', mode: 0o400 });
  await fs.chmod(specFile, 0o444).catch(() => {});
  const sha256 = createHash('sha256').update(await fs.readFile(specFile)).digest('hex');
  const manifestFile = `${specFile}.modules.json`;
  const manifest = `${JSON.stringify({ version: 1, modules: verifiedModules }, null, 2)}\n`;
  await fs.writeFile(manifestFile, manifest, { encoding: 'utf8', flag: 'wx', mode: 0o400 });
  await fs.chmod(manifestFile, 0o444).catch(() => {});
  const manifestSha256 = createHash('sha256').update(await fs.readFile(manifestFile)).digest('hex');
  const testCommand = [process.execPath, runnerPath, '--spec', specFile, '--sha256', sha256, '--modules', manifestFile, '--modules-sha256', manifestSha256, '--timeout-ms', String(timeoutMs)];
  return { specFile, sha256, testCommand, schemaVersion: REPRODUCTION_SCHEMA_VERSION };
}
async function verifyModuleManifest(manifestFile, expectedHash, sandboxRoot, spec) {
  if (typeof expectedHash !== 'string' || !/^[a-f0-9]{64}$/.test(expectedHash)) throw new Error('Invalid module manifest SHA-256 pin.');
  const realManifestFile = await fs.realpath(path.resolve(manifestFile));
  if (withinPath(sandboxRoot, realManifestFile)) throw new Error('The verified module manifest must be stored outside the sandbox.');
  const stat = await fs.stat(realManifestFile);
  if (!stat.isFile() || stat.size > MAX_SPEC_BYTES) throw new Error('The verified module manifest is not a regular file within the size limit.');
  const bytes = await fs.readFile(realManifestFile);
  if (createHash('sha256').update(bytes).digest('hex') !== expectedHash) throw new Error('The module manifest SHA-256 does not match its immutable pin.');
  let manifest;
  try { manifest = JSON.parse(bytes.toString('utf8')); }
  catch (error) { throw new Error(`Module manifest is not valid JSON: ${error.message}`); }
  rejectExtraKeys(manifest, ['version', 'modules'], 'module manifest');
  if (manifest.version !== 1 || !Array.isArray(manifest.modules)) throw new Error('Unsupported verified module manifest.');
  const actualPaths = [];
  for (const entry of manifest.modules) {
    rejectExtraKeys(entry, ['path', 'sha256'], 'verified module');
    validateModulePath(entry.path);
    if (typeof entry.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(entry.sha256)) throw new Error(`Invalid freeze-time digest for ${entry.path}.`);
    actualPaths.push(entry.path);
  }
  const expectedPaths = [...new Set(spec.cases.map((testCase) => testCase.module))].sort();
  if (actualPaths.length !== expectedPaths.length || actualPaths.some((value, index) => value !== expectedPaths[index])) {
    throw new Error('Verified module manifest does not match the reproduction spec.');
  }
  return manifest.modules;
}
async function verifySandboxModule(sandboxRoot, moduleName, verifiedModules) {
  if (!verifiedModules.some((entry) => entry.path === moduleName)) throw new Error(`Module was not verified when the oracle was frozen: ${moduleName}`);
  const modulePath = path.resolve(sandboxRoot, ...moduleName.split('/'));
  if (!withinPath(sandboxRoot, modulePath)) throw new Error(`Module escapes the sandbox: ${moduleName}`);
  const stat = await fs.lstat(modulePath);
  if (stat.isSymbolicLink() || !stat.isFile()) throw new Error(`Module must be a regular file in the sandbox: ${moduleName}`);
  const realFile = await fs.realpath(modulePath);
  if (!withinPath(sandboxRoot, realFile)) throw new Error(`Module resolves outside the sandbox: ${moduleName}`);
  const sha256 = createHash('sha256').update(await fs.readFile(realFile)).digest('hex');
  return { file: realFile, sha256 };
}

function safeEnvironment() {
  return {
    ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !ENV_SECRET.test(name))),
    npm_config_offline: 'true', GIT_TERMINAL_PROMPT: '0', CI: '1', CORTEX_NETWORK_DISABLED: '1',
  };
}

async function verifySpecFile(specFile, expectedHash, repoRoot) {
  if (typeof expectedHash !== 'string' || !/^[a-f0-9]{64}$/.test(expectedHash)) throw new Error('Invalid spec SHA-256 pin.');
  const realSpecFile = await fs.realpath(path.resolve(specFile));
  if (withinPath(repoRoot, realSpecFile)) throw new Error('The reproduction oracle must be stored outside the target repository.');
  const stat = await fs.stat(realSpecFile);
  if (!stat.isFile() || stat.size > MAX_SPEC_BYTES) throw new Error('The reproduction oracle is not a regular file within the size limit.');
  const bytes = await fs.readFile(realSpecFile);
  const hash = createHash('sha256').update(bytes).digest('hex');
  if (hash !== expectedHash) throw new Error('The reproduction oracle SHA-256 does not match its immutable pin.');
  return validateReproductionSpec(parseReproductionSpec(bytes.toString('utf8')));
}

async function verifyTrackedModule(repoRoot, moduleName) {
  const modulePath = path.resolve(repoRoot, ...moduleName.split('/'));
  if (!withinPath(repoRoot, modulePath)) throw new Error(`Module escapes the repository: ${moduleName}`);
  const stat = await fs.lstat(modulePath);
  if (stat.isSymbolicLink() || !stat.isFile()) throw new Error(`Module must be a regular tracked file: ${moduleName}`);
  const realFile = await fs.realpath(modulePath);
  if (!withinPath(repoRoot, realFile)) throw new Error(`Module resolves outside the repository: ${moduleName}`);
  const { stdout } = await execFile('git', ['ls-files', '--error-unmatch', '--', moduleName], { cwd: repoRoot, windowsHide: true, timeout: 5000, encoding: 'utf8' });
  if (stdout.trim().replaceAll('\\', '/') !== moduleName) throw new Error(`Module is not tracked: ${moduleName}`);
  return realFile;
}


function parseArgs(argv) {
  const values = new Map();
  const options = ['--spec', '--sha256', '--modules', '--modules-sha256', '--timeout-ms'];
  for (let index = 0; index < argv.length; index += 1) {
    const name = argv[index];
    if (!options.includes(name) || values.has(name) || index + 1 >= argv.length) {
      throw new Error('Usage: node reproduction.mjs --spec <external-json> --sha256 <digest> --modules <external-manifest> --modules-sha256 <digest> --timeout-ms <1000..120000>.');
    }
    values.set(name, argv[++index]);
  }
  if (values.size !== options.length) throw new Error('Usage: node reproduction.mjs --spec <external-json> --sha256 <digest> --modules <external-manifest> --modules-sha256 <digest> --timeout-ms <1000..120000>.');
  const timeoutMs = Number(values.get('--timeout-ms'));
  checkTimeout(timeoutMs);
  return {
    specFile: values.get('--spec'),
    sha256: values.get('--sha256'),
    manifestFile: values.get('--modules'),
    manifestSha256: values.get('--modules-sha256'),
    timeoutMs,
  };
}

function childMessage(result) {
  fsSync.writeSync(3, JSON.stringify(result));
}

function readProtocol(child, timeoutMs) {
  return new Promise((resolve) => {
    let message = '';
    let stderr = '';
    let overflow = false;
    let timedOut = false;
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, timeoutMs);
    child.stdio[3]?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdio[3]?.on('data', (chunk) => {
      message += chunk;
      if (Buffer.byteLength(message, 'utf8') > MAX_SPEC_BYTES) {
        overflow = true;
        child.kill();
      }
    });
    child.stderr?.on('data', (chunk) => { stderr = `${stderr}${chunk}`.slice(-MAX_DIAGNOSTIC_BYTES); });
    child.once('error', (error) => finish({ status: 'error', error: `Unable to start isolated test child: ${error.message}` }));
    child.once('close', (code, signal) => {
      if (timedOut) return finish({ status: 'error', error: `Isolated test child exceeded ${timeoutMs} ms.` });
      if (overflow) return finish({ status: 'error', error: 'Isolated test child returned an oversized result.' });
      try {
        const result = JSON.parse(message);
        if (!result || !['pass', 'mismatch', 'error'].includes(result.status)) throw new Error('Invalid child result.');
        if (code !== 0) return finish({ status: 'error', error: `Isolated test child exited with ${code ?? signal ?? 'unknown'}${stderr ? `: ${stderr.trim()}` : '.'}` });
        return finish(result);
      } catch (error) {
        return finish({ status: 'error', error: `Isolated test child did not return a valid result${stderr ? `: ${stderr.trim()}` : ` (${error.message})`}.` });
      }
    });
  });
}

async function runIsolated(spec, verifiedModules, sandboxRoot, timeoutMs) {
  const childTimeoutMs = Math.max(250, Math.min(10_000, timeoutMs - 750));
  const child = spawn(process.execPath, [RUNNER_FILE, '--internal-child'], {
    cwd: sandboxRoot,
    env: safeEnvironment(),
    shell: false,
    windowsHide: true,
    stdio: ['pipe', 'ignore', 'pipe', 'pipe'],
  });
  const outcomePromise = readProtocol(child, childTimeoutMs);
  child.stdin.end(JSON.stringify({ spec, verifiedModules, sandboxRoot }));
  return await outcomePromise;
}

function emitResult(result, exitCode) {
  process.stdout.write(`${JSON.stringify(result)}\n`);
  process.exitCode = exitCode;
}

async function runCli(argv) {
  try {
    const { specFile, sha256, manifestFile, manifestSha256, timeoutMs } = parseArgs(argv);
    const sandboxRoot = await fs.realpath(process.cwd());
    const spec = await verifySpecFile(specFile, sha256, sandboxRoot);
    const verifiedModules = await verifyModuleManifest(manifestFile, manifestSha256, sandboxRoot, spec);
    for (const moduleName of new Set(spec.cases.map((testCase) => testCase.module))) {
      await verifySandboxModule(sandboxRoot, moduleName, verifiedModules);
    }
    const oracleMetadata = { oracleSha256: sha256, modulesSha256: manifestSha256, verifiedModules };
    const outcome = await runIsolated(spec, verifiedModules, sandboxRoot, timeoutMs);
    if (outcome.status === 'pass') return emitResult({ ...outcome, caseCount: spec.cases.length, ...oracleMetadata }, 0);
    if (outcome.status === 'mismatch') return emitResult({ ...outcome, ...oracleMetadata }, 1);
    return emitResult({ ...outcome, ...oracleMetadata }, 2);
  } catch (error) {
    emitResult({ status: 'error', error: String(error?.message || error).slice(0, MAX_DIAGNOSTIC_BYTES) }, 2);
  }
}

function enableTypeScriptImports() {
  const typeScriptExtensions = new Set(['.ts', '.mts', '.tsx']);
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (!context.parentURL?.startsWith('file:') || !(specifier.startsWith('./') || specifier.startsWith('../'))) {
        return nextResolve(specifier, context);
      }
      let requested;
      try { requested = new URL(specifier, context.parentURL); }
      catch { return nextResolve(specifier, context); }
      const requestedPath = fileURLToPath(requested);
      const extension = path.extname(requestedPath).toLowerCase();
      const candidates = [];
      if (extension === '.js' || extension === '.jsx') {
        candidates.push(requestedPath.slice(0, -extension.length) + '.ts', requestedPath.slice(0, -extension.length) + '.tsx', requestedPath.slice(0, -extension.length) + '.mts');
      } else if (!extension) {
        candidates.push(`${requestedPath}.ts`, `${requestedPath}.tsx`, `${requestedPath}.mts`, path.join(requestedPath, 'index.ts'));
      } else if (typeScriptExtensions.has(extension)) {
        candidates.push(requestedPath);
      }
      for (const candidatePath of candidates) {
        if (fsSync.existsSync(candidatePath) && fsSync.statSync(candidatePath).isFile()) {
          return { url: pathToFileURL(candidatePath).href, shortCircuit: true };
        }
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (!url.startsWith('file:')) return nextLoad(url, context);
      const file = fileURLToPath(url);
      if (!typeScriptExtensions.has(path.extname(file).toLowerCase())) return nextLoad(url, context);
      const source = fsSync.readFileSync(file, 'utf8');
      const result = ts.transpileModule(source, {
        fileName: file,
        reportDiagnostics: true,
        compilerOptions: {
          module: ts.ModuleKind.ESNext,
          target: ts.ScriptTarget.ES2022,
          jsx: ts.JsxEmit.ReactJSX,
          sourceMap: false,
          inlineSourceMap: false,
        },
      });
      const errors = (result.diagnostics || []).filter((diagnostic) => diagnostic.category === ts.DiagnosticCategory.Error);
      if (errors.length) throw new Error(ts.formatDiagnostics(errors, {
        getCanonicalFileName: (name) => name,
        getCurrentDirectory: () => process.cwd(),
        getNewLine: () => '\n',
      }));
      return { format: 'module', source: result.outputText, shortCircuit: true };
    },
  });
}

async function executeSpec(spec, sandboxRoot, verifiedModules) {
  validateReproductionSpec(spec);
  const namespaces = new Map();
  const moduleDigests = new Map();
  const failures = [];
  for (let index = 0; index < spec.cases.length; index += 1) {
    const testCase = spec.cases[index];
    let namespace = namespaces.get(testCase.module);
    if (!namespace) {
      const { file, sha256 } = await verifySandboxModule(sandboxRoot, testCase.module, verifiedModules);
      namespace = await import(pathToFileURL(file).href);
      namespaces.set(testCase.module, namespace);
      moduleDigests.set(testCase.module, sha256);
    }
    const fn = namespace[testCase.export];
    if (typeof fn !== 'function') throw new Error(`Export ${testCase.export} is not a callable function in ${testCase.module}.`);
    let actual;
    try { actual = await fn(...JSON.parse(JSON.stringify(testCase.input))); }
    catch (error) {
      throw new Error(`Case ${index + 1} call ${testCase.module}#${testCase.export} threw ${String(error?.name || 'Error')}: ${String(error?.message || error).slice(0, 1024)}`);
    }
    if (!isDeepStrictEqual(actual, testCase.expected)) {
      let rendered;
      try { rendered = JSON.stringify(actual); }
      catch { rendered = undefined; }
      const actualValue = rendered === undefined ? `[non-JSON result: ${typeof actual}]` : rendered.length > MAX_DIAGNOSTIC_BYTES ? `${rendered.slice(0, MAX_DIAGNOSTIC_BYTES)}…` : JSON.parse(rendered);
      failures.push({ case: index + 1, module: testCase.module, export: testCase.export, kind: 'output-mismatch', actual: actualValue, expected: testCase.expected });
    }
  }
  const currentDigests = [...moduleDigests].sort(([left], [right]) => left.localeCompare(right)).map(([module, sha256]) => ({ module, sha256 }));
  return failures.length ? { status: 'mismatch', failures, moduleDigests: currentDigests } : { status: 'pass', moduleDigests: currentDigests };
}

async function readStdin(limit) {
  let content = '';
  for await (const chunk of process.stdin) {
    content += chunk;
    if (Buffer.byteLength(content, 'utf8') > limit) throw new Error('Isolated child input exceeded the size limit.');
  }
  return content;
}

async function runInternalChild() {
  let result;
  try {
    const request = JSON.parse(await readStdin(MAX_SPEC_BYTES * 2));
    rejectExtraKeys(request, ['spec', 'verifiedModules', 'sandboxRoot'], 'internal request');
    if (typeof request.sandboxRoot !== 'string' || !path.isAbsolute(request.sandboxRoot)) throw new Error('Invalid isolated child sandbox root.');
    const sandboxRoot = await fs.realpath(request.sandboxRoot);
    enableTypeScriptImports();
    result = await executeSpec(request.spec, sandboxRoot, request.verifiedModules);
  } catch (error) {
    result = { status: 'error', error: String(error?.message || error).slice(0, MAX_DIAGNOSTIC_BYTES) };
  }
  childMessage(result);
}

if (process.argv[1] && path.resolve(process.argv[1]) === RUNNER_FILE) {
  if (process.argv[2] === '--internal-child' && process.argv.length === 3) {
    await runInternalChild();
  } else {
    await runCli(process.argv.slice(2));
  }
}
