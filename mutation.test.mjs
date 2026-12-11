import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fingerprintCandidateTree, runDiffMutations } from './mutation.mjs';

const initialSource = 'export function adjust(value: number): number {\n  return value;\n}\n';
const stagedSource = 'export function adjust(value: number): number {\n  return value + 2;\n}\n';

async function makeRepo(t, source = stagedSource) {
  const repo = await fs.mkdtemp(path.join(os.tmpdir(), 'cortex-mutation-test-'));
  t.after(async () => fs.rm(repo, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: repo, stdio: 'ignore', windowsHide: true });
  git('init', '-q');
  git('config', 'user.email', 'mutation-test@example.invalid');
  git('config', 'user.name', 'Mutation Test');
  await fs.mkdir(path.join(repo, 'src'), { recursive: true });
  await fs.writeFile(path.join(repo, 'src', 'adjust.ts'), initialSource);
  git('add', 'src/adjust.ts');
  git('commit', '-qm', 'baseline');
  await fs.writeFile(path.join(repo, 'src', 'adjust.ts'), source);
  git('add', 'src/adjust.ts');
  return { repo, git, source };
}

async function readSource(root) {
  return await fs.readFile(path.join(root, 'src', 'adjust.ts'), 'utf8');
}

test('staged AST mutants run in a disposable candidate and all assertion-killed mutants pass the aggregate gate', async (t) => {
  const { repo, git, source } = await makeRepo(t);
  const statusBefore = execFileSync('git', ['status', '--porcelain'], { cwd: repo, encoding: 'utf8' });
  const roots = [];
  const report = await runDiffMutations({
    repo,
    enabled: true,
    runBehavior: async ({ candidateRoot, mutation, signal }) => {
      roots.push(candidateRoot);
      assert.equal(signal.aborted, false);
      assert.notEqual(path.resolve(candidateRoot), path.resolve(repo));
      await assert.rejects(fs.access(path.join(candidateRoot, '.git')));
      const candidateSource = await readSource(candidateRoot);
      if (mutation.kind === 'binary-operator') assert.match(candidateSource, /return value - 2;/);
      else if (mutation.kind === 'numeric-literal') assert.match(candidateSource, /return value \+ 1;/);
      else assert.fail(`unexpected mutation kind: ${mutation.kind}`);
      return {
        status: 'behavioral-failure',
        evidence: 'assertion',
        evidenceSummary: 'assert.equal reported the mutated result',
        exitCode: 1,
        candidateTreeUnchanged: true,
      };
    },
  });

  assert.equal(report.status, 'passed', JSON.stringify(report));
  assert.equal(report.accepted, true);
  assert.equal(report.truncated, false);
  assert.equal(report.summary.candidates, 2);
  assert.equal(report.summary.killed, 2);
  assert.equal(report.summary.survived, 0);
  assert.equal(report.summary.invalid, 0);
  assert.equal(roots.length, 2);
  assert.equal(roots[0], roots[1], 'clean test runs reuse the same dedicated sandbox');
  assert.equal(await readSource(repo), source, 'the accepted source tree is unchanged');
  assert.equal(execFileSync('git', ['status', '--porcelain'], { cwd: repo, encoding: 'utf8' }), statusBefore);
  for (const root of new Set(roots)) await assert.rejects(fs.access(root), 'temporary sandbox is removed after reporting');
});
test('mutants are built from the Git index rather than unstaged working-tree edits', async (t) => {
  const { repo, source } = await makeRepo(t);
  const unstagedSource = source.replace('value + 2', 'value + 100');
  await fs.writeFile(path.join(repo, 'src', 'adjust.ts'), unstagedSource);
  const statusBefore = execFileSync('git', ['status', '--porcelain'], { cwd: repo, encoding: 'utf8' });
  const report = await runDiffMutations({
    repo,
    enabled: true,
    runBehavior: async ({ candidateRoot, mutation }) => {
      const candidateSource = await readSource(candidateRoot);
      assert.doesNotMatch(candidateSource, /100/);
      if (mutation.kind === 'binary-operator') assert.match(candidateSource, /return value - 2;/);
      else assert.match(candidateSource, /return value \+ 1;/);
      return { status: 'behavioral-failure', evidence: 'assertion', exitCode: 1, candidateTreeUnchanged: true };
    },
  });
  assert.equal(report.accepted, true, JSON.stringify(report));
  assert.equal(await readSource(repo), unstagedSource);
  assert.equal(execFileSync('git', ['status', '--porcelain'], { cwd: repo, encoding: 'utf8' }), statusBefore);
});


