import assert from 'node:assert/strict';
import {mkdtemp, mkdir, readdir, readFile, rm, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {publicInput} from './input.mjs';

async function scratch(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'public-input-test-'));
  t.after(() => rm(root, {recursive: true, force: true}));
  const src = path.join(root, 'public'), task = path.join(root, 'brief.json'), out = path.join(root, 'stage');
  await mkdir(src);
  await writeFile(path.join(src, 'index.js'), 'export const offset = 1;\n');
  await writeFile(task, JSON.stringify({brief: 'Preserve the documented offset.', publicTest: ['node', '--test']}));
  return {root, src, task, out};
}

test('staging emits just the agreed task and byte-identical public tree; cannot merge attempts', async t => {
  const {root, src, task, out} = await scratch(t);
  await writeFile(path.join(root, 'grader-only'), 'not for agents');
  const digest = await publicInput(src, task);
  assert.deepEqual(await publicInput(src, task, digest.inputSha256, out), digest);
  assert.deepEqual((await readdir(out)).sort(), ['task.json', 'work']);
  assert.deepEqual(await readdir(path.join(out, 'work')), ['index.js']);
  assert.deepEqual(await publicInput(path.join(out, 'work'), path.join(out, 'task.json')), digest);
  await assert.rejects(publicInput(src, task, digest.inputSha256, out), {code: 'EEXIST'});
  assert.equal(await readFile(path.join(out, 'work', 'index.js'), 'utf8'), 'export const offset = 1;\n');
});

test('changes to parent bytes or brief cannot publish a stage under the old commitment', async t => {
  const {src, task, out} = await scratch(t);
  const {inputSha256} = await publicInput(src, task);
  const file = path.join(src, 'index.js'), old = await readFile(file);
  await writeFile(file, 'export const offset = 2;\n');
  await assert.rejects(publicInput(src, task, inputSha256, out), /digest mismatch/);
  await assert.rejects(readdir(out), {code: 'ENOENT'});
  await writeFile(file, old);
  await writeFile(task, JSON.stringify({brief: 'Different issue', publicTest: ['node', '--test']}));
  await assert.rejects(publicInput(src, task, inputSha256, out), /digest mismatch/);
  await assert.rejects(readdir(out), {code: 'ENOENT'});
});

test('nested Git pointers and overbroad task envelopes fail closed', async t => {
  const {src, task, out} = await scratch(t);
  const {inputSha256} = await publicInput(src, task);
  await mkdir(path.join(src, 'module'));
  await writeFile(path.join(src, 'module', '.git'), 'gitdir: ../private');
  await assert.rejects(publicInput(src, task, inputSha256, out), /Excluded/);
  await assert.rejects(readdir(out), {code: 'ENOENT'});
  await writeFile(task, JSON.stringify({brief: 'Task', publicTest: ['node', '--test'], privateRef: 'forbidden'}));
  await assert.rejects(publicInput(src, task, inputSha256, out), /only/);
});
