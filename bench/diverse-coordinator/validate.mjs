// Offline coordinator; validates trusted historical source and test snapshots, not agent submissions.
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {createRequire} from 'node:module';
import {cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {publicInput} from '../blind/input.mjs';
import {verifySelectedFixture} from './provenance.mjs';
const here = import.meta.dirname, bench = path.dirname(here), require = createRequire(import.meta.url);
const ts = require('typescript');
if (ts.version !== '5.9.3') throw Error('Expected TypeScript 5.9.3');
const nodeModules = path.dirname(path.dirname(require.resolve('typescript/package.json')));
const manifest = JSON.parse(readFileSync(path.join(bench,'diverse-manifest.json')));
const inputs = JSON.parse(readFileSync(path.join(bench,'diverse-inputs.json')));
const [, , only] = process.argv;
if (only && !inputs.cases.some(c => c.caseId === only)) throw Error('Unknown case ID');
const checked = (file,hash) => {
  const bytes = readFileSync(file);
  if (createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex') !== hash) throw Error('Unexpected source: '+file);
  return bytes;
};
const verifyParentSources = (cwd,item) => item.sourcePaths.map((p,i) => {
  checked(path.join(cwd,p),item.parentSourceBlobs[i]);
  return {path:p,blob:item.parentSourceBlobs[i]};
});
const run = (cwd,args) => {
  const r = spawnSync(process.execPath,args,{cwd,encoding:'utf8',env:{...process.env,NODE_PATH:nodeModules},timeout:20000});
  if (r.error || r.signal || r.status === null) throw r.error || Error('Child did not exit normally.');
  return r;
};
function verifyTestProvenance(item) {
  if (item.selectedAssertions?.length !== item.upstreamTestPaths.length) throw Error('Missing selected-test provenance: '+item.caseId);
  const fixtures = [];
  for (const [i,p] of item.upstreamTestPaths.entries()) {
    const record = item.selectedAssertions[i];
    if (record.sourcePath !== p || record.fixTestBlob !== item.fixTestBlobs[i]) throw Error('Selected-test source binding mismatch: '+p);
    const upstream = readFileSync(path.join(here,item.caseId,'upstream',p));
    const selectedPath = path.join(here,item.caseId,'selected',record.fixturePath);
    const fixture = readFileSync(selectedPath);
    verifySelectedFixture({sourceBytes:upstream,expectedBlob:item.fixTestBlobs[i],fixtureBytes:fixture,expectedFixtureSha256:record.selectedFixtureSha256,selector:record.selector,names:record.names});
    fixtures.push(record.fixturePath);
  }
  const combined = createHash('sha256');
  for (const fixture of fixtures) combined.update(readFileSync(path.join(here,item.caseId,'selected',fixture)));
  if (combined.digest('hex') !== item.selectedSha256) throw Error('Selected assertion bundle changed: '+item.caseId);
  return item.selectedAssertions.map(x => ({sourcePath:x.sourcePath,fixTestBlob:x.fixTestBlob,selector:x.selector,names:x.names,selectedFixtureSha256:x.selectedFixtureSha256}));
}
function publicSourcePaths(argv) {
  return argv.slice(1).filter(arg => arg.startsWith('__bench__/'));
}
function runPublicTest(cwd,task) {
  if (task.publicTest[0] !== 'node') throw Error('Public task must use the pinned Node runtime as its executable.');
  const sources = publicSourcePaths(task.publicTest);
  if (!sources.length || sources.some(p => path.isAbsolute(p) || p.split(/[\\/]/).includes('..') || !existsSync(path.join(cwd,p)))) throw Error('A public test source is missing from the staged workspace.');
  const result = run(cwd,task.publicTest.slice(1));
  if (result.status !== 0) throw Error('Public smoke test failed: '+result.stdout+result.stderr);
  return {argv:task.publicTest,sourcePaths:sources,exitCode:result.status};
}
const results = [], recordedAt = new Date().toISOString();
for (const item of manifest.cases.filter(c => !only || c.caseId === only)) {
  const {caseId:id} = item, input = inputs.cases.find(c => c.caseId === id), temp = mkdtempSync(path.join(os.tmpdir(),'public-regression-'));
  try {
    const assertionProvenance = verifyTestProvenance(item), taskPath = path.join(bench,input.taskPath);
    const publicStage = path.join(temp,'public-only');
    const publicBinding = await publicInput(path.join(bench,input.sourcePath),taskPath,input.expected.inputSha256,publicStage);
    const publicCwd = path.join(publicStage,'work'), publicTask = JSON.parse(readFileSync(path.join(publicStage,'task.json')));
    const verifiedPublicSources = verifyParentSources(publicCwd,item);
    const publicTest = runPublicTest(publicCwd,publicTask);
    const phases = {};
    for (const phase of ['parent','fix']) {
      const stage = path.join(temp,phase), binding = await publicInput(path.join(bench,input.sourcePath),taskPath,input.expected.inputSha256,stage), cwd = path.join(stage,'work');
      if (binding.inputSha256 !== publicBinding.inputSha256) throw Error('Fresh stage differs from public task binding.');
      const task = JSON.parse(readFileSync(path.join(stage,'task.json')));
      const verifiedParentSources = verifyParentSources(cwd,item);
      let verifiedFixSources = [];
      if (phase === 'fix') {
        const fixes = item.sourcePaths.map((p,i) => ({path:p,bytes:checked(path.join(here,id,'fix',p),item.fixSourceBlobs[i])}));
        for (const fix of fixes) writeFileSync(path.join(cwd,fix.path),fix.bytes);
        verifiedFixSources = fixes.map(({path,bytes}) => ({path,blob:createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex')}));
      }
      const smoke = runPublicTest(cwd,task);
      const selected = item.selectedAssertions.map(x => x.fixturePath);
      for (const p of selected) {
        const target = path.join(cwd,p);
        mkdirSync(path.dirname(target),{recursive:true});
        cpSync(path.join(here,id,'selected',p),target);
      }
      const result = {publicTest:smoke};
      if (['diverse-002','diverse-003'].includes(id)) {
        const opts = {strict:true,noEmit:true,skipLibCheck:true,allowImportingTsExtensions:true,target:ts.ScriptTarget.ESNext,module:ts.ModuleKind.ESNext,moduleResolution:ts.ModuleResolutionKind.Bundler,types:[]};
        const program = ts.createProgram(selected.map(p => path.join(cwd,p)),opts);
        result.diagnostics = ts.getPreEmitDiagnostics(program).map(d => ({path:d.file ? path.relative(cwd,d.file.fileName).split(path.sep).join('/') : null,line:d.file && d.start !== undefined ? d.file.getLineAndCharacterOfPosition(d.start).line+1:null,code:d.code,message:ts.flattenDiagnosticMessageText(d.messageText,' ')}));
        if (result.diagnostics.some(d => !selected.includes(d.path))) throw Error('Non-consumer diagnostic: '+JSON.stringify(result.diagnostics));
        if (phase === 'parent' && selected.some(p => !result.diagnostics.some(d => d.path === p && d.code === item.expectedParentDiagnosticCode))) throw Error('Missing expected parent type failure: '+id);
      }
      if (id !== 'diverse-002') {
        const r = run(cwd,[path.join(here,'runtime.mjs'),id,...selected]);
        if (![0,1].includes(r.status) || !r.stdout.trim()) throw Error('Runtime harness failure: '+r.stderr+r.stdout);
        result.runtime = JSON.parse(r.stdout);
        if (r.status !== Number(result.runtime.failedTests.length > 0)) throw Error('Unexplained runtime exit');
        if (result.runtime.tests !== item.expectedRuntime.tests || (!result.runtime.failedTests.length && result.runtime.assertions !== item.expectedRuntime.assertionsOnPass)) throw Error('Incomplete selected runtime oracle: '+id);
      }
      result.passed = !result.diagnostics?.length && !result.runtime?.failedTests.length;
      result.sourceBlobsVerified = {parent:verifiedParentSources,fix:verifiedFixSources};
      phases[phase] = result;
    }
    const redGreen = !phases.parent.passed && phases.fix.passed;
    results.push({caseId:id,inputSha256:publicBinding.inputSha256,publicSourceBlobsVerified:verifiedPublicSources,publicTest,assertionProvenance,phases,redGreen});
    if (!redGreen) process.exitCode = 1;
  } finally { rmSync(temp,{recursive:true,force:true}); }
}
console.log(JSON.stringify({schemaVersion:1,recordedAt,scope:'Public smoke command verified in a fresh digest-checked stage before coordinator-only selected assertions are injected into separate fresh parent/fix oracle workspaces; no agent runs.',node:process.version,typescript:ts.version,cases:results},null,2));
