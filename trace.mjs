import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const typescriptUrl = pathToFileURL(require.resolve('typescript')).href;
const sourceExtension = /\.(?:[cm]?ts)$/i;
const secretEnvironmentName = /(?:OPENAI|API[_-]?KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|(?:HTTP|HTTPS|ALL)_PROXY|NODE_TEST_CONTEXT)/i;
const MAX_FOCUS = 32;

const within = (root, file) => {
  const relative = path.relative(root, file);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
};

function cleanEnvironment(env) {
  const clean = {};
  if (!env || typeof env !== 'object') return clean;
  for (const [name, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(env))) {
    if (secretEnvironmentName.test(name) || !Object.hasOwn(descriptor, 'value') || typeof descriptor.value !== 'string') continue;
    clean[name] = descriptor.value;
  }
  return clean;
}

async function normalizeFocus(root, focus) {
  if (!Array.isArray(focus)) throw new TypeError('focus must be an array');
  const targets = [];
  for (const item of focus.slice(0, MAX_FOCUS)) {
    if (!item || typeof item.file !== 'string' || typeof item.symbol !== 'string' ||
        !Number.isSafeInteger(item.line) || item.line < 1 || !Number.isSafeInteger(item.column) || item.column < 1) continue;
    const candidate = path.resolve(root, item.file);
    if (!within(root, candidate)) throw new RangeError('Trace focus must stay inside the repository');
    let file;
    try { file = await fs.realpath(candidate); } catch (error) {
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') continue;
      throw error;
    }
    if (!within(root, file)) throw new RangeError('Trace focus must stay inside the repository');
    if (!sourceExtension.test(file)) continue;
    targets.push({
      file,
      relativeFile: path.relative(root, file).split(path.sep).join('/'),
      symbol: item.symbol,
      line: item.line,
      column: item.column,
      key: `${item.symbol}\0${item.line}\0${item.column}`,
    });
  }
  return targets;
}