test('surviving mutants, plain exits, and missing integrity confirmation never pass', async (t) => {
  const { repo } = await makeRepo(t);
  const report = await runDiffMutations({
    repo,
    enabled: true,
    runBehavior: async () => ({ status: 'passed', exitCode: 0, candidateTreeUnchanged: true }),
  });
  assert.equal(report.status, 'survived');
  assert.equal(report.accepted, false);
  assert.equal(report.summary.survived, report.summary.candidates);

  const plainExit = await runDiffMutations({
    repo,
    enabled: true,
    maxMutations: 1,
    runBehavior: async () => ({ exitCode: 1, candidateTreeUnchanged: true }),
  });
  assert.equal(plainExit.accepted, false);
  assert.equal(plainExit.summary.invalid, 1);
  assert.equal(plainExit.mutations[0].outcome, 'invalid');

  const missingIntegrity = await runDiffMutations({
    repo,
    enabled: true,
    maxMutations: 1,
    runBehavior: async () => ({ status: 'behavioral-failure', evidence: 'assertion', exitCode: 1 }),
  });
  assert.equal(missingIntegrity.accepted, false);
  assert.equal(missingIntegrity.summary.invalid, 1);

  const thrown = await runDiffMutations({ repo, enabled: true, maxMutations: 1, runBehavior: async () => { throw new Error('runner failed'); } });
  assert.equal(thrown.accepted, false);
  assert.equal(thrown.summary.invalid, 1);

  let calls = 0;
  const truncated = await runDiffMutations({
    repo,
    enabled: true,
    maxMutations: 1,
    runBehavior: async () => {
      calls += 1;
      return { status: 'behavioral-failure', evidence: 'assertion', exitCode: 1, candidateTreeUnchanged: true };
    },
  });
  assert.equal(calls, 1);
  assert.equal(truncated.status, 'incomplete');
  assert.equal(truncated.truncated, true);
  assert.equal(truncated.accepted, false);
});

test('compiler, timeout, and test-harness failures are invalid rather than kills', async (t) => {
  const source = 'export function adjust(value: number): number {\n  return value + 2 > 0 ? value : 0;\n}\n';
  const { repo } = await makeRepo(t, source);
  const responses = [
    { status: 'invalid', compilerError: true, reason: 'TypeScript diagnostics', candidateTreeUnchanged: true },
    { status: 'invalid', timedOut: true, reason: 'timeout', candidateTreeUnchanged: false },
    { status: 'invalid', harnessError: true, reason: 'test runner could not load', candidateTreeUnchanged: false },
  ];
  let calls = 0;
  const report = await runDiffMutations({
    repo,
    enabled: true,
    maxMutations: 3,
    runBehavior: async () => responses[calls++],
  });
  assert.equal(calls, 3);
  assert.equal(report.accepted, false);
  assert.equal(report.summary.invalid, 3);
  assert.equal(report.summary.killed, 0);
  assert.ok(report.mutations.every((mutation) => mutation.outcome === 'invalid'));
});

