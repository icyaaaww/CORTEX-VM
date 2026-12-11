import test from 'node:test';
import assert from 'node:assert/strict';
import { createReadOnlyExplorer } from './exploration.mjs';

const files = new Map([
  ['src/alpha.ts', 'export function parseAlpha(input: string) { return input; }\n'],
  ['src/beta.ts', 'export function parseBeta(input: string) { return input; }\n'],
  ['test/alpha.test.ts', 'export function parseAlpha(input: string) { return input; }\n'],
  ['src/new.ts', 'export function parseNew(input: string) { return input; }\n'],
]);
const readFile = async (_root, file) => {
  if (!files.has(file)) throw new Error(`missing: ${file}`);
  return files.get(file);
};

function makeKernel() {
  return {
    async slice(query, hops) {
      assert.equal(hops, 1);
      assert.equal(query, 'src/alpha.ts:1:17');
      return {
        query,
        status: 'ok',
        candidates: [{ name: 'parseAlpha', file: 'src/alpha.ts', line: 1, column: 17 }],
        snippets: [
          { kind: 'declaration', file: 'src/alpha.ts', line: 1, column: 17, text: files.get('src/alpha.ts') },
          { kind: 'declaration', file: 'test/alpha.test.ts', line: 1, column: 17, text: files.get('test/alpha.test.ts') },
        ],
        truncated: false,
      };
    },
    diagnostics: () => [],
    quickFixes: () => [],
  };
}

test('symbol search and semantic slices stay inside tracked editable sources', async () => {
  const explorer = createReadOnlyExplorer({ root: 'repo', trackedFiles: new Set(files.keys()), kernel: makeKernel(), readFile, canReadFile: (file) => !file.startsWith('test/') });
  const result = await explorer.searchSymbols('parseAlpha');
  assert.ok(result.results.some(({ file, symbol }) => file === 'src/alpha.ts' && symbol === 'parseAlpha'));
  assert.ok(result.results.every(({ file }) => !file.startsWith('test/')));
  assert.equal(result.more, 0);
  const slice = await explorer.slice('src/alpha.ts:1:17');
  assert.equal(slice.status, 'ok');
  assert.equal(slice.focus.symbol, 'parseAlpha');
  assert.equal(slice.focus.file, 'src/alpha.ts');
  assert.equal(slice.snippets.length, 1);
  assert.equal(slice.snippets[0].file, 'src/alpha.ts');
  assert.deepEqual(explorer.budget, { calls: 2, maxCalls: 8, bytes: explorer.budget.bytes, maxBytes: 8192 });
});

test('exploration rejects unqualified, escaping, and protected-file selectors', async () => {
  const explorer = createReadOnlyExplorer({ root: 'repo', trackedFiles: new Set(files.keys()), kernel: makeKernel(), readFile, canReadFile: (file) => !file.startsWith('test/') });
  await assert.rejects(explorer.slice('parseAlpha'), /file-qualified/);
  await assert.rejects(explorer.slice('../src/alpha.ts:1:17'), /file-qualified/);
  await assert.rejects(explorer.slice('test/alpha.test.ts:1:17'), /allowlist/);
});

test('only explicitly admitted newly created source enters the navigation allowlist', async () => {
  const explorer = createReadOnlyExplorer({ root: 'repo', trackedFiles: new Set(['src/alpha.ts']), kernel: makeKernel(), readFile });
  explorer.includeFile('src/new.ts');
  assert.equal((await explorer.searchSymbols('parseNew')).results[0].file, 'src/new.ts');
  assert.throws(() => explorer.includeFile('test/alpha.test.ts'), /admitted editable/);
});

test('navigation call and byte budgets stop repeated inspection', async () => {
  const oneCall = createReadOnlyExplorer({ root: 'repo', trackedFiles: new Set(['src/alpha.ts']), kernel: makeKernel(), readFile, maxCalls: 1 });
  await oneCall.searchSymbols('parseAlpha');
  await assert.rejects(oneCall.searchSymbols('parseBeta'), /call budget/);
  const small = createReadOnlyExplorer({ root: 'repo', trackedFiles: new Set(['src/alpha.ts']), kernel: makeKernel(), readFile, maxBytes: 8 });
  await assert.rejects(small.searchSymbols('parseAlpha'), /byte budget/);
  assert.equal(small.budget.bytes, 0, 'an oversized result does not consume or expose partial bytes');
});
