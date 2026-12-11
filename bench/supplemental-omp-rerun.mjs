import {spawn, spawnSync} from 'node:child_process';
import {createRequire} from 'node:module';
import {existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {runAgent, providerSettings, TransientProviderError} from '../runtime.mjs';

const benchDir = path.dirname(fileURLToPath(import.meta.url));
const manifest = JSON.parse(readFileSync(path.join(benchDir, 'manifest.json'), 'utf8'));
const oracleSource = readFileSync(path.join(benchDir, 'native-oracle.mjs'));
const compiler = createRequire(import.meta.url).resolve('typescript');
const outputPath = path.join(benchDir, `supplemental-omp-resilience-${new Date().toISOString().replaceAll(':', '-')}.json`);
const modelName = '1212212/gpt-6.2-astra';
const maxOutputBytes = 1024 * 1024;
const syntheticTransportKey = 'cortex-local-omp-transport-only';
const runtimeMajor = Number(process.versions.node.split('.')[0]);

function parseArgs(argv) {
  const options = {cacheDir: path.join(os.tmpdir(), 'cvm-bench-multi-repos'), maxRounds: 3, help: false};
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === '--help') options.help = true;
    else if (argv[index] === '--cache-dir' && argv[index + 1]) options.cacheDir = path.resolve(argv[++index]);
    else if (argv[index] === '--max-rounds' && argv[index + 1]) options.maxRounds = Number(argv[++index]);
    else throw new Error(`Unknown or incomplete option: ${argv[index]}`);
  }
  if (options.maxRounds !== 2 && options.maxRounds !== 3) throw new Error('--max-rounds must be 2 or 3.');
  return options;
}

function run(file, args, {cwd, timeout = 30_000, input, env = process.env, maxBuffer = maxOutputBytes} = {}) {
  const result = spawnSync(file, args, {cwd, encoding: 'utf8', timeout, input, env, maxBuffer, windowsHide: true});
  if (result.error) throw new Error(`${file} failed (${result.error.code || 'spawn error'}).`);
  if (result.status !== 0) throw new Error(`${file} exited ${result.status}: ${(result.stderr || '').trim().slice(0, 1000)}`);
  return result.stdout;
}

function git(args, cwd) {
  return run('git', args, {cwd, timeout: 60_000});
}

function gitDir(cacheDir, args) {
  return run('git', ['--git-dir', cacheDir, ...args], {timeout: 60_000});
}

function requireCachedCommit(cacheDir, commit, repositoryId) {
  const probe = spawnSync('git', ['--git-dir', cacheDir, 'cat-file', '-e', `${commit}^{commit}`], {encoding: 'utf8', timeout: 15_000, windowsHide: true});
  if (probe.error || probe.status !== 0) throw new Error(`${repositoryId}: pinned commit ${commit} is missing from the local cache; no network fetch was attempted.`);
}

function addWorktree(cacheDir, worktree, commit) {
  gitDir(cacheDir, ['worktree', 'add', '--detach', worktree, commit]);
}

function removeWorktree(cacheDir, worktree) {
  if (!existsSync(worktree)) return;
  spawnSync('git', ['--git-dir', cacheDir, 'worktree', 'remove', '--force', worktree], {encoding: 'utf8', timeout: 30_000, windowsHide: true});
}

function verifyCase(cacheDir, item) {
  const parents = gitDir(cacheDir, ['show', '-s', '--format=%P', item.fixCommit]).trim().split(/\s+/);
  if (parents.length !== 1 || parents[0] !== item.parentCommit) throw new Error(`${item.id}: pinned fix does not have the declared parent.`);
  const changed = gitDir(cacheDir, ['diff', '--name-only', `${item.parentCommit}..${item.fixCommit}`]).trim().split(/\r?\n/).filter(Boolean).sort();
  const expected = [item.sourcePath, item.upstreamTestPath, ...Object.keys(item.fixtures || {})].sort();
  if (JSON.stringify(changed) !== JSON.stringify(expected)) throw new Error(`${item.id}: pinned fix changed unexpected files.`);
  const testBlob = gitDir(cacheDir, ['rev-parse', `${item.fixCommit}:${item.upstreamTestPath}`]).trim();
  const sourceBlob = gitDir(cacheDir, ['rev-parse', `${item.fixCommit}:${item.sourcePath}`]).trim();
  if (testBlob !== item.upstreamTestBlobAtFix || sourceBlob !== item.sourceBlobAtFix) throw new Error(`${item.id}: pinned file blob differs from manifest.`);
  return {changedFiles: changed, upstreamTestBlob: testBlob, fixedSourceBlob: sourceBlob};
}

