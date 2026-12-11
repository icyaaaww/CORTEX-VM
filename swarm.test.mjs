import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { openKernel } from './kernel.mjs';
import { proposeTypeDrivenRepairs, rebindTypeDrivenProposal, TYPE_DRIVEN_LIMITS } from './swarm.mjs';

async function project(t, sources) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cortex-swarm-'));
  await fs.mkdir(path.join(root, 'src'), { recursive: true });
  await fs.writeFile(path.join(root, 'tsconfig.json'), JSON.stringify({
    compilerOptions: { strict: true, target: 'ES2022', module: 'NodeNext', moduleResolution: 'NodeNext', types: [], skipLibCheck: true, noEmit: true },
    include: ['src/**/*.ts'],
  }));
  for (const [file, content] of Object.entries(sources)) {
    const destination = path.join(root, ...file.split('/'));
    await fs.mkdir(path.dirname(destination), { recursive: true });
    await fs.writeFile(destination, content);
  }
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return root;
}

const readSource = (root, file) => fs.readFile(path.join(root, ...file.split('/')), 'utf8');


test('parallel TypeScript diagnostics produce grounded multi-file proposals and rebind before verification', async (t) => {
  const root = await project(t, {
    'src/alpha.ts': 'export const first: number = "bad";\nexport const second: number = "also bad";\n',
    'src/beta.ts': 'export function getLabel(): string { return 42; }\n',
  });
  const kernel = await openKernel(root);
  const diagnostics = kernel.diagnostics();
  assert.equal(diagnostics.length, 3);

  let active = 0;
  let maxActive = 0;
  const calls = [];
  const replacements = new Map([
    ['first', 'export const first: number = 1;'],
    ['second', 'export const second: number = 2;'],
    ['getLabel', 'export function getLabel(): string { return "label"; }'],
  ]);
  const proposals = await proposeTypeDrivenRepairs({
    root,
    kernel,
    diagnostics,
    editableFiles: new Set(['src/alpha.ts', 'src/beta.ts']),
    runWorker: async input => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      calls.push(input);
      await new Promise(resolve => setImmediate(resolve));
      active -= 1;
      return { type: 'replace_declaration', replacement: replacements.get(input.anchor.symbol) };
    },
  });

  assert.equal(maxActive, 3, 'distinct declaration anchors are dispatched concurrently');
  assert.deepEqual(proposals.map(item => [item.anchor.file, item.anchor.symbol]), [
    ['src/alpha.ts', 'first'],
    ['src/alpha.ts', 'second'],
    ['src/beta.ts', 'getLabel'],
  ]);
  assert.ok(calls.every(call => call.declaration && call.diagnostics.length > 0));
  assert.ok(calls.every(call => Buffer.byteLength(call.declaration, 'utf8') <= TYPE_DRIVEN_LIMITS.maxDeclarationBytes));
  assert.equal(await readSource(root, 'src/alpha.ts'), 'export const first: number = "bad";\nexport const second: number = "also bad";\n', 'workers only propose; they never write');

  for (const proposal of proposals) {
    const rebound = await rebindTypeDrivenProposal({
      root,
      kernel,
      proposal,
      editableFiles: new Set(['src/alpha.ts', 'src/beta.ts']),
    });
    const file = path.join(root, ...rebound.anchor.file.split('/'));
    const current = await fs.readFile(file, 'utf8');
    assert.equal(current.slice(rebound.anchor.start, rebound.anchor.end), proposal.expectedText);
    await fs.writeFile(file, current.slice(0, rebound.anchor.start) + proposal.replacement + current.slice(rebound.anchor.end));
  }
  assert.deepEqual(kernel.diagnostics(), [], 'the parent rebinds, applies, and verifies the entire multi-file repair');
});


