import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { decodeGraph, encodeGraph, graphEqual, openKernel } from './kernel.mjs';

function fixture(t, files, compilerOptions = { strict: true, target: 'ES2022', module: 'NodeNext', moduleResolution: 'NodeNext', lib: ['ES2022', 'DOM'], skipLibCheck: true }) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-probe-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'tsconfig.json'), JSON.stringify({ compilerOptions }));
  for (const [file, source] of Object.entries(files)) {
    const target = path.join(root, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, source);
  }
  return { root, read: file => fs.readFileSync(path.join(root, file), 'utf8') };
}

test('evalType uses a bounded virtual checker overlay and separates red mismatches from invalid probes', async t => {
  const fixtureData = fixture(t, {
    'source.ts': `export type Box<T> = { value: T };\nexport const answer: number = 7;\nexport function identity<T>(value: T): T { return value; }\n`,
  });
  const kernel = await openKernel(fixtureData.root);
  const before = fixtureData.read('source.ts');
  assert.deepEqual(kernel.evalType({ file: 'source.ts', expression: 'identity(answer)', expected: 'number' }), {
    ok: true, type: 'number', typeTruncated: false, expected: 'number', expectedTruncated: false, matches: true,
  });
  const mismatch = kernel.evalType({ file: 'source.ts', expression: 'answer', expected: 'string' });
  assert.equal(mismatch.ok, true);
  assert.equal(mismatch.matches, false);
  assert.equal(kernel.evalType({ file: 'source.ts', expression: 'missingName', expected: 'number' }).error.code, 'unknown-symbol');
  assert.equal(kernel.evalType({ file: 'source.ts', expression: 'import("node:fs")' }).error.code, 'invalid-expression');
  assert.equal(kernel.evalType({ file: 'source.ts', expression: 'answer', expected: 'MissingType' }).error.code, 'invalid-expected');
  assert.equal(kernel.evalType({ file: 'source.js', expression: 'answer' }).error.code, 'invalid-file');
  assert.equal(fixtureData.read('source.ts'), before);
});

test('graph codec preserves identity, cycles, collection order, URL and number edge values', () => {
  const shared = { value: 1 };
  const cyclic = { shared };
  cyclic.self = cyclic;
  const original = [shared, shared, cyclic, NaN, -0, Infinity, undefined, new Set([3, 1]), new Map([[shared, -0]]), new URL('https://example.test/a?x=1#f')];
  const encoded = encodeGraph(original);
  const decoded = decodeGraph(JSON.parse(JSON.stringify(encoded)));
  assert.equal(decoded[0], decoded[1]);
  assert.equal(decoded[2].self, decoded[2]);
  assert.equal(decoded[2].shared, decoded[0]);
  assert.ok(Number.isNaN(decoded[3]));
  assert.ok(Object.is(decoded[4], -0));
  assert.equal(decoded[5], Infinity);
  assert.equal(decoded[6], undefined);
  assert.deepEqual([...decoded[7], ...decoded[8].values()], [3, 1, -0]);
  assert.equal([...decoded[8].keys()][0], decoded[0]);
  assert.equal(decoded[9].href, 'https://example.test/a?x=1#f');
  assert.equal(graphEqual(original, decoded), true);
  assert.equal(graphEqual({ z: 1, a: { value: 2 } }, { a: { value: 2 }, z: 1 }), true);
  assert.throws(() => encodeGraph(new Date()), /Unsupported graph object prototype/);
  const nonCanonicalArray = [];
  nonCanonicalArray['01'] = 1;
  assert.throws(() => encodeGraph(nonCanonicalArray), /Unsupported array property/);
  assert.throws(() => encodeGraph(() => 1), /Unsupported graph primitive/);
});