test('contaminated candidate is discarded before the next mutant and source remains intact', async (t) => {
  const { repo, git, source } = await makeRepo(t);
  const roots = [];
  const report = await runDiffMutations({
    repo,
    enabled: true,
    maxMutations: 2,
    runBehavior: async ({ candidateRoot }) => {
      roots.push(candidateRoot);
      if (roots.length === 1) {
        await fs.writeFile(path.join(candidateRoot, 'test-output.txt'), 'contaminated');
        return { status: 'passed', exitCode: 0, candidateTreeUnchanged: false };
      }
      await assert.rejects(fs.access(path.join(candidateRoot, 'test-output.txt')));
      return { status: 'behavioral-failure', evidence: 'assertion', exitCode: 1, candidateTreeUnchanged: true };
    },
  });
  assert.notEqual(roots[0], roots[1]);
  assert.equal(report.accepted, false);
  assert.equal(report.summary.invalid, 1);
  assert.equal(report.summary.killed, 1);
  assert.equal(await readSource(repo), source);
  assert.equal(execFileSync('git', ['status', '--porcelain'], { cwd: repo, encoding: 'utf8' }), 'M  src/adjust.ts\n');
  for (const root of new Set(roots)) await assert.rejects(fs.access(root));
});

test('absence of changed executable expressions is not a pass and does not run the callback', async (t) => {
  const original = 'export type Status = \'open\';\n';
  const changed = 'export type Status = \'closed\';\n';
  const repo = await fs.mkdtemp(path.join(os.tmpdir(), 'cortex-mutation-type-test-'));
  t.after(async () => fs.rm(repo, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: repo, stdio: 'ignore', windowsHide: true });
  git('init', '-q');
  git('config', 'user.email', 'mutation-test@example.invalid');
  git('config', 'user.name', 'Mutation Test');
  await fs.mkdir(path.join(repo, 'src'), { recursive: true });
  await fs.writeFile(path.join(repo, 'src', 'types.ts'), original);
  git('add', 'src/types.ts');
  git('commit', '-qm', 'baseline');
  await fs.writeFile(path.join(repo, 'src', 'types.ts'), changed);
  git('add', 'src/types.ts');
  let calls = 0;
  const report = await runDiffMutations({ repo, enabled: true, runBehavior: async () => { calls += 1; return { status: 'behavioral-failure', evidence: 'assertion', exitCode: 1, candidateTreeUnchanged: true }; } });
  assert.equal(report.status, 'no-candidates', JSON.stringify(report));
  assert.equal(report.accepted, false);
  assert.equal(report.summary.candidates, 0);
  assert.equal(calls, 0);
});

test('mutation mode is opt-in', async () => {
  const report = await runDiffMutations({ repo: 'missing', runBehavior: () => ({ status: 'passed', exitCode: 0, candidateTreeUnchanged: true }) });
  assert.equal(report.status, 'disabled');
  assert.equal(report.accepted, false);
  assert.equal(report.summary.candidates, 0);
});
test('candidate-tree fingerprints detect writes and refuse symlinks', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cortex-fingerprint-root-'));
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'cortex-fingerprint-outside-'));
  t.after(async () => Promise.all([
    fs.rm(root, { recursive: true, force: true }),
    fs.rm(outside, { recursive: true, force: true }),
  ]));
  await fs.writeFile(path.join(root, 'source.ts'), 'export const value = 1;');
  const initial = await fingerprintCandidateTree(root);
  assert.equal(await fingerprintCandidateTree(root), initial);
  await fs.writeFile(path.join(root, 'source.ts'), 'export const value = 2;');
  assert.notEqual(await fingerprintCandidateTree(root), initial);

  const outsideFile = path.join(outside, 'sentinel.txt');
  const link = path.join(root, 'escape');
  await fs.writeFile(outsideFile, 'untouched');
  try {
    await fs.symlink(outsideFile, link, 'file');
  } catch (error) {
    if (['EPERM', 'EACCES', 'ENOTSUP'].includes(error.code)) return t.skip('symlink creation is unavailable on this host');
    throw error;
  }
  await assert.rejects(fingerprintCandidateTree(root), /symlink/);
  assert.equal(await fs.readFile(outsideFile, 'utf8'), 'untouched');
});