function hookSource(configFile) {
  return `
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { registerHooks } from 'node:module';
import { types } from 'node:util';
import ts from ${JSON.stringify(typescriptUrl)};

const config = JSON.parse(fs.readFileSync(${JSON.stringify(configFile)}, 'utf8'));
const targetMap = new Map();
for (const target of config.targets) {
  const key = process.platform === 'win32' ? path.resolve(target.file).toLowerCase() : path.resolve(target.file);
  const entries = targetMap.get(key) ?? [];
  entries.push(target);
  targetMap.set(key, entries);
}

const MAX_EVENTS = 32;
const MAX_EVENT_BYTES = 16 * 1024;
const MAX_DEPTH = 2;
const MAX_STRING = 128;
const MAX_NODES = 96;
const sensitiveName = /(?:password|secret|credential|(?:api|access|refresh|auth|bearer)?[_-]?token|api[_-]?key|private[_-]?key)/i;
const sensitiveText = /(?:\\bBearer\\s+\\S+|\\bsk-(?:proj-)?[A-Za-z0-9_-]{8,}|\\bgh[pousr]_[A-Za-z0-9_]{10,}|\\bAKIA[0-9A-Z]{16}\\b|eyJ[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}|-----BEGIN [A-Z ]*PRIVATE KEY-----|\\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|password|secret|credential)\\b[\\"']?\\s*[:=]\\s*[\\"']?[^\\s,\\"'}]+)/i;

function redactText(value) {
  const bounded = value.length > 512 ? value.slice(0, 512) : value;
  if (sensitiveText.test(bounded)) return '[REDACTED]';
  const short = bounded.length > MAX_STRING ? bounded.slice(0, MAX_STRING) + '…[truncated]' : bounded;
  return short;
}

function snapshot(value, depth = 0, seen = new WeakSet(), budget = { remaining: MAX_NODES }) {
  if (--budget.remaining < 0) return '[Truncated]';
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'string') return redactText(value);
  if (typeof value === 'number') return Number.isFinite(value) ? value : String(value);
  if (typeof value === 'undefined') return { type: 'undefined' };
  if (typeof value === 'bigint') return { type: 'bigint', value: String(value).slice(0, MAX_STRING) };
  if (typeof value === 'symbol') return '[Symbol]';
  if (typeof value === 'function') return '[Function]';
  try { if (types.isProxy(value)) return '[Proxy]'; } catch { return '[Opaque]'; }
  if (depth >= MAX_DEPTH) return '[Object]';
  if (seen.has(value)) return '[Circular]';
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      const length = value.length;
      const result = [];
      const count = Math.min(length, 8);
      for (let index = 0; index < count; index += 1) {
        const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
        result.push(!descriptor ? '[Hole]' : Object.hasOwn(descriptor, 'value')
          ? snapshot(descriptor.value, depth + 1, seen, budget)
          : '[Accessor]');
      }
      if (length > count) result.push('[More items]');
      return result;
    }
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== null && prototype !== Object.prototype) return '[Object]';
    const result = Object.create(null);
    let count = 0;
    for (const key in value) {
      if (!Object.hasOwn(value, key)) continue;
      if (count >= 8 || budget.remaining <= 0) { result['…'] = '[More properties]'; break; }
      count += 1;
      const safeKey = key.length > 80 ? key.slice(0, 80) + '…' : key;
      if (sensitiveName.test(key)) { result[safeKey] = '[REDACTED]'; continue; }
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      result[safeKey] = !descriptor ? '[Unavailable]' : Object.hasOwn(descriptor, 'value')
        ? snapshot(descriptor.value, depth + 1, seen, budget)
        : '[Accessor]';
    }
    return result;
  } catch {
    return '[Opaque]';
  } finally {
    seen.delete(value);
  }
}

const events = [];
let callSequence = 0;
const tracker = {
  enter(info) {
    const callId = process.pid + '-' + (++callSequence);
    if (events.length < MAX_EVENTS) {
      const budget = { remaining: MAX_NODES };
      const args = info.args.map(([name, value]) => ({
        name: name.slice(0, 80),
        value: sensitiveName.test(name) ? '[REDACTED]' : snapshot(value, 0, new WeakSet(), budget),
      }));
      const event = {
        event: 'enter', callId, file: info.file, symbol: info.symbol.slice(0, 160),
        line: info.line, column: info.column, args, returnCapture: info.returnCapture,
        ...(info.argsTruncated ? { argsTruncated: true } : {}),
      };
      try { if (Buffer.byteLength(JSON.stringify(event), 'utf8') <= MAX_EVENT_BYTES) events.push(event); } catch {}
    }
    return callId;
  },
  leave(callId, value) {
    if (events.length < MAX_EVENTS) {
      try {
        const event = { event: 'return', callId, value: snapshot(value) };
        if (Buffer.byteLength(JSON.stringify(event), 'utf8') <= MAX_EVENT_BYTES) events.push(event);
      } catch {}
    }
    return value;
  },
};

globalThis[Symbol.for(config.key)] = tracker;
process.once('exit', () => {
  if (!events.length) return;
  try {
    fs.writeFileSync(path.join(config.eventDirectory, process.pid + '.jsonl'), events.map((event) => JSON.stringify(event)).join('\\n') + '\\n', { flag: 'wx', mode: 0o600 });
  } catch {}
});

function functionLike(node) {
  return ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node) || ts.isFunctionExpression(node) || ts.isArrowFunction(node);
}
function targetFor(source, name, targets) {
  if (!name || !(ts.isIdentifier(name) || ts.isPrivateIdentifier(name))) return undefined;
  const start = name.getStart(source);
  const location = source.getLineAndCharacterOfPosition(start);
  const key = name.text + '\\0' + (location.line + 1) + '\\0' + (location.character + 1);
  return targets.find((target) => target.key === key);
}
function candidateFunctions(source, targets) {
  const matches = [];
  const add = (node, name) => {
    if (!functionLike(node) || !node.body || !ts.isBlock(node.body)) return;
    const target = targetFor(source, name, targets);
    if (target) matches.push({ node, target });
  };
  const visit = (node) => {
    if (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) add(node, node.name);
    else if ((ts.isVariableDeclaration(node) || ts.isPropertyDeclaration(node)) && node.initializer && functionLike(node.initializer)) add(node.initializer, node.name);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return matches;
}
function returnStatements(fn) {
  const found = [];
  const visit = (node) => {
    if (node !== fn && (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node) || ts.isFunctionExpression(node) || ts.isArrowFunction(node))) return;
    if (ts.isReturnStatement(node)) found.push(node);
    ts.forEachChild(node, visit);
  };
  visit(fn.body);
  return found;
}
function editsFor(source, matches) {
  const edits = [];
  let index = 0;
  for (const { node, target } of matches) {
    if (node.asteriskToken) continue;
    const parameters = [...node.parameters];
    if (parameters.some((parameter) => !ts.isIdentifier(parameter.name) && parameter.name.kind !== ts.SyntaxKind.ThisKeyword)) continue;
    const argumentParameters = parameters.filter((parameter) => ts.isIdentifier(parameter.name) && parameter.name.text !== 'this');
    const capturedParameters = argumentParameters.slice(0, 12);
    const argumentCode = '[' + capturedParameters.map((parameter) => '[' + JSON.stringify(parameter.name.text) + ',' + parameter.name.getText(source) + ']').join(',') + ']';
    const isAsync = !!node.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.AsyncKeyword);
    const returnCapture = !isAsync;
    const callName = '__cortexTrace_' + index++ + '_' + config.key.replaceAll('-', '').slice(0, 12);
    const statements = node.body.statements;
    let insertAt = node.body.getStart(source) + 1;
    for (const statement of statements) {
      if (ts.isExpressionStatement(statement) && ts.isStringLiteral(statement.expression)) insertAt = statement.end;
      else break;
    }
    const info = {
      file: target.relativeFile, symbol: target.symbol, line: target.line, column: target.column,
      returnCapture, argsTruncated: argumentParameters.length > capturedParameters.length,
    };
    const infoCode = '{' + JSON.stringify(info).slice(1, -1) + ',"args":' + argumentCode + '}';
    edits.push({ start: insertAt, end: insertAt, text: 'const ' + callName + ' = globalThis[Symbol.for(' + JSON.stringify(config.key) + ')].enter(' + infoCode + ');' });
    if (!returnCapture) continue;
    for (const statement of returnStatements(node)) {
      const expression = statement.expression ? source.text.slice(statement.expression.getStart(source), statement.expression.end) : 'undefined';
      const replacement = 'return globalThis[Symbol.for(' + JSON.stringify(config.key) + ')].leave(' + callName + ', (' + expression + '));';
      edits.push({ start: statement.getStart(source), end: statement.end, text: replacement });
    }
  }
  return edits;
}
function applyEdits(text, edits) {
  edits.sort((a, b) => b.start - a.start || b.end - a.end);
  let result = text;
  for (const edit of edits) result = result.slice(0, edit.start) + edit.text + result.slice(edit.end);
  return result;
}

registerHooks({
  load(url, context, nextLoad) {
    if (!url.startsWith('file:')) return nextLoad(url, context);
    let file;
    try { file = fileURLToPath(url); } catch { return nextLoad(url, context); }
    const key = process.platform === 'win32' ? path.resolve(file).toLowerCase() : path.resolve(file);
    const targets = targetMap.get(key);
    if (!targets?.length || !/\\.(?:[cm]?ts)$/i.test(file)) return nextLoad(url, context);
    const loaded = nextLoad(url, context);
    const format = loaded.format?.includes('commonjs') ? 'commonjs' : 'module';
    const original = fs.readFileSync(file, 'utf8');
    const source = ts.createSourceFile(file, original, ts.ScriptTarget.Latest, true, file.endsWith('.mts') || file.endsWith('.cts') ? ts.ScriptKind.TS : ts.ScriptKind.TS);
    const edits = editsFor(source, candidateFunctions(source, targets));
    if (!edits.length) return loaded;
    const instrumented = applyEdits(original, edits);
    const output = ts.transpileModule(instrumented, {
      fileName: file,
      compilerOptions: { target: ts.ScriptTarget.ESNext, module: format === 'commonjs' ? ts.ModuleKind.CommonJS : ts.ModuleKind.ESNext },
    }).outputText;
    return { format, source: output, shortCircuit: true };
  },
});
`;
}

