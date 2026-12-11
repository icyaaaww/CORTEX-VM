import test from 'node:test';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { applyCandidate, callProvider, providerSettings, runAgent, TransientProviderError } from './runtime.mjs';
import { ompExitError, summarizeCandidate, summarizeRun } from './bench/supplemental-omp-rerun.mjs';

async function makeRepo(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cortex-runtime-'));
  const data = await fs.mkdtemp(path.join(os.tmpdir(), 'cortex-evidence-'));
  const prior = {
    OPENAI_API_KEY: process.env.OPENAI_API_KEY,
    OPENAI_BASE_URL: process.env.OPENAI_BASE_URL,
    CORTEX_DATA_DIR: process.env.CORTEX_DATA_DIR,
    CORTEX_TIER1_MODEL: process.env.CORTEX_TIER1_MODEL,
    CORTEX_TIER2_MODEL: process.env.CORTEX_TIER2_MODEL,
  };
  process.env.CORTEX_DATA_DIR = data;
  process.env.OPENAI_API_KEY = 'test-provider-secret';
  t.after(async () => {
    for (const [key, value] of Object.entries(prior)) value === undefined ? delete process.env[key] : process.env[key] = value;
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(data, { recursive: true, force: true });
  });
  const git = (...args) => execFileSync('git', args, { cwd: root, stdio: 'ignore', windowsHide: true });
  git('init', '-q');
  git('config', 'user.email', 'cortex-test@example.invalid');
  git('config', 'user.name', 'CORTEX test');
  await fs.mkdir(path.join(root, 'src'), { recursive: true });
  await fs.mkdir(path.join(root, 'test'), { recursive: true });
  await fs.writeFile(path.join(root, 'package.json'), JSON.stringify({ type: 'module' }));
  await fs.writeFile(path.join(root, 'tsconfig.json'), JSON.stringify({ compilerOptions: { strict: true, target: 'ES2022', module: 'NodeNext', moduleResolution: 'NodeNext', types: [], skipLibCheck: true, noEmit: true }, include: ['src/**/*.ts'] }));
  await fs.writeFile(path.join(root, 'src', 'parse.ts'), 'export function parseCount(input: string): number | null {\n  const value = Number.parseInt(input, 10);\n  return value > 0 ? value : null;\n}\n');
  await fs.writeFile(path.join(root, 'test', 'parse.test.mjs'), `import assert from 'node:assert/strict';\nimport { parseCount } from '../src/parse.ts';\nassert.equal(parseCount('3'), 3);\nassert.equal(parseCount('3tail'), null);\nassert.equal(process.env.OPENAI_API_KEY, undefined);\n`);
  git('add', 'package.json', 'tsconfig.json', 'src/parse.ts', 'test/parse.test.mjs');
  git('commit', '-qm', 'baseline regression');
  return { root, data };
}

function provider() {
  const requests = [];
  const tier1States = [];
  let activeExecutors = 0;
  let maxExecutors = 0;
  const simultaneous = Promise.withResolvers();
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    requests.push({ auth: req.headers.authorization, model: payload.model, messages: payload.messages });
    const user = payload.messages.at(-1).content;
    let content = JSON.stringify({ actions: [] });
    if (user.includes('Plan two meaningfully')) {
      const focus = { file: 'src/parse.ts', symbol: 'parseCount', line: 1, column: 17 };
      content = JSON.stringify({ branches: [{ approach: 'Use strict numeric parsing.', focus: [focus] }, { approach: 'Reject invalid numeric forms.', focus: [focus] }] });
    } else if (payload.model === 'tier1-test') {
      activeExecutors += 1;
      maxExecutors = Math.max(maxExecutors, activeExecutors);
      if (activeExecutors === 2) simultaneous.resolve();
      let timeout;
      await Promise.race([simultaneous.promise, new Promise((resolve) => { timeout = setTimeout(resolve, 3000); })]);
      clearTimeout(timeout);
      activeExecutors -= 1;
      const marker = 'State frame JSON: ';
      const state = JSON.parse(user.slice(user.lastIndexOf(marker) + marker.length));
      tier1States.push(state);
      const decl = state.slices.flatMap((slice) => slice.snippets || []).find((item) => item.kind === 'declaration-body').text;
      const shifted = decl.includes('Number.parseInt(input.trim(), 10)');
      const header = decl.slice(0, decl.indexOf('Number.parseInt(input, 10)') + 'Number.parseInt(input, 10)'.length);
      const padding = '解析💡'.repeat(800) + (state.facts.some((fact) => fact.text.includes('Branch branch-2 ')) ? 'REJECT_SEGMENT' : '');
      content = JSON.stringify({ actions: [{ type: 'patch', file: 'src/parse.ts',
        find: shifted ? 'Number.parseInt(input.trim(), 10)' : header,
        replace: shifted ? `Number(input) /*${padding}*/` : '// Validated parser.\n' + header.replace('Number.parseInt(input, 10)', 'Number.parseInt(input.trim(), 10)') }] });
    } else if (user.includes('Review every change')) {
      content = JSON.stringify({ verdict: user.includes('REJECT_SEGMENT') ? 'reject' : 'accept', concerns: [] });
    } else {
      content = JSON.stringify({ verdict: 'reject', concerns: ['unexpected scripted request'] });
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content } }] }));
  });
  return { server, requests, tier1States, get maxExecutors() { return maxExecutors; } };
}
async function actionEnvelopeProvider(t, tier1Response) {
  const requests = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const user = payload.messages.at(-1).content;
    requests.push({ model: payload.model, user });
    let content;
    if (user.includes('Plan two meaningfully')) {
      const marker = 'State frame JSON: ';
      const state = JSON.parse(user.slice(user.lastIndexOf(marker) + marker.length));
      const focus = state.slices.flatMap((slice) => slice.snippets || []).find((item) => item.kind === 'ranked-symbol' && item.symbol === 'parseCount');
      content = JSON.stringify({ branches: [{ approach: 'apply a strict numeric conversion', focus: [focus] }, { approach: 'apply the same bounded conversion', focus: [focus] }] });
    } else if (user.includes('Review every change')) {
      content = JSON.stringify({ verdict: 'accept', concerns: [] });
    } else if (user.includes('Use only code and coordinates present')) {
      content = JSON.stringify(tier1Response);
    } else {
      res.writeHead(500);
      res.end('Unexpected provider request.');
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content } }] }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  process.env.OPENAI_BASE_URL = `http://127.0.0.1:${server.address().port}/v1`;
  process.env.CORTEX_TIER1_MODEL = 'tier1-envelope-test';
  process.env.CORTEX_TIER2_MODEL = 'tier2-envelope-test';
  return { requests };
}


function providerEnv(t) {
  for (const [key, value] of Object.entries({OPENAI_API_KEY: 'test-key', CORTEX_MODEL_RETRIES: '1', CORTEX_MODEL_TIMEOUT_MS: '120000'})) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => previous === undefined ? delete process.env[key] : process.env[key] = previous);
  }
}

const providerResponse = content => Response.json({choices: [{message: {content}}]});

