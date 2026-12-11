import assert from 'node:assert/strict';
import {registerHooks, createRequire} from 'node:module';
import {existsSync, readFileSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';

const ts = createRequire(import.meta.url)(process.argv[3]);
const caseId = process.argv[2];
const uncRows = [
  [String.raw`\\server\share\file`, '//server/share/file'],
  [String.raw`\\unc-server-name\unc-path`, '//unc-server-name/unc-path'],
  [String.raw`\\server\share\file`, String.raw`..\path`, '//server/share/path'],
  [String.raw`\\server\share\file`, 'sub', '//server/share/file/sub'],
  ['//server/share/file', '../path', '//server/share/path'],
];
const stringify = value => (JSON.stringify(value) || 'undefined').replace(/"/g, "'");
const patheTestNames = uncRows.map(row => `resolve(${row.slice(0, -1).map(stringify).join(',')}) should be ${stringify(row.at(-1))}`);
const cases = {
  'ufo-trailing-slash-query': {
    filename: 'test/trailing-slash.test.ts',
    suites: {'withoutTrailingSlash, queryParams: false': ['foo/?k=v', 'foo/?k=/'], 'withoutTrailingSlash, queryParams: true': ['foo/?k=123', 'foo?k=/', 'foo/?k=/', 'foo/?k=/&x=y#abc']},
  },
  'ufo-parse-url-path-colon': {
    filename: 'test/parse.test.ts',
    suites: {parseURL: ['https://test.com/t:est']},
  },
  'ufo-relative-protocol': {
    filename: 'test/utilities.test.ts',
    suites: {withProtocol: ['example.com', '//example.com', '://example.com']},
  },
  'defu-module-namespace': {filename: 'test/defu.test.ts', suites: {defu: ['works with asterisk-import']}},
  'pathe-unc-resolve': {
    filename: 'test/index.spec.ts',
    suites: {resolve: patheTestNames},
  },
  'ufo-join-relative-authority': {
    filename: 'test/join.test.ts',
    suites: {joinRelativeURL: ['joinRelativeURL("https://google.com/", "../foo") === "https://google.com/foo"']},
  },
  'ufo-parse-mixed-case-protocol': {
    filename: 'test/parse.test.ts',
    suites: {parseURL: ['Https://domain.test:3000#owo']},
  },
  'ufo-join-leading-dot': {
    filename: 'test/join.test.ts',
    suites: {joinURL: ['["/","./"]', '["/","./foo"]', '["/","./foo/"]', '["/","./foo","bar"]']},
  },
  'ufo-base-segment-boundary': {
    filename: 'test/base.test.ts',
    suites: {withBase: ['"/admin/" + "/admin-dashboard"', '"/admin/" + "/admin/admin-dashboard"', '"/admin" + "/admin-dashboard"', '"/admin/" + "/admin/dashboard"'], withoutBase: ['"/admin-dashboard"-"/admin/"', '"/admin/admin-dashboard"-"/admin/"', '"/admin-dashboard"-"/admin"', '"/admin/dashboard"-"/admin/"']},
  },
  'ufo-query-empty-array': {
    filename: 'test/query.test.ts',
    suites: {withQuery: ['/ with {"a":"X","b[]":[],"c":"Y"}']},
  },
};
const spec = cases[caseId];
if (!spec) throw new Error(`Unknown historical case: ${caseId}`);
const suiteNames = new Set(Object.keys(spec.suites));
const pending = new Set(Object.entries(spec.suites).flatMap(([suite, names]) => names.map(name => `${suite}\n${name}`)));
let currentSuite;
let assertions = 0;
let failures = 0;

export function describe(name, body) {
  if (!suiteNames.has(name)) return;
  const previous = currentSuite;
  currentSuite = name;
  body();
  currentSuite = previous;
}

export function test(name, body) {
  if (!pending.delete(`${currentSuite}\n${name}`)) return;
  const before = assertions;
  try { body(); }
  catch (error) {
    if (!(error instanceof assert.AssertionError)) throw error;
    failures++;
    console.error(`Upstream assertion failed: ${currentSuite}: ${name}\n${error.message}`);
  }
  if (assertions === before) throw new Error('Selected upstream test did not execute an assertion.');
}
export const it = Object.assign(test, {skip() {}});
export function expect(actual) {
  const equal = expected => { assertions++; assert.strictEqual(actual, expected); };
  const deepEqual = expected => { assertions++; assert.deepStrictEqual(actual, expected); };
  return {toBe: equal, toEqual: deepEqual, toStrictEqual: deepEqual, to: {equal}, deep: {equal: deepEqual}};
}
export function expectTypeOf() { return {toMatchTypeOf() {}}; }
export const vi = {fn: implementation => implementation};

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'vitest' || specifier === 'expect-type') return {url: import.meta.url, shortCircuit: true};
    if (specifier.startsWith('.') && context.parentURL?.startsWith('file:')) {
      const candidate = fileURLToPath(new URL(specifier, context.parentURL));
      if (candidate.endsWith('.js') && !existsSync(candidate)) {
        const source = candidate.slice(0, -3) + '.ts';
        if (existsSync(source)) return {url: pathToFileURL(source).href, shortCircuit: true};
      }
      for (const resolved of [`${candidate}.ts`, path.join(candidate, 'index.ts')]) {
        if (existsSync(resolved)) return {url: pathToFileURL(resolved).href, shortCircuit: true};
      }
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (!url.startsWith('file:') || !url.endsWith('.ts')) return nextLoad(url, context);
    const fileName = fileURLToPath(url);
    const {outputText} = ts.transpileModule(readFileSync(fileName, 'utf8'), {fileName, compilerOptions: {module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022}});
    return {format: 'module', source: outputText, shortCircuit: true};
  },
});

setImmediate(async () => {
  await import(new URL(`./${spec.filename}`, import.meta.url));
  if (pending.size || !assertions) throw new Error('Pinned upstream regression examples were not found.');
  console.log(`CORTEX_ORACLE assertions=${assertions} failures=${failures}`);
  process.exitCode = failures ? 1 : 0;
});