function noEvidence(reason) { return { status: 'no-evidence', reason, trace: [] }; }

const fsSync = require('node:fs');
const MAX_TRACE_BYTES = 512 * 1024;
const MAX_TRACE_EVENTS = 128;

function isLinkedGitWorktree(root) {
  try { return fsSync.lstatSync(path.join(root, '.git')).isFile(); } catch { return false; }
}

function isTrackedTypeScript(root, file) {
  const relative = path.relative(root, file).split(path.sep).join('/');
  try {
    execFileSync('git', ['ls-files', '--error-unmatch', '--', relative], {
      cwd: root, windowsHide: true, stdio: ['ignore', 'ignore', 'ignore'], timeout: 5000,
    });
    return true;
  } catch { return false; }
}

function safeEventValue(value, depth = 0, budget = { remaining: 96 }) {
  if (--budget.remaining < 0) return '[Truncated]';
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : String(value);
  if (typeof value === 'string') {
    const bounded = value.length > 512 ? value.slice(0, 512) : value;
    if (/\bBearer\s+\S+|\bsk-(?:proj-)?[A-Za-z0-9_-]{8,}|\bgh[pousr]_[A-Za-z0-9_]{10,}|\bAKIA[0-9A-Z]{16}\b|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}|-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|password|secret|credential)\b["']?\s*[:=]\s*["']?[^\s,"'}]+/i.test(bounded)) return '[REDACTED]';
    return bounded.length > 128 ? bounded.slice(0, 128) + '…[truncated]' : bounded;
  }
  if (typeof value !== 'object' || depth >= 2) return '[Opaque]';
  if (Array.isArray(value)) return value.slice(0, 8).map((item) => safeEventValue(item, depth + 1, budget));
  const result = {};
  let count = 0;
  for (const key of Object.keys(value)) {
    if (count >= 8 || budget.remaining <= 0) { Object.defineProperty(result, '…', { value: '[More properties]', enumerable: true, configurable: true, writable: true }); break; }
    count += 1;
    const safeKey = key.slice(0, 80);
    const safeValue = /(?:password|secret|credential|(?:api|access|refresh|auth|bearer)?[_-]?token|api[_-]?key|private[_-]?key)/i.test(key)
      ? '[REDACTED]' : safeEventValue(value[key], depth + 1, budget);
    Object.defineProperty(result, safeKey, { value: safeValue, enumerable: true, configurable: true, writable: true });
  }
  return result;
}

