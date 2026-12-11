import './register.mjs';
import assert from 'node:assert/strict';
const { default: SuperJSON } = await import('../src/index.ts');
const source = { dates: new Set([new Date('2020-05-01T12:00:00Z')]), quantities: new Map([['one', 1]]) };
assert.deepEqual(SuperJSON.deserialize(SuperJSON.serialize(source)), source);
