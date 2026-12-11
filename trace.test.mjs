import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { execFileSync } from 'node:child_process';
import { traceFailedTest } from './trace.mjs';

async function makeWorktree(t, source, failingTest, passingTest = failingTest, redactionTest = passingTest) {
  const parent = await fs.mkdtemp(path.join(os.tmpdir(), 'cortex-trace-test-'));
  const repository = path.join(parent, 'repository');
  const worktree = path.join(parent, 'worktree');
  await fs.mkdir(repository);
  const git = (...args) => execFileSync('git', args, { cwd: repository, windowsHide: true, stdio: 'ignore' });
  git('init', '-q');
  git('config', 'user.email', 'trace-test@example.invalid');
  git('config', 'user.name', 'CORTEX trace test');
  await fs.mkdir(path.join(repository, 'src'));
  await fs.mkdir(path.join(repository, 'test'));
  await fs.writeFile(path.join(repository, 'package.json'), JSON.stringify({ type: 'module' }));
  await fs.writeFile(path.join(repository, 'src', 'subject.ts'), source);
  await fs.writeFile(path.join(repository, 'test', 'failure.mjs'), failingTest);
  await fs.writeFile(path.join(repository, 'test', 'passing.mjs'), passingTest);
  await fs.writeFile(path.join(repository, 'test', 'redaction.mjs'), redactionTest);
  git('add', '.');
  git('commit', '-qm', 'trace fixture');
  execFileSync('git', ['worktree', 'add', '--detach', worktree, 'HEAD'], { cwd: repository, windowsHide: true, stdio: 'ignore' });
  t.after(() => fs.rm(parent, { recursive: true, force: true }));
  return worktree;
}

function runNode(root, script) {
  return ({ env }) => {
    const child = spawnSync(process.execPath, [script], { cwd: root, env, encoding: 'utf8', timeout: 20_000 });
    return {
      exitCode: child.status ?? -1,
      timedOut: child.error?.code === 'ETIMEDOUT',
      stdout: child.stdout,
      stderr: child.stderr,
    };
  };
}

const parseFocus = [{ file: 'src/subject.ts', symbol: 'parseCount', line: 1, column: 17 }];

test('captures real failing TypeScript function arguments and explicit return values', async (t) => {
  const root = await makeWorktree(
    t,
    'export function parseCount(input: string): number | null {\n  const parsed = Number.parseInt(input, 10);\n  return parsed > 0 ? parsed : null;\n}\n',
    "import assert from 'node:assert/strict';\nimport { parseCount } from '../src/subject.ts';\nconsole.error('TRACE-STDERR-MUST-NOT-ESCAPE');\nassert.equal(parseCount('12tail'), null);\n",
    "import assert from 'node:assert/strict';\nimport { parseCount } from '../src/subject.ts';\nassert.equal(parseCount('12tail'), 12);\n",
  );
  const result = await traceFailedTest({ root, focus: parseFocus, env: process.env, run: runNode(root, 'test/failure.mjs') });
  assert.equal(result.status, 'captured');
  const entry = result.trace.find((event) => event.event === 'enter');
  const returned = result.trace.find((event) => event.event === 'return');
  assert.equal(entry.file, 'src/subject.ts');
  assert.equal(entry.symbol, 'parseCount');
  assert.deepEqual(entry.args, [{ name: 'input', value: '12tail' }]);
  assert.equal(entry.returnCapture, true);
  assert.equal(returned.callId, entry.callId);
  assert.equal(returned.value, 12);
  assert.doesNotMatch(JSON.stringify(result), /TRACE-STDERR-MUST-NOT-ESCAPE/);
});

test('captures safe data descriptors without invoking getters and redacts secret values', async (t) => {
  const source = [
    'export function inspect(input: { visible: number; danger: string }): number { return input.visible; }',
    'export function echo(token: string): string { return token; }',
    '',
  ].join('\n');
  const root = await makeWorktree(
    t,
    source,
    "import assert from 'node:assert/strict';\nimport { inspect } from '../src/subject.ts';\nconst input = Object.defineProperty({ visible: 3 }, 'danger', { enumerable: true, get() { throw new Error('GETTER-MUST-NOT-RUN'); } });\nassert.equal(inspect(input), 4);\n",
    "import assert from 'node:assert/strict';\nimport { echo } from '../src/subject.ts';\nconst secret = 'sk-proj-abcdefghijklmnopqrstuvwx';\nassert.equal(echo(secret), secret);\n",
    "import assert from 'node:assert/strict';\nimport { echo } from '../src/subject.ts';\nassert.equal(echo('sk-proj-abcdefghijklmnopqrstuvwx'), 'expected');\n",
  );
  const inspect = await traceFailedTest({
    root,
    focus: [{ file: 'src/subject.ts', symbol: 'inspect', line: 1, column: 17 }],
    env: process.env,
    run: runNode(root, 'test/failure.mjs'),
  });
  assert.equal(inspect.status, 'captured');
  const input = inspect.trace.find((event) => event.event === 'enter').args[0].value;
  assert.deepEqual(input, { visible: 3, danger: '[Accessor]' });
  assert.doesNotMatch(JSON.stringify(inspect), /GETTER-MUST-NOT-RUN/);

  const redacted = await traceFailedTest({
    root,
    focus: [{ file: 'src/subject.ts', symbol: 'echo', line: 2, column: 17 }],
    env: process.env,
    run: runNode(root, 'test/redaction.mjs'),
  });
  assert.equal(redacted.status, 'captured');
  assert.deepEqual(redacted.trace.find((event) => event.event === 'enter').args, [{ name: 'token', value: '[REDACTED]' }]);
  assert.equal(redacted.trace.find((event) => event.event === 'return').value, '[REDACTED]');
  assert.doesNotMatch(JSON.stringify(redacted), /sk-proj-abcdefghijklmnopqrstuvwx/);

  const success = await traceFailedTest({
    root,
    focus: [{ file: 'src/subject.ts', symbol: 'echo', line: 2, column: 17 }],
    env: process.env,
    run: runNode(root, 'test/passing.mjs'),
  });
  assert.equal(success.status, 'no-evidence');
  assert.equal(success.reason, 'rerun-succeeded');
  assert.deepEqual(success.trace, []);
});

test('reports no evidence and infrastructure outcomes explicitly', async (t) => {
  const root = await makeWorktree(
    t,
    'export function parseCount(input: string): number { return Number(input); }\n',
    "import assert from 'node:assert/strict';\nassert.equal(1, 2);\n",
  );
  let invoked = false;
  const noFocus = await traceFailedTest({
    root,
    focus: [{ file: 'src/subject.ts', symbol: 'missing', line: 1, column: 17 }],
    env: process.env,
    run: async () => { invoked = true; return { exitCode: 1, timedOut: false }; },
  });
  assert.deepEqual(noFocus, { status: 'no-evidence', reason: 'no-instrumented-code', trace: [] });
  assert.equal(invoked, true);

  const timedOut = await traceFailedTest({ root, focus: parseFocus, env: process.env, run: async () => ({ exitCode: 1, timedOut: true, stderr: 'ignored' }) });
  assert.deepEqual(timedOut, { status: 'no-evidence', reason: 'timed-out', trace: [] });
  const spawnFailure = await traceFailedTest({ root, focus: parseFocus, env: process.env, run: async () => ({ exitCode: -1, timedOut: false, stderr: 'ignored' }) });
  assert.deepEqual(spawnFailure, { status: 'no-evidence', reason: 'runner-error', trace: [] });
});