function oracleCommand(caseId) {
  return [process.execPath, '.cortex-bench-oracle.mjs', caseId, compiler];
}

function runOracle(cwd, caseId) {
  const started = Date.now();
  const [node, ...args] = oracleCommand(caseId);
  const env = Object.fromEntries(['PATH', 'Path', 'SYSTEMROOT', 'SystemRoot', 'TEMP', 'TMP'].filter((key) => process.env[key]).map((key) => [key, process.env[key]]));
  const result = spawnSync(node, args, {cwd, env, encoding: 'utf8', timeout: 20_000, maxBuffer: maxOutputBytes, windowsHide: true});
  const marker = /^CORTEX_ORACLE assertions=(\d+) failures=(\d+)\r?$/m.exec(result.stdout || '');
  return {
    assertions: marker ? Number(marker[1]) : null,
    assertionFailures: marker ? Number(marker[2]) : null,
    ...(marker ? {} : {infrastructureError: result.error?.code || (result.stderr || '').match(/(?:SyntaxError|Error|TypeError): [^\r\n]+/)?.[0] || 'Missing completion marker'}),
    exitCode: result.status,
    elapsedMs: Date.now() - started,
    timedOut: result.error?.code === 'ETIMEDOUT',
    passed: result.status === 0,
  };
}

function testEnvironment(overrides = {}) {
  const env = {...process.env};
  for (const key of Object.keys(env)) if (/(?:OPENAI|API[_-]?KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|(?:HTTP|HTTPS|ALL)_PROXY|NODE_TEST_CONTEXT)/i.test(key)) delete env[key];
  return {...env, npm_config_offline: 'true', CORTEX_NETWORK_DISABLED: '1', ...overrides};
}

function classifyStage(messages) {
  const user = messages.filter((message) => message.role !== 'system').map((message) => message.content).join('\n');
  if (user.includes('Plan two meaningfully different bounded fixes')) return 'planner';
  if (user.includes('Use only code and coordinates present')) return 'executor';
  if (user.includes('Review every change')) return 'critic';
  return 'other';
}

function scrubSecrets(value) {
  let result = String(value || '');
  for (const [key, secret] of Object.entries(process.env)) {
    if (secret && /(?:API[_-]?KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL)/i.test(key)) result = result.replaceAll(secret, '[redacted]');
  }
  return result;
}

export function ompExitError(code, stage, diagnostic) {
  const message = `omp exit ${code}: CLI failure at ${stage} stage${diagnostic ? `; stderr: ${diagnostic.slice(0, 3000)}` : ''}.`;
  // Match the CLI's observed diagnostic, not arbitrary model text containing this phrase.
  return code === 1 && /^(?:Working\.\.\.\r?\n)?(?:unknown: )?Unable to forward upstream stream\.$/.test(diagnostic)
    ? new TransientProviderError(message) : new Error(message);
}

