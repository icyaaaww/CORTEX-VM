import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createRequire} from 'node:module';
import {existsSync, mkdtempSync, readFileSync, rmSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {publicInput} from '../blind/input.mjs';
import {verifySelectedFixture} from './provenance.mjs';

const bench = path.dirname(import.meta.dirname), require = createRequire(import.meta.url);
const nodeModules = path.dirname(path.dirname(require.resolve('typescript/package.json')));
const manifest = JSON.parse(readFileSync(path.join(bench,'diverse-manifest.json')));
const index = JSON.parse(readFileSync(path.join(bench,'diverse-inputs.json')));

for (const item of manifest.cases) {
  test(`digest-verified staged public task is self-contained: ${item.caseId}`, async t => {
    const binding = index.cases.find(c => c.caseId === item.caseId);
    const root = mkdtempSync(path.join(os.tmpdir(),'diverse-public-test-'));
    t.after(() => rmSync(root,{recursive:true,force:true}));
    const stage = path.join(root,'attempt');
    const digest = await publicInput(path.join(bench,binding.sourcePath),path.join(bench,binding.taskPath),binding.expected.inputSha256,stage);
    assert.deepEqual(digest,binding.expected);
    const cwd = path.join(stage,'work'), task = JSON.parse(readFileSync(path.join(stage,'task.json')));
    assert.equal(task.publicTest[0],'node');
    const testFiles = task.publicTest.slice(1).filter(value => value.startsWith('__bench__/'));
    assert.ok(testFiles.length);
    for (const file of testFiles) assert.ok(existsSync(path.join(cwd,file)),`missing staged public test: ${file}`);
    for (const selected of item.selectedAssertions) assert.equal(existsSync(path.join(cwd,selected.fixturePath)),false,'sealed assertion leaked into public stage');
    const result = spawnSync(process.execPath,task.publicTest.slice(1),{cwd,encoding:'utf8',env:{...process.env,NODE_PATH:nodeModules},timeout:20000});
    assert.ifError(result.error);
    assert.equal(result.signal,null);
    assert.equal(result.status,0,result.stdout+'\n'+result.stderr);
  });
}

test('selected excerpts bind to the exact pinned upstream test blobs and named assertions', () => {
  for (const item of manifest.cases) for (const [i, record] of item.selectedAssertions.entries()) {
    assert.equal(record.sourcePath,item.upstreamTestPaths[i]);
    assert.equal(record.fixTestBlob,item.fixTestBlobs[i]);
    const source = readFileSync(path.join(import.meta.dirname,item.caseId,'upstream',record.sourcePath));
    const fixture = readFileSync(path.join(import.meta.dirname,item.caseId,'selected',record.fixturePath));
    const verified = verifySelectedFixture({sourceBytes:source,expectedBlob:item.fixTestBlobs[i],fixtureBytes:fixture,expectedFixtureSha256:record.selectedFixtureSha256,selector:record.selector,names:record.names});
    assert.deepEqual(verified.names,record.names);
  }
});

test('tampered pinned upstream test blob is rejected before selecting assertions', () => {
  for (const item of manifest.cases) {
    const record = item.selectedAssertions[0];
    const source = Buffer.from(readFileSync(path.join(import.meta.dirname,item.caseId,'upstream',record.sourcePath)));
    source[0] ^= 1;
    const fixture = readFileSync(path.join(import.meta.dirname,item.caseId,'selected',record.fixturePath));
    assert.throws(() => verifySelectedFixture({sourceBytes:source,expectedBlob:item.fixTestBlobs[0],fixtureBytes:fixture,expectedFixtureSha256:record.selectedFixtureSha256,selector:record.selector,names:record.names}),/Upstream test blob mismatch/);
  }
});