test('generateInputs enumerates deterministic TypeChecker vectors and explicit unsupported types', async t => {
  const fixtureData = fixture(t, {
    'transform.ts': `export function transform(x: number | string | undefined, obj: { a?: number; b: string }, xs: number[], values: Set<string>, lookup: Map<string, number>, location: URL): number | string | undefined { return x; }\nexport function edge(value: string | number): string | number { return value; }\nexport function unsupported(value: any): any { return value; }\nexport function many(a: number, b: string, c: boolean, d: number, e: string): number { return a; }\nexport function collections(values: Set<string>, lookup: Map<string, number>): number { return values.size + lookup.size; }\nexport function incompatible(first: { a: number }, second: { b: string }): number { return first.a; }\nexport function compatible(first: { a: number }, second: { a: number }): number { return first.a; }\nexport function urlEdge(location: URL): URL { return location; }\n`,
  });
  const kernel = await openKernel(fixtureData.root);
  const generated = kernel.generateInputs({ file: 'transform.ts', symbol: 'transform', maxCases: 100 });
  assert.equal(generated.supported, true);
  assert.ok(generated.cases.length > 1 && generated.cases.length <= 100);
  const repeat = kernel.generateInputs({ file: 'transform.ts', symbol: 'transform', maxCases: 100 });
  assert.deepEqual(generated.cases.map(item => item.encoded), repeat.cases.map(item => item.encoded));
  for (const item of generated.cases) assert.equal(graphEqual(item.args, decodeGraph(item.encoded)), true);
  assert.ok(generated.cases.every(item => item.args[3] instanceof Set && item.args[4] instanceof Map && item.args[5] instanceof URL));
  const edge = kernel.generateInputs({ file: 'transform.ts', symbol: 'edge', maxCases: 256 });
  assert.equal(edge.supported, true);
  assert.ok(edge.cases.some(item => item.args[0] === '/'));
  assert.ok(edge.cases.some(item => item.args[0] === '//host'));
  assert.ok(edge.cases.some(item => item.args[0] === '?k=/'));
  assert.ok(edge.cases.some(item => item.args[0] === 'foo?k=/'));
  assert.ok(edge.cases.some(item => item.args[0] === 'é'));
  assert.ok(edge.cases.some(item => item.args[0] === 'https://example.com/a?x=1#f'));
  assert.ok(edge.cases.some(item => item.args[0] === Number.MIN_SAFE_INTEGER));
  assert.ok(generated.cases.some(item => item.args[5] instanceof URL && item.args[5].search === '?x=1' && item.args[5].hash === '#f'));
  const urlEdge = kernel.generateInputs({ file: 'transform.ts', symbol: 'urlEdge', maxCases: 8 });
  assert.ok(urlEdge.cases.some(item => item.args[0].search === '?x=1' && item.args[0].hash === '#f'));
  const capped = kernel.generateInputs({ file: 'transform.ts', symbol: 'many', maxCases: 5 });
  const larger = kernel.generateInputs({ file: 'transform.ts', symbol: 'many', maxCases: 20 });
  assert.equal(capped.cases.length, 5);
  assert.ok(capped.cases.every(item => item.args.length === 5));
  assert.deepEqual(capped.cases.map(item => item.encoded), larger.cases.slice(0, 5).map(item => item.encoded));
  const collections = kernel.generateInputs({ file: 'transform.ts', symbol: 'collections', maxCases: 100 });
  assert.ok(collections.cases.length <= 100);
  assert.ok(collections.cases.every(item => item.args[0] instanceof Set && item.args[1] instanceof Map && item.args[0] !== item.args[1]));
  const incompatible = kernel.generateInputs({ file: 'transform.ts', symbol: 'incompatible', maxCases: 100 });
  assert.ok(incompatible.cases.every(item => item.args[0] !== item.args[1]));
  const compatible = kernel.generateInputs({ file: 'transform.ts', symbol: 'compatible', maxCases: 100 });
  assert.ok(compatible.cases.some(item => item.args[0] === item.args[1]));
  assert.equal(kernel.generateInputs({ file: 'transform.ts', symbol: 'unsupported' }).supported, false);
});

test('diffHistory is parent-pinned, bounded, and reports untrusted line evidence', async t => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-history-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const git = (...args) => {
    const result = spawnSync('git', args, { cwd: root, encoding: 'utf8', windowsHide: true });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  fs.writeFileSync(path.join(root, 'tsconfig.json'), JSON.stringify({ compilerOptions: { strict: true, target: 'ES2022', module: 'NodeNext', moduleResolution: 'NodeNext' } }));
  fs.writeFileSync(path.join(root, 'transform.ts'), 'export function transform(x: number) { return x + 1; }\n');
  git('init', '-q');
  git('config', 'user.email', 'cortex@example.test');
  git('config', 'user.name', 'Cortex');
  git('add', 'tsconfig.json', 'transform.ts');
  git('commit', '-qm', 'baseline transform');
  fs.writeFileSync(path.join(root, 'transform.ts'), 'export function transform(x: number) { return x + 2; }\n');
  git('add', 'transform.ts');
  git('commit', '-qm', 'fix transform');
  fs.writeFileSync(path.join(root, 'other.ts'), 'export const later = 1;\n');
  git('add', 'other.ts');
  git('commit', '-qm', 'later unrelated change');
  fs.writeFileSync(path.join(root, 'transform.ts'), '// inserted before the function\n// line coordinates now differ\nexport function transform(x: number) { return x + 2; }\n');
  git('add', 'transform.ts');
  git('commit', '-qm', 'insert lines before transform');
  const kernel = await openKernel(root);
  const result = kernel.diffHistory({ file: 'transform.ts', symbol: 'transform', limit: 5 });
  assert.equal(result.supported, true);
  assert.equal(result.untrusted, true);
  assert.ok(result.records.length <= 5);
  assert.equal(result.parent, git('rev-parse', 'HEAD^'));
  assert.deepEqual(result.range, { start: 1, end: 1 });
  assert.ok(result.records.some(record => record.subject === 'fix transform'));
  assert.ok(result.records.every(record => record.subject !== 'later unrelated change'));
  assert.equal(kernel.diffHistory({ file: 'transform.ts', symbol: 'transform', limit: 0 }).reason, 'invalid-limit');
});
