import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile as nodeExecFile, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { runAgent } from './runtime.mjs';

const execFile = promisify(nodeExecFile);
const projectRoot = path.dirname(fileURLToPath(import.meta.url));
const cliPath = path.join(projectRoot, 'cli.mjs');

async function makeRepo(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cortex-integration-repo-'));
  const data = await fs.mkdtemp(path.join(os.tmpdir(), 'cortex-integration-evidence-'));
  const priorData = process.env.CORTEX_DATA_DIR;
  process.env.CORTEX_DATA_DIR = data;
  t.after(async () => {
    if (priorData === undefined) delete process.env.CORTEX_DATA_DIR;
    else process.env.CORTEX_DATA_DIR = priorData;
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(data, { recursive: true, force: true });
  });

  const git = (...args) => execFileSyncGit(args, root);
  await fs.mkdir(path.join(root, 'src'), { recursive: true });
  await fs.writeFile(path.join(root, 'package.json'), JSON.stringify({ type: 'module' }));
  await fs.writeFile(path.join(root, 'tsconfig.json'), JSON.stringify({
    compilerOptions: { strict: true, target: 'ES2022', module: 'NodeNext', moduleResolution: 'NodeNext', types: [], skipLibCheck: true, noEmit: true },
    include: ['src/**/*.ts'],
  }));
  await fs.writeFile(path.join(root, 'src', 'short.ts'), 'export function shorten(input: string): string { return input.slice(0, 1); }\n');
  git('init', '-q');
  git('config', 'user.email', 'cortex-integration@example.invalid');
  git('config', 'user.name', 'CORTEX integration');
  git('add', '.');
  git('commit', '-qm', 'integration baseline');
  return { root, data };
}

function execFileSyncGit(args, cwd) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, timeout: 10_000 });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`);
  return result.stdout;
}

async function startLocalProvider(t, handler) {
  const requests = [];
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    requests.push({ authorization: request.headers.authorization, payload });
    const content = await handler(payload);
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ choices: [{ message: { content: typeof content === 'string' ? content : JSON.stringify(content) } }] }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { requests, url: `http://127.0.0.1:${server.address().port}/v1` };
}

function providerEnv(url) {
  return {
    ...process.env,
    OPENAI_API_KEY: 'integration-local-provider-key',
    OPENAI_BASE_URL: url,
    CORTEX_TIER1_MODEL: 'integration-tier1',
    CORTEX_TIER2_MODEL: 'integration-tier2',
  };
}
function installProviderEnvironment(t, url) {
  const keys = ['OPENAI_API_KEY', 'OPENAI_BASE_URL', 'CORTEX_TIER1_MODEL', 'CORTEX_TIER2_MODEL'];
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  const configured = providerEnv(url);
  for (const key of keys) process.env[key] = configured[key];
  t.after(() => {
    for (const key of keys) previous[key] === undefined ? delete process.env[key] : process.env[key] = previous[key];
  });
}

async function addShortBehaviorTest(root) {
  await fs.mkdir(path.join(root, 'test'), { recursive: true });
  await fs.writeFile(path.join(root, 'test', 'short.test.mjs'), [
    "import assert from 'node:assert/strict';",
    "import { shorten } from '../src/short.ts';",
    "assert.equal(shorten(' abc '), 'abc');",
    '',
  ].join('\n'));
  execFileSyncGit(['add', '.'], root);
  execFileSyncGit(['commit', '-qm', 'add failing trim behavior test'], root);
  return [process.execPath, '--test', 'test/short.test.mjs'];
}

async function runCli(args, env, timeout = 45_000) {
  try {
    const result = await execFile(process.execPath, [cliPath, ...args], {
      cwd: projectRoot, env, windowsHide: true, timeout, maxBuffer: 2 * 1024 * 1024, encoding: 'utf8',
    });
    return { code: 0, stdout: result.stdout, stderr: result.stderr };
  } catch (error) {
    return { code: Number.isInteger(error.code) ? error.code : -1, stdout: error.stdout || '', stderr: error.stderr || '' };
  }
}

