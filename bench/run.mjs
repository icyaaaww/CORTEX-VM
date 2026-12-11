import {spawn, spawnSync} from 'node:child_process';
import {mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {runAgent, TransientProviderError} from '../runtime.mjs';
import {createRequire} from 'node:module';
const compiler = createRequire(import.meta.url).resolve('typescript');

const benchDir = path.dirname(fileURLToPath(import.meta.url));
const manifest = JSON.parse(readFileSync(path.join(benchDir, 'manifest.json'), 'utf8'));
const oracleSource = readFileSync(path.join(benchDir, 'native-oracle.mjs'));
const outcomesPath = path.join(benchDir, 'outcomes.json');
const maxOutputBytes = 1024 * 1024;

function parseArgs(argv) {
  const options = {cacheDir: null, only: null, disableCliProbe: false, help: false};
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === '--help') options.help = true;
    else if (argv[index] === '--cache-dir' && argv[index + 1]) options.cacheDir = argv[++index];
    else if (argv[index] === '--only' && argv[index + 1]) options.only = argv[++index];
    else if (argv[index] === '--disable-cli-probe') options.disableCliProbe = true;
    else throw new Error(`Unknown or incomplete option: ${argv[index]}`);
  }
  return options;
}

function run(file, args, {cwd, timeout = 30_000, input, env = process.env, maxBuffer = maxOutputBytes} = {}) {
  const result = spawnSync(file, args, {cwd, encoding: 'utf8', timeout, input, env, maxBuffer, windowsHide: true});
  if (result.error) throw new Error(`${file} failed (${result.error.code || 'spawn error'}).`);
  if (result.status !== 0) throw new Error(`${file} exited ${result.status}.`);
  return result.stdout;
}

function git(args, cwd) {
  return run('git', args, {cwd, timeout: 60_000});
}

function gitDir(cacheDir, args, {allowFailure = false} = {}) {
  const result = spawnSync('git', ['--git-dir', cacheDir, ...args], {encoding: 'utf8', timeout: 60_000, maxBuffer: maxOutputBytes, windowsHide: true});
  if (result.error) {
    if (allowFailure) return null;
    throw new Error(`git ${args[0]} failed (${result.error.code || 'spawn error'}).`);
  }
  if (result.status !== 0) {
    if (allowFailure) return null;
    throw new Error(`git ${args[0]} exited ${result.status}.`);
  }
  return result.stdout;
}

function envPresence(names) {
  return Object.fromEntries(names.map((name) => [name, process.env[name] ? 'set' : 'unset']));
}

function resolveClaudeBinary() {
  if (process.platform !== 'win32') return 'claude';
  const lookup = spawnSync('where.exe', ['claude.cmd'], {encoding: 'utf8', timeout: 10_000, windowsHide: true});
  const commandFile = lookup.status === 0 ? lookup.stdout.split(/\r?\n/).find(Boolean) : null;
  if (commandFile) {
    const packageFile = path.join(path.dirname(commandFile), 'node_modules', '@anthropic-ai', 'claude-code', 'package.json');
    if (existsSync(packageFile)) {
      const pkg = JSON.parse(readFileSync(packageFile, 'utf8'));
      if (typeof pkg.bin?.claude === 'string') return path.resolve(path.dirname(packageFile), pkg.bin.claude);
    }
  }
  const exeLookup = spawnSync('where.exe', ['claude.exe'], {encoding: 'utf8', timeout: 10_000, windowsHide: true});
  if (exeLookup.status === 0) return exeLookup.stdout.split(/\r?\n/).find(Boolean) || null;
  return null;
}

function classifyCliFailure(text) {
  if (/auth|login|unauthori[sz]ed|credential|api.?key|401/i.test(text)) return 'authentication';
  if (/quota|rate.?limit|429|credit/i.test(text)) return 'quota';
  if (/timeout|timed out/i.test(text)) return 'timeout';
  if (/connect|socket|network/i.test(text)) return 'network';
  return 'provider_or_cli_error';
}