function invokeOmp(messages, signal, cliRoot, metrics, attemptInfo) {
  signal?.throwIfAborted();
  const systemPrompt = messages.filter((message) => message.role === 'system').map((message) => message.content).join('\n\n');
  const userText = messages.filter((message) => message.role !== 'system').map((message) => `${message.role.toUpperCase()}\n${message.content}`).join('\n\n');
  const stage = classifyStage(messages);
  const call = {callNumber: metrics.calls.length + 1, ...attemptInfo, stage, status: 'running', startedAt: new Date().toISOString()};
  metrics.calls.push(call);
  const started = Date.now();
  const callCwd = mkdtempSync(path.join(cliRoot, 'omp-call-'));
  const args = [
    '--print', '--mode=text', `--model=${modelName}`, '--tools=', '--no-tools', '--no-lsp', '--no-extensions', '--no-skills',
    '--no-rules', '--no-context-files', '--no-session', '--no-title',
    '--cwd', callCwd, '--system-prompt', systemPrompt,
  ];
  const childEnv = {...process.env};
  if (childEnv.OPENAI_API_KEY === syntheticTransportKey) delete childEnv.OPENAI_API_KEY;
  const command = process.env.OMP_CLI || 'omp';

  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {cwd: callCwd, env: childEnv, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true});
    const stdout = [];
    const stderr = [];
    let bytes = 0;
    let overflow = false;
    let settled = false;
    const finish = (error, content) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', abort);
      call.elapsedMs = Date.now() - started;
      if (error) {
        call.status = 'cli_failure';
        call.failureKind = error instanceof TransientProviderError ? error.kind : signal?.aborted ? 'cancelled' : 'cli_error';
        call.error = scrubSecrets(error.message).slice(0, 4000);
        reject(error);
      } else {
        call.status = 'returned';
        resolve(content);
      }
    };
    const abort = () => { child.kill(); };
    signal?.addEventListener('abort', abort, {once: true});
    if (signal?.aborted) abort();
    child.once('error', (error) => finish(new Error(`omp could not start at ${stage} stage (${error.code || 'spawn error'}).`)));
    child.stdout.on('data', (chunk) => {
      bytes += chunk.length;
      if (bytes <= maxOutputBytes) stdout.push(chunk);
      else overflow = true;
      if (overflow) child.kill();
    });
    child.stderr.on('data', (chunk) => {
      bytes += chunk.length;
      if (bytes <= maxOutputBytes) stderr.push(chunk);
      else overflow = true;
      if (overflow) child.kill();
    });
    child.stdin.on('error', () => {});
    child.once('close', (code, closeSignal) => {
      if (signal?.aborted) return finish(signal.reason);
      if (overflow) return finish(new Error(`omp output exceeded 1 MiB at ${stage} stage.`));
      const output = Buffer.concat(stdout).toString('utf8');
      const diagnostic = scrubSecrets(Buffer.concat(stderr).toString('utf8').trim());
      if (code !== 0) return finish(ompExitError(code ?? closeSignal, stage, diagnostic));
      if (!output.trim()) return finish(new Error(`omp returned empty print-mode output at ${stage} stage${diagnostic ? `; stderr: ${diagnostic}` : ''}.`));
      finish(null, output.trim());
    });
    child.stdin.end(userText);
  }).finally(() => rmSync(callCwd, {recursive: true, force: true}));
}

function makeOmpFetch(cliRoot, metrics) {
  return async (_url, options, attemptInfo) => {
    const request = JSON.parse(options.body);
    const content = await invokeOmp(request.messages, options.signal, cliRoot, metrics, attemptInfo);
    return new Response(JSON.stringify({choices: [{message: {content}}]}), {status: 200, headers: {'content-type': 'application/json'}});
  };
}

function measuredTest(test) {
  return test && {redGreen: test.redGreen === true, reason: test.reason, baseExitCode: test.base?.exitCode ?? null, candidateExitCode: test.candidate?.exitCode ?? null};
}

export function summarizeCandidate(candidate) {
  const behavioralTest = measuredTest(candidate.behavioralTest);
  const behavioralTests = (candidate.behavioralTests || []).map(({round, result}) => ({round, ...measuredTest(result)}));
  return {
    branchId: candidate.branchId,
    accepted: candidate.accepted === true,
    rounds: candidate.rounds ?? null,
    changedFiles: candidate.changedFiles || [],
    behavioralTests,
    behavioralTest,
    reachedGreen: behavioralTests.some(test => test.redGreen) || behavioralTest?.redGreen === true,
    behavioralTestStatus: behavioralTest ? behavioralTest.redGreen ? 'red_green' : 'not_red_green' : behavioralTests.length ? 'tested_in_previous_round_only' : 'rejected_before_behavioral_test',
    failureStage: candidate.failureStage ?? null,
    infrastructureFailure: candidate.infrastructureFailure ?? null,
    reviewComplete: candidate.reviewComplete === true,
    rejection: candidate.rejection || null,
    error: candidate.error || null,
  };
}

