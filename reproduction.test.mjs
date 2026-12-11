import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile as nodeExecFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { freezeReproductionSpec, requestReproductionSpec } from './reproduction.mjs';

const execFile = promisify(nodeExecFile);
const runner = fileURLToPath(new URL('./reproduction.mjs', import.meta.url));

async function git(cwd, args) {
  return await execFile('git', args, { cwd, windowsHide: true, timeout: 10_000, encoding: 'utf8' });
}

async function makeRepo(t) {
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'cortex-repro-test-'));
  t.after(() => fs.rm(outside, { recursive: true, force: true }));
  const repo = path.join(outside, 'repo');
  const evidenceDir = path.join(outside, 'evidence');
  await fs.mkdir(path.join(repo, 'src'), { recursive: true });
  await fs.mkdir(evidenceDir);
  await git(repo, ['init', '--quiet']);
  await git(repo, ['config', 'user.name', 'CORTEX reproduction test']);
  await git(repo, ['config', 'user.email', 'repro@example.invalid']);
  await fs.writeFile(path.join(repo, 'src', 'value.ts'), 'export const baseValue: number = 1;\n');
  await fs.writeFile(path.join(repo, 'src', 'calc.ts'), "import { baseValue } from './value.js';\nexport function publicValue(offset: number): number { return baseValue + offset; }\n");
  await git(repo, ['add', 'src/value.ts', 'src/calc.ts']);
  await git(repo, ['commit', '--quiet', '-m', 'base']);
  return { outside, repo, evidenceDir };
}

async function invoke(command, cwd) {
  try {
    const { stdout, stderr } = await execFile(command[0], command.slice(1), {
      cwd, windowsHide: true, timeout: 15_000, maxBuffer: 1024 * 1024, encoding: 'utf8',
    });
    return { exitCode: 0, stdout, stderr };
  } catch (error) {
    return { exitCode: error.code, stdout: String(error.stdout || ''), stderr: String(error.stderr || error.message || '') };
  }
}

function resultJson(result) {
  assert.equal(typeof result.exitCode, 'number', result.stderr);
  return JSON.parse(result.stdout.trim());
}

test('the pinned CLI oracle reports a genuine red at base and green on the patched candidate', async (t) => {
  const { outside, repo, evidenceDir } = await makeRepo(t);
  const frozen = await freezeReproductionSpec({
    repo,
    evidenceDir,
    spec: {
      version: 1,
      cases: [{ module: 'src/calc.ts', export: 'publicValue', input: [1], expected: 42 }],
    },
  });
  assert.ok(path.isAbsolute(frozen.testCommand[1]));
  assert.equal(frozen.testCommand[1], runner);
  assert.equal(path.isAbsolute(frozen.specFile), true);
  assert.equal(path.relative(repo, frozen.specFile).startsWith('..'), true);

  const base = await invoke(frozen.testCommand, repo);
  const baseResult = resultJson(base);
  assert.equal(base.exitCode, 1, `${base.stderr}\n${base.stdout}`);
  assert.equal(baseResult.status, 'mismatch');
  assert.deepEqual(baseResult.failures[0], {
    case: 1,
    module: 'src/calc.ts',
    export: 'publicValue',
    kind: 'output-mismatch',
    actual: 2,
    expected: 42,
  });

  const candidate = path.join(outside, 'candidate');
  await fs.cp(repo, candidate, { recursive: true, filter: (source) => path.basename(source) !== '.git' });
  await assert.rejects(fs.lstat(path.join(candidate, '.git')), { code: 'ENOENT' });
  await fs.writeFile(path.join(candidate, 'src', 'value.ts'), 'export const baseValue: number = 41;\n');
  const green = await invoke(frozen.testCommand, candidate);
  assert.equal(green.exitCode, 0, green.stderr);
  const greenResult = resultJson(green);
  assert.equal(greenResult.status, 'pass');
  assert.equal(greenResult.caseCount, 1);
  assert.equal(greenResult.oracleSha256, frozen.sha256);
  assert.equal(typeof greenResult.modulesSha256, 'string');
  assert.deepEqual(greenResult.moduleDigests.map(({ module }) => module), ['src/calc.ts']);
  const oracle = JSON.parse(await fs.readFile(frozen.specFile, 'utf8'));
  assert.deepEqual(oracle, {
    version: 1,
    cases: [{ module: 'src/calc.ts', export: 'publicValue', input: [1], expected: 42 }],
  });
});

test('the CLI returns infrastructure status for invalid exports and a changed oracle pin', async (t) => {
  const { repo, evidenceDir } = await makeRepo(t);
  const frozen = await freezeReproductionSpec({
    repo,
    evidenceDir,
    spec: { version: 1, cases: [{ module: 'src/calc.ts', export: 'missingPublicFunction', input: [], expected: null }] },
  });
  const missingExport = await invoke(frozen.testCommand, repo);
  assert.equal(missingExport.exitCode, 2);
  assert.equal(resultJson(missingExport).status, 'error');

  const changedPin = [...frozen.testCommand];
  changedPin[changedPin.indexOf('--sha256') + 1] = '0'.repeat(64);
  const tampered = await invoke(changedPin, repo);
  assert.equal(tampered.exitCode, 2);
  assert.equal(resultJson(tampered).status, 'error');
  const throws = await freezeReproductionSpec({
    repo,
    evidenceDir,
    spec: { version: 1, cases: [{ module: 'src/calc.ts', export: 'publicValue', input: [1], expected: 42 }] },
  });
  await fs.writeFile(path.join(repo, 'src', 'calc.ts'), 'export function publicValue(): number { throw new Error("unrelated failure"); }\n');
  const thrown = await invoke(throws.testCommand, repo);
  assert.equal(thrown.exitCode, 2);
  assert.equal(resultJson(thrown).status, 'error');
  assert.match(resultJson(thrown).error, /threw Error: unrelated failure/);
});

test('the tier request is declarative and validates the returned JSON spec', async () => {
  const spec = { version: 1, cases: [{ module: 'src/calc.ts', export: 'publicValue', input: [1], expected: 42 }] };
  let request;
  const response = await requestReproductionSpec({
    goal: 'Return 42 for the input.',
    baselineFailure: null,
    modules: [{ path: 'src/calc.ts', source: 'export function publicValue(offset: number): number { return 41 + offset; }' }],
    callProvider: async (options) => {
      request = options;
      return { content: JSON.stringify(spec), model: 'test-model', payload: {} };
    },
  });
  assert.deepEqual(response.spec, spec);
  assert.equal(response.model, 'test-model');
  assert.equal(request.tier, 'tier2');
  assert.match(request.messages[0].content, /never emit JavaScript, TypeScript, commands/);
  assert.match(request.messages[0].content, /No baseline test has run yet/);
  assert.match(request.messages[0].content, /if neither supports a precise expected result/);
  const promptContext = JSON.parse(request.messages[1].content);
  assert.equal(promptContext.baselineFailure, null);
  assert.equal(promptContext.modules[0].path, 'src/calc.ts');
  assert.match(promptContext.modules[0].source, /return 41 \+ offset/);
  assert.equal(promptContext.goal, 'Return 42 for the input.');
});
