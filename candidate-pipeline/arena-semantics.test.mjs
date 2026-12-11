import test from 'node:test';
import assert from 'node:assert/strict';
import { compareStaticTransform, decodeTypedGraph } from './arena.mjs';

const f = (body, params = 'x') => `export function transform(${params}) { ${body} }`;
const zero = f('return 0;');
function compare(sources, inputs, options = {}) {
  return compareStaticTransform({ file: 'sample.ts', symbol: 'transform', inputs,
    sources: sources.map((source, i) => ({ label: ['parent', 'A', 'B'][i], source })), ...options });
}
function assertAbstains(source, args = [1]) {
  const report = compare([zero, source, zero], [args]);
  assert.equal(report.status, 'abstain', source);
  assert.deepEqual(report.disagreements, [], source);
}

test('counts A versus B separately from identical candidate departures, even when evidence rows are capped', () => {
  const sources = [zero, f('return x;'), f('return x < 0 ? 0 : x;')];
  const inputs = [[-1], [1], [0]];
  const report = compare(sources, inputs);
  assert.deepEqual(report.disagreements.map(row => [decodeTypedGraph(row.input), row.candidatesDiffer]), [[[-1], true], [[1], false]]);
  const capped = compare(sources, inputs, { maxDisagreements: 1 });
  assert.equal(capped.totalDisagreements, 2);
  assert.equal(capped.candidateDisagreements, 1);
  assert.equal(capped.sharedParentDeviations, 1);
  assert.equal(capped.disagreementsTruncated, true);
});

test('distinguishes actual UTF-16 indices, collection sizes and ordinary missing data', () => {
  const source = f('return [x[0], x[1], x["01"], x[5], m.size, s.size, ({}).missing];', 'x, m, s');
  const report = compare([zero, source, zero], [['éA', new Map([[1, 2], [3, 4]]), new Set([0])]]);
  assert.equal(report.status, 'compared');
  assert.deepEqual(decodeTypedGraph(report.disagreements[0].outputs[1]), ['é', 'A', undefined, undefined, 2, 1, undefined]);
});

test('abstains on unmodeled inherited properties and __proto__ literal semantics', () => {
  for (const body of ['return ({}).toString === undefined;', 'return [].push === undefined;', 'return ({__proto__: {x: 2}}).x;', 'return ({"__proto__": null}).constructor;']) assertAbstains(f(body));
  const report = compare([zero, f('return ({toString: 3}).toString;'), zero], [[]]);
  assert.equal(decodeTypedGraph(report.disagreements[0].outputs[1]), 3);
});

test('does not silently run unsupported signatures, optional chains or deferred callbacks', () => {
  for (const source of [
    'export async function transform(x) { return x; }', 'export function* transform(x) { return x; }',
    f('return x;', 'x=2'), f('return x;', '...x'), f('return [x].map(async n => n + 1);'),
    f('return [x].map((n = 9) => n);'), f('return x?.toString();'), f('return [() => 5];'),
  ]) assertAbstains(source);
  const report = compare([zero, f('return [1,2].map(n => { if (n === 1) return; return n + x; });'), zero], [[5]]);
  assert.deepEqual(decodeTypedGraph(report.disagreements[0].outputs[1]), [undefined, 7]);
});

test('cannot forge builtin markers and does not resolve a shadowed name to a host builtin', () => {
  assertAbstains(f('return x("3");'), [{ builtin: 'Number' }]);
  assertAbstains(f('return Array.isArray(x);', 'x, Array'), [[], {}]);
  assertAbstains('const Number = {isInteger: () => false}; ' + f('return Number.isInteger(x);'));
  assertAbstains(f('return new URL("https://example.test/").host;', 'URL'), [{}]);
  assertAbstains(f('return [2].map(x);'), [{ kind: 'callback' }]);
});

test('replays argument and result key order and detects order-only candidate changes', () => {
  const arg = { z: 1, a: 2 };
  for (const enumerate of [false, true]) {
    const transform = expr => f(`return ${enumerate ? `Object.keys(${expr})` : expr};`);
    const parent = transform('x'), a = transform('({ a: x.a, z: x.z })');
    const report = compare([parent, a, parent], [[arg]]);
    assert.equal(report.candidateDisagreements, 1);
    const [row] = report.disagreements;
    assert.deepEqual(Object.keys(decodeTypedGraph(row.input)[0]), ['z', 'a']);
    const orders = row.outputs.map(encoded => {
      const value = decodeTypedGraph(encoded);
      return enumerate ? value : Object.keys(value);
    });
    assert.deepEqual(orders, [['z', 'a'], ['a', 'z'], ['z', 'a']]);
  }
});

test('keeps observable JSON key order, but abstains before graph or string expansion', () => {
  const source = f('return JSON.stringify(x);');
  const ordered = compare([zero, source, zero], [[{ z: 1, a: 2 }]]);
  assert.equal(decodeTypedGraph(ordered.disagreements[0].outputs[1]), '{"z":1,"a":2}');
  let value = 'a';
  for (let i = 0; i < 24; i++) value = [value, value];
  assertAbstains(source, [value]);
  const steps = Array.from({ length: 28 }, (_, i) => `const s${i + 1} = s${i} + s${i};`).join(' ');
  assertAbstains(f(`const s0 = x; ${steps} return s28.length;`), ['a']);
  assertAbstains(f('return x.length;'), [new Array(1_000_000)]);
});
