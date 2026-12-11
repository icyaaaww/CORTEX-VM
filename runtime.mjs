import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { spawn, execFile as nodeExecFile } from 'node:child_process';
import { promisify } from 'node:util';
import ts from 'typescript';
import { openKernel, frame, checkRules } from './kernel.mjs';
import { declarationEntries, rankedSymbols, utf8Prefix } from './context.mjs';
import { createReadOnlyExplorer } from './exploration.mjs';
import { rebindTypeDrivenProposal, proposeTypeDrivenRepairs } from './swarm.mjs';
import { requestReproductionSpec, freezeReproductionSpec } from './reproduction.mjs';
import { traceFailedTest } from './trace.mjs';
import { runDiffMutations } from './mutation.mjs';
import { addedLinesByFile, applyDeletionCandidate, deletionCandidates } from './candidate-pipeline/minimizer.mjs';
import { compareStaticTransform } from './candidate-pipeline/arena.mjs';

const execFile = promisify(nodeExecFile);
const MAX_PROVIDER_BYTES = 1024 * 1024;
const DEFAULT_PROVIDER_TIMEOUT_MS = 120_000;
const DEFAULT_PROVIDER_RETRIES = 1;
const MAX_PROVIDER_RETRIES = 2;
const MAX_ACTION_BYTES = 256 * 1024;
const MAX_BRANCHES = 3;
const MAX_FOCUS_FILES = 3;
const DEFAULT_ROUNDS = 3;
const DEFAULT_BUDGET_BYTES = 24 * 1024;

export function evidenceRoot() {
  return path.resolve(process.env.CORTEX_DATA_DIR || (process.env.LOCALAPPDATA
    ? path.join(process.env.LOCALAPPDATA, 'CORTEX-VM', 'evidence')
    : path.join(os.homedir(), '.cortex-vm', 'evidence')));
}

async function git(repo, args, options = {}) {
  const { stdout } = await execFile('git', args, {
    cwd: repo,
    windowsHide: true,
    timeout: options.timeout || 15_000,
    maxBuffer: 8 * 1024 * 1024,
    encoding: 'utf8',
  });
  return stdout;
}

export async function gitRoot(repo) {
  const root = (await git(path.resolve(repo), ['rev-parse', '--show-toplevel'])).trim();
  return await fs.realpath(root);
}

function validateTestCommand(command, timeoutMs) {
  if (!Array.isArray(command) || command.length < 1 || command.length > 32 ||
      command.some((part) => typeof part !== 'string' || !part || Buffer.byteLength(part, 'utf8') > 4096) ||
      command.reduce((sum, part) => sum + Buffer.byteLength(part, 'utf8'), 0) > 12 * 1024) {
    throw new Error('Provide a non-empty operator-supplied test command as an argv array (no shell).');
  }
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 120_000) throw new Error('Test timeout must be from 1000 to 120000 ms.');
}

const SECRET_ENV_NAME = /(?:OPENAI|API[_-]?KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|(?:HTTP|HTTPS|ALL)_PROXY|NODE_TEST_CONTEXT)/i;

function testEnvironment(overrides = {}) {
  const result = Object.fromEntries(Object.entries(process.env).filter(([name]) => !SECRET_ENV_NAME.test(name)));
  for (const [name, value] of Object.entries(overrides)) if (!SECRET_ENV_NAME.test(name)) result[name] = value;
  return { ...result, npm_config_offline: 'true', GIT_TERMINAL_PROMPT: '0', CI: '1', CORTEX_NETWORK_DISABLED: '1' };
}

function sanitizeTestOutput(value) {
  let output = String(value || '').replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '');
  for (const [name, secret] of Object.entries(process.env)) {
    if (SECRET_ENV_NAME.test(name) && secret && secret.length >= 4) output = output.replaceAll(secret, '[redacted]');
  }
  return output
    .replace(/Bearer\s+[A-Za-z0-9._~+/-]+/gi, 'Bearer [redacted]')
    .replace(/((?:[\w.-]*(?:api|access|refresh)?[_-]?(?:key|token|secret|password|credential))[\w.-]*\s*[:=]\s*)["']?[^\s,;"']+["']?/gi, '$1[redacted]')
    .replace(/\b(?:sk-[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9_]{20,}|AKIA[A-Z0-9]{16})\b/g, '[redacted]')
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, '[redacted]');
}

async function runTrustedTest(root, command, timeoutMs, envOverrides) {
  try {
    const { stdout, stderr } = await execFile(command[0], command.slice(1), {
      cwd: root, env: testEnvironment(envOverrides), shell: false, windowsHide: true,
      timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024, encoding: 'utf8',
    });
    return { exitCode: 0, timedOut: false, startFailure: false, stdout: sanitizeTestOutput(stdout).slice(-8000), stderr: sanitizeTestOutput(stderr).slice(-8000) };
  } catch (error) {
    const timedOut = error.killed === true || error.signal === 'SIGTERM' || /timed out/i.test(error.message || '');
    const startFailure = !timedOut && !Number.isInteger(error.code);
    return {
      exitCode: Number.isInteger(error.code) ? error.code : -1,
      timedOut,
      startFailure,
      stdout: sanitizeTestOutput(error.stdout).slice(-8000),
      stderr: sanitizeTestOutput(error.stderr || (startFailure ? `Test process could not start (${String(error.code || 'unknown')}).` : '')).slice(-8000),
    };
  }
}
async function workspaceSnapshot(root) {
  return JSON.stringify(await Promise.all([
    git(root, ['status', '--porcelain', '--untracked-files=all']),
    git(root, ['diff', '--cached', '--binary']),
    git(root, ['diff', '--binary']),
  ]));
}

function validateTypeContracts(contracts) {
  if (!Array.isArray(contracts) || contracts.length < 1 || contracts.length > 8) throw new Error('Type-contract mode requires 1 to 8 frozen contracts.');
  const ids = new Set();
  return Object.freeze(contracts.map((item) => {
    if (!item || typeof item.id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(item.id) || ids.has(item.id) ||
        typeof item.file !== 'string' || typeof item.expression !== 'string' || !item.expression.trim() || Buffer.byteLength(item.expression, 'utf8') > 2048 ||
        typeof item.expected !== 'string' || !item.expected.trim() || Buffer.byteLength(item.expected, 'utf8') > 2048) throw new Error('Each type contract needs a unique label, file, expression and expected type within the configured limits.');
    ids.add(item.id);
    return Object.freeze({ id: item.id, file: item.file, expression: item.expression, expected: item.expected });
  }));
}

async function evaluateTypeContracts(kernel, contracts) {
  const results = [];
  for (const contract of contracts) results.push({ id: contract.id, file: contract.file, ...(await kernel.evalType(contract)) });
  const valid = results.length > 0 && results.every((item) => item.ok === true && typeof item.matches === 'boolean');
  return { valid, red: valid && results.some((item) => item.matches === false), green: valid && results.every((item) => item.matches === true), results };
}

function typeContractSummary(result) {
  return (result?.results || []).map((item) => ({ id: item.id, file: item.file, ok: item.ok === true,
    ...(item.ok === true ? { type: String(item.type).slice(0, 400), expected: String(item.expected).slice(0, 400), matches: item.matches === true } : { error: { code: item.error?.code || 'invalid-probe', message: String(item.error?.message || 'Invalid type probe').slice(0, 300) } }) }));
}

function parseCompareTarget(value) {
  if (typeof value !== 'string') return null;
  const separator = value.lastIndexOf('#');
  if (separator <= 0 || separator === value.length - 1) throw new Error('compareTransform must be an explicit file#export target.');
  const file = value.slice(0, separator).replaceAll('\\', '/');
  const symbol = value.slice(separator + 1);
  if (!/^[A-Za-z0-9_$./-]+$/.test(file) || !/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(symbol) || !/\.(?:ts|tsx|mts|cts)$/i.test(file)) throw new Error('compareTransform must name a tracked TypeScript file and simple exported symbol.');
  if (file.split('/').some((part) => !part || part === '.' || part === '..') || /(?:^|\/)(?:tests?|specs?|fixtures?|__tests__)(?:\/|$)/i.test(file) || /\.(?:test|spec)\.[^.]+$/i.test(file) || /\.d\.[cm]?ts$/i.test(file)) throw new Error('compareTransform may target only editable non-test TypeScript source.');
  return Object.freeze({ file, symbol });
}

function boundedHistoryFacts(historyResult) {
  if (!historyResult || historyResult.supported !== true) return [{ status: 'hypothesis', anchor: 'history:unavailable', text: `Historical evidence unavailable or abstained: ${String(historyResult?.reason || 'not requested').slice(0, 160)}.` }];
  const records = Array.isArray(historyResult.records) ? historyResult.records.slice(0, 5).map((record) => ({
    commit: String(record?.commit || '').slice(0, 40), parents: Array.isArray(record?.parents) ? record.parents.slice(0, 2).map((item) => String(item).slice(0, 40)) : [],
    subject: String(record?.subject || '').slice(0, 240), added: Number.isInteger(record?.added) ? record.added : 0, removed: Number.isInteger(record?.removed) ? record.removed : 0,
    summary: String(record?.summary || '').slice(0, 800),
  })) : [];
  return [{ status: 'hypothesis', anchor: 'history:unverified', text: JSON.stringify({ kind: 'historical-unverified', source: 'parent-pinned HEAD^ only', file: historyResult.file, range: historyResult.range, records }) }];
}

function compareInputCases(generated) {
  if (!generated || generated.supported !== true || !Array.isArray(generated.cases)) return { supported: false, reason: String(generated?.reason || 'input generation abstained'), cases: [] };
  return { supported: true, cases: generated.cases.slice(0, 256).map((item) => Array.isArray(item?.args) ? item.args : []).filter((args) => args.length <= 8) };
}

function baselineFailureProblem(result) {
  if (result?.exitCode === 0) return 'trusted behavioral test passed at base';
  if (result?.timedOut) return 'trusted behavioral test timed out at base; refusing to use a timeout as regression evidence';
  if (result?.startFailure) return 'trusted behavioral test could not start at base; refusing to use a startup failure as regression evidence';
  const output = `${result?.stderr || ''}\n${result?.stdout || ''}`;
  if (/ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND|Cannot find (?:module|package)|ERR_UNKNOWN_FILE_EXTENSION|ERR_UNSUPPORTED_DIR_IMPORT|ENOENT|No such file or directory|command not found|is not recognized as an internal or external command|SyntaxError:\s*(?:Cannot use import|Unexpected token)/i.test(output)) {
    return 'trusted behavioral test failed during startup at base; refusing to use a startup failure as regression evidence';
  }
  if (!/(?:\bAssertionError\b|\bERR_ASSERTION\b|\bAssertion failed\b|\bExpected (?:values|value|received|the inputs)\b)/i.test(output)) {
    return 'trusted behavioral test did not report an assertion failure at base; refusing to use it as regression evidence';
  }
  return null;
}

function reproductionMismatch(result) {
  if (result?.exitCode !== 1 || result.timedOut || result.startFailure) return false;
  try {
    const outcome = JSON.parse(result.stdout);
    return outcome?.status === 'mismatch' && Array.isArray(outcome.failures) && outcome.failures.length > 0 &&
      outcome.failures.every((failure) => failure?.kind === 'output-mismatch');
  } catch { return false; }
}


function editableSource(file) {
  const normalized = file.replaceAll('\\', '/');
  return /\.(?:[cm]?tsx?)$/i.test(normalized) &&
    !/\.d\.(?:ts|mts|cts)$/i.test(normalized) &&
    !/(^|\/)(?:__tests__|tests?|specs?|fixtures?)(\/|$)/i.test(normalized) &&
    !/\.(?:test|spec)\.[^.]+$/i.test(normalized) &&
    !/(^|\/)(?:node_modules|vendor|dist|build|out|coverage|generated|__generated__|types|typings|declarations?|configs?)(\/|$)/i.test(normalized) &&
    !/(^|\/)[^/]+\.(?:config|generated|gen)\.(?:[cm]?tsx?)$/i.test(normalized) &&
    !/(^|\/)(?:tsconfig(?:\.[^/]*)?\.json|package(?:-lock)?\.json|pnpm-lock\.yaml|yarn\.lock|vitest\.config\.[^/]+|jest\.config\.[^/]+)$/i.test(normalized);
}

async function gitWithInput(repo, args, input) {
  return await new Promise((resolve, reject) => {
    const child = spawn('git', args, { cwd: repo, windowsHide: true, shell: false });
    const stdout = [];
    const stderr = [];
    let size = 0;
    const timer = setTimeout(() => child.kill(), 15_000);
    child.stdout.on('data', (chunk) => { size += chunk.length; stdout.push(chunk); if (size > 1024 * 1024) child.kill(); });
    child.stderr.on('data', (chunk) => { size += chunk.length; stderr.push(chunk); if (size > 1024 * 1024) child.kill(); });
    child.once('error', (error) => { clearTimeout(timer); reject(error); });
    child.once('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(Buffer.concat(stdout).toString('utf8'));
      else reject(new Error(`git ${args[0]} failed: ${Buffer.concat(stderr).toString('utf8').slice(-4000)}`));
    });
    child.stdin.end(input);
  });
}

async function behaviorEvidence(root, baseTest, testCommand, timeoutMs, base) {
  if (!baseTest || baseTest.exitCode === 0) return { redGreen: false, reason: 'trusted test command did not fail at base', base: baseTest, candidate: null };
  const stagedBefore = await git(root, ['diff', '--cached', '--binary', base]);
  const statusBefore = await git(root, ['status', '--porcelain', '--untracked-files=all']);
  const candidate = await runTrustedTest(root, testCommand, timeoutMs);
  const stagedAfter = await git(root, ['diff', '--cached', '--binary', base]);
  const statusAfter = await git(root, ['status', '--porcelain', '--untracked-files=all']);
  const unstaged = await git(root, ['diff', '--exit-code']).then(() => true, () => false);
  const unchanged = stagedBefore === stagedAfter && statusBefore === statusAfter && unstaged;
  return {
    redGreen: baseTest.exitCode !== 0 && candidate.exitCode === 0 && !candidate.timedOut && unchanged,
    reason: !unchanged ? 'trusted test command modified candidate worktree' : candidate.timedOut ? 'candidate test timed out' : candidate.exitCode !== 0 ? 'candidate regression test remains red' : 'red at base and green at candidate',
    base: baseTest,
    candidate,
    candidateTreeUnchanged: unchanged,
  };
}

async function makeBaseWorktree(repo, base, directory) {
  await git(repo, ['worktree', 'add', '--detach', directory, base]);
  return { branchName: null, directory };
}

export class TransientProviderError extends Error {
  constructor(message, { kind = 'transport', cause } = {}) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'TransientProviderError';
    this.kind = kind;
  }
}

export class ProviderCallError extends Error {
  constructor(message, { kind = 'provider', cause } = {}) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'ProviderCallError';
    this.kind = kind;
  }
}