function cliArguments(systemPrompt) {
  return [
    '--print', '--input-format', 'text', '--output-format', 'json', '--tools', '',
    '--strict-mcp-config', '--disable-slash-commands', '--no-session-persistence', '--restricted',
    '--permission-mode', 'dontAsk', '--permission-prompts', 'none', '--max-turns', '1',
    '--max-budget-usd', '0.50', '--model', 'sonnet', '--system-prompt', systemPrompt,
  ];
}

function probeClaude(binary) {
  const versionResult = spawnSync(binary, ['--version'], {encoding: 'utf8', timeout: 10_000, maxBuffer: 32_768, windowsHide: true});
  const version = versionResult.status === 0 ? (versionResult.stdout.trim().match(/\d+\.\d+\.\d+/)?.[0] || 'unknown') : null;
  const authResult = spawnSync(binary, ['auth', 'status'], {stdio: 'ignore', timeout: 10_000, windowsHide: true});
  const started = Date.now();
  const result = spawnSync(binary, cliArguments('Return exactly one JSON object with the requested fields; no tools.'), {
    input: 'Return exactly {"ok":true} and nothing else.',
    encoding: 'utf8',
    timeout: 20_000,
    maxBuffer: maxOutputBytes,
    windowsHide: true,
    cwd: os.tmpdir(),
  });
  const elapsedMs = Date.now() - started;
  let payload;
  try { payload = JSON.parse(result.stdout || ''); } catch { payload = null; }
  let success = false;
  if (result.status === 0 && !payload?.is_error && typeof payload?.result === 'string') {
    try { success = JSON.stringify(JSON.parse(payload.result)) === '{"ok":true}'; } catch { success = false; }
  }
  const diagnostic = `${result.stderr || ''}\n${payload?.result || ''}`;
  return {
    version,
    requestedModel: 'sonnet',
    authStatusExitCode: authResult.error ? null : authResult.status,
    probe: success ? 'passed' : (result.error?.code === 'ETIMEDOUT' ? 'timeout' : 'failed'),
    failureCategory: success ? null : result.error?.code === 'ETIMEDOUT' ? 'timeout' : classifyCliFailure(diagnostic),
    elapsedMs,
    available: success,
  };
}

