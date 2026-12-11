// Coordinator-only. Regenerate selected fixture sources from the original fix test blobs.
// Usage: node bench/diverse-coordinator/extract.mjs CASE_ID UPSTREAM_FIX_CHECKOUT EMPTY_OUTPUT_DIR
import ts from 'typescript';
import {readFileSync, mkdirSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {gitBlob, sha256} from './provenance.mjs';
const [id, root, output] = process.argv.slice(2);
const manifest = JSON.parse(readFileSync(new URL('../diverse-manifest.json', import.meta.url)));
const item = manifest.cases.find(c => c.caseId === id);
if (!item || !root || !output) throw Error('Expected CASE_ID UPSTREAM_FIX_CHECKOUT EMPTY_OUTPUT_DIR');
const spec = {
  'diverse-001': [
    ['getDotPath', 'test', ['should return the dot path of an empty key','should return the dot path with a leading empty key','should return the dot path with multiple leading empty keys','should return the dot path with a trailing empty key','should return the dot path with a leading index of zero']],
    ['flatten', 'test', ['should return nested error with empty key','should return nested errors with leading empty keys']],
  ],
  'diverse-002': [['omit', 'describe', ['objectWithRestAsync with async rest']], ['pick', 'describe', ['objectWithRestAsync with async rest']]],
  'diverse-003': [['stream', 'it', ['Check stream Response if error occurred with a sync onError']], ['streamSSE', 'it', ['Check stream Response if error occurred with a sync onError']]],
  'diverse-004': [['SuperJSON', 'test', ['restores multiple referentially equal values inside the same Set','restores multiple referentially equal keys inside the same Map']]],
}[id];
mkdirSync(output, {recursive:true});
const provenance = [];
for (const [i,p] of item.upstreamTestPaths.entries()) {
  const [symbol,selector,names] = spec[i];
  const raw = readFileSync(path.join(root,p));
  const blob = gitBlob(raw);
  if (blob !== item.fixTestBlobs[i]) throw Error('Unexpected upstream test blob: ' + p);
  const file = ts.createSourceFile(p,raw.toString('utf8'),ts.ScriptTarget.Latest,true,p.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const selected = new Map(); let setup;
  function visit(node) {
    if (ts.isVariableStatement(node) && node.declarationList.declarations.some(d => d.name.getText() === 'commonIssueInfo')) setup = node.getText();
    if (ts.isExpressionStatement(node) && ts.isCallExpression(node.expression)) {
      const call = node.expression, name = call.arguments[0];
      if (call.expression.getText(file) === selector && name && ts.isStringLiteral(name) && names.includes(name.text)) {
        if (selected.has(name.text)) throw Error('Duplicate selection: ' + name.text);
        selected.set(name.text,node.getText(file));
      }
    }
    ts.forEachChild(node,visit);
  }
  visit(file);
  if (selected.size !== names.length) throw Error('Missing selected tests: ' + p);
  let imports = '';
  if (id === 'diverse-002') {
    imports = file.statements.filter(s => ts.isImportDeclaration(s) && s.moduleSpecifier.text !== 'vitest').map(s => s.getText(file)).join('\n');
    imports += `\ndeclare function test(name: string, fn: () => void): void;\ndeclare const describe: typeof test;\ntype Equal<A,B> = (<T>()=>T extends A ? 1:2) extends (<T>()=>T extends B ? 1:2) ? true : false;\ndeclare function expectTypeOf<T>(value?: T): { toEqualTypeOf<U>(...mismatch: Equal<T,U> extends true ? [] : [never]): void };`;
  } else {
    if (id === 'diverse-001') imports = `import { ${symbol} } from './${symbol}.ts';\n` + (setup ?? '');
    if (id === 'diverse-003') imports = `import { ${symbol} } from './index.ts';\nimport { Context } from '../../context.ts';\nconst c = new Context(new Request('http://localhost/'));`;
    if (id === 'diverse-004') imports = `import SuperJSON from './index.ts';`;
    imports += '\ndeclare function expect(value: unknown): { toBe(value: unknown): void; toStrictEqual(value: unknown): void; toEqual(value: unknown): void };\ndeclare function test(name: string, fn: () => unknown): void;\ndeclare const it: typeof test;';
  }
  const fixturePath = path.join(path.dirname(p),path.basename(p).replace(/\.test.*$/,'.selected.ts'));
  const fixture = Buffer.from(imports + '\n' + names.map(n => selected.get(n)).join('\n') + '\n');
  const filename = path.join(output,fixturePath);
  mkdirSync(path.dirname(filename),{recursive:true});
  writeFileSync(filename,fixture,{flag:'wx'});
  provenance.push({sourcePath:p,fixTestBlob:blob,selector,names,fixturePath:fixturePath.split(path.sep).join('/'),selectedFixtureSha256:sha256(fixture)});
}
writeFileSync(path.join(output,'provenance.json'),JSON.stringify({caseId:id,assertions:provenance},null,2)+'\n',{flag:'wx'});