export function providerSettings(env = process.env) {
  const timeoutMs = env.CORTEX_MODEL_TIMEOUT_MS === undefined ? DEFAULT_PROVIDER_TIMEOUT_MS : Number(env.CORTEX_MODEL_TIMEOUT_MS);
  const retries = env.CORTEX_MODEL_RETRIES === undefined ? DEFAULT_PROVIDER_RETRIES : Number(env.CORTEX_MODEL_RETRIES);
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 600_000) throw new Error('CORTEX_MODEL_TIMEOUT_MS must be an integer from 1000 to 600000.');
  if (!Number.isInteger(retries) || retries < 1 || retries > MAX_PROVIDER_RETRIES) throw new Error('CORTEX_MODEL_RETRIES must be 1 or 2.');
  return { timeoutMs, retries };
}

const TRANSIENT_NETWORK_CODES = new Set(['ECONNRESET', 'EPIPE', 'ETIMEDOUT', 'EAI_AGAIN', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT']);

function typedTransportError(error) {
  if (error instanceof TransientProviderError || error instanceof ProviderCallError) return error;
  if (TRANSIENT_NETWORK_CODES.has(error?.cause?.code) || TRANSIENT_NETWORK_CODES.has(error?.code)) return new TransientProviderError('Model provider connection interrupted.', { cause: error });
  return new ProviderCallError(String(error?.message || error).slice(0, 500), { cause: error });
}

export async function callProvider({ tier, messages, signal, fetchImpl = globalThis.fetch }) {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) throw new Error('OPENAI_API_KEY is required for model-assisted runs.');
  const base = (process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1').replace(/\/+$/, '');
  const endpoint = new URL(`${base}/chat/completions`);
  if (!['http:', 'https:'].includes(endpoint.protocol)) throw new Error('OPENAI_BASE_URL must use HTTP or HTTPS.');
  const model = tier === 'tier1'
    ? (process.env.CORTEX_TIER1_MODEL || 'gpt-4.1-mini')
    : (process.env.CORTEX_TIER2_MODEL || 'gpt-4.1');
  const { timeoutMs, retries } = providerSettings();
  const requestId = randomUUID();
  const body = JSON.stringify({ model, messages, temperature: 0, response_format: { type: 'json_object' } });
  for (let attempt = 1; attempt <= retries + 1; attempt += 1) {
    signal?.throwIfAborted();
    const controller = new AbortController();
    let reader;
    const timeoutError = new TransientProviderError(`Model request timed out after ${timeoutMs} ms.`, { kind: 'timeout' });
    let rejectAbort;
    const aborted = new Promise((_, reject) => { rejectAbort = reject; });
    const onControllerAbort = () => {
      void reader?.cancel(controller.signal.reason).catch(() => {});
      rejectAbort(controller.signal.reason);
    };
    controller.signal.addEventListener('abort', onControllerAbort, { once: true });
    const abort = () => controller.abort(signal.reason || new Error('Model request aborted.'));
    signal?.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(() => controller.abort(timeoutError), timeoutMs);
    const readResponse = async () => {
      let response;
      try {
        response = await fetchImpl(endpoint, {
          method: 'POST',
          headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
          body,
          signal: controller.signal,
          redirect: 'error',
        }, { requestId, attempt });
      } catch (error) { throw typedTransportError(error); }
      if (controller.signal.aborted) {
        void response.body?.cancel(controller.signal.reason).catch(() => {});
        controller.signal.throwIfAborted();
      }
      if (!response.ok) {
        void response.body?.cancel().catch(() => {});
        throw new ProviderCallError(`Model provider returned HTTP ${response.status}.`, {kind: 'http'});
      }
      if (!response.body) throw new ProviderCallError('Model provider returned an empty response.', {kind: 'protocol'});
      reader = response.body.getReader();
      const chunks = [];
      let total = 0;
      for (;;) {
        let part;
        try { part = await reader.read(); }
        catch (error) { throw typedTransportError(error); }
        controller.signal.throwIfAborted();
        if (part.done) break;
        total += part.value.byteLength;
        if (total > MAX_PROVIDER_BYTES) {
          void reader.cancel().catch(() => {});
          throw new ProviderCallError('Model response exceeds the 1 MiB limit.', {kind: 'protocol'});
        }
        chunks.push(part.value);
      }
      const bytes = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
      let payload;
      try { payload = JSON.parse(new TextDecoder().decode(bytes)); }
      catch (error) { throw new ProviderCallError('Model provider response was not valid JSON.', {kind: 'protocol', cause: error}); }
      const content = payload?.choices?.[0]?.message?.content;
      if (typeof content !== 'string' || Buffer.byteLength(content, 'utf8') > MAX_PROVIDER_BYTES) {
        throw new ProviderCallError('Model provider response did not contain bounded JSON text.', {kind: 'protocol'});
      }
      return { model, content, payload, attempts: attempt };
    };
    try {
      return await Promise.race([readResponse(), aborted]);
    } catch (failure) {
      signal?.throwIfAborted();
      const error = controller.signal.aborted ? controller.signal.reason : typedTransportError(failure);
      if (!(error instanceof TransientProviderError) || attempt > retries) throw error;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      controller.signal.removeEventListener('abort', onControllerAbort);
      try { reader?.releaseLock(); } catch {}
    }
  }
}

function parseModelJson(content, label) {
  let result;
  try { result = JSON.parse(content); }
  catch { throw new Error(`${label} response was not valid JSON.`); }
  if (!result || typeof result !== 'object' || Array.isArray(result)) throw new Error(`${label} response must be a JSON object.`);
  return result;
}
const TIER1_ACTION_SCHEMAS = {
  patch: { required: ['file', 'find', 'replace'] },
  rename: { required: ['file', 'line', 'column', 'newName'] },
  replace_declaration: { required: ['file', 'line', 'column', 'text'] },
  quick_fixes: { required: [] },
  quick_fix: { required: ['file', 'line', 'column', 'code', 'id'] },
  create_file: { required: ['file', 'content'] },
  search_symbols: { required: ['query'] },
  slice: { required: ['query'], optional: ['hops'] },
};

function isTier1Action(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || typeof value.type !== 'string') return false;
  const schema = Object.hasOwn(TIER1_ACTION_SCHEMAS, value.type) ? TIER1_ACTION_SCHEMAS[value.type] : null;
  if (!schema) return false;
  const allowed = new Set(['type', ...schema.required, ...(schema.optional || [])]);
  return Object.keys(value).every((key) => allowed.has(key)) && schema.required.every((key) => Object.hasOwn(value, key));
}

function tier1Actions(reply) {
  const malformed = () => new Error('Tier 1 response must be {"actions":[<one action>]} or {"actions":[]}; a bare response must be exactly one supported action object.');
  if (Object.hasOwn(reply, 'actions')) {
    if (Object.keys(reply).length !== 1 || !Array.isArray(reply.actions)) throw malformed();
    if (reply.actions.length > 1) throw new Error('Tier 1 returned multiple actions; at most one action is allowed per fresh frame.');
    if (reply.actions.length === 0) return [];
    if (!isTier1Action(reply.actions[0])) throw malformed();
    return reply.actions;
  }
  if (!isTier1Action(reply)) throw malformed();
  return [reply];
}


function prompt(text) {
  return [{ role: 'system', content: 'You are a constrained coding-agent component. Return only one JSON object matching the requested shape. Never request shell commands, tools, network actions, secrets, or arbitrary execution.' }, { role: 'user', content: text }];
}

async function suggestTypeContracts({ root, trackedFiles, goal, signal, fetchImpl }) {
  const ranked = await rankedSymbols(root, [...trackedFiles], goal, '', readRepoFile);
  const context = [];
  for (const symbol of ranked.slice(0, 6)) context.push(await declarationExcerpt(root, symbol, 3000));
  if (!context.length) return { contracts: [], model: null, payload: null };
  const reply = await callProvider({ tier: 'tier2', signal, fetchImpl, messages: prompt(
    `Suggest 1 to 8 immutable compile-time type contracts for the requested goal. Return exactly {"contracts":[{"id":"short-label","file":"tracked/path.ts","expression":"source expression","expected":"exact TypeScript type"}]}. Use only files and declarations shown below; expressions must be valid in that source scope. Choose expected types justified by the goal, not by blindly copying current inferred types. These are untrusted hypotheses, not an independent specification. Do not return tests, commands, edits or prose.\nGoal: ${goal}\nScoped source: ${JSON.stringify(context)}`),
  });
  const parsed = parseModelJson(reply.content, 'Type-contract proposer');
  if (!Array.isArray(parsed.contracts) || parsed.contracts.length > 8) return { contracts: [], model: reply.model, payload: reply.payload };
  const contracts = parsed.contracts.map((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item) || Object.keys(item).some((key) => !['id', 'file', 'expression', 'expected'].includes(key))) return null;
    if (typeof item.id !== 'string' || typeof item.file !== 'string' || typeof item.expression !== 'string' || typeof item.expected !== 'string') return null;
    return { id: item.id, file: item.file, expression: item.expression, expected: item.expected };
  });
  return { contracts: contracts.some((item) => item === null) ? [] : contracts, model: reply.model, payload: reply.payload };
}

function safeRepoPath(root, input) {
  if (typeof input !== 'string' || !input || input.includes('\0') || path.isAbsolute(input) || /^[a-zA-Z]:/.test(input)) {
    throw new Error(`Unsafe repository path: ${String(input)}`);
  }
  const normalized = input.replaceAll('\\', '/');
  const parts = normalized.split('/');
  if (parts.some((part) => !part || part === '.' || part === '..')) throw new Error(`Unsafe repository path: ${input}`);
  const resolved = path.resolve(root, ...parts);
  if (resolved !== root && !resolved.startsWith(`${root}${path.sep}`)) throw new Error(`Path escapes repository: ${input}`);
  return { resolved, relative: parts.join('/') };
}

async function readRepoFile(root, relative) {
  const { resolved } = safeRepoPath(root, relative);
  const realRoot = await fs.realpath(root);
  const realParent = await fs.realpath(path.dirname(resolved)).catch(() => null);
  if (!realParent || (realParent !== realRoot && !realParent.startsWith(`${realRoot}${path.sep}`))) {
    throw new Error(`File path escapes repository: ${relative}`);
  }
  const info = await fs.lstat(resolved);
  if (!info.isFile() || info.isSymbolicLink() || info.size > 512 * 1024) throw new Error(`File is not a regular file under 512 KiB: ${relative}`);
  return await fs.readFile(resolved, 'utf8');
}

async function writeRepoFile(root, relative, content) {
  if (typeof content !== 'string' || Buffer.byteLength(content, 'utf8') > MAX_ACTION_BYTES) throw new Error('Each generated file must be text under 256 KiB.');
  const { resolved } = safeRepoPath(root, relative);
  const realRoot = await fs.realpath(root);
  const realParent = await fs.realpath(path.dirname(resolved)).catch(() => null);
  if (!realParent || (realParent !== realRoot && !realParent.startsWith(`${realRoot}${path.sep}`))) {
    throw new Error(`File path escapes repository: ${relative}`);
  }
  const prior = await fs.lstat(resolved).catch((error) => error.code === 'ENOENT' ? null : Promise.reject(error));
  if (prior && (!prior.isFile() || prior.isSymbolicLink())) throw new Error(`Refusing non-regular target: ${relative}`);
  await fs.writeFile(resolved, content, { encoding: 'utf8', flag: 'w' });
}


