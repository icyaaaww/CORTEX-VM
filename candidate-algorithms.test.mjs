import test from 'node:test';
import assert from 'node:assert/strict';
import { compareStaticTransform, decodeTypedGraph } from './candidate-pipeline/arena.mjs';
import { applyDeletionCandidate, deletionCandidates } from './candidate-pipeline/minimizer.mjs';

const file = 'transform.ts';
function compare(bodies, inputs) {
  const sources = bodies.map((body, i) => ({ label: ['parent', 'A', 'B'][i], source: `export function transform(x, y) { ${body} }` }));
  return compareStaticTransform({ file, symbol: 'transform', sources, inputs });
}
function reductions(source, lines) {
  return deletionCandidates({ file, source, addedLines: new Set(lines), limit: 32 });
}

test('compares only supplied cases and keeps parent/A/B outputs paired, even when A and B agree', () => {
  const bodies = ['return 0;', 'if (x === 1) return 0; return x;', 'if (x === -1) return 0; return x;'];
  const empty = compare(bodies, []);
  assert.equal(empty.status, 'abstain');
  assert.equal(empty.cases, 0);
  assert.deepEqual(empty.disagreements, []);
  const result = compare(bodies, [[-1], [0], [1], [2]]);
  assert.equal(result.cases, 4);
  assert.equal(result.abstainedCases, 0);
  assert.deepEqual(result.disagreements.map(d => [decodeTypedGraph(d.input), d.outputs.map(o => decodeTypedGraph(o))]), [
    [[-1], [0, -1, 0]], [[1], [0, 0, 1]], [[2], [0, 2, 2]],
  ]);
});

test('distinguishes shared nodes from equal independent copies with the same keys', () => {
  const shared = { value: 7 };
  const bodies = ['return { first: x, second: y };', 'return { first: x, second: y };', 'return { first: x, second: { ...y } };'];
  const result = compare(bodies, [[shared, { value: 7 }], [shared, shared]]);
  assert.equal(result.totalDisagreements, 1);
  assert.equal(result.abstainedCases, 0);
  const [disagreement] = result.disagreements;
  const [x, y] = decodeTypedGraph(disagreement.input);
  assert.equal(x, y);
  const [parent, a, b] = disagreement.outputs.map(o => decodeTypedGraph(o));
  assert.equal(parent.first, parent.second);
  assert.equal(a.first, a.second);
  assert.deepEqual(b.first, b.second);
  assert.notEqual(b.first, b.second);
});

test('abstains from unsupported repository code instead of running it', t => {
  const marker = Symbol('arena marker');
  let ran = false;
  const key = `__cortexArenaMarker_${process.pid}`;
  globalThis[key] = () => { ran = true; return marker; };
  t.after(() => { delete globalThis[key]; });
  const report = compare(['return x;', `return globalThis.${key}();`, 'return x + 1;'], [[4]]);
  assert.equal(ran, false);
  assert.equal(report.status, 'abstain');
  assert.equal(report.abstainedCases, 1);
  assert.deepEqual(report.disagreements, []);
});

test('a nested addition cannot remove an existing guard, its original branch, or later statements', () => {
  const source = `function process(ready, active) {
  if (ready && active) {
    original();
    supplemental();
  } else {
    fallback();
  }
  finish();
}`;
  const candidates = reductions(source, [4]);
  assert.deepEqual(candidates.map(c => c.before), ['supplemental();']);
  const [candidate] = candidates;
  assert.equal(applyDeletionCandidate(source, candidate), source.replace('supplemental();', ''));
  assert.equal(applyDeletionCandidate(source.replace('supplemental', 'reconfigured'), candidate), null);
});

test('condition reductions require both the removed operand and its operator on added lines', () => {
  const guard = expr => `function check(a, b, x, c) {\n  if (\n${expr}\n  ) use();\n}`;
  for (const [expr, added, direction] of [
    ['    (a || b) /* existing grouping */\n    && x\n    && c', [4], 'condition-right'],
    ['    x &&\n    (a || b) /* existing grouping */\n    && c', [3], 'condition-left'],
  ]) {
    const source = guard(expr);
    const candidates = reductions(source, added);
    assert.deepEqual(candidates.map(c => c.kind), [direction]);
    const reduced = applyDeletionCandidate(source, candidates[0]);
    assert.doesNotMatch(reduced.slice(reduced.indexOf('if (')), /\bx\b/);
    assert.match(reduced, /\(a \|\| b\)/);
    assert.match(reduced, /\/\* existing grouping \*\//);
    assert.match(reduced, /&& c/);
  }
  assert.deepEqual(reductions(guard('    a &&\n    x'), [4]), []); // old operator
  assert.deepEqual(reductions(guard('    a\n    && (x\n        || b)'), [4]), []); // old operand tail
});

test('preserves directives, whole API declarations, and standalone blocks even when all lines are new', () => {
  const source = `"use strict";
export const api = 1;
const later = 2;
export { later };
export default later;
namespace Local { export const version = 1; }
enum Flag { Ready }
declare global { var globalApi: string; }
export function run() {
  "use strict";
  { notify(); }
  if (api) { function helper() {} }
}`;
  assert.deepEqual(reductions(source, source.split('\n').map((_, i) => i + 1)).map(c => c.before), ['notify();']);
  const script = 'if (ready) {\n  var globalApi = 1;\n}';
  assert.deepEqual(reductions(script, [1, 2, 3]), []);
});