test('protected, untracked, conflicting, stale, and refused work fails closed', async (t) => {
  const root = await project(t, { 'src/bad.ts': 'export const value: number = "bad";\n' });
  const kernel = await openKernel(root);
  const diagnostics = kernel.diagnostics();
  let called = false;
  const runWorker = async () => {
    called = true;
    return { type: 'replace_declaration', replacement: 'export const value: number = 1;' };
  };

  await assert.rejects(proposeTypeDrivenRepairs({ root, kernel, diagnostics, editableFiles: ['test/unsafe.ts'], runWorker }), /Protected|not a tracked editable/);
  await assert.rejects(proposeTypeDrivenRepairs({ root, kernel, diagnostics, editableFiles: [], runWorker }), /not a tracked editable source/);
  assert.equal(called, false, 'protected and untracked paths are rejected before dispatch');

  const unsafeResponse = await proposeTypeDrivenRepairs({
    root,
    kernel,
    diagnostics,
    editableFiles: ['src/bad.ts'],
    limits: { maxTotalInputBytes: 1 },
    runWorker,
  }).catch(error => error);
  assert.match(unsafeResponse.message, /byte limit/);
  assert.equal(called, false, 'bounded-input rejection happens before workers run');

  await assert.rejects(proposeTypeDrivenRepairs({
    root,
    kernel,
    diagnostics,
    editableFiles: ['src/bad.ts'],
    runWorker: async () => ({ type: 'patch', file: 'src/bad.ts', replacement: 'export const value: number = 1;' }),
  }), /exactly one replace_declaration/);
  assert.equal(await readSource(root, 'src/bad.ts'), 'export const value: number = "bad";\n');

  await fs.writeFile(path.join(root, 'src/bad.ts'), 'export const value: number = 1;\n');
  await assert.rejects(proposeTypeDrivenRepairs({ root, kernel, diagnostics, editableFiles: ['src/bad.ts'], runWorker }), /stale|not present/);

  const conflictingRoot = await project(t, {
    'src/nested.ts': 'export function nested(): number {\n  const local: number = "bad";\n  return "also bad";\n}\n',
  });
  const conflictingKernel = await openKernel(conflictingRoot);
  const conflictingDiagnostics = conflictingKernel.diagnostics();
  let conflictWorkerCalled = false;
  await assert.rejects(proposeTypeDrivenRepairs({
    root: conflictingRoot,
    kernel: conflictingKernel,
    diagnostics: conflictingDiagnostics,
    editableFiles: ['src/nested.ts'],
    runWorker: async () => { conflictWorkerCalled = true; return { type: 'replace_declaration', replacement: 'x' }; },
  }), /Overlapping declaration anchors/);
  assert.equal(conflictWorkerCalled, false, 'overlap rejection is deterministic and happens before dispatch');
});


test('worker settings cannot exceed hard bounds and rebinding rejects stale declarations', async (t) => {
  const root = await project(t, {
    'src/one.ts': 'export const one: number = "bad";\n',
    'src/two.ts': 'export const two: number = "bad";\n',
  });
  const kernel = await openKernel(root);
  const diagnostics = kernel.diagnostics();
  const editableFiles = ['src/one.ts', 'src/two.ts'];
  let called = false;
  const runWorker = async input => {
    called = true;
    return { type: 'replace_declaration', replacement: input.declaration.replace('"bad"', '1') };
  };

  await assert.rejects(proposeTypeDrivenRepairs({
    root, kernel, diagnostics, editableFiles, runWorker,
    limits: { maxAnchors: TYPE_DRIVEN_LIMITS.maxAnchors + 1 },
  }), /between 1 and/);
  await assert.rejects(proposeTypeDrivenRepairs({
    root, kernel, diagnostics, editableFiles, runWorker,
    limits: { maxAnchors: 1 },
  }), /Too many declaration anchors/);
  assert.equal(called, false);

  const proposals = await proposeTypeDrivenRepairs({ root, kernel, diagnostics, editableFiles, runWorker });
  await fs.writeFile(path.join(root, 'src/one.ts'), 'export const one: number = 1;\n');
  await assert.rejects(rebindTypeDrivenProposal({ root, kernel, proposal: proposals[0], editableFiles }), /stale/);
});