function scriptedRunFetch(action, onReview = () => ({ verdict: 'accept', concerns: [] })) {
  const requests = [];
  const fetchImpl = async (_url, options) => {
    const payload = JSON.parse(options.body);
    const user = payload.messages.at(-1).content;
    requests.push({ model: payload.model, user, signal: options.signal });
    const respond = (value) => providerResponse(JSON.stringify(value));
    if (user.includes('Plan two meaningfully')) {
      const marker = 'State frame JSON: ';
      const state = JSON.parse(user.slice(user.lastIndexOf(marker) + marker.length));
      const focus = state.slices.flatMap((slice) => slice.snippets || []).find((item) => item.kind === 'ranked-symbol' && item.symbol === 'parseCount');
      return respond({ branches: [{ approach: 'bounded parse conversion', focus: [focus] }, { approach: 'same bounded conversion', focus: [focus] }] });
    }
    if (user.includes('Review every change')) {
      const marker = 'State frame JSON: ';
      const state = JSON.parse(user.slice(user.lastIndexOf(marker) + marker.length));
      const verdict = await onReview({ provisional: user.includes('Static checks only'), state, signal: options.signal, user });
      return verdict instanceof Response ? verdict : respond(verdict);
    }
    if (user.includes('Use only code and coordinates present')) return respond({ actions: [action] });
    throw new Error(`Unexpected scripted model request: ${payload.model}`);
  };
  return { fetchImpl, requests };
}

test('provider retries the exact omp stream exit once, not auth, schema failures or model text', async t => {
  providerEnv(t);
  const attempts = [];
  const result = await callProvider({tier: 'tier1', messages: [], fetchImpl: (_url, options, meta) => {
    attempts.push({...meta, signal: options.signal});
    if (meta.attempt === 1) throw ompExitError(1, 'executor', 'Working...\r\nunknown: Unable to forward upstream stream.');
    return providerResponse('{"actions":[]}');
  }});
  assert.equal(result.content, '{"actions":[]}');
  assert.deepEqual(attempts.map(a => a.attempt), [1, 2]);
  assert.equal(attempts[0].requestId, attempts[1].requestId);
  assert.notEqual(attempts[0].signal, attempts[1].signal);
  for (const [reply, expected] of [
    [() => new Response(null, {status: 401}), /HTTP 401/],
    [() => new Response('{'), /response was not valid JSON/],
    [() => Response.json({choices: []}), /bounded JSON text/],
    [() => { throw ompExitError(1, 'executor', 'authentication failed\nUnable to forward upstream stream.'); }, /authentication failed/],
  ]) {
    let calls = 0;
    await assert.rejects(callProvider({messages: [], fetchImpl: () => { calls++; return reply(); }}), expected);
    assert.equal(calls, 1);
  }
  let calls = 0;
  await assert.rejects(callProvider({messages: [], fetchImpl: () => { calls++; throw ompExitError(1, 'critic', 'Unable to forward upstream stream.'); }}), TransientProviderError);
  assert.equal(calls, 2);
});

test('provider attempt deadline covers stalled response bodies and caller cancellation never retries', async t => {
  providerEnv(t);
  assert.equal(providerSettings({}).timeoutMs, 120000);
  assert.deepEqual(providerSettings({CORTEX_MODEL_TIMEOUT_MS: '90000', CORTEX_MODEL_RETRIES: '2'}), {timeoutMs: 90000, retries: 2});
  t.mock.timers.enable({apis: ['setTimeout']});
  for (const cancelExternally of [false, true]) {
    const parent = new AbortController();
    const started = Promise.withResolvers();
    let calls = 0, cancellation;
    const request = callProvider({tier: 'tier2', messages: [], signal: parent.signal, fetchImpl: () => {
      calls++;
      if (calls > 1) return providerResponse('second response');
      return new Response(new ReadableStream({pull() { started.resolve(); }, cancel(reason) { cancellation = reason; }}, {highWaterMark: 0}));
    }});
    await started.promise;
    t.mock.timers.tick(119999);
    assert.equal(cancellation, undefined);
    if (cancelExternally) {
      const reason = new Error('operator cancelled');
      parent.abort(reason);
      await assert.rejects(request, error => error === reason);
      assert.equal(cancellation, reason);
      assert.equal(calls, 1);
    } else {
      t.mock.timers.tick(1);
      assert.equal((await request).content, 'second response');
      assert.equal(cancellation.kind, 'timeout');
      assert.equal(calls, 2);
    }
    parent.abort();
    await assert.rejects(callProvider({messages: [], signal: parent.signal, fetchImpl: () => assert.fail('started after abort')}), {name: parent.signal.reason.name});
  }
});

test('grounding rejection spends one round without writing; later critic or executor failure retains only measured greens', async t => {
  const {root} = await makeRepo(t);
  providerEnv(t);
  const semanticAttempts = [];
  const attempts = {critic: 0, invalidExecutor: 0};
  const good = {type: 'patch', file: 'src/parse.ts', find: 'Number.parseInt(input, 10)', replace: 'Number(input)'};
  const fetchImpl = (_url, {body}, meta) => {
    const user = JSON.parse(body).messages.at(-1).content;
    const state = JSON.parse(user.split('State frame JSON: ').at(-1));
    const snippets = state.slices.flatMap(s => s.snippets || []);
    const respond = value => providerResponse(JSON.stringify(value));
    if (user.includes('Plan two meaningfully')) {
      const focus = snippets.filter(s => s.kind === 'ranked-symbol' && s.symbol === 'parseCount');
      return respond({branches: ['recovery', 'review fails', 'later edit fails'].map(approach => ({approach, focus}))});
    }
    if (user.includes('Review every change')) {
      const diff = state.slices[0].text;
      if (diff.includes('/*review*/')) { attempts.critic++; throw new TransientProviderError('critic transport interrupted'); }
      if (diff.includes('/*revise*/')) return respond({verdict: 'revise', concerns: ['Remove the redundant comment.']});
      return respond({verdict: 'accept', concerns: []});
    }
    if (state.facts.some(f => f.anchor?.startsWith('tier2:revision:'))) { attempts.invalidExecutor++; semanticAttempts.push(meta.attempt); return respond({actions: [good,good]}); }
    if (state.facts.some(f => f.text === 'review fails')) return respond({...good, replace: 'Number(input) /*review*/'});
    if (state.facts.some(f => f.text === 'later edit fails')) return respond({...good, replace: 'Number(input) /*revise*/'});
    if (!state.deltas.some(d => d.summary.includes('not grounded in the fresh declaration frame.') && d.action?.includes('replace_declaration'))) return respond({...good, find: 'unshown input'});
    assert.ok(snippets.some(s => s.kind === 'declaration-body' && s.text.includes(good.find)));
    return respond(good);
  };
  const result = await runAgent({repo: root, goal: 'Reject trailing characters in positive integers.', testCommand: [process.execPath, '--test', 'test/parse.test.mjs'], maxRounds: 2, fetchImpl});
  const [recovered, afterGreen, previousGreen] = result.candidates.map(summarizeCandidate);
  assert.equal(recovered.accepted, true, JSON.stringify(recovered));
  assert.deepEqual(recovered.behavioralTests.map(t => [t.round, t.redGreen]), [[2, true]]);
  assert.equal(afterGreen.accepted, false);
  assert.equal(afterGreen.reviewComplete, false);
  assert.equal(afterGreen.failureStage, 'critic');
  assert.equal(afterGreen.behavioralTest.redGreen, true);
  assert.equal(previousGreen.accepted, false);
  assert.equal(previousGreen.failureStage, 'executor');
  assert.equal(previousGreen.behavioralTest, null);
  assert.deepEqual(previousGreen.behavioralTests.map(t => [t.round,t.redGreen]), [[1,true]]);
  assert.deepEqual(attempts, {critic: 2, invalidExecutor: 1});
  assert.deepEqual(semanticAttempts, [1], 'schema-invalid model content is not retried by the transport layer');
  const counts = summarizeRun({cases: [{agent: {accepted: result.accepted, candidates: [recovered, afterGreen, previousGreen], acceptedCandidateCount: 1}}]});
  assert.deepEqual([counts.behavioralTestRounds, counts.reachedGreenCandidates, counts.acceptedCandidateCount, counts.infrastructureFailedCandidates], [3,3,1,1]);
});