const reproduction = {
  version: 1,
  cases: [{ module: 'src/short.ts', export: 'shorten', input: [' abc '], expected: 'abc' }],
};

async function bootstrapProvider(payload) {
  const messages = payload.messages || [];
  const instruction = messages.find((message) => message.role === 'system')?.content || '';
  const user = messages.at(-1)?.content || '';
  if (instruction.includes('Create a regression oracle as JSON only')) return reproduction;
  if (user.includes('Plan two meaningfully different bounded fixes')) {
    const marker = 'State frame JSON: ';
    const state = JSON.parse(user.slice(user.lastIndexOf(marker) + marker.length));
    const focus = state.slices.flatMap((slice) => slice.snippets || []).find((snippet) => snippet.kind === 'ranked-symbol' && snippet.symbol === 'shorten');
    assert.ok(focus, 'planner frame should expose the tracked shorten symbol');
    return { branches: ['trim-input', 'normalize-input'].map((approach) => ({ approach, focus: [focus] })) };
  }
  if (user.includes('Use only code and coordinates present in this fresh state frame')) {
    const marker = 'State frame JSON: ';
    const state = JSON.parse(user.slice(user.lastIndexOf(marker) + marker.length));
    const declaration = state.slices.flatMap((slice) => slice.snippets || []).find((snippet) => snippet.kind === 'declaration-body' && snippet.file === 'src/short.ts');
    assert.ok(declaration, 'executor frame should contain the current tracked declaration');
    return { actions: [{ type: 'patch', file: declaration.file, find: 'input.slice(0, 1)', replace: 'input.trim()' }] };
  }
  throw new Error(`Unexpected local-provider request: ${user.slice(0, 160)}`);
}

test('runAgent validates required options and refuses a passing-at-base test before provider use', { timeout: 30_000 }, async (t) => {
  const { root } = await makeRepo(t);
  const provider = await startLocalProvider(t, async () => ({ actions: [] }));
  const env = providerEnv(provider.url);
  const previous = Object.fromEntries(['OPENAI_API_KEY', 'OPENAI_BASE_URL', 'CORTEX_TIER1_MODEL', 'CORTEX_TIER2_MODEL'].map((key) => [key, process.env[key]]));
  Object.assign(process.env, {
    OPENAI_API_KEY: env.OPENAI_API_KEY,
    OPENAI_BASE_URL: env.OPENAI_BASE_URL,
    CORTEX_TIER1_MODEL: env.CORTEX_TIER1_MODEL,
    CORTEX_TIER2_MODEL: env.CORTEX_TIER2_MODEL,
  });
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) value === undefined ? delete process.env[key] : process.env[key] = value;
  });

  await assert.rejects(runAgent({ repo: root, goal: 'Make shorten trim input.', bootstrapRepro: true }), /bootstrapRepro requires mutants/);
  await assert.rejects(runAgent({ repo: root, goal: 'Make shorten trim input.', bootstrapRepro: true, mutants: 1, testCommand: [process.execPath, '--version'] }), /Use either a trusted test command or bootstrapRepro/);
  await assert.rejects(runAgent({ repo: root, goal: 'Make shorten trim input.', testCommand: [process.execPath, '--version'], trace: 'yes' }), /trace and swarm must be booleans/);
  await assert.rejects(runAgent({ repo: root, goal: 'Make shorten trim input.', testCommand: [process.execPath, '--version'], navigationCalls: 33 }), /navigationCalls/);

  const result = await runAgent({ repo: root, goal: 'A non-regression task.', testCommand: [process.execPath, '--version'], testTimeoutMs: 5_000 });
  assert.equal(result.accepted, false);
  assert.match(result.reason, /must fail at base/);
  assert.equal(result.baselineTest.exitCode, 0);
  assert.equal(provider.requests.length, 0, 'option and baseline gates must run before any provider request');
});