function providerPreflight({disableCliProbe}) {
  const keys = envPresence(['OPENAI_API_KEY', 'OPENAI_BASE_URL', 'ANTHROPIC_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'OPENROUTER_API_KEY']);
  if (process.env.OPENAI_API_KEY) {
    if (process.env.OPENAI_BASE_URL && process.env.OPENAI_BASE_URL.replace(/\/+$/, '') !== 'https://api.openai.com/v1') throw new Error('Benchmark only permits the official OpenAI API endpoint.');
    return {kind: 'openai-compatible-http', available: true, envPresence: keys, cliProbe: 'not needed'};
  }
  if (disableCliProbe) return {kind: 'none', available: false, envPresence: keys, cliProbe: 'disabled by command-line option'};
  const binary = resolveClaudeBinary();
  if (!binary) return {kind: 'none', available: false, envPresence: keys, cliProbe: 'Claude CLI not found'};
  const cliProbe = probeClaude(binary);
  return {kind: cliProbe.available ? 'claude-code-cli' : 'none', available: cliProbe.available, envPresence: keys, cli: cliProbe};
}

function parseCliJson(stdout) {
  const payload = JSON.parse(stdout);
  if (payload?.is_error || typeof payload?.result !== 'string') {
    throw new Error(`Claude CLI inference failed (${classifyCliFailure(JSON.stringify(payload))}).`);
  }
  return {content: payload.result, model: Object.keys(payload.modelUsage || {})[0] || 'sonnet'};
}

function invokeClaude(binary, messages, signal, cwd) {
  signal?.throwIfAborted();
  const systemText = messages.filter((message) => message.role === 'system').map((message) => message.content).join('\n\n');
  const userText = messages.filter((message) => message.role !== 'system').map((message) => `${message.role.toUpperCase()}\n${message.content}`).join('\n\n');
  return new Promise((resolve, reject) => {
    const childEnv = {...process.env};
    delete childEnv.OPENAI_API_KEY;
    delete childEnv.OPENAI_BASE_URL;
    const child = spawn(binary, cliArguments(systemText), {cwd, env: childEnv, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true});
    const stdout = [];
    const stderr = [];
    let outputBytes = 0;
    let settled = false;
    const finish = (error, result) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', abort);
      if (error) reject(error);
      else resolve(result);
    };
    const abort = () => child.kill();
    signal?.addEventListener('abort', abort, {once: true});
    child.once('error', (error) => finish(new Error(`Claude CLI could not start (${error.code || 'spawn error'}).`)));
    child.stdout.on('data', (chunk) => {
      outputBytes += chunk.length;
      if (outputBytes <= maxOutputBytes) stdout.push(chunk);
      else child.kill();
    });
    child.stderr.on('data', (chunk) => {
      outputBytes += chunk.length;
      if (outputBytes <= maxOutputBytes) stderr.push(chunk);
      else child.kill();
    });
    child.once('close', (code) => {
      if (signal?.aborted) return finish(signal.reason);
      if (outputBytes > maxOutputBytes) return finish(new Error('Claude CLI output exceeded 1 MiB.'));
      const text = Buffer.concat(stdout).toString('utf8');
      if (code !== 0) {
        let diagnostic = Buffer.concat(stderr).toString('utf8');
        if (/^(?:ECONNRESET|EPIPE|ETIMEDOUT|UND_ERR_SOCKET)$/.test(diagnostic.trim())) return finish(new TransientProviderError(`Claude CLI connection interrupted (${diagnostic.trim()}).`));
        try { diagnostic += JSON.stringify(JSON.parse(text)); } catch { diagnostic += text; }
        return finish(new Error(`Claude CLI inference failed (${classifyCliFailure(diagnostic)}).`));
      }
      try { return finish(null, parseCliJson(text)); }
      catch (error) { return finish(error); }
    });
    child.stdin.on('error', () => {});
    child.stdin.end(userText);
  });
}

function makeFetch(provider, metrics, cliCwd) {
  if (provider.kind === 'openai-compatible-http') {
    return async (url, options) => {
      const started = Date.now();
      metrics.httpRequests++;
      try { return await fetch(url, options); }
      finally { metrics.httpElapsedMs += Date.now() - started; }
    };
  }
  if (provider.kind === 'claude-code-cli') {
    const binary = resolveClaudeBinary();
    return async (_url, options) => {
      const started = Date.now();
      metrics.modelCalls += 1;
      const request = JSON.parse(options.body);
      try {
        const response = await invokeClaude(binary, request.messages, options.signal, cliCwd);
        metrics.modelElapsedMs += Date.now() - started;
        metrics.reportedModel = response.model;
        return new Response(JSON.stringify({choices: [{message: {content: response.content}}]}), {status: 200, headers: {'content-type': 'application/json'}});
      } catch (error) {
        metrics.modelElapsedMs += Date.now() - started;
        throw error;
      }
    };
  }
  return async () => { throw new Error('No credentialed benchmark provider; no network request permitted.'); };
}

function oracleCommand(caseId) {
  return [process.execPath, '.cortex-bench-oracle.mjs', caseId, compiler];
}

function runOracle(cwd, caseId) {
  const started = Date.now();
  const [node, ...args] = oracleCommand(caseId);
  const result = spawnSync(node, args, {
    cwd,
    env: Object.fromEntries(['PATH', 'Path', 'SYSTEMROOT', 'SystemRoot', 'TEMP', 'TMP'].filter(key => process.env[key]).map(key => [key, process.env[key]])),
    encoding: 'utf8',
    timeout: 20_000,
    maxBuffer: maxOutputBytes,
    windowsHide: true,
  });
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

function ensureCache(cacheRoot, repositoryId, items) {
  const repository = manifest.repositories[repositoryId];
  if (!repository) throw new Error(`Unknown repository ID: ${repositoryId}`);
  const cacheDir = path.join(cacheRoot, `${repositoryId}.git`);
  if (!existsSync(cacheDir)) {
    mkdirSync(cacheRoot, {recursive: true});
    const clone = spawnSync('git', ['-c', 'credential.helper=', 'clone', '--bare', '--filter=blob:none', '--no-tags', repository.url, cacheDir], {
      encoding: 'utf8', timeout: 90_000, maxBuffer: maxOutputBytes, windowsHide: true,
      env: {...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'Never'},
    });
    if (clone.error || clone.status !== 0) throw new Error(`Public repository clone failed (${clone.error?.code || clone.status}).`);
  }
  for (const item of items) {
    for (const commit of [item.parentCommit, item.fixCommit]) {
      if (gitDir(cacheDir, ['cat-file', '-e', `${commit}^{commit}`], {allowFailure: true}) === null) {
        const fetch = spawnSync('git', ['-c', 'credential.helper=', '--git-dir', cacheDir, 'fetch', '--no-tags', 'origin', commit], {
          encoding: 'utf8', timeout: 60_000, maxBuffer: maxOutputBytes, windowsHide: true,
          env: {...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'Never'},
        });
        if (fetch.error || fetch.status !== 0) throw new Error(`Pinned public commit fetch failed (${fetch.error?.code || fetch.status}).`);
      }
    }
  }
  return cacheDir;
}

function addWorktree(cacheDir, worktree, commit) {
  gitDir(cacheDir, ['worktree', 'add', '--detach', worktree, commit]);
}

function removeWorktree(cacheDir, worktree) {
  if (existsSync(worktree)) {
    spawnSync('git', ['--git-dir', cacheDir, 'worktree', 'remove', '--force', worktree], {encoding: 'utf8', timeout: 30_000, windowsHide: true});
  }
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

async function benchmarkCase(item, cacheDir, scratch, provider) {
  const basePath = path.join(scratch, `${item.id}-base`);
  const fixPath = path.join(scratch, `${item.id}-fix`);
  const pinProof = verifyCase(cacheDir, item);
  let basePresent = false;
  let fixPresent = false;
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
    git(['add', '.cortex-bench-oracle.mjs'], basePath);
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
        redGreen: testOnlyOverlay && cleanBase && parentOracle.exitCode === 1 && parentOracle.assertionFailures > 0 && fixedOracle.exitCode === 0 && fixedOracle.assertionFailures === 0 && parentOracle.assertions === fixedOracle.assertions,
        fullUpstreamTestSuite: 'not run; this runner intentionally avoids package installation and lifecycle scripts',
      },
      agent: null,
    };

    if (!result.oracle.redGreen) {
      result.agent = {status: 'not_run_invalid_oracle'};
      return result;
    }
    if (!provider.available) {
      result.agent = {status: 'not_run_missing_provider'};
      return result;
    }
    const metrics = {httpRequests: 0, httpElapsedMs: 0, modelCalls: 0, modelElapsedMs: 0, reportedModel: null};
    const agentStarted = Date.now();
    try {
      const agentResult = await runAgent({
        repo: basePath,
        goal: item.goal,
        invariants: ['Keep public function signatures unchanged.', 'Do not modify the tracked upstream regression test or benchmark oracle.'],
        maxRounds: 1,
        testTimeoutMs: 20_000,
        testCommand: oracleCommand(item.id),
        fetchImpl: makeFetch(provider, metrics, scratch),
      });
      result.agent = {
        status: 'completed',
        accepted: Boolean(agentResult.accepted),
        candidateCount: agentResult.candidates.length,
        acceptedCandidateCount: agentResult.candidates.filter((candidate) => candidate.accepted).length,
        candidates: agentResult.candidates.map((candidate) => ({
          accepted: Boolean(candidate.accepted),
          changedFiles: candidate.changedFiles,
          redGreen: candidate.behavioralTest?.redGreen === true,
          reviewComplete: candidate.reviewComplete === true,
        })),
      };
    } catch (error) {
      const message = String(error?.message || 'runAgent failed');
      result.agent = {
        status: /OPENAI_API_KEY is required/i.test(message) ? 'blocked_missing_provider_key' : 'failed',
        error: /OPENAI_API_KEY is required/i.test(message) ? 'OPENAI_API_KEY is required for model-assisted runs.' : message.slice(0, 500),
      };
    }
    result.agent.elapsedMs = Date.now() - agentStarted;
    result.agent.httpRequestCount = metrics.httpRequests;
    result.agent.httpElapsedMs = metrics.httpElapsedMs;
    result.agent.modelCallCount = metrics.modelCalls;
    result.agent.modelElapsedMs = metrics.modelElapsedMs;
    result.agent.reportedModel = metrics.reportedModel;
    return result;
  } finally {
    if (fixPresent) removeWorktree(cacheDir, fixPath);
    if (basePresent) removeWorktree(cacheDir, basePath);
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    process.stdout.write('Usage: node bench/run.mjs [--only CASE_ID] [--cache-dir PATH] [--disable-cli-probe] [--help]\n');
    process.stdout.write('Runs selected historical upstream oracles; live runAgent inference requires an available official provider.\n');
    return;
  }
  if (Number(process.versions.node.split('.')[0]) < 24) throw new Error('Node.js 24 or newer is required.');
  const selected = options.only ? manifest.cases.filter((item) => item.id === options.only) : manifest.cases;
  if (!selected.length) throw new Error('No matching benchmark case ID.');

  const provider = providerPreflight({disableCliProbe: options.disableCliProbe});
  const scratch = mkdtempSync(path.join(os.tmpdir(), 'cortex-history-bench-'));
  const cacheRoot = path.resolve(options.cacheDir || path.join(scratch, 'repositories'));
  const previousDataDir = process.env.CORTEX_DATA_DIR;
  process.env.CORTEX_DATA_DIR = path.join(scratch, 'cortex-evidence');
  // The runtime requires a nonempty bearer string. For the CLI transport only, its
  // fetch hook discards the synthetic header; it is never sent to any HTTP server.
  if (provider.kind === 'claude-code-cli') process.env.OPENAI_API_KEY = 'not-a-credential-cli-transport';
  const outcomes = {
    schemaVersion: 1,
    startedAt: new Date().toISOString(),
    command: 'node bench/run.mjs',
    repositories: Object.fromEntries([...new Set(selected.map(item => item.repositoryId))].map(id => [id, manifest.repositories[id]])),
    scope: manifest.scope,
    runtime: {node: process.version, git: spawnSync('git', ['--version'], {encoding: 'utf8'}).stdout.trim()},
    provider,
    cases: [],
  };
  const save = () => writeFileSync(outcomesPath, `${JSON.stringify(outcomes, null, 2)}\n`);

  try {
    const cacheDirs = new Map();
    for (const repositoryId of new Set(selected.map(item => item.repositoryId))) {
      cacheDirs.set(repositoryId, ensureCache(cacheRoot, repositoryId, selected.filter(item => item.repositoryId === repositoryId)));
    }
    for (const item of selected) {
      const result = await benchmarkCase(item, cacheDirs.get(item.repositoryId), scratch, provider);
      outcomes.cases.push(result);
      save();
    }
    outcomes.completedAt = new Date().toISOString();
    outcomes.oracleStatus = outcomes.cases.every((item) => item.oracle.redGreen) ? 'historical_oracles_validated' : 'historical_oracle_failed';
    outcomes.agentStatus = outcomes.cases.every((item) => item.agent?.status === 'completed') ? 'runAgent_completed' : !provider.available ? 'runAgent_not_run_missing_provider' : 'runAgent_blocked_or_failed';
    outcomes.status = outcomes.oracleStatus === 'historical_oracle_failed' ? 'historical_oracle_failed' : outcomes.agentStatus === 'runAgent_completed' ? 'completed' : !provider.available ? 'blocked_live_agent_missing_provider' : 'blocked_live_agent';
    save();
    process.stdout.write(`${JSON.stringify({status: outcomes.status, oracleStatus: outcomes.oracleStatus, agentStatus: outcomes.agentStatus, cases: outcomes.cases.map(({id, oracle, agent}) => ({id, redGreen: oracle.redGreen, agent: agent.status, httpRequestCount: agent.httpRequestCount}))}, null, 2)}\n`);
    if (outcomes.status !== 'completed') process.exitCode = 1;
  } finally {
    if (previousDataDir === undefined) delete process.env.CORTEX_DATA_DIR;
    else process.env.CORTEX_DATA_DIR = previousDataDir;
    if (provider.kind === 'claude-code-cli') delete process.env.OPENAI_API_KEY;
    rmSync(scratch, {recursive: true, force: true});
  }
}

main().catch((error) => {
  const safe = {schemaVersion: 1, status: 'runner_failed', failure: error.message, completedAt: new Date().toISOString()};
  writeFileSync(outcomesPath, `${JSON.stringify(safe, null, 2)}\n`);
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
});