function sanitizeEvent(event, targets) {
  if (!event || typeof event !== 'object' || !/^\d+-\d+$/.test(event.callId || '')) return undefined;
  if (event.event === 'enter') {
    const target = targets.find((item) => item.relativeFile === event.file && item.symbol === event.symbol && item.line === event.line && item.column === event.column);
    if (!target || !Array.isArray(event.args) || typeof event.returnCapture !== 'boolean') return undefined;
    return {
      event: 'enter', callId: event.callId, file: target.relativeFile, symbol: target.symbol,
      line: target.line, column: target.column,
      args: event.args.slice(0, 12).filter((arg) => arg && typeof arg.name === 'string').map((arg) => ({
        name: arg.name.slice(0, 80),
        value: /(?:password|secret|credential|(?:api|access|refresh|auth|bearer)?[_-]?token|api[_-]?key|private[_-]?key)/i.test(arg.name) ? '[REDACTED]' : safeEventValue(arg.value),
      })),
      returnCapture: event.returnCapture,
      ...(event.argsTruncated === true ? { argsTruncated: true } : {}),
    };
  }
  if (event.event === 'return') return { event: 'return', callId: event.callId, value: safeEventValue(event.value) };
  return undefined;
}

export async function traceFailedTest({ root, focus, env = process.env, run } = {}) {
  if (typeof root !== 'string' || typeof run !== 'function') throw new TypeError('traceFailedTest requires root and run');
  const repository = await fs.realpath(root);
  const targets = await normalizeFocus(repository, focus);
  if (!targets.length) return noEvidence('no-instrumented-code');
  if (!isLinkedGitWorktree(repository)) throw new RangeError('Tracing requires a linked Git worktree');
  const trackedTargets = targets.filter((target) => isTrackedTypeScript(repository, target.file));
  if (!trackedTargets.length) return noEvidence('no-instrumented-code');

  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'cortex-trace-'));
  const eventDirectory = path.join(directory, 'events');
  const key = `cortex-trace-${randomUUID()}`;
  const configFile = path.join(directory, 'config.json');
  const loaderFile = path.join(directory, 'loader.mjs');
  try {
    await fs.mkdir(eventDirectory);
    const config = { key, eventDirectory, targets: trackedTargets };
    await fs.writeFile(configFile, JSON.stringify(config), { mode: 0o600 });
    await fs.writeFile(loaderFile, hookSource(configFile), { mode: 0o600 });
    const safeEnv = cleanEnvironment(env);
    const loaderOption = `--import=${JSON.stringify(pathToFileURL(loaderFile).href)}`;
    safeEnv.NODE_OPTIONS = [safeEnv.NODE_OPTIONS, loaderOption].filter(Boolean).join(' ');
    let result;
    try { result = await run({ env: safeEnv }); } catch { return noEvidence('runner-error'); }
    if (!result || !Number.isInteger(result.exitCode) || typeof result.timedOut !== 'boolean') return noEvidence('runner-error');
    if (result.timedOut) return noEvidence('timed-out');
    if (result.exitCode < 0 || result.infrastructureError === true) return noEvidence('runner-error');
    if (result.exitCode === 0) return noEvidence('rerun-succeeded');

    const entries = await fs.readdir(eventDirectory).catch(() => []);
    const trace = [];
    let totalBytes = 0;
    for (const file of entries) {
      if (!/^\d+\.jsonl$/.test(file)) continue;
      let text;
      try {
        const filePath = path.join(eventDirectory, file);
        const stat = await fs.stat(filePath);
        if (stat.size > MAX_TRACE_BYTES || totalBytes + stat.size > MAX_TRACE_BYTES) continue;
        text = await fs.readFile(filePath, 'utf8');
        totalBytes += stat.size;
      } catch { continue; }
      for (const line of text.split(/\r?\n/)) {
        if (!line || Buffer.byteLength(line, 'utf8') > 16 * 1024 || trace.length >= MAX_TRACE_EVENTS) continue;
        try {
          const event = sanitizeEvent(JSON.parse(line), trackedTargets);
          if (event) trace.push(event);
        } catch {}
      }
    }
    return trace.length ? { status: 'captured', trace } : noEvidence('no-instrumented-code');
  } catch {
    return noEvidence('runner-error');
  } finally {
    await fs.rm(directory, { recursive: true, force: true }).catch(() => {});
  }
}