test('local provider refreshes shifted symbols and reviews all Unicode diff segments', { timeout: 60_000 }, async (t) => {
  const { root } = await makeRepo(t);
  const scripted = provider();
  scripted.server.listen(0, '127.0.0.1');
  await once(scripted.server, 'listening');
  t.after(() => new Promise((resolve) => scripted.server.close(resolve)));
  process.env.OPENAI_BASE_URL = `http://127.0.0.1:${scripted.server.address().port}/v1`;
  process.env.CORTEX_TIER1_MODEL = 'tier1-test';
  process.env.CORTEX_TIER2_MODEL = 'tier2-test';
  const before = await fs.readFile(path.join(root, 'src', 'parse.ts'), 'utf8');
  const result = await runAgent({ repo: root, goal: 'Reject trailing characters when parsing a positive integer.', invariants: ['Do not change the public function signature.'], testCommand: [process.execPath, '--test', 'test/parse.test.mjs'], testTimeoutMs: 10_000, maxRounds: 2, budgetBytes: 4096 });

  assert.equal(result.accepted, true, JSON.stringify(result, null, 2));
  assert.equal(result.candidates.length, 2);
  assert.ok(result.candidates.every((candidate) => candidate.behavioralTest.redGreen));
  assert.equal(result.candidates.filter((candidate) => candidate.accepted && candidate.reviewComplete).length, 1);
  assert.match(result.candidates.find((candidate) => !candidate.accepted).rejection, /critic rejected/);
  const evidence = (await fs.readFile(result.rawEvidenceFile, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
  const expectedDiff = await fs.readFile(result.patchFile, 'utf8');
  for (const candidate of result.candidates) {
    const pages = evidence.filter((event) => event.type === 'critic' && event.branchId === candidate.branchId);
    assert.ok(pages.length > 1, 'a large Unicode diff needs multiple critic frames');
    assert.ok(pages.every((event) => Buffer.byteLength(JSON.stringify(event.request.state)) <= 4096));
    const reviewed = pages.map((event) => event.request.state.slices[0].text).join('');
    if (candidate.accepted) assert.equal(reviewed, expectedDiff);
    else assert.match(reviewed, /REJECT_SEGMENT/);
  }
  assert.equal(scripted.maxExecutors, 2, 'both candidate branches should execute concurrently');
  assert.ok(scripted.requests.every((request) => request.auth === 'Bearer test-provider-secret'));
  const planner = scripted.requests.find((request) => request.messages.at(-1).content.includes('Plan two meaningfully'));
  assert.match(planner.messages.at(-1).content, /ERR_ASSERTION|AssertionError/);
  const perBranch = new Map();
  for (const state of scripted.tier1States) {
    const branch = state.facts.find((fact) => fact.text.includes('isolated Git worktree')).text;
    const entries = perBranch.get(branch) || [];
    entries.push(state.slices.flatMap((slice) => slice.snippets || []).find((snippet) => snippet.kind === 'declaration-body'));
    perBranch.set(branch, entries);
  }
  assert.equal(perBranch.size, 2);
  for (const declarations of perBranch.values()) {
    assert.equal(declarations.length, 2);
    assert.equal(declarations[0].line, 1);
    assert.equal(declarations[1].line, 2, 'the second round must re-resolve the shifted declaration');
    assert.ok(declarations[1].text.includes('Number.parseInt(input.trim(), 10)'));
  }
  assert.equal(await fs.readFile(path.join(root, 'src', 'parse.ts'), 'utf8'), before, 'run remains patch-only');
  assert.doesNotMatch(await fs.readFile(result.rawEvidenceFile, 'utf8'), /test-provider-secret/);
  assert.ok(!result.rawEvidenceFile.startsWith(root));
  const applied = await applyCandidate(root, result.id);
  assert.equal(applied.applied, true);
  assert.match(await fs.readFile(path.join(root, 'src', 'parse.ts'), 'utf8'), /Number\(input\)/);
  const badRun = await runAgent({ repo: root, goal: 'should reject dirty tree', testCommand: [process.execPath, '--version'] }).catch((error) => error);
  assert.match(badRun.message, /dirty repository/);
});
test('Tier 1 accepts a bare supported action and executes it through the HTTP provider', { timeout: 60_000 }, async (t) => {
  const { root } = await makeRepo(t);
  const patch = { type: 'patch', file: 'src/parse.ts', find: 'Number.parseInt(input, 10)', replace: 'Number(input)' };
  const scripted = await actionEnvelopeProvider(t, patch);
  const result = await runAgent({ repo: root, goal: 'Reject trailing characters when parsing a positive integer.', testCommand: [process.execPath, '--test', 'test/parse.test.mjs'], testTimeoutMs: 10_000, maxRounds: 1 });

  assert.equal(result.accepted, true, JSON.stringify(result.candidates, null, 2));
  assert.equal(result.candidates.length, 2);
  assert.ok(result.candidates.every((candidate) => candidate.behavioralTest?.redGreen), JSON.stringify(result.candidates, null, 2));
  const executorRequests = scripted.requests.filter((request) => request.user.includes('Use only code and coordinates present'));
  assert.equal(executorRequests.length, 2);
  assert.ok(executorRequests.every((request) => request.user.includes('Return exactly {"actions":[<one action>]} or {"actions":[]}.')));
});

test('Tier 1 reports multiple actions separately from malformed envelopes', { timeout: 60_000 }, async (t) => {
  const { root } = await makeRepo(t);
  const patch = { type: 'patch', file: 'src/parse.ts', find: 'Number.parseInt(input, 10)', replace: 'Number(input)' };
  await actionEnvelopeProvider(t, { actions: [patch, patch] });
  const result = await runAgent({ repo: root, goal: 'Reject trailing characters when parsing a positive integer.', testCommand: [process.execPath, '--test', 'test/parse.test.mjs'], testTimeoutMs: 10_000, maxRounds: 1 });

  assert.equal(result.accepted, false);
  assert.equal(result.candidates.length, 2);
  assert.ok(result.candidates.every((candidate) => candidate.error === 'Tier 1 returned multiple actions; at most one action is allowed per fresh frame.'), JSON.stringify(result.candidates, null, 2));
  assert.ok(result.candidates.every((candidate) => candidate.behavioralTest === null), 'multiple actions must be rejected before candidate tests');
});

test('Tier 1 rejects malformed action envelopes with extra top-level keys', { timeout: 60_000 }, async (t) => {
  const { root } = await makeRepo(t);
  const patch = { type: 'patch', file: 'src/parse.ts', find: 'Number.parseInt(input, 10)', replace: 'Number(input)' };
  await actionEnvelopeProvider(t, { actions: [patch], extra: true });
  const result = await runAgent({ repo: root, goal: 'Reject trailing characters when parsing a positive integer.', testCommand: [process.execPath, '--test', 'test/parse.test.mjs'], testTimeoutMs: 10_000, maxRounds: 1 });

  assert.equal(result.accepted, false);
  assert.ok(result.candidates.every((candidate) => candidate.error === 'Tier 1 response must be {"actions":[<one action>]} or {"actions":[]}; a bare response must be exactly one supported action object.'), JSON.stringify(result.candidates, null, 2));
  assert.ok(result.candidates.every((candidate) => candidate.behavioralTest === null), 'malformed envelopes must be rejected before candidate tests');
});

test('run refuses a test command that succeeds at base without calling a model', async (t) => {
  const { root } = await makeRepo(t);
  const prior = process.env.OPENAI_BASE_URL;
  process.env.OPENAI_BASE_URL = 'http://127.0.0.1:1/v1';
  t.after(() => prior === undefined ? delete process.env.OPENAI_BASE_URL : process.env.OPENAI_BASE_URL = prior);
  const result = await runAgent({ repo: root, goal: 'A non-regression task', testCommand: [process.execPath, '--version'], testTimeoutMs: 5000 });
  assert.equal(result.accepted, false);
  assert.match(result.reason, /must fail at base/);
  assert.equal(result.baselineTest.exitCode, 0);
});

test('type-contract mode accepts a compile-time-only fix with green public smoke', { timeout: 60_000 }, async (t) => {
  const { root } = await makeRepo(t);
  const original = 'export function parseCount(input: string): number | null {';
  await actionEnvelopeProvider(t, { actions: [{ type: 'patch', file: 'src/parse.ts', find: original, replace: `export function parseCount(input: '3'): number;\nexport function parseCount(input: string): number | null;\n${original}` }] });
  const result = await runAgent({
    repo: root,
    goal: 'Make parseCount return a non-null number at compile time.',
    typeContractMode: 'operator',
    typeContracts: [{ id: 'parse-result', file: 'src/parse.ts', expression: "parseCount('3')", expected: 'number' }],
    testCommand: [process.execPath, '--input-type=module', '-e', "import assert from 'node:assert/strict'; import { parseCount } from './src/parse.ts'; assert.equal(parseCount('3'), 3)"],
    testTimeoutMs: 5_000,
    maxRounds: 1,
  });
  assert.equal(result.accepted, true, JSON.stringify(result, null, 2));
  assert.equal(result.validationMode, 'type-contract');
  assert.equal(result.testSource, 'operator-type-contract');
  assert.equal(result.baselineTypeContracts.valid, true);
  assert.equal(result.baselineTypeContracts.red, true);
  assert.ok(result.candidates.some((candidate) => candidate.accepted && candidate.typeContractTest?.valid && candidate.typeContractTest.green && candidate.typeContractTest.results.every((item) => item.matches)));
  assert.ok(result.candidates.every((candidate) => candidate.publicSmoke === null || candidate.publicSmoke?.passed === true));
  assert.ok(result.candidates.every((candidate) => candidate.behavioralTest === null));
  assert.doesNotMatch(result.note, /operator test red at base and green at candidate/);
  assert.equal((await applyCandidate(root, result.id)).applied, true);
});

test('speculative critic is cancelled on a red candidate and cannot grant approval', { timeout: 60_000 }, async (t) => {
  const { root } = await makeRepo(t);
  providerEnv(t);
  let started = 0, aborted = 0;
  const badPatch = { type: 'patch', file: 'src/parse.ts', find: 'Number.parseInt(input, 10)', replace: 'Number.parseInt(input.trim(), 10)' };
  const scripted = scriptedRunFetch(badPatch, ({ provisional, signal }) => {
    if (!provisional) return { verdict: 'accept', concerns: [] };
    started++;
    return new Promise((_, reject) => {
      const cancel = () => { aborted++; reject(signal.reason || new Error('review cancelled')); };
      if (signal.aborted) cancel(); else signal.addEventListener('abort', cancel, { once: true });
    });
  });
  const result = await runAgent({ repo: root, goal: 'Reject trailing characters in positive integers.', testCommand: [process.execPath, '--test', 'test/parse.test.mjs'], testTimeoutMs: 10_000, maxRounds: 1, speculativeCritic: true, fetchImpl: scripted.fetchImpl });
  assert.equal(result.accepted, false);
  assert.equal(started, 2);
  assert.equal(aborted, 2);
  assert.ok(result.candidates.every((candidate) => candidate.behavioralTest?.redGreen === false && candidate.accepted === false && candidate.reviewComplete === false));
});

test('minimization invalidates provisional review and critic sees the exact final diff', { timeout: 60_000 }, async (t) => {
  const { root } = await makeRepo(t);
  providerEnv(t);
  const replacement = 'export function parseCount(input: string): number | null {\n  const value = Number(input);\n  const unused = true;\n  return value > 0 ? value : null;\n}';
  const scripted = scriptedRunFetch({ type: 'replace_declaration', file: 'src/parse.ts', line: 1, column: 17, text: replacement });
  const result = await runAgent({ repo: root, goal: 'Reject trailing characters in positive integers.', testCommand: [process.execPath, '--test', 'test/parse.test.mjs'], testTimeoutMs: 10_000, maxRounds: 1, minimize: true, speculativeCritic: true, fetchImpl: scripted.fetchImpl });
  assert.equal(result.accepted, true, JSON.stringify(result.candidates, null, 2));
  const evidence = (await fs.readFile(result.rawEvidenceFile, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
  const candidate = result.candidates.find((item) => item.accepted);
  const provisionalDiff = evidence.filter((item) => item.type === 'critic-provisional' && item.branchId === candidate.branchId).map((item) => item.request.state.slices[0].text).join('');
  const finalDiff = evidence.filter((item) => item.type === 'critic' && item.branchId === candidate.branchId).map((item) => item.request.state.slices[0].text).join('');
  assert.match(provisionalDiff, /const unused = true/);
  assert.doesNotMatch(finalDiff, /const unused = true/);
  assert.ok(finalDiff.length > 0);
  assert.equal(candidate.criticVerdicts.every((verdict) => verdict.verdict === 'accept'), true);
  const minimization = evidence.find((item) => item.type === 'minimization-report' && item.branchId === candidate.branchId);
  assert.ok(minimization.report.accepted > 0, JSON.stringify(minimization));
  assert.equal(candidate.diffSha256, createHash('sha256').update(finalDiff).digest('hex'));
});

test('arena compares final accepted parent and both candidate snapshots on typed inputs', { timeout: 60_000 }, async (t) => {
  const { root } = await makeRepo(t);
  providerEnv(t);
  const sourceFile = path.join(root, 'src', 'parse.ts');
  const original = await fs.readFile(sourceFile, 'utf8');
  await fs.writeFile(sourceFile, original.replace('Number.parseInt(input, 10)', 'parseInt(input, 10)'));
  execFileSync('git', ['add', 'src/parse.ts'], { cwd: root });
  execFileSync('git', ['commit', '-qm', 'use static arena builtin'], { cwd: root });
  const replacement = "export function parseCount(input: string): number | null {\n  if (input === 'edge') return 99;\n  const value = Number(input);\n  return value > 0 ? value : null;\n}";
  const scripted = scriptedRunFetch({ type: 'replace_declaration', file: 'src/parse.ts', line: 1, column: 17, text: replacement });
  const result = await runAgent({ repo: root, goal: 'Reject trailing characters in positive integers.', testCommand: [process.execPath, '--test', 'test/parse.test.mjs'], testTimeoutMs: 10_000, maxRounds: 1, compareTransform: 'src/parse.ts#parseCount', fetchImpl: scripted.fetchImpl });
  assert.equal(result.accepted, true, JSON.stringify(result.candidates, null, 2));
  assert.equal(result.arena.status, 'compared', JSON.stringify(result.arena));
  assert.equal(result.arena.columns.length, 3);
  assert.ok(result.arena.cases > 0);
  assert.ok(result.arena.totalDisagreements > 0);
  assert.equal(result.arena.candidateDisagreements, 0);
  assert.ok(result.arena.sharedParentDeviations > 0);
  const accepted = result.candidates.filter((item) => item.accepted);
  assert.equal(accepted.length, 2);
  const arenaSnapshots = result.arena.candidates.map((item) => item.snapshot).sort();
  assert.deepEqual(arenaSnapshots, accepted.map((item) => item.diffSha256).sort());
  const evidence = (await fs.readFile(result.rawEvidenceFile, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
  const report = evidence.find((item) => item.type === 'arena-comparison').report;
  assert.deepEqual(report.candidates.map((item) => item.snapshot).sort(), arenaSnapshots);
  assert.equal(report.columns[0], 'parent');
  assert.equal(report.candidates.length, 2);
});

test('CLI exposes usage and never evaluates model-supplied commands', async () => {
  const output = execFileSync(process.execPath, [path.join(path.dirname(fileURLToPath(import.meta.url)), 'cli.mjs'), '--help'], { encoding: 'utf8' });
  assert.match(output, /--test-command/);
  assert.match(output, /candidate/);
  assert.match(output, /--bootstrap-repro/);
  assert.match(output, /--test-setup-command/);
  assert.match(output, /--trace/);
  assert.match(output, /--mutants/);
  assert.match(output, /--swarm/);
  assert.match(output, /--type-contract-mode/);
  assert.match(output, /--compare-transform/);
  assert.match(output, /--history/);
  assert.match(output, /--minimize/);
  assert.match(output, /--speculative-critic/);
  const cli = path.join(path.dirname(fileURLToPath(import.meta.url)), 'cli.mjs');
  assert.throws(() => execFileSync(process.execPath, [cli, 'run', '.', 'goal', '--test-command', '[]', '--bootstrap-repro', '--mutants', '1'], { encoding: 'utf8' }), (error) => {
    assert.match(String(error.stderr), /Exactly one of --test-command or --bootstrap-repro/);
    return true;
  });
});

test('run rejects an evidence path inside the repository before creating it', async (t) => {
  const { root } = await makeRepo(t);
  const nested = path.join(root, 'generated', 'new-evidence');
  process.env.CORTEX_DATA_DIR = nested;
  await assert.rejects(runAgent({ repo: root, goal: 'No source changes', testCommand: [process.execPath, '--version'] }), /CORTEX_DATA_DIR must resolve outside/);
  await assert.rejects(fs.access(nested), { code: 'ENOENT' });
  assert.equal(execFileSync('git', ['status', '--porcelain', '--untracked-files=all'], { cwd: root, encoding: 'utf8' }), '');
});

test('CLI rule add and list persist the compiled AST guard', async (t) => {
  const { root } = await makeRepo(t);
  const cli = path.join(path.dirname(fileURLToPath(import.meta.url)), 'cli.mjs');
  execFileSync(process.execPath, [cli, 'rule', 'add', root, '--id', 'no-console', '--example', 'console.log(value)'], { encoding: 'utf8' });
  const listed = JSON.parse(execFileSync(process.execPath, [cli, 'rule', 'list', root], { encoding: 'utf8' }));
  assert.deepEqual(listed, [{ id: 'no-console', kind: 'forbid-call', callee: 'console.log' }]);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(root, '.cortex', 'rules.json'), 'utf8')), listed);
});

test('semantic rename follows its new identity across rounds and refuses a protected reference', { timeout: 45_000 }, async (t) => {
  const { root } = await makeRepo(t);
  const put = (file, text) => fs.writeFile(path.join(root, file), text);
  await put('src/parse.ts', 'export function legacy(input: string) { return Number.parseInt(input, 10); }\nexport function blocked() { return 1; }\n');
  await put('src/use.ts', "import { legacy } from './parse.ts';\nexport const readCount = legacy;\n");
  await put('src/guard.test.ts', "import { blocked } from './parse.ts';\nexport const observed = blocked();\n");
  await put('tsconfig.json', JSON.stringify({ compilerOptions: { noEmit: true, target: 'ES2022', module: 'NodeNext', allowImportingTsExtensions: true, types: [], skipLibCheck: true }, include: ['src/**/*.ts'] }));
  await put('test/parse.test.mjs', "import assert from 'node:assert/strict';\nimport * as api from '../src/parse.ts';\nimport {readCount} from '../src/use.ts';\nassert.equal(typeof api.strictCount, 'function');\nassert.equal(Number.isNaN(readCount('3tail')), true);\n");
  execFileSync('git', ['add', '.'], { cwd: root });
  execFileSync('git', ['commit', '-qm', 'rename fixture'], { cwd: root });
  const fetchImpl = (_url, init) => {
    const user = JSON.parse(init.body).messages.at(-1).content;
    const state = JSON.parse(user.split('State frame JSON: ').at(-1));
    const entries = state.slices.flatMap((slice) => slice.snippets || []);
    let response;
    if (user.includes('Plan two meaningfully')) {
      response = { branches: ['legacy', 'blocked'].map((name) => ({ approach: name, focus: [entries.find((entry) => entry.symbol === name)] })) };
    } else if (user.includes('Review every change')) response = { verdict: 'accept', concerns: [] };
    else {
      const decl = entries.find((entry) => entry.kind === 'declaration-body');
      response = { actions: [decl.text.includes('strictCount') ? { type: 'patch', file: decl.file, find: 'Number.parseInt(input, 10)', replace: 'Number(input)' } : { type: 'rename', file: decl.file, line: decl.line, column: decl.column, newName: 'strictCount' }] };
    }
    return Response.json({ choices: [{ message: { content: JSON.stringify(response) } }] });
  };
  const result = await runAgent({ repo: root, goal: 'Rename legacy to strictCount and reject trailing input', maxRounds: 2, testCommand: [process.execPath, 'test/parse.test.mjs'], fetchImpl });
  assert.equal(result.accepted, true, JSON.stringify(result));
  const winner = result.candidates.find((candidate) => candidate.accepted);
  assert.deepEqual(winner.changedFiles, ['src/parse.ts', 'src/use.ts']);
  assert.equal(winner.rounds, 2);
  assert.match(result.candidates.find((candidate) => !candidate.accepted).error, /guard\.test\.ts/);
  const patch = await fs.readFile(result.patchFile, 'utf8');
  assert.match(patch, /\+import \{ strictCount \}/);
  assert.doesNotMatch(patch, /guard\.test\.ts/);
  assert.match(await fs.readFile(path.join(root, 'src/parse.ts'), 'utf8'), /function legacy/);
});

test('minimum planner budget ships both an assertion and a symbol from a noisy base failure', async (t) => {
  const { root } = await makeRepo(t);
  let state;
  const fetchImpl = (_url, init) => {
    state = JSON.parse(JSON.parse(init.body).messages.at(-1).content.split('State frame JSON: ').at(-1));
    return Response.json({ choices: [{ message: { content: '{"branches":[]}' } }] });
  };
  await assert.rejects(runAgent({ repo: root, goal: 'Repair parseCount', budgetBytes: 1024, testCommand: [process.execPath, '-e', "console.error('AssertionError: parseCount accepts invalid input\\n' + 'x'.repeat(7000)); process.exitCode = 1"], fetchImpl }), /must include 2 or 3 branches/);
  assert.match(state.facts.find((fact) => fact.anchor === 'operator-test:base-failure').text, /AssertionError: parseCount/);
  assert.ok(state.slices[0].snippets.some((entry) => entry.kind === 'ranked-symbol' && entry.symbol === 'parseCount'));
  assert.ok(Buffer.byteLength(JSON.stringify(state)) <= 1024);
});

test('critic revise feedback reaches Tier1 and class owners remain stable through shifted rounds', { timeout: 60_000 }, async (t) => {
  const { root } = await makeRepo(t);
  const put = (file, text) => fs.writeFile(path.join(root, file), text);
  await put('src/parse.ts', "export function parse(input: string): number { return input.length; }\nexport class ParserA { parse(input: string): number | string { return input; } }\nexport class ParserB { parse(input: string): number { return Number.parseInt(input, 10); } }\n");
  await put('test/parse.test.mjs', "import assert from 'node:assert/strict';\nimport { ParserB } from '../src/parse.ts';\nconst parser = new ParserB();\nassert.equal(parser.parse(' 3 '), 3);\nassert.ok(Number.isNaN(parser.parse('3tail')));\n");
  execFileSync('git', ['add', '.'], { cwd: root });
  execFileSync('git', ['commit', '-qm', 'class focus and critique fixture'], { cwd: root });

  const concern = 'Trim surrounding whitespace before converting the input.';
  const longConcern = 'x'.repeat(600);
  const tier1States = [];
  const criticVerdicts = [];
  const fetchImpl = (_url, init) => {
    const user = JSON.parse(init.body).messages.at(-1).content;
    const state = JSON.parse(user.slice(user.lastIndexOf('State frame JSON: ') + 'State frame JSON: '.length));
    const snippets = state.slices.flatMap((slice) => slice.snippets || []);
    let response;
    if (user.includes('Plan two meaningfully')) {
      const indexed = snippets.filter((item) => item.kind === 'ranked-symbol' && item.file === 'src/parse.ts' && item.symbol === 'parse');
      const topLevel = indexed.find((item) => item.container === undefined);
      const firstClass = indexed.find((item) => item.container === 'ParserA');
      const chosenClass = indexed.find((item) => item.container === 'ParserB');
      assert.ok(topLevel && firstClass && chosenClass, 'planner frame must show a top-level parse and both owner-qualified class methods');
      const focus = (item) => ({ file: item.file, symbol: item.symbol, ...(item.container === undefined ? {} : { container: item.container }), line: item.line, column: item.column });
      response = { branches: [
        { approach: 'Repair ParserB.parse', focus: [focus(chosenClass)] },
        { approach: 'Keep top-level parse focus unambiguous', focus: [focus(topLevel)] },
      ] };
    } else if (user.includes('Review every change')) {
      response = criticVerdicts.length === 0 ? { verdict: 'revise', concerns: [`  ${concern}  `, ...Array.from({ length: 10 }, () => ` ${longConcern} `)] } : { verdict: 'accept', concerns: [] };
      criticVerdicts.push(response.verdict);
    } else {
      tier1States.push(state);
      const approach = state.facts.find((item) => item.status === 'hypothesis')?.text;
      if (approach?.includes('top-level parse')) response = { actions: [] };
      else {
        const declaration = snippets.find((item) => item.kind === 'declaration-body');
        assert.equal(declaration.container, 'ParserB');
        if (state.deltas.some((item) => item.file === 'critic-feedback')) {
          response = { actions: [{ type: 'patch', file: 'src/parse.ts', find: 'Number(input)', replace: 'Number(input.trim())' }] };
        } else {
          const replacement = `// First attempt\n${declaration.text.replace('Number.parseInt(input, 10)', 'Number(input)')}`;
          response = { actions: [{ type: 'patch', file: declaration.file, find: declaration.text, replace: replacement }] };
        }
      }
    }
    return Response.json({ choices: [{ message: { content: JSON.stringify(response) } }] });
  };

  const result = await runAgent({ repo: root, goal: 'Make ParserB.parse reject trailing input while accepting whitespace', maxRounds: 2, testCommand: [process.execPath, 'test/parse.test.mjs'], fetchImpl });
  assert.equal(result.accepted, true, JSON.stringify(result));
  const winner = result.candidates.find((item) => item.accepted);
  assert.equal(winner.behavioralTest.redGreen, true, 'critic approval remains gated by the trusted red-to-green test');
  assert.equal(winner.rounds, 2);
  assert.deepEqual(criticVerdicts, ['revise', 'accept']);
  assert.deepEqual(winner.criticVerdicts.map(({ round, verdict }) => ({ round, verdict })), [{ round: 1, verdict: 'revise' }, { round: 2, verdict: 'accept' }]);
  const secondRound = tier1States.find((state) => state.deltas.some((item) => item.file === 'critic-feedback'));
  assert.ok(secondRound, 'second-round Tier1 call must carry reviewer feedback');
  assert.ok(secondRound.deltas.find((item) => item.file === 'critic-feedback').summary.includes(concern));
  assert.ok(secondRound.facts.find((item) => item.anchor === 'tier2:revision:1').text.includes(concern));
  const declarations = tier1States.filter((state) => state.facts.find((item) => item.status === 'hypothesis')?.text.includes('Repair ParserB.parse'))
    .map((state) => state.slices.flatMap((slice) => slice.snippets || []).find((item) => item.kind === 'declaration-body'));
  assert.equal(declarations.length, 2);
  assert.deepEqual(declarations.map(({ container, line }) => ({ container, line })), [{ container: 'ParserB', line: 3 }, { container: 'ParserB', line: 4 }]);
  assert.ok(tier1States.some((state) => state.facts.find((item) => item.status === 'hypothesis')?.text.includes('top-level parse') && state.slices.some((slice) => slice.snippets?.some((item) => item.kind === 'declaration-body' && item.container === undefined && item.text.includes('function parse')))), 'ownerless top-level parse stays separate from both class methods');
  const evidence = (await fs.readFile(result.rawEvidenceFile, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
  const delivered = evidence.find((item) => item.type === 'critic-feedback' && item.stage === 'delivered' && item.round === 2);
  assert.equal(delivered?.concerns.length, 8);
  assert.ok(delivered.concerns.every((item) => item.length <= 500 && item === item.trim()));
  assert.equal(delivered.concerns[0], concern);
  assert.ok(delivered.fact?.text.includes(concern));
  assert.deepEqual(winner.changedFiles, ['src/parse.ts']);
});

test('navigation discovers a cross-file fix without spending edit rounds, and another branch stages a new module', { timeout: 45_000 }, async (t) => {
  const { root } = await makeRepo(t);
  await fs.writeFile(path.join(root, 'src/parse.ts'), "import { legacyDecode } from './legacy.ts';\nexport function parseCount(input: string): number | null { return legacyDecode(input); }\n");
  await fs.writeFile(path.join(root, 'src/legacy.ts'), 'export function legacyDecode(input: string): number | null { return Number.parseInt(input, 10) || null; }\n');
  await fs.writeFile(path.join(root, 'tsconfig.json'), JSON.stringify({ compilerOptions: { noEmit: true, module: 'NodeNext', allowImportingTsExtensions: true, types: [], skipLibCheck: true }, include: ['src/**/*.ts'] }));
  execFileSync('git', ['add', '.'], { cwd: root });
  execFileSync('git', ['commit', '-qm', 'split parser and decoder'], { cwd: root });
  const events = [];
  const fetchImpl = (_url, init) => {
    const user = JSON.parse(init.body).messages.at(-1).content;
    const state = JSON.parse(user.split('State frame JSON: ').at(-1));
    const entries = state.slices.flatMap((slice) => slice.snippets || []);
    let response;
    if (user.includes('Plan two meaningfully')) {
      const focus = entries.find((entry) => entry.symbol === 'parseCount');
      response = { branches: ['navigate-to-decoder', 'introduce-module', 'unsafe-new-file'].map((approach) => ({ approach, focus: [focus] })) };
    } else if (user.includes('Review every change')) {
      const reviewed = state.slices[0]?.text || '';
      response = { verdict: reviewed.includes('a/src/legacy.ts') && !reviewed.includes('a/src/exact.ts') ? 'reject' : 'accept', concerns: [] };
    } else {
      const independent = state.facts.some((fact) => fact.text === 'introduce-module');
      const unsafe = state.facts.some((fact) => fact.text === 'unsafe-new-file');
      const navigation = entries.find((entry) => entry.kind === 'navigation-result');
      const previous = navigation && JSON.parse(navigation.text);
      const decl = (file) => entries.find((entry) => entry.kind === 'declaration-body' && entry.file === file);
      let action;
      if (unsafe) action = { type: 'create_file', file: 'src/../escape.ts', content: 'export const escaped = true;\n' };
      else if (independent) {
        const parse = decl('src/parse.ts');
        action = state.deltas.some((delta) => delta.file === 'src/exact.ts')
          ? { type: 'patch', file: parse.file, find: parse.text, replace: `import { decodeExact } from './exact.ts';\n${parse.text.replace('return legacyDecode(input)', 'return decodeExact(input)')}` }
          : { type: 'create_file', file: 'src/exact.ts', content: 'export function decodeExact(input: string) { return Number(input) || null; }\n' };
      } else if (!previous) action = { type: 'search_symbols', query: 'legacyDecode' };
      else if (previous.operation === 'search_symbols') {
        const hit = previous.results.find((item) => item.symbol === 'legacyDecode');
        action = { type: 'slice', query: `${hit.file}:${hit.line}:${hit.column}` };
      } else {
        const target = decl('src/legacy.ts');
        action = { type: 'replace_declaration', file: target.file, line: target.line, column: target.column, text: target.text.replace('Number.parseInt(input, 10)', 'Number(input)') };
      }
      events.push(action.type);
      response = { actions: [action] };
    }
    return Response.json({ choices: [{ message: { content: JSON.stringify(response) } }] });
  };
  const result = await runAgent({ repo: root, goal: 'Make parseCount reject trailing junk', testCommand: [process.execPath, 'test/parse.test.mjs'], fetchImpl, maxRounds: 2 });
  assert.equal(result.accepted, true, JSON.stringify(result.candidates));
  const direct = result.candidates.find((candidate) => candidate.approach === 'navigate-to-decoder');
  const modular = result.candidates.find((candidate) => candidate.approach === 'introduce-module');
  const unsafe = result.candidates.find((candidate) => /Unsafe repository path/.test(candidate.error || ''));
  assert.equal(direct.accepted, false);
  assert.equal(modular.accepted, true);
  assert.ok(unsafe, JSON.stringify(result.candidates));
  assert.equal(result.chosenCandidate, modular.branchId);
  assert.equal(direct.rounds, 1);
  assert.deepEqual(direct.changedFiles, ['src/legacy.ts']);
  assert.deepEqual(modular.changedFiles, ['src/exact.ts', 'src/parse.ts']);
  assert.deepEqual(events.sort(), ['create_file', 'create_file', 'patch', 'replace_declaration', 'search_symbols', 'slice']);
  await assert.rejects(fs.access(path.join(root, 'src/exact.ts')), { code: 'ENOENT' });
  await assert.rejects(fs.access(path.join(root, 'escape.ts')), { code: 'ENOENT' });
  assert.match(await fs.readFile(result.patchFile, 'utf8'), /new file mode 100(?:644|600)[\s\S]*src\/exact\.ts/);
  const applied = await applyCandidate(root, result.id);
  assert.deepEqual(applied.files, ['src/exact.ts', 'src/parse.ts']);
  assert.match(await fs.readFile(path.join(root, 'src/exact.ts'), 'utf8'), /decodeExact/);
});

test('only an immediately shown compiler fix can repair a candidate diagnostic', { timeout: 45_000 }, async (t) => {
  const { root } = await makeRepo(t);
  let observed = false;
  const fetchImpl = (_url, init) => {
    const user = JSON.parse(init.body).messages.at(-1).content;
    const state = JSON.parse(user.split('State frame JSON: ').at(-1));
    const entries = state.slices.flatMap((slice) => slice.snippets || []);
    let response;
    if (user.includes('Plan two meaningfully')) {
      const focus = entries.find((entry) => entry.symbol === 'parseCount');
      response = { branches: ['compiler-fix', 'invented-fix'].map((approach) => ({ approach, focus: [focus] })) };
    } else if (user.includes('Review every change')) response = { verdict: 'accept', concerns: [] };
    else {
      const options = entries.find((entry) => entry.kind === 'navigation-result');
      const decl = entries.find((entry) => entry.kind === 'declaration-body');
      let action;
      if (!decl.text.includes('.trm()')) action = { type: 'patch', file: decl.file, find: 'Number.parseInt(input, 10)', replace: 'Number(input.trm())' };
      else if (!options) action = { type: 'quick_fixes' };
      else {
        const fix = JSON.parse(options.text).fixes.find((option) => option.code === 2551 && option.description?.includes('trim'));
        assert.ok(fix, options.text);
        observed = true;
        action = { type: 'quick_fix', file: fix.file, line: fix.line, column: fix.column, code: fix.code, id: state.facts.some((fact) => fact.text === 'invented-fix') ? 'fabricated' : fix.id };
      }
      response = { actions: [action] };
    }
    return Response.json({ choices: [{ message: { content: JSON.stringify(response) } }] });
  };
  const result = await runAgent({ repo: root, goal: 'Make parseCount reject trailing junk', testCommand: [process.execPath, 'test/parse.test.mjs'], fetchImpl, maxRounds: 2 });
  assert.ok(observed, JSON.stringify(result.candidates));
  assert.ok(result.candidates.find((candidate) => candidate.approach === 'compiler-fix')?.accepted, JSON.stringify(result.candidates));
  assert.match(result.candidates.find((candidate) => !candidate.accepted).error, /not a current option/);
  assert.match(await fs.readFile(result.patchFile, 'utf8'), /Number\(input\.trim\(\)\)/);
});

test('opt-in bootstrap, swarm, setup and mutation gates integrate end to end', { timeout: 90_000 }, async (t) => {
  const { root, data } = await makeRepo(t);
  const setupMarker = path.join(data, 'setup-count');
  const setupScript = `require('node:fs').appendFileSync(${JSON.stringify(setupMarker)}, 'x')`;
  let swarmCalls = 0;
  const respond = (content) => Response.json({ choices: [{ message: { content: JSON.stringify(content) } }] });
  const parseState = (user) => JSON.parse(user.slice(user.lastIndexOf('State frame JSON: ') + 'State frame JSON: '.length));
  const fetchImpl = async (_url, init) => {
    const payload = JSON.parse(init.body);
    const user = payload.messages.at(-1).content;
    if (payload.messages[0].content.includes('Create a regression oracle')) {
      return respond({ version: 1, cases: [{ module: 'src/parse.ts', export: 'parseCount', input: ['3tail'], expected: null }] });
    }
    if (user.includes('Plan two meaningfully')) {
      const state = parseState(user);
      const focus = state.slices.flatMap((slice) => slice.snippets || []).find((item) => item.kind === 'ranked-symbol' && item.symbol === 'parseCount');
      assert.ok(focus, JSON.stringify(state));
      return respond({ branches: [{ approach: 'swarm-repair', focus: [focus] }, { approach: 'no-action', focus: [focus] }] });
    }
    if (user.includes('Repair only this TypeScript declaration')) {
      const state = parseState(user);
      assert.ok(state.diagnostics.length > 0);
      swarmCalls += 1;
      return respond({ type: 'replace_declaration', replacement: 'export function parseCount(input: string): number | null {\n  const value = Number(input);\n  return Number.isFinite(value) ? value : null;\n}' });
    }
    if (user.includes('Review every change')) return respond({ verdict: 'accept', concerns: [] });
    if (user.includes('Use only code and coordinates present')) {
      const state = parseState(user);
      const shouldEdit = state.facts.some((fact) => fact.text === 'swarm-repair');
      const actions = shouldEdit ? [{ type: 'patch', file: 'src/parse.ts', find: 'return value > 0 ? value : null;', replace: 'return input;' }] : [];
      return respond({ actions });
    }
    throw new Error(`Unexpected provider request: ${user.slice(0, 120)}`);
  };
  const result = await runAgent({
    repo: root,
    goal: 'Reject numeric strings with trailing characters while preserving valid numbers.',
    bootstrapRepro: true,
    testSetupCommand: [process.execPath, '--input-type=commonjs', '-e', setupScript],
    mutants: 1,
    swarm: true,
    maxRounds: 1,
    testTimeoutMs: 15_000,
    budgetBytes: 4096,
    fetchImpl,
  });
  assert.equal(result.accepted, true, JSON.stringify(result.candidates));
  assert.equal(result.testSource, 'model-generated-bootstrap');
  assert.equal(result.independentOracle, false);
  const winner = result.candidates.find((candidate) => candidate.branchId === result.chosenCandidate);
  assert.equal(winner.accepted, true);
  assert.equal(winner.mutationEvidence.mutantsKilled, 1);
  assert.equal(winner.behavioralTest.redGreen, true);
  assert.equal(swarmCalls, 1);
  assert.ok((await fs.readFile(setupMarker, 'utf8')).length >= 4, 'setup runs before base, each candidate and the mutation sandbox');
  const evidence = (await fs.readFile(result.rawEvidenceFile, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
  const mutation = evidence.find((entry) => entry.type === 'mutation-report');
  assert.equal(mutation.report.summary.killed, 1);
  assert.equal(mutation.report.mutations[0].candidateTreeUnchanged, true);
});

test('baseline trace values enter the bounded planner frame', { timeout: 60_000 }, async (t) => {
  const { root } = await makeRepo(t);
  const respond = (content) => Response.json({ choices: [{ message: { content: JSON.stringify(content) } }] });
  const fetchImpl = async (_url, init) => {
    const user = JSON.parse(init.body).messages.at(-1).content;
    const state = JSON.parse(user.slice(user.lastIndexOf('State frame JSON: ') + 'State frame JSON: '.length));
    const entries = state.slices.flatMap((slice) => slice.snippets || []);
    if (user.includes('Plan two meaningfully')) {
      const focus = entries.find((entry) => entry.kind === 'ranked-symbol' && entry.symbol === 'parseCount');
      return respond({ branches: [{ approach: 'trace-fix', focus: [focus] }, { approach: 'no-action', focus: [focus] }] });
    }
    if (user.includes('Review every change')) return respond({ verdict: 'accept', concerns: [] });
    const shouldEdit = state.facts.some((fact) => fact.text === 'trace-fix');
    return respond({ actions: shouldEdit ? [{ type: 'patch', file: 'src/parse.ts', find: 'Number.parseInt(input, 10)', replace: 'Number(input)' }] : [] });
  };
  const result = await runAgent({ repo: root, goal: 'Reject trailing junk while parsing positive integers.', testCommand: [process.execPath, 'test/parse.test.mjs'], trace: true, maxRounds: 1, fetchImpl });
  assert.equal(result.accepted, true, JSON.stringify(result.candidates));
  const evidence = (await fs.readFile(result.rawEvidenceFile, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
  const trace = evidence.find((entry) => entry.type === 'trace-baseline').result;
  assert.equal(trace.status, 'captured', JSON.stringify(trace));
  const planner = evidence.find((entry) => entry.type === 'ranked-planner-context').modelInput;
  const traceFact = planner.facts.find((fact) => fact.anchor === 'trace:baseline');
  assert.ok(traceFact);
  const traceEvents = JSON.parse(traceFact.text).trace;
  const entry = traceEvents.find((event) => event.event === 'enter' && event.symbol === 'parseCount' && event.args.some((arg) => arg.name === 'input' && JSON.parse(arg.value) === '3tail'));
  const returned = traceEvents.find((event) => event.event === 'return' && event.callId === entry.callId);
  assert.equal(JSON.parse(entry.args.find((arg) => arg.name === 'input').value), '3tail');
  assert.equal(JSON.parse(returned.value), 3);
});
