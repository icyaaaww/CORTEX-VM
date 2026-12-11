import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
const [id, ...files] = process.argv.slice(2);
const url = file => pathToFileURL(path.resolve(file)).href;
if (id !== 'diverse-001') await import(url('__bench__/register.mjs'));
const tests = [];
globalThis.test = globalThis.it = (name, fn) => tests.push({name, fn});
let assertions = 0;
globalThis.expect = actual => {
  const check = method => expected => { assertions++; method(actual, expected); };
  return { toBe: check(assert.strictEqual), toEqual: check(assert.deepStrictEqual), toStrictEqual: check(assert.deepStrictEqual) };
};
for (const file of files) await import(url(file));
if (!tests.length) throw Error('No selected tests registered.');
const failures = [];
for (const {name, fn} of tests) {
  try { await fn(); } catch (error) {
    if (!(error instanceof assert.AssertionError)) throw error;
    failures.push(name);
  }
}
if (!assertions) throw Error('No selected assertions ran.');
console.log(JSON.stringify({tests: tests.length, assertions, failedTests: failures}));
process.exitCode = failures.length ? 1 : 0;