async function benchmarkCase(item, cacheDirs, scratch, cliRoot, maxRounds) {
  const cacheDir = cacheDirs.get(item.repositoryId);
  const basePath = path.join(scratch, `${item.id}-base`);
  const fixPath = path.join(scratch, `${item.id}-fix`);
  const pinProof = verifyCase(cacheDir, item);
  let basePresent = false;
  let fixPresent = false;
  const metrics = {calls: []};
  const started = Date.now();
  try {
    addWorktree(cacheDir, basePath, item.parentCommit);
    basePresent = true;
    addWorktree(cacheDir, fixPath, item.fixCommit);
    fixPresent = true;

    const oracleFiles = {[item.upstreamTestPath]: item.upstreamTestBlobAtFix, ...item.fixtures};
    for (const [file, blob] of Object.entries(oracleFiles)) {
      if (!file.startsWith('test/') || git(['rev-parse', `${item.fixCommit}:${file}`], basePath).trim() !== blob) throw new Error(`Invalid upstream test input: ${file}`);
    }
    git(['checkout', item.fixCommit, '--', ...Object.keys(oracleFiles)], basePath);
    writeFileSync(path.join(basePath, '.cortex-bench-oracle.mjs'), oracleSource);
    git(['add', '--', '.cortex-bench-oracle.mjs'], basePath);
    git(['-c', 'user.name=CORTEX historical bench', '-c', 'user.email=bench@invalid', 'commit', '-m', 'Add upstream regression oracle'], basePath);

    const overlayFiles = git(['diff', '--name-only', `${item.parentCommit}..HEAD`], basePath).trim().split(/\r?\n/).filter(Boolean).sort();
    const expectedOverlay = [...Object.keys(oracleFiles), '.cortex-bench-oracle.mjs'].sort();
    const testOnlyOverlay = JSON.stringify(overlayFiles) === JSON.stringify(expectedOverlay) && Object.entries(oracleFiles).every(([file, blob]) => git(['rev-parse', `HEAD:${file}`], basePath).trim() === blob);
    const cleanBase = git(['status', '--porcelain', '--untracked-files=all'], basePath).trim() === '';
    const baseCommit = git(['rev-parse', 'HEAD'], basePath).trim();

    writeFileSync(path.join(fixPath, '.cortex-bench-oracle.mjs'), oracleSource);
    const parentOracle = runOracle(basePath, item.id);
    const fixedOracle = runOracle(fixPath, item.id);
    removeWorktree(cacheDir, fixPath);
    fixPresent = false;

    const redGreen = testOnlyOverlay && cleanBase && parentOracle.exitCode === 1 && parentOracle.assertionFailures > 0 && fixedOracle.exitCode === 0 && fixedOracle.assertionFailures === 0 && parentOracle.assertions === fixedOracle.assertions;
    const result = {
      id: item.id,
      repository: manifest.repositories[item.repositoryId],
      title: item.title,
      parentCommit: item.parentCommit,
      fixCommit: item.fixCommit,
      baselineTestCommit: baseCommit,
      pinnedFixProof: pinProof,
      baselineContainsOnlyTrackedTestChanges: testOnlyOverlay && cleanBase,
      oracle: {
        type: 'Selected assertion bodies from the pinned upstream test file, executed using Node assert instead of Vitest',
        parent: parentOracle,
        upstreamFix: fixedOracle,
        redGreen,
        fullUpstreamTestSuite: 'not run; this runner intentionally avoids package installation and lifecycle scripts',
      },
      agent: null,
    };

    if (!redGreen) {
      result.agent = {status: 'not_run_invalid_oracle', maxRounds, modelCallCount: 0, failedModelCallCount: 0, modelCalls: [], candidateCount: 0, acceptedCandidateCount: 0, candidates: []};
      result.elapsedMs = Date.now() - started;
      return result;
    }

    const previousDataDir = process.env.CORTEX_DATA_DIR;
    const originalApiKey = process.env.OPENAI_API_KEY;
    const previousTier1 = process.env.CORTEX_TIER1_MODEL;
    const previousTier2 = process.env.CORTEX_TIER2_MODEL;
    const previousBaseUrl = process.env.OPENAI_BASE_URL;
    process.env.CORTEX_DATA_DIR = path.join(scratch, 'cortex-evidence');
    process.env.OPENAI_API_KEY = originalApiKey || syntheticTransportKey;
    process.env.CORTEX_TIER1_MODEL = modelName;
    process.env.CORTEX_TIER2_MODEL = modelName;
    process.env.OPENAI_BASE_URL = previousBaseUrl || 'https://api.openai.com/v1';
    try {
      const agentStarted = Date.now();
      try {
        const agentResult = await runAgent({
          repo: basePath,
          goal: item.goal,
          invariants: ['Keep public function signatures unchanged.', 'Do not modify the tracked upstream regression test or benchmark oracle.'],
          maxRounds,
          testTimeoutMs: 20_000,
          testCommand: oracleCommand(item.id),
          fetchImpl: makeOmpFetch(cliRoot, metrics),
        });
        const candidates = agentResult.candidates.map(summarizeCandidate);
        result.agent = {
          maxRounds,
          status: metrics.calls.some((call) => call.status === 'cli_failure') ? 'completed_with_cli_failures' : 'completed',
          accepted: Boolean(agentResult.accepted),
          candidateCount: agentResult.candidates.length,
          acceptedCandidateCount: agentResult.candidates.filter((candidate) => candidate.accepted && candidate.behavioralTest?.redGreen && candidate.reviewComplete).length,
          candidateBehavioralTestCount: candidates.filter(c => c.behavioralTests.length).length,
          rejectedBeforeBehavioralTestCount: candidates.filter(c => !c.behavioralTests.length).length,
          candidates,
        };
      } catch (error) {
        result.agent = {
          maxRounds,
          status: metrics.calls.some((call) => call.status === 'cli_failure') ? 'failed_cli' : 'failed',
          accepted: false,
          error: scrubSecrets(error?.message || error).slice(0, 4000),
          candidateCount: 0,
          acceptedCandidateCount: 0,
          candidateBehavioralTestCount: 0,
          rejectedBeforeBehavioralTestCount: 0,
          candidates: [],
        };
      }
      result.agent.elapsedMs = Date.now() - agentStarted;
    } finally {
      if (previousDataDir === undefined) delete process.env.CORTEX_DATA_DIR;
      else process.env.CORTEX_DATA_DIR = previousDataDir;
      if (originalApiKey === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = originalApiKey;
      if (previousTier1 === undefined) delete process.env.CORTEX_TIER1_MODEL;
      else process.env.CORTEX_TIER1_MODEL = previousTier1;
      if (previousTier2 === undefined) delete process.env.CORTEX_TIER2_MODEL;
      else process.env.CORTEX_TIER2_MODEL = previousTier2;
      if (previousBaseUrl === undefined) delete process.env.OPENAI_BASE_URL;
      else process.env.OPENAI_BASE_URL = previousBaseUrl;
    }
    metrics.calls.sort((left, right) => left.callNumber - right.callNumber);
    const requestIds = new Set(metrics.calls.map(call => call.requestId));
    const returnedRequestIds = new Set(metrics.calls.filter(call => call.status === 'returned').map(call => call.requestId));
    result.agent.modelCallCount = metrics.calls.length;
    result.agent.providerRequestCount = new Set(metrics.calls.map(call => call.requestId)).size;
    result.agent.retryAttemptCount = metrics.calls.filter(call => call.attempt > 1).length;
    result.agent.failedModelCallCount = metrics.calls.filter((call) => call.status === 'cli_failure').length;
    result.agent.failedCliInvocationCount = result.agent.failedModelCallCount;
    result.agent.failedProviderRequestCount = [...requestIds].filter(requestId => !returnedRequestIds.has(requestId)).length;
    result.agent.modelElapsedMs = metrics.calls.reduce((total, call) => total + (call.elapsedMs || 0), 0);
    result.agent.reportedModel = modelName;
    result.agent.modelCalls = metrics.calls;
    result.elapsedMs = Date.now() - started;
    return result;
  } finally {
    if (fixPresent) removeWorktree(cacheDir, fixPath);
    if (basePresent) removeWorktree(cacheDir, basePath);
  }
}

export function summarizeRun(outcomes) {
  const cases = outcomes.cases;
  const candidates = cases.flatMap((item) => item.agent?.candidates || []);
  const calls = cases.flatMap((item) => item.agent?.modelCalls || []);
  const acceptedCaseCount = cases.filter(item => item.agent?.accepted === true).length;
  const requestResults = new Map();
  for (const call of calls) {
    const requestId = call.requestId || `missing-request-id:${call.callNumber}`;
    const current = requestResults.get(requestId) || {returned: false};
    current.returned ||= call.status === 'returned';
    requestResults.set(requestId, current);
  }
  return {
    caseCount: cases.length,
    oracleValidatedCaseCount: cases.filter((item) => item.oracle?.redGreen === true).length,
    acceptedCaseCount,
    acceptedCandidateCount: cases.reduce((total, item) => total + (item.agent?.acceptedCandidateCount || 0), 0),
    candidateCount: cases.reduce((total, item) => total + (item.agent?.candidateCount || 0), 0),
    candidateBehavioralTestCount: cases.reduce((total, item) => total + (item.agent?.candidateBehavioralTestCount || 0), 0),
    rejectedBeforeBehavioralTestCount: cases.reduce((total, item) => total + (item.agent?.rejectedBeforeBehavioralTestCount || 0), 0),
    logicalProviderRequestCount: requestResults.size,
    returnedProviderRequestCount: [...requestResults.values()].filter(result => result.returned).length,
    failedProviderRequestCount: [...requestResults.values()].filter(result => !result.returned).length,
    inferenceAttemptCount: calls.length,
    failedCliInvocationCount: calls.filter(call => call.status === 'cli_failure').length,
    behavioralTestRounds: candidates.reduce((n, c) => n + c.behavioralTests.length, 0),
    reachedGreenCandidates: candidates.filter(c => c.reachedGreen).length,
    reachedGreenCases: cases.filter(c => c.agent?.candidates?.some(b => b.reachedGreen)).length,
    infrastructureFailedCandidates: candidates.filter(c => c.infrastructureFailure).length,
    transientFailedAttempts: calls.filter(c => ['transport', 'timeout'].includes(c.failureKind)).length,
    retryAttempts: calls.filter(c => c.attempt > 1).length,
    modelCallCount: calls.length,
    failedModelCallCount: calls.filter((call) => call.status === 'cli_failure').length,
  };
}


async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    process.stdout.write('Usage: node bench/supplemental-omp-rerun.mjs [--cache-dir PATH] [--max-rounds 2|3] [--help]\n');
    process.stdout.write('Runs the five pinned historical oracles and uses one fresh, tool-disabled local omp print-mode process per model call.\n');
    return;
  }
  if (runtimeMajor < 24) throw new Error('Node.js 24 or newer is required.');
  const snapshot = JSON.parse(readFileSync(path.join(benchDir, 'supplemental-omp.json'), 'utf8'));
  const cases = snapshot.cases.map(({id, parentCommit, fixCommit}) => {
    const item = manifest.cases.find(entry => entry.id === id);
    if (!item || item.parentCommit !== parentCommit || item.fixCommit !== fixCommit) throw new Error(`${id}: historical corpus pin differs from the manifest.`);
    return item;
  });
  const cacheDirs = new Map();
  for (const repositoryId of new Set(cases.map((item) => item.repositoryId))) {
    const cacheDir = path.join(options.cacheDir, `${repositoryId}.git`);
    if (!existsSync(cacheDir)) throw new Error(`${repositoryId}: local bare cache is missing at ${cacheDir}; no clone or network access was attempted.`);
    for (const item of cases.filter((entry) => entry.repositoryId === repositoryId)) {
      requireCachedCommit(cacheDir, item.parentCommit, repositoryId);
      requireCachedCommit(cacheDir, item.fixCommit, repositoryId);
    }
    cacheDirs.set(repositoryId, cacheDir);
  }

  const scratch = mkdtempSync(path.join(os.tmpdir(), 'cortex-omp-rerun-'));
  const cliRoot = path.join(scratch, 'isolated-omp-cwds');
  mkdirSync(cliRoot, {recursive: true});
  const outcomes = {
    schemaVersion: 2,
    startedAt: new Date().toISOString(),
    command: 'node bench/supplemental-omp-rerun.mjs',
    artifactType: 'supplemental live-model resilience protocol (new run, not a reconstruction)',
    maxRounds: options.maxRounds,
    configuration: {
      maxRounds: options.maxRounds,
      model: modelName,
      transport: 'local omp CLI print-mode, a fresh process for each model inference call',
      cliCommand: process.env.OMP_CLI || 'omp',
      cliArguments: ['--print', '--mode=text', `--model=${modelName}`, '--tools=', '--no-tools', '--no-lsp', '--no-extensions', '--no-skills', '--no-rules', '--no-context-files', '--no-session', '--no-title'],
      isolation: 'Each invocation uses a new empty temporary cwd outside the repository; session persistence, context files, rules, skills, extensions, LSP and tools are disabled. No repository, test-oracle implementation, upstream fix, session or diff is passed to omp.',
      retryPolicy: {...providerSettings(), perAttempt: true, retryable: ['typed transport interruption', 'attempt timeout']},
      cacheDirectory: options.cacheDir,
    },
    repositories: Object.fromEntries([...new Set(cases.map((item) => item.repositoryId))].map((id) => [id, manifest.repositories[id]])),
    scope: snapshot.scope,
    runtime: {node: process.version, git: spawnSync('git', ['--version'], {encoding: 'utf8'}).stdout.trim()},
    cases: [],
    status: 'running',
  };
  const save = () => writeFileSync(outputPath, `${JSON.stringify(outcomes, null, 2)}\n`);
  const previousDataDir = process.env.CORTEX_DATA_DIR;
  const originalApiKey = process.env.OPENAI_API_KEY;
  const previousTier1 = process.env.CORTEX_TIER1_MODEL;
  const previousTier2 = process.env.CORTEX_TIER2_MODEL;
  const previousBaseUrl = process.env.OPENAI_BASE_URL;
  process.env.CORTEX_DATA_DIR = path.join(scratch, 'cortex-evidence');
  process.env.CORTEX_TIER1_MODEL = modelName;
  process.env.CORTEX_TIER2_MODEL = modelName;
  if (!process.env.OPENAI_API_KEY) process.env.OPENAI_API_KEY = syntheticTransportKey;
  if (!process.env.OPENAI_BASE_URL) process.env.OPENAI_BASE_URL = 'https://api.openai.com/v1';
  try {
    save();
    for (const item of cases) {
      try {
        const result = await benchmarkCase(item, cacheDirs, scratch, cliRoot, options.maxRounds);
        outcomes.cases.push(result);
      } catch (error) {
        outcomes.cases.push({
          id: item.id,
          title: item.title,
          parentCommit: item.parentCommit,
          fixCommit: item.fixCommit,
          status: 'case_runner_failed',
          error: scrubSecrets(error?.message || error).slice(0, 4000),
          agent: {status: 'not_run', maxRounds: options.maxRounds, modelCallCount: 0, failedModelCallCount: 0, modelCalls: [], candidateCount: 0, acceptedCandidateCount: 0, candidates: []},
        });
      }
      outcomes.summary = summarizeRun(outcomes);
      save();
    }
    outcomes.completedAt = new Date().toISOString();
    outcomes.elapsedMs = Date.parse(outcomes.completedAt) - Date.parse(outcomes.startedAt);
    outcomes.summary = summarizeRun(outcomes);
    outcomes.oracleStatus = outcomes.summary.oracleValidatedCaseCount === cases.length ? 'historical_oracles_validated' : 'historical_oracles_incomplete_or_failed';
    outcomes.status = outcomes.cases.some(c => !c.agent?.status?.startsWith('completed')) ? 'incomplete' : outcomes.summary.failedModelCallCount ? 'completed_with_cli_failures' : 'completed';
    save();
    process.stdout.write(`${JSON.stringify({status: outcomes.status, maxRounds: options.maxRounds, summary: outcomes.summary, output: outputPath}, null, 2)}\n`);
  } finally {
    if (previousDataDir === undefined) delete process.env.CORTEX_DATA_DIR;
    else process.env.CORTEX_DATA_DIR = previousDataDir;
    if (originalApiKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = originalApiKey;
    if (previousTier1 === undefined) delete process.env.CORTEX_TIER1_MODEL;
    else process.env.CORTEX_TIER1_MODEL = previousTier1;
    if (previousTier2 === undefined) delete process.env.CORTEX_TIER2_MODEL;
    else process.env.CORTEX_TIER2_MODEL = previousTier2;
    if (previousBaseUrl === undefined) delete process.env.OPENAI_BASE_URL;
    else process.env.OPENAI_BASE_URL = previousBaseUrl;
    rmSync(scratch, {recursive: true, force: true});
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) main().catch((error) => {
  const failure = {schemaVersion: 1, status: 'runner_failed_before_completion', failure: scrubSecrets(error?.message || error), completedAt: new Date().toISOString()};
  process.stderr.write(`${JSON.stringify(failure, null, 2)}\n`);
  process.exitCode = 1;
});