test('CLI help and argv validation work; bootstrap must go red-to-green and abstain without mutation proof', { timeout: 90_000 }, async (t) => {
  const { root } = await makeRepo(t);
  const provider = await startLocalProvider(t, bootstrapProvider);
  const env = providerEnv(provider.url);

  const help = await runCli(['--help'], env);
  assert.equal(help.code, 0, help.stderr);
  assert.match(help.stdout, /--bootstrap-repro/);
  assert.match(help.stdout, /--test-command/);

  const malformedArgv = await runCli(['run', root, 'Trim input', '--test-command', 'not-json'], env);
  assert.notEqual(malformedArgv.code, 0);
  assert.match(malformedArgv.stderr, /must be a JSON argv array/);
  assert.equal(provider.requests.length, 0, 'argv validation must precede model access');

  const conflictingModes = await runCli(['run', root, 'Trim input', '--test-command', '["node","--version"]', '--bootstrap-repro', '--mutants', '1'], env);
  assert.notEqual(conflictingModes.code, 0);
  assert.match(conflictingModes.stderr, /Exactly one of --test-command or --bootstrap-repro/);
  assert.equal(provider.requests.length, 0, 'conflicting CLI modes must be rejected before model access');

  const run = await runCli(['run', root, 'Trim whitespace from shorten input.', '--bootstrap-repro', '--mutants', '1', '--max-rounds', '1', '--budget-bytes', '8192', '--test-timeout-ms', '5000'], env, 75_000);
  assert.equal(run.code, 0, run.stderr);
  const result = JSON.parse(run.stdout);
  assert.equal(result.accepted, false, JSON.stringify(result.candidates));
  assert.equal(result.testSource, 'model-generated-bootstrap');
  assert.equal(result.independentOracle, false);
  assert.ok(result.reproduction?.sha256);
  assert.ok(provider.requests.length >= 4, 'the local HTTP provider should see bootstrap, planner and both executor requests');
  assert.ok(provider.requests.every((request) => request.authorization === `Bearer ${env.OPENAI_API_KEY}`));
  assert.ok(provider.requests.some((request) => request.payload.messages.some((message) => message.content.includes('Create a regression oracle'))));

  assert.equal(result.candidates.length, 2);
  assert.ok(result.candidates.every((candidate) => candidate.behavioralTest?.redGreen === true), JSON.stringify(result.candidates));
  assert.ok(result.candidates.every((candidate) => candidate.testSource === 'model-generated-bootstrap' && candidate.independentOracle === false));
  assert.ok(result.candidates.every((candidate) => candidate.accepted === false && /Mutation gate abstained/.test(candidate.rejection || '')), JSON.stringify(result.candidates));

  const evidence = (await fs.readFile(result.rawEvidenceFile, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
  assert.ok(evidence.some((event) => event.type === 'baseline-test' && event.source === 'model-generated-bootstrap' && event.result.exitCode === 1));
  const reports = evidence.filter((event) => event.type === 'mutation-report');
  assert.equal(reports.length, 2);
  assert.ok(reports.every((event) => event.report.summary.candidates === 0 && event.report.accepted === false));
  assert.ok(evidence.filter((event) => event.type === 'mutation-gate').every((event) => event.accepted === false));
  assert.match(await fs.readFile(path.join(root, 'src', 'short.ts'), 'utf8'), /input\.slice\(0, 1\)/, 'the CLI must remain patch-only');
  assert.equal(execFileSyncGit(['status', '--porcelain', '--untracked-files=all'], root), '');
});

test('trace option captures bounded baseline and candidate values without changing the checkout', { timeout: 75_000 }, async (t) => {
  const { root } = await makeRepo(t);
  const testCommand = await addShortBehaviorTest(root);
  const original = await fs.readFile(path.join(root, 'src', 'short.ts'), 'utf8');
  const parseState = (user) => JSON.parse(user.slice(user.lastIndexOf('State frame JSON: ') + 'State frame JSON: '.length));
  const provider = await startLocalProvider(t, async (payload) => {
    const user = payload.messages.at(-1).content;
    if (user.includes('Plan two meaningfully different bounded fixes')) {
      const state = parseState(user);
      const focus = state.slices.flatMap((slice) => slice.snippets || []).find((snippet) => snippet.kind === 'ranked-symbol' && snippet.symbol === 'shorten');
      return { branches: [{ approach: 'trace-then-fix', focus: [focus] }, { approach: 'no-action', focus: [focus] }] };
    }
    if (user.includes('Review every change')) return { verdict: 'accept', concerns: [] };
    if (user.includes('Use only code and coordinates present')) {
      const state = parseState(user);
      const guided = state.facts.some((fact) => fact.text === 'trace-then-fix');
      if (!guided) return { actions: [] };
      const declaration = state.slices.flatMap((slice) => slice.snippets || []).find((snippet) => snippet.kind === 'declaration-body' && snippet.file === 'src/short.ts');
      const candidateTrace = state.facts.find((fact) => fact.anchor === 'trace:candidate-failure');
      if (declaration.text.includes('slice(0, 1)')) return { actions: [{ type: 'patch', file: 'src/short.ts', find: 'return input.slice(0, 1);', replace: 'return input.trim().slice(0, 2);' }] };
      assert.ok(candidateTrace, 'candidate failure trace should reach the next fresh state frame');
      assert.equal(JSON.parse(candidateTrace.text).status, 'captured');
      return { actions: [{ type: 'patch', file: 'src/short.ts', find: 'return input.trim().slice(0, 2);', replace: 'return input.trim();' }] };
    }
    throw new Error(`Unexpected trace integration request: ${user.slice(0, 120)}`);
  });
  installProviderEnvironment(t, provider.url);

  const result = await runAgent({ repo: root, goal: 'Trim whitespace in shorten while preserving the full input.', testCommand, trace: true, maxRounds: 2 });
  assert.equal(result.accepted, true, JSON.stringify(result.candidates));
  const winner = result.candidates.find((candidate) => candidate.branchId === result.chosenCandidate);
  assert.equal(winner?.behavioralTest.redGreen, true);
  assert.equal(winner?.rounds, 2);

  const evidence = (await fs.readFile(result.rawEvidenceFile, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
  const baseline = evidence.find((entry) => entry.type === 'trace-baseline')?.result;
  const candidate = evidence.find((entry) => entry.type === 'trace' && entry.stage === 'candidate-failure' && entry.branchId === winner.branchId)?.result;
  assert.equal(baseline?.status, 'captured', JSON.stringify(baseline));
  assert.equal(candidate?.status, 'captured', JSON.stringify(candidate));
  for (const resultTrace of [baseline, candidate]) {
    assert.ok(Buffer.byteLength(JSON.stringify(resultTrace), 'utf8') <= 2048);
    assert.ok(resultTrace.trace.length > 0 && resultTrace.trace.length <= 12);
    assert.ok(resultTrace.trace.every((event) => ['enter', 'return'].includes(event.event)));
    for (const event of resultTrace.trace) {
      assert.ok(Object.keys(event).every((key) => ['event', 'callId', 'file', 'symbol', 'line', 'column', 'returnCapture', 'argsTruncated', 'args', 'value'].includes(key)));
      if (event.args) assert.ok(event.args.length <= 8 && event.args.every((arg) => typeof arg.name === 'string' && Buffer.byteLength(arg.value, 'utf8') <= 160));
      if (event.value !== undefined) assert.ok(Buffer.byteLength(event.value, 'utf8') <= 160);
    }
  }
  assert.ok(baseline.trace.some((event) => event.event === 'enter' && event.symbol === 'shorten' && event.args.some((arg) => arg.name === 'input' && JSON.parse(arg.value) === ' abc ')));
  const candidateEntry = candidate.trace.find((event) => event.event === 'enter' && event.symbol === 'shorten');
  assert.ok(candidateEntry);
  assert.ok(candidate.trace.some((event) => event.event === 'return' && event.callId === candidateEntry.callId && JSON.parse(event.value) === 'ab'), JSON.stringify(candidate));
  assert.equal(await fs.readFile(path.join(root, 'src', 'short.ts'), 'utf8'), original);
  assert.equal(execFileSyncGit(['status', '--porcelain', '--untracked-files=all'], root), '');
});

test('swarm option repairs a new compiler diagnostic and the candidate passes its behavioral test', { timeout: 60_000 }, async (t) => {
  const { root } = await makeRepo(t);
  const testCommand = await addShortBehaviorTest(root);
  const original = await fs.readFile(path.join(root, 'src', 'short.ts'), 'utf8');
  let repairRequests = 0;
  const parseState = (user) => JSON.parse(user.slice(user.lastIndexOf('State frame JSON: ') + 'State frame JSON: '.length));
  const provider = await startLocalProvider(t, async (payload) => {
    const user = payload.messages.at(-1).content;
    if (user.includes('Plan two meaningfully different bounded fixes')) {
      const state = parseState(user);
      const focus = state.slices.flatMap((slice) => slice.snippets || []).find((snippet) => snippet.kind === 'ranked-symbol' && snippet.symbol === 'shorten');
      return { branches: [{ approach: 'swarm-repair', focus: [focus] }, { approach: 'no-action', focus: [focus] }] };
    }
    if (user.includes('Repair only this TypeScript declaration')) {
      const state = parseState(user);
      assert.ok(state.diagnostics.some((diagnostic) => diagnostic.file === 'src/short.ts' && diagnostic.code === 2322), JSON.stringify(state));
      assert.match(state.declaration, /return 7;/);
      repairRequests += 1;
      return { type: 'replace_declaration', replacement: 'export function shorten(input: string): string { return input.trim(); }' };
    }
    if (user.includes('Review every change')) return { verdict: 'accept', concerns: [] };
    if (user.includes('Use only code and coordinates present')) {
      const state = parseState(user);
      const shouldIntroduceDiagnostic = state.facts.some((fact) => fact.text === 'swarm-repair');
      return { actions: shouldIntroduceDiagnostic ? [{ type: 'patch', file: 'src/short.ts', find: 'return input.slice(0, 1);', replace: 'return 7;' }] : [] };
    }
    throw new Error(`Unexpected swarm integration request: ${user.slice(0, 120)}`);
  });
  installProviderEnvironment(t, provider.url);

  const result = await runAgent({ repo: root, goal: 'Trim whitespace in shorten while preserving the full input.', testCommand, swarm: true, maxRounds: 1 });
  assert.equal(result.accepted, true, JSON.stringify(result.candidates));
  const winner = result.candidates.find((candidate) => candidate.branchId === result.chosenCandidate);
  assert.equal(winner?.behavioralTest.redGreen, true);
  assert.equal(winner?.verification.introducedDiagnostics.length, 0);
  assert.equal(repairRequests, 1);

  const evidence = (await fs.readFile(result.rawEvidenceFile, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
  const repair = evidence.find((entry) => entry.type === 'type-driven-repair' && entry.branchId === winner.branchId);
  assert.equal(repair?.edits, 1, JSON.stringify(repair));
  assert.deepEqual(repair.files, ['src/short.ts']);
  assert.equal(await fs.readFile(path.join(root, 'src', 'short.ts'), 'utf8'), original);
  assert.equal(execFileSyncGit(['status', '--porcelain', '--untracked-files=all'], root), '');
});
