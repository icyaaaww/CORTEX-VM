import assert from 'node:assert/strict';
import { getDotPath } from '../library/src/utils/getDotPath/getDotPath.ts';
import { flatten } from '../library/src/methods/flatten/flatten.ts';
const issue = { message: 'invalid number', path: [{ key: 'items' }, { key: 2 }] };
assert.equal(getDotPath(issue), 'items.2');
assert.deepEqual(flatten([issue]), { nested: { 'items.2': ['invalid number'] } });