function sameFsPath(left, right) {
  const a = path.resolve(left), b = path.resolve(right);
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}
async function createRepoFile(root, relative, content) {
  if (typeof content !== 'string' || !content.trim() || Buffer.byteLength(content, 'utf8') > MAX_ACTION_BYTES) throw new Error('Generated source must be nonempty text under 256 KiB.');
  const { resolved } = safeRepoPath(root, relative);
  const realRoot = await fs.realpath(root);
  const realParent = await fs.realpath(path.dirname(resolved)).catch(() => null);
  if (!realParent || !isWithinPath(realRoot, realParent) || !sameFsPath(realParent, path.dirname(resolved))) throw new Error(`Refusing a missing, symlinked, or escaping source directory: ${relative}`);
  const source = ts.createSourceFile(relative, content, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  if (source.parseDiagnostics.length || !source.statements.length) throw new Error('New source must contain at least one syntactically valid TypeScript statement.');
  const handle = await fs.open(resolved, 'wx', 0o600);
  try { await handle.writeFile(content, 'utf8'); }
  catch (error) { await handle.close().catch(() => {}); await fs.rm(resolved, { force: true }); throw error; }
  await handle.close();
}

async function validateNewSourceTarget(root, relative, trackedFiles, focus) {
  const normalized = safeRepoPath(root, relative).relative;
  const parts = normalized.split('/');
  const file = parts.at(-1);
  const directory = path.posix.dirname(normalized);
  if (!/\.ts$/.test(file) || /\.d\.ts$/i.test(file) || /(?:^|\.)(?:test|spec|config|generated|gen)\.ts$/i.test(file) ||
      parts.some((part) => /^(?:node_modules|\.git|tests?|specs?|fixtures?|__tests__|__fixtures__|generated|__generated__|dist|build|out|coverage|vendor|types|typings|declarations?|configs?)$/i.test(part))) {
    throw new Error('create_file permits only a new ordinary .ts source file, not tests, declarations, configs, generated or protected paths.');
  }
  if (!focus.some((entry) => path.posix.dirname(entry.file) === directory) || ![...trackedFiles].some((tracked) => path.posix.dirname(tracked) === directory)) throw new Error('New source must be a sibling of the current focus in an existing tracked TypeScript source directory.');
  const { resolved } = safeRepoPath(root, normalized);
  const realParent = await fs.realpath(path.dirname(resolved)).catch(() => null);
  if (!realParent || !sameFsPath(realParent, path.dirname(resolved))) throw new Error('New source directory must already exist and must not be a symlink.');
  const prior = await fs.lstat(resolved).catch((error) => error.code === 'ENOENT' ? null : Promise.reject(error));
  if (prior) throw new Error(`New source target already exists: ${normalized}`);
  try {
    await execFile('git', ['check-ignore', '--quiet', '--no-index', '--', normalized], { cwd: root, windowsHide: true, timeout: 5000 });
    throw new Error(`New source target is ignored by Git: ${normalized}`);
  } catch (error) {
    if (error?.code !== 1) throw error;
  }
  return normalized;
}

function stableDiagnostics(items) {
  const counts = new Map();
  for (const item of items) {
    const key = [item.code, item.message, item.file || ''].join('\0');
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  return counts;
}

function introducedErrors(baseline, current) {
  const prior = stableDiagnostics(baseline);
  const seen = new Map();
  return current.filter((item) => {
    const key = [item.code, item.message, item.file || ''].join('\0');
    const count = (seen.get(key) || 0) + 1;
    seen.set(key, count);
    return count > (prior.get(key) || 0);
  });
}

function violationKey(item) {
  return [item.ruleId, item.file, item.message].join('\0');
}

async function verifyWorkspace(root, kernel, baseline, baselineRules, rules) {
  const diagnostics = kernel.diagnostics();
  const currentRules = await checkRules(root, rules);
  return {
    diagnostics,
    introducedDiagnostics: introducedErrors(baseline, diagnostics),
    ruleViolations: currentRules,
    introducedRuleViolations: currentRules.filter((violation) => !baselineRules.has(violationKey(violation))),
  };
}

async function loadRules(root) {
  const file = path.join(root, '.cortex', 'rules.json');
  try {
    const rules = JSON.parse(await fs.readFile(file, 'utf8'));
    if (!Array.isArray(rules)) throw new Error('.cortex/rules.json must contain an array.');
    return rules;
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

function verificationSummary(verification) {
  return {
    diagnosticCount: verification.diagnostics.length,
    introducedDiagnostics: verification.introducedDiagnostics.slice(0, 8),
    introducedRuleViolations: verification.introducedRuleViolations.slice(0, 8),
  };
}

async function declarationExcerpt(root, entry, maxBytes) {
  const text = await readRepoFile(root, entry.file);
  const source = ts.createSourceFile(entry.file, text, ts.ScriptTarget.Latest, true, /\.tsx$/i.test(entry.file) ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const position = source.getPositionOfLineAndCharacter(entry.line - 1, entry.column - 1);
  let selected;
  const visit = (node) => {
    if (node.name && ts.isIdentifier(node.name) && node.name.getStart(source) === position) {
      selected = ts.isVariableDeclaration(node) ? node.parent.parent : node;
      return;
    }
    node.forEachChild(visit);
  };
  visit(source);
  if (!selected) throw new Error(`Could not resolve current TypeScript declaration: ${entry.file}:${entry.line}:${entry.column}`);
  const declaration = selected.getText(source);
  return { kind: 'declaration-body', file: entry.file, line: entry.line, column: entry.column, ...(typeof entry.container === 'string' ? { container: entry.container } : {}), text: utf8Prefix(declaration, maxBytes), truncated: Buffer.byteLength(declaration, 'utf8') > maxBytes };
}

function sanitizedFailure(testResult, label = 'Behavioral test') {
  const raw = [testResult?.stderr, testResult?.stdout].filter(Boolean).join('\n').replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '');
  const marker = /(?:AssertionError|ERR_ASSERTION|Error:|not ok\s+\d+)/i.exec(raw)?.index ?? Math.max(0, raw.length - 5000);
  const output = raw.slice(Math.max(0, marker - 300), marker + 5000)
    .replace(/Bearer\s+[A-Za-z0-9._~+/-]+/gi, 'Bearer [redacted]')
    .replace(/((?:api|access|refresh)[_-]?(?:key|token)|password|secret)\s*[:=]\s*[^\s,;]+/gi, '$1=[redacted]');
  return utf8Prefix(`${label} exit=${testResult?.exitCode ?? 'unknown'}${testResult?.timedOut ? ' timed-out' : ''}\n${output || 'No assertion or stack output was emitted.'}`, 6000);
}

function boundedCriticConcerns(items) {
  if (!Array.isArray(items)) return [];
  const result = [];
  for (const item of items) {
    if (typeof item !== 'string') continue;
    const text = Array.from(item.replace(/\s+/gu, ' ').trim()).slice(0, 500).join('');
    if (text) result.push(text);
    if (result.length === 8) break;
  }
  return result;
}

function criticFeedbackDelta(round, concerns, budgetBytes) {
  const prefix = `Tier 2 revision feedback (round ${round}): `;
  const maxBytes = Math.max(Buffer.byteLength(prefix), Math.min(4096, Math.floor(budgetBytes / 4)));
  const body = concerns.map((concern, index) => `${index + 1}. ${concern}`).join(' | ');
  return { file: 'critic-feedback', summary: utf8Prefix(prefix + body, maxBytes) };
}


function boundedTraceResult(result) {
  if (!result || typeof result !== 'object') return null;
  const status = result.status === 'captured' ? 'captured' : result.status === 'no-evidence' ? 'no-evidence' : null;
  if (!status) return null;
  const events = [];
  for (const item of Array.isArray(result.trace) ? result.trace.slice(0, 12) : []) {
    if (!item || !['enter', 'return'].includes(item.event)) continue;
    const event = { event: item.event };
    if (typeof item.callId === 'string' || Number.isSafeInteger(item.callId)) event.callId = String(item.callId).slice(0, 48);
    if (typeof item.file === 'string' && !path.isAbsolute(item.file) && !item.file.includes('..')) event.file = item.file.replaceAll('\\', '/').slice(0, 200);
    if (typeof item.symbol === 'string') event.symbol = item.symbol.slice(0, 120);
    if (Number.isInteger(item.line) && item.line > 0) event.line = item.line;
    if (Number.isInteger(item.column) && item.column > 0) event.column = item.column;
    if (typeof item.returnCapture === 'boolean') event.returnCapture = item.returnCapture;
    if (Array.isArray(item.args)) event.args = item.args.slice(0, 8).map((arg) => ({ name: String(arg?.name || '').slice(0, 80), value: utf8Prefix(JSON.stringify(arg?.value) ?? 'null', 160).replace(/(api[_-]?key|token|secret|password)\s*[:=]\s*[^\s,"}]+/gi, '$1=[redacted]') }));
    if ('value' in item) event.value = utf8Prefix(JSON.stringify(item.value) ?? 'null', 160).replace(/(api[_-]?key|token|secret|password)\s*[:=]\s*[^\s,"}]+/gi, '$1=[redacted]');
    events.push(event);
  }
  const summary = { status, ...(status === 'no-evidence' && typeof result.reason === 'string' ? { reason: result.reason.slice(0, 80) } : {}), trace: events };
  let text = JSON.stringify(summary);
  while (Buffer.byteLength(text, 'utf8') > 2048 && events.length) { events.pop(); summary.trace = events; text = JSON.stringify(summary); }
  return { summary, text: utf8Prefix(text, 2048) };
}

function acceptedMutationReport(report) {
  const summary = report?.summary;
  return !!report && report.status === 'passed' && report.accepted === true && report.candidateTreeUnchanged === true && report.truncated !== true &&
    Number.isInteger(summary?.candidates) && summary.candidates > 0 && summary.killed === summary.candidates && summary.survived === 0 && summary.invalid === 0 &&
    Array.isArray(report.mutations) && report.mutations.length === summary.candidates && report.mutations.every((item) => item?.outcome === 'killed' && item.evidence === 'assertion' && item.candidateTreeUnchanged === true && Number.isInteger(item.exitCode) && item.exitCode !== 0);
}

async function minimizeGreenCandidate({ root, changedFiles, baseline, baselineRules, rules, kernel, baseTest, testCommand, testTimeoutMs, typeMode, typeContracts, verifyMutations, branchId, round, modelGoal, signal, record, fingerprintTestTree }) {
  const report = { enabled: true, attempts: 0, accepted: 0, rejected: 0, status: 'unchanged' };
  const maxAttempts = 12;
  const workspaceFingerprint = async () => typeof fingerprintTestTree === 'function' ? fingerprintTestTree(root) : workspaceSnapshot(root);
  while (report.attempts < maxAttempts) {
    if (signal?.aborted) throw signal.reason || new Error('Run cancelled.');
    const beforeDiff = await git(root, ['diff', '--cached', '--no-ext-diff', '--unified=3', '--binary']);
    const added = addedLinesByFile(beforeDiff);
    let acceptedOne = false;
    for (const file of [...changedFiles].sort()) {
      if (report.attempts >= maxAttempts) break;
      const lines = added.get(file);
      if (!(lines instanceof Set) || !editableSource(file)) continue;
      const source = await readRepoFile(root, file);
      const candidates = deletionCandidates({ file, source, addedLines: lines, limit: Math.min(8, maxAttempts - report.attempts) });
      for (const item of candidates) {
        if (report.attempts >= maxAttempts) break;
        report.attempts += 1;
        const candidateText = applyDeletionCandidate(source, item);
        if (candidateText === null) { report.rejected += 1; continue; }
        const priorFingerprint = await workspaceFingerprint();
        const priorDiff = await git(root, ['diff', '--cached', '--no-ext-diff', '--unified=3', '--binary']);
        let accepted = false;
        try {
          await writeRepoFile(root, file, candidateText);
          await git(root, ['add', '--', file]);
          const candidateVerification = await verifyWorkspace(root, kernel, baseline, baselineRules, rules);
          if (candidateVerification.introducedDiagnostics.length || candidateVerification.introducedRuleViolations.length) throw new Error('minimized candidate introduced compiler or rule violations');
          if (typeMode) {
            const contracts = await evaluateTypeContracts(kernel, typeContracts);
            if (!contracts.valid || !contracts.green) throw new Error('minimized candidate failed frozen type contracts');
            if (testCommand) {
              const beforeSmoke = await workspaceFingerprint();
              const smoke = await runTrustedTest(root, testCommand, testTimeoutMs);
              const afterSmoke = await workspaceFingerprint();
              if (beforeSmoke !== afterSmoke || smoke.exitCode !== 0 || smoke.timedOut || smoke.startFailure) throw new Error('public smoke failed or modified minimized candidate');
            }
          } else {
            const behavior = await behaviorEvidence(root, baseTest, testCommand, testTimeoutMs, (await git(root, ['rev-parse', 'HEAD'])).trim());
            if (!behavior.redGreen) throw new Error('behavioral red-green evidence was lost by minimization');
          }
          if (typeof verifyMutations === 'function') {
            const mutation = await verifyMutations({ repo: root, branchId, round, goal: modelGoal, changedFiles: [...changedFiles].sort(), verification: candidateVerification, signal });
            if (!acceptedMutationReport(mutation)) throw new Error('mutation gate did not remain complete after minimization');
          }
          const afterDiff = await git(root, ['diff', '--cached', '--no-ext-diff', '--unified=3', '--binary']);
          if (!afterDiff.trim() || Buffer.byteLength(afterDiff, 'utf8') >= Buffer.byteLength(priorDiff, 'utf8')) throw new Error('minimization did not strictly reduce the staged diff');
          await record({ type: 'minimization-attempt', branchId, round, file, kind: item.kind, status: 'accepted', beforeBytes: Buffer.byteLength(priorDiff, 'utf8'), afterBytes: Buffer.byteLength(afterDiff, 'utf8') });
          accepted = true;
          acceptedOne = true;
          report.accepted += 1;
          report.status = 'reduced';
        } catch (error) {
          report.rejected += 1;
          await record({ type: 'minimization-attempt', branchId, round, file, kind: item.kind, status: 'rejected', reason: String(error?.message || error).slice(0, 300) }).catch(() => {});
        } finally {
          if (!accepted) {
            await writeRepoFile(root, file, source);
            await git(root, ['add', '--', file]);
            if (await workspaceFingerprint() !== priorFingerprint) throw new Error('minimization rollback failed to restore the candidate workspace');
          }
        }
        if (accepted) break;
      }
      if (acceptedOne) break;
    }
    if (!acceptedOne) break;
  }
  return report;
}
async function collectPlanContext(root, branch, trackedFiles, kernel, budgetBytes, goal, failureText) {
  const requested = Array.isArray(branch.focus) ? branch.focus.slice(0, 12) : [];
  const focusFiles = [...new Set(requested.map((item) => item?.file).filter((file) => typeof file === 'string' && trackedFiles.has(file) && editableSource(file)))];
  if (!focusFiles.length || requested.some((item) => !item || !focusFiles.includes(item.file) || typeof item.symbol !== 'string' || ('container' in item && typeof item.container !== 'string'))) throw new Error('Planner focus is not an eligible tracked TypeScript declaration.');
  const entries = [];
  for (const file of focusFiles) {
    const text = await readRepoFile(root, file);
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, /\.tsx$/i.test(file) ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
    entries.push(...declarationEntries(source, file));
  }
  const focus = [];
  for (const item of requested) {
    const matches = entries.filter((entry) => entry.file === item.file && entry.symbol === item.symbol && (item.container === undefined ? entry.container === undefined : entry.container === item.container));
    if (matches.length !== 1) throw new Error(`Planned symbol ${item.file}#${item.container ? `${item.container}.` : ''}${item.symbol} is unresolved or ambiguous after refresh.`);
    focus.push(matches[0]);
  }
  const selected = [];
  const snippetBudget = Math.max(128, Math.min(8 * 1024, Math.floor(budgetBytes / Math.max(2, focus.length * 2))));
  for (const entry of focus) {
    const result = await kernel.slice(`${entry.file}:${entry.line}:${entry.column}`, 1);
    if (result.status !== 'ok') throw new Error(`Current planned symbol became ${result.status}: ${entry.file}#${entry.symbol}`);
    const related = result.snippets.filter((snippet) => typeof snippet.file === 'string' && trackedFiles.has(snippet.file) && editableSource(snippet.file));
    selected.push({ query: result.query, status: result.status, snippets: [await declarationExcerpt(root, entry, snippetBudget), ...related] });
  }
  return { slices: selected, focus, editableFiles: new Set(focus.map((item) => item.file)) };
}

async function buildReviewFrames({ goal, invariants, verification, behavioralTest, typeContractTest, publicSmoke, validationMode = 'behavior', diff, budgetBytes, evidenceFacts = [], testSource }) {
  if (!diff) throw new Error('Refusing to review an empty candidate diff.');
  const totalBytes = Buffer.byteLength(diff, 'utf8');
  const frames = [];
  const validationAnchor = validationMode === 'type-contract' ? 'verifier:type-contracts' : 'verifier:behavior';
  let remaining = diff;
  let offset = 0;
  const makeFrame = (text, byteOffset) => frame({
    goal,
    invariants,
    facts: [
      { status: 'verified', anchor: 'verifier:typescript-and-rules', text: JSON.stringify(verificationSummary(verification)) },
      ...(validationMode === 'provisional'
        ? [{ status: 'verified', anchor: validationAnchor, text: `Test source: ${testSource}. Static checks only. Behavioral, contract, smoke and mutation outcomes are pending; review this immutable diff without assuming any passed. Model-generated expectations are not an independent specification.` }]
        : validationMode === 'type-contract'
        ? [{ status: 'verified', anchor: validationAnchor, text: `Type-contract provenance: ${testSource}; all frozen exact contracts match: ${JSON.stringify(typeContractSummary(typeContractTest))}. Public smoke: ${publicSmoke?.passed ? 'passed' : 'not configured'}.${testSource === 'model-generated-type-hypothesis' ? ' Expected types are model hypotheses, not an independent specification.' : ''}` }]
        : [{ status: 'verified', anchor: validationAnchor, text: `Test source: ${testSource}. Base exit ${behavioralTest.base.exitCode}; candidate exit ${behavioralTest.candidate.exitCode}; red-green=${behavioralTest.redGreen}.${testSource === 'model-generated-bootstrap' ? ' Generated expectations are hypotheses, not independent proof.' : ''}` }]),
      { status: 'verified', anchor: 'verifier:diff-sequence', text: `Complete diff segment begins at UTF-8 byte ${byteOffset} of ${totalBytes}.` },
      ...evidenceFacts,
    ],

    slices: [{ kind: 'candidate-diff', file: 'git diff', line: 1, column: 1, text }],
    deltas: [],
    budgetBytes,
  });
  while (remaining.length) {
    let low = 1;
    let high = Math.min(totalBytes - offset, budgetBytes);
    let best;
    while (low <= high) {
      const middle = Math.floor((low + high) / 2);
      const text = utf8Prefix(remaining, middle);
      if (!text) { low = middle + 1; continue; }
      let state;
      try { state = await makeFrame(text, offset); } catch (error) {
        if (!(error instanceof RangeError)) throw error;
      }
      const included = state?.omitted.slices === 0 && state.slices.length === 1 && state.slices[0].text === text && state.facts.some((fact) => fact.anchor === validationAnchor && fact.text.includes(testSource)) && Buffer.byteLength(JSON.stringify(state), 'utf8') <= budgetBytes;
      const bytes = Buffer.byteLength(text, 'utf8');
      if (included) { best = { state, text, bytes }; low = middle + 1; }
      else high = middle - 1;
    }
    if (!best) throw new Error(`Cannot fit the next UTF-8 diff segment into the ${budgetBytes}-byte review frame; rejecting without approval.`);
    frames.push(best.state);
    remaining = remaining.slice(best.text.length);
    offset += best.bytes;
    if (frames.length > 128) throw new Error('Candidate diff requires more than 128 review frames; rejecting without approval.');
  }
  if (frames.map((state) => state.slices[0].text).join('') !== diff || offset !== totalBytes) throw new Error('Diff pagination lost bytes; rejecting without approval.');
  return frames;
}
async function reviewSnapshot({ context, branchId, round, record, signal, fetchImpl }) {
  const frames = await buildReviewFrames(context);
  const roundVerdicts = [], concerns = [];
  const provisional = context.validationMode === 'provisional';
  const snapshot = createHash('sha256').update(context.diff).digest('hex');
  for (const [index, state] of frames.entries()) {
    signal?.throwIfAborted();
    const review = await callProvider({ tier: 'tier2', signal, fetchImpl, messages: prompt(`Review every change in this candidate-diff segment for behavior, edge cases and invariants. Reply {"verdict":"accept"|"revise"|"reject","concerns":["..."]}. Use only the stated evidence. This is segment ${index + 1} of ${frames.length}; approval of one segment does not approve the full patch.\nState frame JSON: ${JSON.stringify(state)}`) });
    const verdict = parseModelJson(review.content, 'Tier 2 critic');
    const validConcerns = Array.isArray(verdict.concerns) && verdict.concerns.every((item) => typeof item === 'string');
    const segmentConcerns = boundedCriticConcerns(verdict.concerns);
    roundVerdicts.push({ round, segment: index + 1, verdict: verdict.verdict, validConcerns, concerns: segmentConcerns });
    concerns.push(...segmentConcerns.slice(0, 8 - concerns.length));
    await record({ type: provisional ? 'critic-provisional' : 'critic', branchId, round, snapshot, segment: index + 1, segments: frames.length, model: review.model, request: { state }, response: review.payload });
    if (verdict.verdict === 'reject') break;
  }
  return { reviewFrames: frames, roundVerdicts, concerns, criticRejected: roundVerdicts.some((item) => item.verdict === 'reject'), allAccepted: roundVerdicts.every((item) => item.verdict === 'accept' && item.validConcerns) };
}



async function applySwarmRepairs({ root, kernel, diagnostics, trackedFiles, signal, swarmRepair, changedFiles, record, branchId, round }) {
  const editableFiles = new Set([...trackedFiles].filter((file) => editableSource(file)));
  const proposals = await swarmRepair({ root, kernel, diagnostics, editableFiles, signal });
  if (!Array.isArray(proposals)) throw new Error('Type-driven repair worker did not return a proposal array.');
  if (!proposals.length) return 0;
  const rebound = [];
  for (const proposal of proposals) rebound.push(await rebindTypeDrivenProposal({ root, kernel, proposal, editableFiles }));
  const ordered = rebound.sort((left, right) => left.anchor.file.localeCompare(right.anchor.file) || right.anchor.start - left.anchor.start || right.anchor.end - left.anchor.end);
  for (let index = 1; index < ordered.length; index += 1) {
    const previous = ordered[index - 1].anchor;
    const current = ordered[index].anchor;
    if (previous.file === current.file && current.end > previous.start) throw new Error(`Type-driven proposals overlap or ambiguously target ${current.file}.`);
  }
  let edits = 0;
  for (const proposal of ordered) {
    if (signal?.aborted) throw signal.reason || new Error('Run cancelled.');
    const { anchor } = proposal;
    const applied = kernel.replaceDeclaration(anchor.file, anchor.line, anchor.column, proposal.replacement, { allowFile: (file) => editableFiles.has(file) });
    if (applied.edits !== 1 || !Array.isArray(applied.files) || !applied.files.includes(anchor.file) || applied.files.some((file) => !editableFiles.has(file))) throw new Error(`Type-driven replacement escaped its grounded declaration: ${anchor.file}#${anchor.symbol}`);
    changedFiles.add(anchor.file);
    edits += 1;
  }
  await record({ type: 'type-driven-repair', branchId, round, edits, files: [...new Set(ordered.map((item) => item.anchor.file))].sort() });
  return edits;
}
async function executeBranch({ branch, branchId, root, modelGoal, invariants, trackedFiles, baseline, baselineRules, rules, maxRounds, budgetBytes, signal, record, fetchImpl, testCommand, testTimeoutMs, baseTest, baseFailureText, runtimeOptions = {} }) {
  const kernel = await openKernel(root);
  const deltas = [];
  const changedFiles = new Set();
  const branchFiles = new Set(trackedFiles);
  const navigation = createReadOnlyExplorer({ root, trackedFiles: branchFiles, kernel, readFile: readRepoFile, canReadFile: editableSource, maxCalls: runtimeOptions.navigationCalls ?? 8, maxBytes: runtimeOptions.navigationBudgetBytes ?? 8192 });
  let navigationSlice = null;
  let quickFixView = null;
  let verification = await verifyWorkspace(root, kernel, baseline, baselineRules, rules);
  let behavioralTest = null;
  let typeContractTest = null;
  let publicSmoke = null;
  const behavioralTests = [];
  const publicSmokeTests = [];
  let activeFailureText = baseFailureText;
  let reviewComplete = false;
  let criticFeedback = [];
  let criticFeedbackRound = null;
  let reviewedChunks = 0;
  const criticVerdicts = [];
  const typeMode = runtimeOptions.validationMode === 'type-contract';
  const bootstrap = runtimeOptions.bootstrapRepro && typeof runtimeOptions.bootstrapRepro === 'object' ? runtimeOptions.bootstrapRepro : null;
  const testProvenance = typeMode
    ? { testSource: runtimeOptions.testSource, validationMode: 'type-contract', typeContractProvenance: runtimeOptions.contractProvenance }
    : bootstrap
      ? { testSource: 'model-generated-bootstrap', independentOracle: false, reproduction: { specFile: path.basename(String(bootstrap.specFile || '')), sha256: typeof bootstrap.sha256 === 'string' ? bootstrap.sha256.slice(0, 64) : '', schemaVersion: typeof bootstrap.schemaVersion === 'string' ? bootstrap.schemaVersion.slice(0, 32) : '' } }
      : { testSource: 'operator' };
  const evidenceFacts = typeMode
    ? [
      { status: runtimeOptions.contractProvenance === 'model-hypothesis' ? 'hypothesis' : 'verified', anchor: 'type-contract:provenance', text: JSON.stringify({ provenance: runtimeOptions.contractProvenance, contracts: runtimeOptions.typeContracts, disclaimer: runtimeOptions.contractProvenance === 'model-hypothesis' ? 'Model-generated expected types are hypotheses, not an independent specification.' : 'Contracts were supplied and labeled by the operator.' }) },
      { status: 'verified', anchor: 'type-contract:base-mismatch', text: JSON.stringify(typeContractSummary(runtimeOptions.baselineContractTest)) },
      ...(runtimeOptions.historyEvidence || []),
    ]
    : [{ status: 'hypothesis', anchor: 'test:provenance', text: JSON.stringify({ ...testProvenance, disclaimer: bootstrap ? 'Model-generated expected outputs are hypotheses, not an independent oracle.' : 'Behavioral test command was supplied by the operator.' }) }, ...(runtimeOptions.historyEvidence || [])];
  const baselineTrace = boundedTraceResult(runtimeOptions.traceBaseline);
  if (baselineTrace) evidenceFacts.push({ status: 'hypothesis', anchor: 'trace:baseline', text: baselineTrace.text });
  let mutationEvidence;
  if (bootstrap && typeof runtimeOptions.verifyMutations !== 'function') throw new Error('Model-generated reproduction requires a configured mutation gate.');
  const reportTrace = async (stage, value) => {
    const bounded = boundedTraceResult(value);
    if (!bounded) return;
    const anchor = `trace:${stage}`;
    const prior = evidenceFacts.findIndex((fact) => fact.anchor === anchor);
    const fact = { status: 'hypothesis', anchor, text: bounded.text };
    if (prior === -1) evidenceFacts.push(fact);
    else evidenceFacts[prior] = fact;
    await runtimeOptions.trace?.({ type: 'trace', stage, branchId, result: bounded.summary });
  };
  let editRounds = 0;
  let round = 0;
  let stage = 'executor';
  let groundingFeedback = null;
  const outcome = (fields) => ({ branchId, approach: branch.approach, rounds: round, behavioralTests, publicSmokeTests, behavioralTest, typeContractTest, publicSmoke, validationMode: typeMode ? 'type-contract' : 'behavior', verification, changedFiles: [...changedFiles].sort(), reviewComplete, reviewedChunks, criticVerdicts, ...fields });
  while (editRounds < maxRounds) {
    round = editRounds + 1;
    stage = 'executor';
    behavioralTest = null;
    reviewComplete = false;
    reviewedChunks = 0;
    let provisional;
    let controller;
    let staticDiff;
    try {
    if (signal?.aborted) throw signal.reason || new Error('Run cancelled.');
  const planContext = await collectPlanContext(root, branch, branchFiles, kernel, budgetBytes, modelGoal, activeFailureText);
  const boundedFailure = utf8Prefix(activeFailureText, Math.min(6000, Math.max(128, Math.floor(budgetBytes / 4))));
  const navigationText = navigationSlice?.snippets?.[0]?.text;
  const state = await frame({
   goal: modelGoal,
   invariants,
   facts: [
    { status: 'verified', anchor: 'runtime:isolated-branch', text: `Branch ${branchId} uses an isolated Git worktree.` },
    { status: 'hypothesis', text: String(branch.approach).slice(0, 1000) },
    { status: verification.introducedDiagnostics.length || verification.introducedRuleViolations.length ? 'rejected' : 'verified', text: JSON.stringify(verificationSummary(verification)) },
    ...(behavioralTests.length ? [{ status: behavioralTests.at(-1).result.redGreen ? 'verified' : 'hypothesis', anchor: `test:round:${behavioralTests.at(-1).round}`, text: utf8Prefix(JSON.stringify(behavioralTests.at(-1).result), 1000) }] : []),
    { status: bootstrap ? 'hypothesis' : 'verified', anchor: 'test:base-failure', text: boundedFailure },
    ...(criticFeedback.length ? [{ status: 'rejected', anchor: `tier2:revision:${criticFeedbackRound}`, text: criticFeedback.map((item, index) => `${index + 1}. ${item}`).join('\n') }] : []),
    ...evidenceFacts,
   ],
   slices: [...planContext.slices, ...(navigationSlice ? [navigationSlice] : [])],
   deltas,
   budgetBytes,
  });
    if (groundingFeedback && !state.deltas.some((delta) => delta.summary === groundingFeedback.summary && delta.file === groundingFeedback.file)) throw new RangeError('Fresh frame cannot fit the grounding rejection; refusing an ungrounded retry.');
    if (navigationSlice && (!navigationText || !state.slices.some((slice) => slice.snippets?.some((snippet) => snippet.kind === 'navigation-result' && snippet.text === navigationText)))) throw new RangeError('Navigation result did not fit in the fresh frame; refusing an ungrounded follow-up.');
    if (!state.slices.some((slice) => slice.snippets?.some((snippet) => snippet.kind === 'declaration-body'))) throw new RangeError('Frame budget cannot carry fresh declaration context; refusing an ungrounded action.');
    if (criticFeedback.length) {
      const anchor = `tier2:revision:${criticFeedbackRound}`;
      const fact = state.facts.find((item) => item.anchor === anchor);
      const marker = `Tier 2 revision feedback (round ${criticFeedbackRound}): `;
      const delta = state.deltas.find((item) => item.file === 'critic-feedback' && item.summary.startsWith(marker));
      const firstPart = utf8Prefix(criticFeedback[0], 48);
      if (!fact?.text.includes(firstPart) && !delta?.summary.includes(firstPart)) throw new RangeError('Frame budget cannot carry critic feedback into the next executor round.');
      await record({ type: 'critic-feedback', stage: 'delivered', branchId, sourceRound: criticFeedbackRound, round, concerns: criticFeedback, fact: fact || null, delta: delta || null });
    }
    const response = await callProvider({ tier: 'tier1', signal, fetchImpl,
      messages: prompt(`Use only code and coordinates present in this fresh state frame. Return exactly {"actions":[<one action>]} or {"actions":[]}. The object inside actions must match exactly one supported action schema shown below; do not add envelope or action keys, and never return more than one action. Supported actions: {"type":"patch","file":"path.ts","find":"unique exact shown code","replace":"text"}; {"type":"rename","file":"path.ts","line":1,"column":1,"newName":"identifier"}; {"type":"replace_declaration","file":"path.ts","line":1,"column":1,"text":"complete replacement declaration"}; {"type":"quick_fixes"}; {"type":"quick_fix","file":"path.ts","line":1,"column":1,"code":1234,"id":"shown compiler fix id"}; {"type":"create_file","file":"existing-dir/NewModule.ts","content":"TypeScript source"}; {"type":"search_symbols","query":"short relevant terms"}; or {"type":"slice","query":"path.ts#Symbol or path.ts:line:column","hops":1}. Search and slice are read-only and can expand focus; only act on exact current frame evidence. Never edit tests, specs, guards, package/build configuration, lockfiles or issue commands. Use {"actions":[]} if blocked.\nState frame JSON: ${JSON.stringify(state)}`),
    });
    const reply = parseModelJson(response.content, 'Tier 1');
    await record({ type: 'tier1', branchId, round, model: response.model, request: { state }, response: response.payload });
    const actions = tier1Actions(reply);
    if (actions.length === 0) break;
    const action = actions[0];
    const shownSnippets = state.slices.flatMap((slice) => slice.snippets || []);
    if (action?.type === 'search_symbols') {
      const result = await navigation.searchSymbols(action.query);
      const text = JSON.stringify(result);
      navigationSlice = { kind: 'navigation-result', operation: result.operation, query: action.query, snippets: [{ kind: 'navigation-result', file: 'navigation', line: 1, column: 1, text }] };
      quickFixView = null;
      continue;
    }
    if (action?.type === 'slice') {
      const result = await navigation.slice(action.query, action.hops ?? 1);
      const text = JSON.stringify(result);
      navigationSlice = { kind: 'navigation-result', operation: result.operation, query: action.query, snippets: [{ kind: 'navigation-result', file: 'navigation', line: 1, column: 1, text }] };
      quickFixView = null;
      if (result.focus && !branch.focus.some((item) => item.file === result.focus.file && item.symbol === result.focus.symbol && item.container === result.focus.container)) {
        if (branch.focus.length >= 12) throw new RangeError('Branch edit focus reached its 12-declaration limit.');
        branch.focus.push({ file: result.focus.file, symbol: result.focus.symbol, ...(result.focus.container ? { container: result.focus.container } : {}), line: result.focus.line, column: result.focus.column });
      }
      continue;
    }
    if (action?.type === 'quick_fixes') {
      const result = await navigation.quickFixes();
      quickFixView = { round, fixes: result.fixes };
      const text = JSON.stringify(result);
      navigationSlice = { kind: 'navigation-result', operation: result.operation, query: 'quick_fixes', snippets: [{ kind: 'navigation-result', file: 'navigation', line: 1, column: 1, text }] };
      continue;
    }
    if (!action || typeof action.file !== 'string' || action.type !== 'create_file' && !branchFiles.has(action.file) || !editableSource(action.file)) throw new Error(`Tier 1 attempted an unsupported or protected target: ${action?.file}`);
    const allowed = (file) => branchFiles.has(file) && editableSource(file);
    if (action.type === 'patch') {
      if (!planContext.editableFiles.has(action.file)) throw new Error(`Patch target ${action.file} is outside the current edit focus.`);
      if (typeof action.find !== 'string' || !action.find || typeof action.replace !== 'string') throw new Error('Patch requires a non-empty literal find and a string replacement.');
      const shown = shownSnippets.some((snippet) => snippet.kind === 'declaration-body' && snippet.file === action.file && snippet.text.includes(action.find));
      const oldText = shown ? await readRepoFile(root, action.file) : '';
      const at = shown ? oldText.indexOf(action.find) : -1;
      const reason = !shown ? `Patch for ${action.file} is not grounded in the fresh declaration frame.`
        : at < 0 || oldText.indexOf(action.find, at + 1) !== -1 ? `Patch for ${action.file} must match exactly once.` : null;
      if (reason) {
        const willRetry = round < maxRounds;
        await record({ type: 'grounding-rejection', branchId, round, reason, willRetry });
        if (!willRetry) throw new Error(reason);
        groundingFeedback = { file: action.file, summary: shown ? 'Patch must match exactly once.' : 'Patch is not grounded in the fresh declaration frame.', action: 'No write made. Copy an exact, unique fragment or use replace_declaration on a complete shown declaration.' };
        deltas.push(groundingFeedback);
        editRounds += 1;
        navigationSlice = null;
        quickFixView = null;
        continue;
      }
      const nextText = oldText.slice(0, at) + action.replace + oldText.slice(at + action.find.length);
      if (Buffer.byteLength(nextText, 'utf8') > MAX_ACTION_BYTES) throw new Error(`Generated file exceeds the 256 KiB limit: ${action.file}`);
      await writeRepoFile(root, action.file, nextText);
      changedFiles.add(action.file);
      deltas.push({ file: action.file, summary: `Fresh-frame grounded patch applied in round ${round}.` });
    } else if (action.type === 'rename') {
      const target = planContext.focus.find((entry) => entry.file === action.file && entry.line === action.line && entry.column === action.column);
      const shown = shownSnippets.some((snippet) => snippet.kind === 'declaration-body' && snippet.file === action.file && snippet.line === action.line && snippet.column === action.column && snippet.container === target?.container && snippet.text.includes(target?.symbol || '\0'));
      if (!target || !shown || typeof action.newName !== 'string') throw new Error('Semantic rename target is not an exact declaration shown in the fresh frame.');
      const renamed = await kernel.rename(action.file, action.line, action.column, action.newName, { allowFile: allowed });
      if (!renamed.edits || !Array.isArray(renamed.files) || !renamed.files.length || !renamed.files.every(allowed)) throw new Error('Semantic rename produced no edits or reported a protected/untracked file.');
      for (const file of renamed.files) changedFiles.add(file);
      branch.focus = branch.focus.map((item) => {
        if (item.file !== target.file) return item;
        if (item.symbol === target.symbol && item.container === target.container) return { ...item, symbol: action.newName };
        if ((target.kind === 'class' || target.kind === 'variable') && item.container === target.symbol) return { ...item, container: action.newName };
        return item;
      });
      deltas.push({ file: action.file, summary: `Compiler semantic rename applied ${renamed.edits} edits across ${renamed.files.length} file(s).` });
    } else if (action.type === 'replace_declaration') {
      const target = planContext.focus.find((entry) => entry.file === action.file && entry.line === action.line && entry.column === action.column);
      const shown = shownSnippets.some((snippet) => snippet.kind === 'declaration-body' && !snippet.truncated && snippet.file === action.file && snippet.line === action.line && snippet.column === action.column && snippet.container === target?.container);
      if (!target || !shown || typeof action.text !== 'string') throw new Error('Declaration replacement must target a complete current declaration in the fresh frame.');
      const replaced = kernel.replaceDeclaration(action.file, action.line, action.column, action.text, { allowFile: allowed });
      if (replaced.edits !== 1 || !Array.isArray(replaced.files) || !replaced.files.includes(action.file) || replaced.files.some((file) => !allowed(file))) throw new Error('Declaration replacement escaped its current allowlisted source.');
      for (const file of replaced.files) changedFiles.add(file);
      deltas.push({ file: action.file, summary: `AST-validated declaration replacement applied in round ${round}.` });
    } else if (action.type === 'quick_fix') {
      const visible = quickFixView?.round === round && quickFixView.fixes.find((item) => item.id === action.id && item.file === action.file && item.line === action.line && item.column === action.column && item.code === action.code);
      if (!visible || !navigationSlice?.snippets?.[0]?.text.includes(visible.id)) throw new Error('Compiler quick fix is not a current option shown in the immediately preceding frame.');
      const fixed = kernel.applyQuickFix(action.file, action.line, action.column, action.code, action.id, { allowFile: allowed });
      if (!fixed.edits || !Array.isArray(fixed.files) || !fixed.files.length || fixed.files.some((file) => !allowed(file))) throw new Error('Compiler quick fix produced no edits or targeted a protected file.');
      for (const file of fixed.files) changedFiles.add(file);
      quickFixView = null;
      deltas.push({ file: action.file, summary: `Compiler-provided quick fix ${fixed.id} applied in round ${round}.` });
    } else if (action.type === 'create_file') {
      const file = await validateNewSourceTarget(root, action.file, branchFiles, planContext.focus);
      await createRepoFile(root, file, action.content);
      branchFiles.add(file);
      navigation.includeFile(file);
      const createdSource = ts.createSourceFile(file, action.content, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
      for (const entry of declarationEntries(createdSource, file)) {
        if (branch.focus.length >= 12) break;
        if (!branch.focus.some((item) => item.file === file && item.symbol === entry.symbol && item.container === entry.container)) branch.focus.push({ file, symbol: entry.symbol, ...(entry.container ? { container: entry.container } : {}), line: entry.line, column: entry.column });
      }
      changedFiles.add(file);
      deltas.push({ file, summary: `Exclusive new TypeScript source created in round ${round}.` });
    } else throw new Error(`Unsupported Tier 1 action type: ${action.type}`);
    editRounds += 1;
    groundingFeedback = null;
    stage = 'verification';
    navigationSlice = null;
    quickFixView = null;

    verification = await verifyWorkspace(root, kernel, baseline, baselineRules, rules);
    if (verification.introducedDiagnostics.length && typeof runtimeOptions.swarmRepair === 'function') {
      try {
        const edits = await applySwarmRepairs({ root, kernel, diagnostics: verification.introducedDiagnostics, trackedFiles: branchFiles, signal, swarmRepair: runtimeOptions.swarmRepair, changedFiles, record, branchId, round });
        if (edits) verification = await verifyWorkspace(root, kernel, baseline, baselineRules, rules);
      } catch (error) {
        await record({ type: 'type-driven-repair', branchId, round, status: 'abstained', reason: String(error?.message || error).slice(0, 500) });
      }
    }
    if (verification.introducedDiagnostics.length || verification.introducedRuleViolations.length) {
      activeFailureText = utf8Prefix(JSON.stringify(verificationSummary(verification)), 6000);
      continue;
    }
    await git(root, ['add', '--', ...changedFiles]);
    staticDiff = await git(root, ['diff', '--cached', '--no-ext-diff', '--unified=3', '--binary']);
    if (!staticDiff.trim()) break;
    const review = (diff, mode, reviewSignal) => reviewSnapshot({ branchId, round, record, signal: reviewSignal, fetchImpl, context: { goal: modelGoal, invariants, verification, behavioralTest, typeContractTest, publicSmoke, validationMode: mode, diff, budgetBytes, evidenceFacts: [...evidenceFacts], testSource: testProvenance.testSource } });
    if (runtimeOptions.speculativeCritic) {
      controller = new AbortController();
      const reviewSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
      provisional = review(staticDiff, 'provisional', reviewSignal).then((value) => ({ value }), (error) => ({ error }));
    }
    stage = typeMode ? 'type-contract' : 'behavioral-test';
    let validationGreen = false;
    if (typeMode) {
      typeContractTest = await evaluateTypeContracts(kernel, runtimeOptions.typeContracts);
      await record({ type: 'type-contract-candidate', branchId, round, provenance: runtimeOptions.contractProvenance, results: typeContractSummary(typeContractTest) });
      if (!typeContractTest.valid || !typeContractTest.green) {
        activeFailureText = `${typeContractTest.valid ? 'Frozen type contracts did not all match.' : 'Candidate type probes were invalid; invalid probes are not green.'}\n${JSON.stringify(typeContractSummary(typeContractTest))}`;
        continue;
      }
      if (testCommand) {
        const beforeSmoke = await workspaceSnapshot(root);
        const result = await runTrustedTest(root, testCommand, testTimeoutMs);
        const unchanged = beforeSmoke === await workspaceSnapshot(root);
        publicSmoke = { passed: result.exitCode === 0 && !result.timedOut && !result.startFailure && unchanged, exitCode: result.exitCode, timedOut: result.timedOut, startFailure: result.startFailure, candidateTreeUnchanged: unchanged };
        publicSmokeTests.push({ round, result: publicSmoke });
        await record({ type: 'public-smoke', branchId, round, result: publicSmoke });
        if (!publicSmoke.passed) {
          activeFailureText = 'Operator public smoke failed, timed out, could not start, or modified candidate sources.';
          if (!unchanged) break;
          continue;
        }
      }
      validationGreen = true;
      behavioralTest = null;
    } else {
      behavioralTest = await behaviorEvidence(root, baseTest, testCommand, testTimeoutMs, (await git(root, ['rev-parse', 'HEAD'])).trim());
      behavioralTests.push({ round, result: behavioralTest });
      await record({ type: 'behavioral-test', branchId, round, result: behavioralTest });
      validationGreen = behavioralTest.redGreen === true;
    }
    if (!validationGreen) {
      if (!typeMode && behavioralTest?.candidateTreeUnchanged !== false && typeof runtimeOptions.traceFailedTest === 'function') {
        const snapshot = async () => JSON.stringify(await Promise.all([
          git(root, ['rev-parse', 'HEAD']), git(root, ['diff', '--cached', '--binary']),
          git(root, ['diff', '--binary']), git(root, ['status', '--porcelain', '--untracked-files=all']),
        ]));
        const before = await snapshot();
        try {
          const trace = await runtimeOptions.traceFailedTest({ root, focus: planContext.focus, env: testEnvironment(), run: ({ env }) => runTrustedTest(root, testCommand, testTimeoutMs, env) });
          await reportTrace('candidate-failure', trace);
        } catch {
          await reportTrace('candidate-failure', { status: 'no-evidence', reason: 'runner-error', trace: [] });
        }
        if (before !== await snapshot()) throw new Error('Failure trace changed the candidate Git tree; refusing any subsequent edit or review.');
      }
      if (behavioralTest.candidateTreeUnchanged === false) break;
      activeFailureText = typeMode ? 'Candidate did not satisfy all frozen type contracts or public smoke.' : sanitizedFailure(behavioralTest.candidate);
      continue;
    }
    stage = 'post-test-verification';
    if (typeof runtimeOptions.verifyMutations === 'function') {
      let report;
      try { report = await runtimeOptions.verifyMutations({ repo: root, branchId, round, goal: modelGoal, changedFiles: [...changedFiles].sort(), verification, behavioralTest, signal }); }
      catch { report = null; }
      if (!acceptedMutationReport(report)) {
        await record({ type: 'mutation-gate', branchId, round, status: 'abstained', accepted: false, summary: 'Mutation verification did not prove a complete, assertion-grounded all-killed result.' });
        return outcome({ accepted: false, rejection: 'Mutation gate abstained; no critic approval was requested.', ...testProvenance });
      }
      mutationEvidence = { status: report.status, accepted: true, mutantsKilled: report.mutations.length, summary: 'All generated mutants were killed by assertion evidence without invalid results, survivors, truncation, or candidate-tree changes.' };
      evidenceFacts.push({ status: 'verified', anchor: 'verifier:mutation-gate', text: JSON.stringify(mutationEvidence) });
      await record({ type: 'mutation-gate', branchId, round, ...mutationEvidence });
    }
    if (runtimeOptions.minimize) {
      const minimization = await minimizeGreenCandidate({ root, changedFiles, baseline, baselineRules, rules, kernel, baseTest, testCommand, testTimeoutMs, typeMode, typeContracts: runtimeOptions.typeContracts, verifyMutations: runtimeOptions.verifyMutations, branchId, round, modelGoal, signal, record, fingerprintTestTree: runtimeOptions.fingerprintTestTree });
      await record({ type: 'minimization-report', branchId, round, report: minimization });
      if (minimization.accepted > 0) {
        verification = await verifyWorkspace(root, kernel, baseline, baselineRules, rules);
        if (verification.introducedDiagnostics.length || verification.introducedRuleViolations.length) throw new Error('Final minimized candidate failed compiler or rule verification.');
        if (typeMode) {
          typeContractTest = await evaluateTypeContracts(kernel, runtimeOptions.typeContracts);
          if (!typeContractTest.valid || !typeContractTest.green) throw new Error('Final minimized candidate failed frozen type contracts.');
          if (testCommand) {
            const beforeSmoke = await workspaceSnapshot(root);
            const smoke = await runTrustedTest(root, testCommand, testTimeoutMs);
            const unchanged = beforeSmoke === await workspaceSnapshot(root);
            publicSmoke = { passed: smoke.exitCode === 0 && !smoke.timedOut && !smoke.startFailure && unchanged, exitCode: smoke.exitCode, timedOut: smoke.timedOut, startFailure: smoke.startFailure, candidateTreeUnchanged: unchanged };
            publicSmokeTests.push({ round, result: publicSmoke });
            await record({ type: 'public-smoke', branchId, round, minimized: true, result: publicSmoke });
            if (!publicSmoke.passed) throw new Error('Final minimized candidate failed public smoke or changed its workspace.');
          }
          behavioralTest = null;
        } else {
          behavioralTest = await behaviorEvidence(root, baseTest, testCommand, testTimeoutMs, (await git(root, ['rev-parse', 'HEAD'])).trim());
          if (!behavioralTest.redGreen) throw new Error('Final minimized candidate lost behavioral red-green evidence.');
          behavioralTests.push({ round, result: behavioralTest });
          await record({ type: 'behavioral-test', branchId, round, minimized: true, result: behavioralTest });
        }
        if (typeof runtimeOptions.verifyMutations === 'function') {
          let report;
          try { report = await runtimeOptions.verifyMutations({ repo: root, branchId, round, goal: modelGoal, changedFiles: [...changedFiles].sort(), verification, behavioralTest, signal }); } catch { report = null; }
          if (!acceptedMutationReport(report)) throw new Error('Final minimized candidate did not pass the complete mutation gate.');
          mutationEvidence = { status: report.status, accepted: true, mutantsKilled: report.mutations.length, summary: 'All generated mutants were killed by assertion evidence without invalid results, survivors, truncation, or candidate-tree changes after minimization.' };
          const priorMutation = evidenceFacts.findIndex((fact) => fact.anchor === 'verifier:mutation-gate');
          const fact = { status: 'verified', anchor: 'verifier:mutation-gate', text: JSON.stringify(mutationEvidence) };
          if (priorMutation < 0) evidenceFacts.push(fact); else evidenceFacts[priorMutation] = fact;
          await record({ type: 'mutation-gate', branchId, round, minimized: true, ...mutationEvidence });
        }
      }
    }

    const diff = await git(root, ['diff', '--cached', '--no-ext-diff', '--unified=3', '--binary']);
    if (!diff.trim()) break;
    if (diff !== staticDiff) controller?.abort();
    stage = 'critic';
    const pending = diff === staticDiff && provisional ? await provisional : null;
    if (pending?.error) throw pending.error;
    const { reviewFrames, roundVerdicts, concerns, criticRejected, allAccepted } = pending?.value || await review(diff, typeMode ? 'type-contract' : 'behavior', signal);
    reviewedChunks = roundVerdicts.length;
    criticVerdicts.push(...roundVerdicts);
    if (pending) await record({ type: 'critic-reconciled', branchId, round, snapshot: createHash('sha256').update(diff).digest('hex'), deterministicGatesPassed: true });
    reviewComplete = reviewedChunks === reviewFrames.length;
    if (allAccepted && reviewComplete && diff.trim()) {
      if (runtimeOptions.publishArena) await runtimeOptions.publishArena(branchId, round, root, diff);
      return outcome({ accepted: true, reviewFrames: reviewFrames.length, diffSha256: createHash('sha256').update(diff).digest('hex'), criticConcerns: boundedCriticConcerns([...criticFeedback, ...concerns]), ...testProvenance, ...(mutationEvidence ? { mutationEvidence } : {}), diff });
    }
    const canRetry = !criticRejected && reviewComplete && roundVerdicts.length === reviewFrames.length && roundVerdicts.some((item) => item.verdict === 'revise') && roundVerdicts.every((item) => item.verdict === 'revise' || item.verdict === 'accept' && item.validConcerns);
    const feedback = boundedCriticConcerns(concerns);
    if (!feedback.length) feedback.push(criticRejected ? 'Tier 2 rejected the candidate.' : canRetry ? 'Tier 2 requested revision without a specific concern; recheck the diff and edge cases.' : !reviewComplete ? 'Critic review was incomplete; no approval was granted.' : 'Critic returned an unsupported or incomplete verdict; no approval was granted.');
    for (let index = deltas.length - 1; index >= 0; index -= 1) if (deltas[index]?.file === 'critic-feedback' || deltas[index]?.file === 'verifier') deltas.splice(index, 1);
    criticFeedback = feedback;
    criticFeedbackRound = round;
    const feedbackDelta = criticFeedbackDelta(round, feedback, budgetBytes);
    deltas.push(feedbackDelta);
    const willRetry = canRetry && round < maxRounds;
    await record({ type: 'critic-feedback', stage: willRetry ? 'queued' : 'terminal', branchId, sourceRound: round, queuedForRound: willRetry ? round + 1 : null, concerns: feedback, verdicts: roundVerdicts, summary: feedbackDelta.summary });
    if (criticRejected || !willRetry) return outcome({ accepted: false, reviewFrames: reviewFrames.length, criticConcerns: feedback, rejection: criticRejected ? 'Tier 2 critic rejected a diff segment.' : reviewComplete ? 'Tier 2 did not provide an actionable revise verdict for every segment.' : 'Tier 2 review was incomplete.', diff });
    } catch (error) {
      return outcome({ accepted: false, error: sanitizeTestOutput(String(error?.message || error)), failureStage: stage, infrastructureFailure: error instanceof TransientProviderError || error instanceof ProviderCallError ? error.kind : null, reviewComplete: false, diff: '' });
    } finally {
      controller?.abort();
      if (provisional) await provisional;
    }
  }
  return outcome({ accepted: false, diff: await git(root, ['diff', '--cached', '--no-ext-diff', '--unified=3']) });
}

async function makeWorktree(repo, base, id, index, tempRoot) {
  const branchName = `cortex-vm/${id.slice(0, 12)}-${index + 1}`;
  const directory = path.join(tempRoot, `branch-${index + 1}`);
  await git(repo, ['worktree', 'add', '-b', branchName, directory, base]);
  return { branchName, directory };
}


async function cleanupWorktrees(repo, worktrees) {
  for (const worktree of [...worktrees].reverse()) {
    await git(repo, ['worktree', 'remove', '--force', worktree.directory]).catch(() => {});
    if (worktree.branchName) await git(repo, ['branch', '-D', worktree.branchName]).catch(() => {});
  }
}

function isWithinPath(parent, child) {
  const relative = path.relative(parent, child);
  const normalized = process.platform === 'win32' ? relative.toLowerCase() : relative;
  return normalized === '' || (!path.isAbsolute(relative) && normalized !== '..' && !normalized.startsWith(`..${path.sep}`));
}

async function createExternalEvidenceRoot(repoRoot) {
  const configured = path.resolve(evidenceRoot());
  if (isWithinPath(repoRoot, configured)) throw new Error('CORTEX_DATA_DIR must resolve outside the target repository.');
  let cursor = configured;
  const suffix = [];
  let existingReal;
  while (!existingReal) {
    try { existingReal = await fs.realpath(cursor); }
    catch (error) {
      if (!['ENOENT', 'ENOTDIR'].includes(error.code)) throw error;
      const parent = path.dirname(cursor);
      if (parent === cursor) throw error;
      suffix.unshift(path.basename(cursor));
      cursor = parent;
    }
  }
  const prospective = path.resolve(existingReal, ...suffix);
  if (isWithinPath(repoRoot, prospective)) throw new Error('CORTEX_DATA_DIR must resolve outside the target repository.');
  await fs.mkdir(prospective, { recursive: true });
  const actual = await fs.realpath(prospective);
  if (isWithinPath(repoRoot, actual)) throw new Error('CORTEX_DATA_DIR must resolve outside the target repository.');
  return actual;
}

export async function runAgent({ repo, goal, invariants = [], maxRounds = DEFAULT_ROUNDS, budgetBytes = DEFAULT_BUDGET_BYTES, testCommand, bootstrapRepro = false, testSetupCommand, testTimeoutMs = 30_000, trace = false, mutants = 0, swarm = false, navigationBudgetBytes = 8192, navigationCalls = 8, typeContractMode, typeContracts = [], minimize = false, history = false, compareTransform, speculativeCritic = false, signal, fetchImpl } = {}) {
  if (typeof goal !== 'string' || !goal.trim() || Buffer.byteLength(goal, 'utf8') > 4000) throw new Error('Goal must be non-empty and at most 4 KiB.');
  if (!Array.isArray(invariants) || invariants.some((item) => typeof item !== 'string' || Buffer.byteLength(item, 'utf8') > 1000) || invariants.length > 20) throw new Error('Invariants must be up to 20 strings, each at most 1 KiB.');
  if (!Number.isInteger(maxRounds) || maxRounds < 1 || maxRounds > 5) throw new Error('maxRounds must be from 1 to 5.');
  if (!Number.isInteger(budgetBytes) || budgetBytes < 1024 || budgetBytes > 64 * 1024) throw new Error('budgetBytes must be from 1024 to 65536.');
  if (!Number.isInteger(testTimeoutMs) || testTimeoutMs < 1000 || testTimeoutMs > 120_000) throw new Error('Test timeout must be from 1000 to 120000 ms.');
  if (bootstrapRepro !== true && bootstrapRepro !== false) throw new Error('bootstrapRepro must be a boolean.');
  if (typeContractMode !== undefined && !['model', 'operator'].includes(typeContractMode)) throw new Error('typeContractMode must be model or operator.');
  const typeMode = typeContractMode !== undefined;
  if (!typeMode && typeContracts.length) throw new Error('Type contracts require an explicit type-contract mode.');
  if (typeof speculativeCritic !== 'boolean') throw new Error('speculativeCritic must be boolean.');
  if (typeMode && bootstrapRepro) throw new Error('Type-contract mode cannot be combined with bootstrapRepro.');
  if (typeMode) {
    if (testCommand !== undefined) validateTestCommand(testCommand, testTimeoutMs);
    if (typeContractMode === 'operator' && (!Array.isArray(typeContracts) || !typeContracts.length)) throw new Error('Operator type-contract mode requires --type-contract entries.');
    if (typeContractMode === 'model' && typeContracts.length) throw new Error('Model type-contract mode does not accept operator contracts.');
  } else if (bootstrapRepro) {
    if (testCommand !== undefined) throw new Error('Use either a trusted test command or bootstrapRepro, not both.');
    if (!Number.isInteger(mutants) || mutants < 1 || mutants > 100) throw new Error('bootstrapRepro requires mutants from 1 to 100.');
  } else {
    validateTestCommand(testCommand, testTimeoutMs);
  }
  if (testSetupCommand !== undefined) validateTestCommand(testSetupCommand, testTimeoutMs);
  if (!Number.isInteger(mutants) || mutants < 0 || mutants > 100) throw new Error('mutants must be from 0 to 100.');
  if (typeMode && mutants > 0) throw new Error('Type-contract mode does not support --mutants; use a separate behavior-red run for mutation gating.');
  if (typeof trace !== 'boolean' || typeof swarm !== 'boolean' || typeof minimize !== 'boolean' || typeof history !== 'boolean') throw new Error('trace, swarm, minimize and history must be booleans.');
  if (typeof compareTransform !== 'undefined' && (typeof compareTransform !== 'string' || Buffer.byteLength(compareTransform, 'utf8') > 512)) throw new Error('compareTransform must be a bounded file#export string.');
  if (trace && !testCommand) throw new Error('trace requires a trusted test command.');
  if (testSetupCommand && !testCommand) throw new Error('testSetupCommand requires a trusted test command.');
  if (!Number.isInteger(navigationBudgetBytes) || navigationBudgetBytes < 1024 || navigationBudgetBytes > 64 * 1024) throw new Error('navigationBudgetBytes must be from 1024 to 65536.');
  if (!Number.isInteger(navigationCalls) || navigationCalls < 0 || navigationCalls > 32) throw new Error('navigationCalls must be from 0 to 32.');
  const root = await gitRoot(repo);
  const base = (await git(root, ['rev-parse', 'HEAD'])).trim();
  if ((await git(root, ['status', '--porcelain', '--untracked-files=all'])).trim()) throw new Error('Refusing to branch from a dirty repository; commit or stash changes first.');
  const evidenceBase = await createExternalEvidenceRoot(root);
  const evidenceDir = path.join(evidenceBase, randomUUID());
  await fs.mkdir(evidenceDir, { recursive: true, mode: 0o700 });
  const rawEvidenceFile = path.join(evidenceDir, 'evidence.jsonl');
  const evidenceHandle = await fs.open(rawEvidenceFile, 'wx', 0o600);
  let writeQueue = Promise.resolve();
  const record = (entry) => {
    writeQueue = writeQueue.then(() => evidenceHandle.write(`${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`));
    return writeQueue;
  };
  const testSetup = async (workspace, stage) => {
    if (!testSetupCommand) return { ok: true, skipped: true, candidateTreeUnchanged: true };
    const before = await git(workspace, ['status', '--porcelain', '--untracked-files=all']).catch(() => null);
    if (before === null) return { ok: false, candidateTreeUnchanged: false, reason: 'setup workspace is not a Git checkout' };
    const result = await runTrustedTest(workspace, testSetupCommand, testTimeoutMs);
    const after = await git(workspace, ['status', '--porcelain', '--untracked-files=all']).catch(() => null);
    const unchanged = before === after;
    const ok = result.exitCode === 0 && !result.timedOut && !result.startFailure && unchanged;
    const summary = { exitCode: result.exitCode, timedOut: result.timedOut, startFailure: result.startFailure, candidateTreeUnchanged: unchanged };
    await record({ type: 'test-setup', stage, result: summary });
    return { ok, result: summary, candidateTreeUnchanged: unchanged, ...(ok ? {} : { reason: !unchanged ? 'test setup modified the Git-visible workspace' : 'test setup failed or timed out' }) };
  };
  const testSnapshot = async (workspace) => JSON.stringify([
    await git(workspace, ['status', '--porcelain', '--untracked-files=all']),
    await git(workspace, ['diff', '--cached', '--binary']),
    await git(workspace, ['diff', '--binary']),
  ]);
  const fingerprintTestTree = async (workspace) => {
    const resolvedRoot = path.resolve(workspace);
    const rootInfo = await fs.lstat(resolvedRoot);
    const realRoot = await fs.realpath(resolvedRoot);
    if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory() || !sameFsPath(realRoot, resolvedRoot)) throw new Error('Test workspace root must be a real directory.');
    const hash = createHash('sha256');
    async function visit(directory, relative = '') {
      for (const name of (await fs.readdir(directory)).sort()) {
        if (name === 'node_modules') continue;
        const file = path.join(directory, name);
        const child = relative ? `${relative}/${name}` : name;
        const info = await fs.lstat(file);
        if (info.isSymbolicLink()) throw new Error('Test workspace contains a symlink outside node_modules.');
        if (info.isDirectory()) { hash.update(`dir\0${child}\0${info.mode & 0o777}\0`); await visit(file, child); continue; }
        if (!info.isFile()) throw new Error('Test workspace contains a non-regular file.');
        hash.update(`file\0${child}\0${info.mode & 0o777}\0${info.size}\0`);
        const handle = await fs.open(file, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
        try {
          if (!(await handle.stat()).isFile()) throw new Error('Test workspace file changed while hashing.');
          for await (const chunk of handle.createReadStream({ autoClose: false })) hash.update(chunk);
        } finally { await handle.close().catch(() => {}); }
      }
    }
    await visit(realRoot);
    return hash.digest('hex');
  };
  const traceRunner = async (workspace, focus, command) => traceFailedTest({
    root: workspace,
    focus,
    env: testEnvironment(),
    run: async ({ env }) => {
      const result = await runTrustedTest(workspace, command, testTimeoutMs, env);
      const failedAsExpected = bootstrapRepro
        ? reproductionMismatch(result)
        : baselineFailureProblem(result) === null;
      return { ...result, infrastructureError: result.exitCode !== 0 && !failedAsExpected };
    },
  });
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cortex-vm-'));
  const worktrees = [];
  try {
    const tracked = (await git(root, ['ls-files'])).split(/\r?\n/).filter(Boolean);
    const trackedFiles = new Set(tracked.filter((file) => editableSource(file)));
    if (!trackedFiles.size) throw new Error('No editable, tracked TypeScript source files found.');
    const testSource = bootstrapRepro ? 'model-generated-bootstrap' : typeContractMode === 'model' ? 'model-generated-type-hypothesis' : typeContractMode === 'operator' ? 'operator-type-contract' : 'operator';
    let activeTestCommand = testCommand;
    let reproduction = null;
    if (bootstrapRepro) {
      const ranked = await rankedSymbols(root, [...trackedFiles], goal, '', readRepoFile);
      const modules = [];
      const seenModules = new Set();
      for (const symbol of ranked) {
        if (modules.length >= 8) break;
        if (seenModules.has(symbol.file)) continue;
        seenModules.add(symbol.file);
        const source = await readRepoFile(root, symbol.file);
        if (Buffer.byteLength(source, 'utf8') > 4096) continue;
        modules.push({ path: symbol.file, source: sanitizeTestOutput(source) });
      }
      if (!modules.length) throw new Error('Bootstrap requires bounded source context from tracked TypeScript files.');
      const request = await requestReproductionSpec({ callProvider, goal, baselineFailure: null, modules, signal, fetchImpl });
      const frozen = await freezeReproductionSpec({ spec: request.spec, repo: root, evidenceDir, timeoutMs: testTimeoutMs });
      reproduction = { specFile: frozen.specFile, sha256: frozen.sha256, source: testSource, independentOracle: false };
      activeTestCommand = frozen.testCommand;
      await record({ type: 'bootstrap-reproduction', source: testSource, independentOracle: false, request: { goal, baselineFailure: null, modules }, model: request.model, response: sanitizeTestOutput(JSON.stringify(request.payload || {})).slice(0, 64 * 1024), specFile: frozen.specFile, sha256: frozen.sha256, schemaVersion: frozen.schemaVersion });
    }
    const baseTestWorktree = await makeBaseWorktree(root, base, path.join(tempRoot, 'base'));
    worktrees.push(baseTestWorktree);
    const setup = await testSetup(baseTestWorktree.directory, 'base');
    if (!setup.ok) {
      const result = { id: path.basename(evidenceDir), repo: root, base, accepted: false, reason: `Refusing baseline: test setup failed (${setup.reason}).`, baselineTest: null, testSetup: setup.result, testSource, ...(reproduction ? { reproduction, independentOracle: false } : {}), candidates: [], rawEvidenceFile };
      await record({ type: 'result', result });
      await fs.writeFile(path.join(evidenceDir, 'result.json'), JSON.stringify(result, null, 2), { encoding: 'utf8', flag: 'wx', mode: 0o600 });
      return result;
    }
    const baselineKernel = await openKernel(baseTestWorktree.directory);
    let frozenTypeContracts = Object.freeze([]);
    let contractProvenance = null;
    let contractGenerationError = null;
    let baselineContractTest = null;
    let modelContractRequest = null;
    if (typeMode) {
      contractProvenance = typeContractMode === 'model' ? 'model-hypothesis' : 'operator-authored';
      try {
        let proposed = typeContracts;
        if (typeContractMode === 'model') {
          modelContractRequest = await suggestTypeContracts({ root: baseTestWorktree.directory, trackedFiles, goal, signal, fetchImpl });
          proposed = modelContractRequest.contracts;
        }
        if (!proposed.length) throw new Error('No valid type contracts were supplied or proposed.');
        frozenTypeContracts = validateTypeContracts(proposed);
        for (const contract of frozenTypeContracts) {
          if (!trackedFiles.has(contract.file) || !editableSource(contract.file)) throw new Error(`Type contract is not scoped to tracked editable source: ${contract.file}`);
        }
        baselineContractTest = await evaluateTypeContracts(baselineKernel, frozenTypeContracts);
      } catch (error) {
        contractGenerationError = String(error?.message || error).slice(0, 500);
      }
      await record({ type: 'type-contracts-frozen', provenance: contractProvenance, contracts: frozenTypeContracts, model: modelContractRequest?.model || null,
        response: modelContractRequest?.payload ? sanitizeTestOutput(JSON.stringify(modelContractRequest.payload)).slice(0, 16 * 1024) : null,
        generationError: contractGenerationError, baseline: baselineContractTest ? typeContractSummary(baselineContractTest) : null });
      if (!baselineContractTest) baselineContractTest = { valid: false, red: false, green: false, results: [] };
    }
    const baseline = baselineKernel.diagnostics();
    const rules = await loadRules(baseTestWorktree.directory);
    const baselineRules = new Set((await checkRules(baseTestWorktree.directory, rules)).map(violationKey));
    const verifyMutations = mutants > 0 ? async ({ repo: branchRoot, branchId, round, signal: branchSignal }) => {
      const prepared = new Set();
      const gitDir = testSetupCommand ? (await git(branchRoot, ['rev-parse', '--absolute-git-dir'])).trim() : null;
      const setupSnapshot = async (directory) => {
        return await git(directory, ['--git-dir', gitDir, '--work-tree', directory, 'status', '--porcelain', '--untracked-files=all']);
      };
      const report = await runDiffMutations({
        repo: branchRoot,
        enabled: true,
        maxMutations: mutants,
        timeoutMs: testTimeoutMs,
        runBehavior: async ({ candidateRoot, timeoutMs }) => {
          if (branchSignal?.aborted) return { status: 'invalid', candidateTreeUnchanged: false, reason: 'run cancelled' };
          if (testSetupCommand && !prepared.has(candidateRoot)) {
            const beforeSetup = await setupSnapshot(candidateRoot);
            const setupResult = await runTrustedTest(candidateRoot, testSetupCommand, testTimeoutMs);
            if (setupResult.exitCode !== 0 || setupResult.timedOut || setupResult.startFailure || beforeSetup !== await setupSnapshot(candidateRoot)) {
              return { status: 'invalid', candidateTreeUnchanged: false, reason: 'setup failed or modified mutation candidate sources' };
            }
            prepared.add(candidateRoot);
          }
          try {
            const before = await fingerprintTestTree(candidateRoot);
            const candidateKernel = await openKernel(candidateRoot);
            const verification = await verifyWorkspace(candidateRoot, candidateKernel, baseline, baselineRules, rules);
            if (verification.introducedDiagnostics.length || verification.introducedRuleViolations.length) return { status: 'invalid', compilerError: true, candidateTreeUnchanged: false };
            const result = await runTrustedTest(candidateRoot, activeTestCommand, Math.min(testTimeoutMs, timeoutMs));
            const after = await fingerprintTestTree(candidateRoot);
            const candidateTreeUnchanged = before === after;
            if (!candidateTreeUnchanged) return { status: 'invalid', candidateTreeUnchanged: false, reason: 'trusted test modified mutation candidate' };
            if (result.exitCode === 0 && !result.timedOut && !result.startFailure) return { status: 'passed', exitCode: 0, candidateTreeUnchanged: true };
            const assertion = bootstrapRepro ? reproductionMismatch(result) : baselineFailureProblem(result) === null;
            if (assertion) return { status: 'behavioral-failure', evidence: 'assertion', exitCode: result.exitCode, candidateTreeUnchanged: true, evidenceSummary: bootstrapRepro ? 'frozen reproduction output mismatch' : 'operator test assertion failure' };
            return { status: 'invalid', candidateTreeUnchanged: true, reason: result.timedOut ? 'trusted test timed out' : result.startFailure ? 'trusted test could not start' : 'trusted test failure lacked assertion evidence' };
          } catch {
            return { status: 'invalid', candidateTreeUnchanged: false, reason: 'mutation candidate fingerprint or test failed' };
          }
        },
      });
      await record({ type: 'mutation-report', branchId, round, source: testSource, report });
      return { ...report, candidateTreeUnchanged: report.mutations.length > 0 && report.mutations.every((item) => item.candidateTreeUnchanged === true) };
    } : undefined;

    let baseTest = null;
    let publicSmoke = null;
    let smokeProblem = null;
    if (activeTestCommand) {
      const beforeBase = await testSnapshot(baseTestWorktree.directory);
      baseTest = await runTrustedTest(baseTestWorktree.directory, activeTestCommand, testTimeoutMs);
      const unchanged = beforeBase === await testSnapshot(baseTestWorktree.directory);
      if (typeMode) {
        const passed = baseTest.exitCode === 0 && !baseTest.timedOut && !baseTest.startFailure && unchanged;
        publicSmoke = { passed, exitCode: baseTest.exitCode, timedOut: baseTest.timedOut, startFailure: baseTest.startFailure, candidateTreeUnchanged: unchanged };
        if (!unchanged) smokeProblem = 'public smoke modified the baseline workspace';
        else if (!passed) smokeProblem = baseTest.timedOut ? 'public smoke timed out at base' : baseTest.startFailure ? 'public smoke could not start at base' : 'public smoke failed at base';
        await record({ type: 'baseline-public-smoke', source: 'operator', result: publicSmoke, ...(smokeProblem ? { reason: smokeProblem } : {}) });
      } else {
        smokeProblem = !unchanged ? 'trusted test modified the baseline workspace' : bootstrapRepro
          ? reproductionMismatch(baseTest) ? null
            : baseTest.exitCode === 0 ? 'model-generated reproduction matched at base' : 'model-generated reproduction runner reported infrastructure failure at base'
          : baselineFailureProblem(baseTest);
        await record({ type: 'baseline-test', source: testSource, timeoutMs: testTimeoutMs, result: baseTest, ...(smokeProblem ? { reason: smokeProblem } : {}) });
      }
    }
    const baseFailureProblem = typeMode
      ? contractGenerationError ? `type contracts could not be frozen: ${contractGenerationError}`
        : !baselineContractTest.valid ? 'baseline type-contract probes were invalid; invalid probes are not regression evidence'
          : !baselineContractTest.red ? 'no valid baseline type-contract mismatch was demonstrated'
            : smokeProblem
      : smokeProblem;
    if (baseFailureProblem) {
      const reason = typeMode ? `Refusing type-contract baseline: ${baseFailureProblem}.`
        : baseTest?.exitCode === 0 ? 'Behavioral test passed at base; a regression test must fail at base before a candidate can be accepted.'
          : `Refusing baseline result: ${baseFailureProblem}.`;
      const result = { id: path.basename(evidenceDir), repo: root, base, accepted: false, reason, baselineTest: baseTest, publicSmoke, testSource,
        ...(typeMode ? { validationMode: 'type-contract', typeContractProvenance: contractProvenance, typeContracts: frozenTypeContracts, baselineTypeContracts: baselineContractTest ? typeContractSummary(baselineContractTest) : [], contractGenerationError } : {}),
        ...(reproduction ? { reproduction, independentOracle: false } : {}), candidates: [], rawEvidenceFile };
      await record({ type: 'result', result });
      await fs.writeFile(path.join(evidenceDir, 'result.json'), JSON.stringify(result, null, 2), { encoding: 'utf8', flag: 'wx', mode: 0o600 });
      return result;
    }
    const failureLabel = bootstrapRepro ? 'Model-generated reproduction mismatch (hypothesis; not an independent oracle)' : typeMode ? `Frozen ${contractProvenance} type-contract mismatch` : 'Operator test';
    const baseFailureText = typeMode ? `${failureLabel}\n${JSON.stringify(typeContractSummary(baselineContractTest))}` : sanitizedFailure(baseTest, failureLabel);
    const symbols = await rankedSymbols(root, [...trackedFiles], goal, baseFailureText, readRepoFile);
    if (!symbols.length) throw new Error('No relevant named TypeScript symbols were ranked for the verified baseline failure.');
    const arenaTarget = compareTransform ? parseCompareTarget(compareTransform) : null;
    if (arenaTarget && !trackedFiles.has(arenaTarget.file)) throw new Error(`compareTransform target must be tracked TypeScript source: ${arenaTarget.file}`);
    const historyFacts = history && symbols[0] ? boundedHistoryFacts(await baselineKernel.diffHistory({ file: symbols[0].file, symbol: symbols[0].symbol, limit: 5 })) : [];
    if (history) await record({ type: 'historical-evidence', source: 'parent-pinned-HEAD^', untrusted: true, facts: historyFacts });
    let generatedArenaInputs = { supported: false, reason: 'arena not enabled', cases: [] };
    if (arenaTarget) {
      generatedArenaInputs = compareInputCases(await baselineKernel.generateInputs({ file: arenaTarget.file, symbol: arenaTarget.symbol, maxCases: 256 }));
      await record({ type: 'arena-inputs', target: arenaTarget, supported: generatedArenaInputs.supported, reason: generatedArenaInputs.reason || null, cases: generatedArenaInputs.cases.length });
    }
    let traceBaseline;
    if (trace) {
      const beforeTrace = await testSnapshot(baseTestWorktree.directory);
      traceBaseline = await traceRunner(baseTestWorktree.directory, symbols, activeTestCommand);
      if (beforeTrace !== await testSnapshot(baseTestWorktree.directory)) traceBaseline = { status: 'no-evidence', reason: 'trace-modified-worktree', trace: [] };
    }
    if (trace) {
      const bounded = boundedTraceResult(traceBaseline);
      await record({ type: 'trace-baseline', source: testSource, result: bounded?.summary || { status: 'no-evidence', reason: 'invalid-trace-result', trace: [] } });
    }
    const index = { kind: 'ranked-symbol-index', snippets: symbols.map(({ file, line, column, symbol, kind, container }) => ({ kind: 'ranked-symbol', file, line, column, symbol, ...(typeof container === 'string' ? { container } : {}), declarationKind: kind, text: `${typeof container === 'string' ? `${container}.` : ''}${symbol} (${kind})` })) };
    const failureFact = { status: typeMode && contractProvenance === 'model-hypothesis' ? 'hypothesis' : 'verified', anchor: bootstrapRepro ? 'bootstrap-reproduction:base-mismatch' : typeMode ? 'type-contract:base-mismatch' : 'operator-test:base-failure', text: '' };
    const branchInvariants = bootstrapRepro ? [...invariants, 'Bootstrap expected outputs are model-generated hypotheses, not an independent behavioral contract; judge fixes against the task and current source, and do not overfit an unsupported oracle.'] : invariants;
    const pins = { goal, invariants: branchInvariants, slices: [index], budgetBytes };
    // Measure the exact JSON envelope for one symbol and an empty failure first. Reserve
    // space for both; an omitted failure is not an acceptable substitute for a shorter one.
    const minimum = await frame({ ...pins, facts: [failureFact], slices: [{ ...index, truncated: true, snippets: [index.snippets[0]] }] });
    const remaining = budgetBytes - Buffer.byteLength(JSON.stringify(minimum));
    if (!minimum.facts.length || !minimum.slices.length || remaining < 32) throw new RangeError('Planner budget cannot fit the pinned state, failure excerpt and a ranked symbol.');
    // JSON escaping can increase the wire size; measure the escaped value before framing.
    let excerpt = utf8Prefix(baseFailureText, Math.min(remaining, Math.max(128, Math.floor(budgetBytes / 4))));
    while (Buffer.byteLength(JSON.stringify(excerpt)) - 2 > remaining) excerpt = utf8Prefix(excerpt, Math.floor(Buffer.byteLength(excerpt) * 0.8));
    const plannerFacts = [{ ...failureFact, text: excerpt }, ...historyFacts];
    let initialFrame = await frame({ ...pins, facts: plannerFacts });
    if (traceBaseline) {
      const traceFact = { status: 'hypothesis', anchor: 'trace:baseline', text: boundedTraceResult(traceBaseline).text };
      const traced = await frame({ ...pins, facts: [...plannerFacts, traceFact] });
      if (traced.slices[0]?.snippets?.length && traced.facts.length === 2) initialFrame = traced;
    }
    if (!initialFrame.slices.length || !initialFrame.facts.length) throw new RangeError('Planner frame omitted required evidence.');
    await record({ type: 'ranked-planner-context', modelInput: initialFrame });
    const evidenceInstruction = bootstrapRepro
      ? 'The frozen reproduction was generated from model hypotheses and mismatched at base; this is not independent behavioral proof. Use the stated goal and current source as the contract; do not blindly encode generated expected values.'
      : typeMode
        ? `${contractProvenance === 'model-hypothesis' ? 'Frozen type expectations are model-generated hypotheses, not an independent specification.' : 'Frozen type contracts were independently supplied and labeled by the operator.'} Baseline evidence is a valid type mismatch with zero invalid probes; candidate success requires every exact contract to match.${testCommand ? ' The separate operator public smoke passed at baseline and is a non-red regression smoke only.' : ' No JavaScript behavior-red test is configured.'}`
        : 'The trusted operator-supplied test failed at base; use its assertion/stack evidence and code-only changes.';
    const tier2 = await callProvider({ tier: 'tier2', signal, fetchImpl,
      messages: prompt(`Plan two meaningfully different bounded fixes. Return {"branches":[{"approach":"concise strategy","focus":[{"file":"tracked/path.ts","symbol":"name","container":"ClassName","line":1,"column":1}]}]}. Include container exactly as shown for class members. Every focus entry must exactly match one ranked-symbol in the state frame; use up to 3 entries. Do not emit commands. ${evidenceInstruction}\nState frame JSON: ${JSON.stringify(initialFrame)}`),
    });
    const plan = parseModelJson(tier2.content, 'Tier 2 planner');
    await record({ type: 'planner', model: tier2.model, request: { state: initialFrame }, response: tier2.payload });
    if (!Array.isArray(plan.branches) || plan.branches.length < 2 || plan.branches.length > MAX_BRANCHES || plan.branches.some((branch) => !branch || typeof branch.approach !== 'string' || !Array.isArray(branch.focus))) {
      throw new Error('Tier 2 plan must include 2 or 3 branches with ranked-symbol focus entries.');
    }
    const visibleSymbols = initialFrame.slices.flatMap((slice) => slice.snippets || []).filter((snippet) => snippet.kind === 'ranked-symbol');
    const matchesVisible = (item) => {
      if (!item || typeof item.file !== 'string' || typeof item.symbol !== 'string' || !Number.isInteger(item.line) || !Number.isInteger(item.column) || ('container' in item && typeof item.container !== 'string')) return false;
      const candidates = visibleSymbols.filter((shown) => shown.file === item.file && shown.symbol === item.symbol && (item.container === undefined ? shown.container === undefined : shown.container === item.container));
      return candidates.length === 1 && candidates[0].line === item.line && candidates[0].column === item.column;
    };
    for (const branch of plan.branches) {
      branch.focus = branch.focus.filter(matchesVisible).slice(0, MAX_FOCUS_FILES);
      if (!branch.focus.length) throw new Error('Each planner branch must cite an exact visible symbol identity and coordinate.');
    }
    let arenaReport;
    const snapshots = new Map();
    const arenaParent = arenaTarget && generatedArenaInputs.supported ? await readRepoFile(baseTestWorktree.directory, arenaTarget.file) : null;
    const publishArena = arenaParent === null ? null : async (branchId, round, directory, diff) => {
      try {
        const source = await readRepoFile(directory, arenaTarget.file);
        snapshots.set(branchId, { label: branchId, source, snapshot: createHash('sha256').update(diff).digest('hex'), round });
        const pair = [...snapshots.values()].sort((a, b) => a.label.localeCompare(b.label)).slice(0, 2);
        if (pair.length < 2) return;
        arenaReport = { ...compareStaticTransform({ ...arenaTarget, inputs: generatedArenaInputs.cases, sources: [{ label: 'parent', source: arenaParent }, ...pair] }), base, candidates: pair.map(({ label, round: candidateRound, snapshot }) => ({ label, round: candidateRound, snapshot })) };
      } catch (error) {
        arenaReport = { mode: 'static-ast', status: 'abstain', target: compareTransform, cases: 0, disagreements: [], abstainedCases: 0, reason: `Static arena comparison unavailable: ${String(error?.message || error).slice(0, 200)}`, base };
      }
    };
    await git(root, ['worktree', 'remove', '--force', baseTestWorktree.directory]);
    worktrees.splice(worktrees.indexOf(baseTestWorktree), 1);
    for (let i = 0; i < plan.branches.length; i += 1) worktrees.push(await makeWorktree(root, base, randomUUID(), i, tempRoot));
    const swarmRepair = swarm ? (context) => proposeTypeDrivenRepairs({ ...context, runWorker: async ({ anchor, diagnostics, declaration, signal: workerSignal }) => {
      const state = { anchor, diagnostics, declaration };
      if (Buffer.byteLength(JSON.stringify(state)) > budgetBytes) throw new Error('Type-driven worker context exceeds the configured frame budget.');
      const reply = await callProvider({ tier: 'tier1', signal: workerSignal, fetchImpl, messages: prompt(`Repair only this TypeScript declaration for the verified diagnostics. Return exactly {"type":"replace_declaration","replacement":"full declaration"}. Do not return commands, paths or additional edits.\nState frame JSON: ${JSON.stringify(state)}`) });
      return parseModelJson(reply.content, 'Type-driven worker');
    } }) : undefined;
    const results = await Promise.all(worktrees.map(async (worktree, index) => {
      const branchId = path.basename(worktree.directory);
      try {
        const prepared = await testSetup(worktree.directory, branchId);
        if (!prepared.ok) throw new Error(prepared.reason);
        return await executeBranch({
          branch: plan.branches[index], branchId, root: worktree.directory, modelGoal: goal, invariants: branchInvariants,
          trackedFiles, baseline, baselineRules, rules, maxRounds, budgetBytes, signal, record, fetchImpl, testCommand: activeTestCommand, testTimeoutMs, baseTest, baseFailureText,
          runtimeOptions: { validationMode: typeMode ? 'type-contract' : 'behavior', testSource, contractProvenance, typeContracts: frozenTypeContracts, baselineContractTest, traceBaseline, historyEvidence: historyFacts, fingerprintTestTree, publishArena, speculativeCritic, trace: trace ? record : undefined, traceFailedTest: trace ? ({ root, focus }) => traceRunner(root, focus, activeTestCommand) : undefined, bootstrapRepro: reproduction, swarmRepair, verifyMutations, minimize, navigationCalls, navigationBudgetBytes },
        });
      } catch (error) {
        return { branchId, accepted: false, error: sanitizeTestOutput(error.message), failureStage: 'branch-setup', rounds: 0, verification: null, behavioralTest: null, behavioralTests: [], changedFiles: [], reviewComplete: false, reviewedChunks: 0, diff: '' };
      }
    }));
    signal?.throwIfAborted();
    if (arenaTarget) {
      await new Promise((resolve) => setImmediate(resolve));
      arenaReport ??= { status: 'abstain', target: compareTransform, reason: generatedArenaInputs.reason || 'Two accepted, final snapshots with typed baseline inputs were not available.', disagreements: [] };
      await record({ type: 'arena-comparison', report: arenaReport });
    }
    const accepted = results.filter((candidate) => {
      const validationGreen = typeMode
        ? candidate.typeContractTest?.valid === true && candidate.typeContractTest.green === true && (candidate.publicSmoke === null || candidate.publicSmoke?.passed === true)
        : candidate.behavioralTest?.redGreen === true;
      return candidate.accepted && validationGreen && typeof candidate.diff === 'string' && candidate.diff.length > 0 && candidate.reviewComplete && candidate.reviewedChunks === candidate.reviewFrames;
    }).sort((a, b) => a.diff.length - b.diff.length);
    const chosen = accepted[0] || null;
    let patchFile = null;
    let chosenBranch = null;
    if (chosen) {
      const index = results.indexOf(chosen);
      const worktree = worktrees[index];
      const targetFiles = chosen.changedFiles;
      if (targetFiles.length && targetFiles.every((file) => editableSource(file) && safeRepoPath(root, file).relative === file)) {
        const branchFocus = plan.branches[index].focus;
        for (const file of targetFiles) if (!trackedFiles.has(file)) await validateNewSourceTarget(root, file, trackedFiles, branchFocus);
        const expectedFiles = [...targetFiles].sort();
        const changedNames = (await git(worktree.directory, ['diff', '--cached', '--name-only', '-z', base])).split('\0').filter(Boolean).sort();
        if (changedNames.length === targetFiles.length && changedNames.every((file, position) => file === expectedFiles[position])) {
          const stagedDiff = await git(worktree.directory, ['diff', '--cached', '--no-ext-diff', '--unified=3', '--binary', base]);
          if (stagedDiff && stagedDiff === chosen.diff) {
            patchFile = path.join(evidenceDir, 'candidate.patch');
            await fs.writeFile(patchFile, stagedDiff, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
            chosenBranch = worktree.branchName;
          }
        }
      }
    }
    const result = {
      id: path.basename(evidenceDir), repo: root, base, accepted: Boolean(chosen && patchFile), chosenBranch, patchFile, rawEvidenceFile,
      testSource, ...(reproduction ? { reproduction, independentOracle: false } : {}), chosenCandidate: patchFile ? chosen.branchId : null,
      ...(typeMode ? { validationMode: 'type-contract', typeContractProvenance: contractProvenance, typeContracts: frozenTypeContracts, baselineTypeContracts: baselineContractTest, baselinePublicSmoke: publicSmoke, publicSmokeRequired: Boolean(testCommand) } : {}),
      ...(arenaReport ? { arena: arenaReport } : {}),
      candidates: results.map(({ diff, ...candidate }) => ({ ...candidate, testSource, ...(reproduction ? { reproduction, independentOracle: false } : {}) })),
      note: `Candidate patch only. Acceptance requires compiler/rule checks, ${typeMode ? `a baseline mismatch and candidate match for every frozen ${contractProvenance === 'model-hypothesis' ? 'model-proposed type hypothesis (not an independent specification)' : 'operator-supplied type contract'}${testCommand ? ', plus passing operator public smoke at base and candidate' : ''}` : bootstrapRepro ? 'a frozen model-generated hypothesis mismatch at base and match at candidate (not an independent oracle)' : 'operator test red at base and green at candidate'}, ${mutants ? 'complete assertion-grounded mutation checks, ' : ''}complete byte-bounded critic review and explicit apply.`,
    };
    await record({ type: 'result', result });
    await fs.writeFile(path.join(evidenceDir, 'result.json'), JSON.stringify(result, null, 2), { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    return result;
  } finally {
    await writeQueue.catch(() => {});
    await evidenceHandle.close();
    await cleanupWorktrees(root, worktrees);
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
}

export async function applyCandidate(repo, runId) {
  if (typeof runId !== 'string' || !/^[0-9a-f-]{36}$/i.test(runId)) throw new Error('Invalid run ID.');
  const root = await gitRoot(repo);
  const configuredEvidence = evidenceRoot();
  const realConfiguredEvidence = await fs.realpath(configuredEvidence);
  if (isWithinPath(root, realConfiguredEvidence)) throw new Error('CORTEX_DATA_DIR must resolve outside the target repository.');
  const directory = path.join(realConfiguredEvidence, runId);
  const realEvidence = await fs.realpath(directory);
  if (!isWithinPath(realConfiguredEvidence, realEvidence) || realEvidence === realConfiguredEvidence) throw new Error('Candidate is outside the CORTEX evidence directory.');
  const result = JSON.parse(await fs.readFile(path.join(realEvidence, 'result.json'), 'utf8'));
  const chosen = result.candidates?.find((candidate) => candidate.branchId === result.chosenCandidate && candidate.accepted === true);
  let valid = chosen?.behavioralTest?.redGreen === true;
  if (result.validationMode === 'type-contract') {
    const contracts = validateTypeContracts(result.typeContracts);
    const agrees = (probe) => probe?.valid === true && probe.results?.length === contracts.length && probe.results.every((entry, i) => entry.id === contracts[i].id && entry.file === contracts[i].file && entry.ok === true && typeof entry.matches === 'boolean');
    const baseProbe = result.baselineTypeContracts;
    const finalProbe = chosen?.typeContractTest;
    const smokeGreen = (smoke) => smoke?.passed === true && smoke.exitCode === 0 && smoke.candidateTreeUnchanged === true && smoke.timedOut === false && smoke.startFailure === false;
    const source = { 'operator-authored': 'operator-type-contract', 'model-hypothesis': 'model-generated-type-hypothesis' }[result.typeContractProvenance];
    valid = Boolean(source && source === result.testSource && chosen?.validationMode === 'type-contract' && chosen.typeContractProvenance === result.typeContractProvenance && chosen.behavioralTest === null && agrees(baseProbe) && baseProbe.red && baseProbe.results.some((item) => !item.matches) && agrees(finalProbe) && finalProbe.green && finalProbe.results.every((item) => item.matches) && (result.publicSmokeRequired === false ? result.baselinePublicSmoke === null && chosen.publicSmoke === null : result.publicSmokeRequired === true && smokeGreen(result.baselinePublicSmoke) && smokeGreen(chosen.publicSmoke)));
  }
  if (!result.accepted || result.repo !== root || !valid || typeof result.base !== 'string') throw new Error('Candidate lacks verified acceptance evidence for this repository.');
  const head = (await git(root, ['rev-parse', 'HEAD'])).trim();
  if (head !== result.base) throw new Error('Repository HEAD differs from the candidate base commit.');
  const dirty = (await git(root, ['status', '--porcelain', '--untracked-files=all'])).trim();
  if (dirty) throw new Error('Refusing to apply into a dirty working tree.');
  const patchFile = path.join(realEvidence, 'candidate.patch');
  const patch = await fs.readFile(patchFile);
  if (!patch.length || patch.length > 2 * 1024 * 1024) throw new Error('Candidate patch is empty or exceeds 2 MiB.');
  await gitWithInput(root, ['apply', '--check', '--binary'], patch);
  await gitWithInput(root, ['apply', '--binary'], patch);
  const appliedStatus = await git(root, ['status', '--porcelain', '--untracked-files=all', '-z']);
  const files = [...new Set(appliedStatus.split('\0').filter(Boolean).map((entry) => entry.slice(3).replaceAll('\\', '/')))].sort();
  return { applied: true, files, base: head };
}

export { verifyWorkspace, loadRules, safeRepoPath };
