import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { checkRules, compileRule, frame, MAX_SLICE_HOPS, openKernel } from './kernel.mjs';
import ts from 'typescript';
import { declarationEntries, rankedSymbols, utf8Prefix } from './context.mjs';
function fixture(t,files) {
  const root=fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(),'cortex-sem-')));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const write=(file,text)=>{const p=path.join(root,file);fs.mkdirSync(path.dirname(p),{recursive:true});fs.writeFileSync(p,text);};
  write('tsconfig.json',JSON.stringify({compilerOptions:{strict:true,lib:['ES5'],skipLibCheck:true}}));
  for(const [p,text] of Object.entries(files))write(p,text);
  return {root,write,read:f=>fs.readFileSync(path.join(root,f),'utf8')};
}

test('anchored semantic slices distinguish homonyms and expand real callers, callees, types and tests by hop',async t=>{
  const {root}=fixture(t,{
    'model.ts':'export interface Point { x: number }\nexport function zero(p:Point){return p.x;}\nexport function value(p:Point){return zero(p);}',
    'other.ts':'export function value(){return false}',
    'calls.ts':"import {value} from './model';\nexport function parent(){return value({x:1})}\nexport function top(){return parent()}",
    'model.test.ts':"import {value} from './model';\nvalue({x:2});\n// value({x:3})",
    'cls.ts':'class A { fn(){return 1} }\nclass B { fn(){return 2} }'
  });
  const k=await openKernel(root);
  assert.equal(k.slice('absent').status,'not-found');
  assert.deepEqual(k.slice('value').candidates.map(c=>c.file).sort(),['model.ts','other.ts']);
  assert.equal(k.slice('fn').status,'ambiguous');
  assert.equal(k.slice('A.fn',0).candidates[0].line,1);
  const q='model.ts#value', s=k.slice(q);
  assert.equal(s.status,'ok');assert.equal(s.candidates[0].column,17);
  assert.ok(s.snippets.some(n=>n.kind==='signature' && n.file==='model.ts' && n.line===3 && /value\(p: Point\): number/.test(n.text)));
  for(const [kind,file,line] of [['definition','model.ts',3],['caller','calls.ts',2],['callee','model.ts',2],['test','model.test.ts',2],['type','model.ts',1]]) assert.ok(s.snippets.some(n=>n.kind===kind && n.file===file && n.line===line),`${kind} @ ${file}:${line}`);
  assert.ok(!s.snippets.some(n=>n.file==='model.test.ts'&&n.line===3));
  assert.ok(!s.snippets.some(n=>n.file==='calls.ts'&&n.line===3));
  assert.ok(k.slice(q,2).snippets.some(n=>n.kind==='caller' && n.file==='calls.ts'&&n.line===3));
  const point=k.slice('calls.ts:2:33',0);assert.deepEqual(point.candidates,s.candidates);assert.deepEqual(point.snippets.map(n=>n.kind),['definition']);
  assert.throws(()=>k.slice(q,4),/hops/);
});

test('rename uses compiler edits across disk files, retaining BOM, CRLF, unrelated names and literal text',async t=>{
  const f=fixture(t,{'a.ts':'\uFEFFexport const total=1;\r\n', 'b.ts':"import {total} from './a';\r\nexport const data={total}; // total\r\nexport const label='total';\r\n", 'independent.ts':'export const total="unchanged";'});
  const k=await openKernel(f.root);
  assert.throws(()=>k.rename('a.ts',0,1,'score'),/positive/);
  assert.throws(()=>k.rename('a.ts',1,14,'x;'),/identifier/);
  assert.throws(()=>k.rename('b.ts',1,1,'x'),/identifier/);
  const originalA=f.read('a.ts'), originalB=f.read('b.ts'), checked=[];
  assert.throws(()=>k.rename('a.ts',1,14,'score',{allowFile:file=>{checked.push(file);return file!=='b.ts';}}),/destination denied/);
  assert.deepEqual(checked,['a.ts','b.ts']);assert.equal(f.read('a.ts'),originalA);assert.equal(f.read('b.ts'),originalB);
  const r=k.rename('a.ts',1,14,'score'); assert.deepEqual(r.files,['a.ts','b.ts']);assert.ok(r.edits>=3);
  assert.equal(f.read('a.ts'),'\uFEFFexport const score=1;\r\n');
  assert.match(f.read('b.ts'),/import \{score\}/);assert.match(f.read('b.ts'),/\{total: score\}; \/\/ total\r\n/);assert.match(f.read('b.ts'),/'total'/);
  assert.equal(f.read('independent.ts'),'export const total="unchanged";');
  assert.equal(k.slice('a.ts#total').status,'not-found');assert.equal(k.slice('a.ts#score').status,'ok');
  assert.deepEqual(k.diagnostics(),[]);
});

test('long-lived service observes same-size edits, new modules, deletion and config errors without reopening',async t=>{
  const f=fixture(t,{'use.ts':"import {n} from './extra';\nexport const a:number=n;"}); const k=await openKernel(f.root);
  assert.ok(k.diagnostics().some(d=>d.code===2307));
  f.write('extra.ts','export const n="1";');assert.ok(k.diagnostics().some(d=>d.code===2322 && d.file==='use.ts' && d.line===2));
  f.write('extra.ts','export const n= 1 ;');assert.deepEqual(k.diagnostics(),[]);
  fs.unlinkSync(path.join(f.root,'extra.ts'));assert.ok(k.diagnostics().some(d=>d.code===2307));
  f.write('tsconfig.json','{"compilerOptions":{"notARealOption":1}}');assert.ok(k.diagnostics().some(d=>d.code===5023));
  f.write('tsconfig.json','{"compilerOptions": {');assert.ok(k.diagnostics().some(d=>d.file==='tsconfig.json' && d.line===1));
});

test('rename rejects absolute and symlink escapes before writing',async t=>{
  const f=fixture(t,{'one.ts':'export const n=1;'}), outside=fixture(t,{'s.ts':'export const n=2;'});
  fs.symlinkSync(outside.root,path.join(f.root,'linked'),'junction');
  const k=await openKernel(f.root);
  for(const file of [path.join(outside.root,'s.ts'),'linked/s.ts','../'+path.basename(outside.root)+'/s.ts'])assert.throws(()=>k.rename(file,1,14,'m'),/repository/);
  assert.equal(outside.read('s.ts'),'export const n=2;');assert.equal(k.slice('n').candidates.length,1);
  await assert.rejects(openKernel(path.join(f.root,'linked')),/symlink/);
});

test('config-free discovery bounds high fan-out slices without returning whole files',async t=>{
  const f=fixture(t,{'main.ts':'export const answer=42;\n'+'void answer;\n'.repeat(120)});
  fs.unlinkSync(path.join(f.root,'tsconfig.json'));
  const k=await openKernel(f.root), slice=k.slice('answer');
  assert.equal(slice.status,'ok');assert.equal(slice.truncated,true);
  assert.ok(slice.snippets.some(n=>n.kind==='reference'));
  assert.ok(slice.snippets.length<=48 && slice.snippets.every(n=>n.text.length<=280));
});

test('frame preserves multibyte pins, selects anchored evidence before hypotheses and excludes raw deltas',async()=>{
  const hypothesis={status:'hypothesis',text:'很长的猜测'.repeat(50)}, verified={status:'verified',anchor:'a.ts:1:14',text:'返回 1'};
  const input={goal:'修复 🦊',invariants:['保持符号 💡'],facts:[hypothesis,verified],slices:[],deltas:[{file:'a.ts',before:'a'.repeat(3000),after:'😀'.repeat(10)}]};
  const result=await frame({...input,budgetBytes:350});assert.deepEqual(result.invariants,input.invariants);assert.deepEqual(result.facts,[verified]);assert.deepEqual(result.deltas,[{file:'a.ts',beforeBytes:3000,afterBytes:40}]);assert.equal(result.omitted.facts,1);
  const size=Buffer.byteLength(JSON.stringify(result));assert.ok(size<=350);assert.deepEqual(await frame({...input,budgetBytes:size}),result);
  await assert.rejects(frame({...input,budgetBytes:20}),/Pinned/);
  const snippets=[{kind:'definition',file:'a.ts',line:1,column:14,text:'export const n=1;'},{kind:'reference',file:'b.ts',line:2,column:3,text:'x'.repeat(5000)}];
  const partial=await frame({goal:'g',slices:[{query:'n',snippets,truncated:false}],budgetBytes:320});assert.deepEqual(partial.slices[0].snippets,snippets.slice(0,1));assert.equal(partial.slices[0].truncated,true);
});

test('compiled AST rules match actual direct/dotted calls and exact module edges, not lookalike text',async t=>{
  const f=fixture(t,{'a.ts':"// console.log(x)\nconst s='console.log(x)';\nconsole . log(s);\nconsole?.log?.(s);\nother.console.log(s);\nstop();\nimport x from 'bad';\nimport 'bad/sub';\nexport * from 'bad';\nvoid import('bad');"});
  const guard=compileRule({id:'logger',example:'console.log(sample);'});assert.deepEqual(guard,{id:'logger',kind:'forbid-call',callee:'console.log'});
  for(const example of ['x(); y();','x[y]();','x(;','/* no call */','class Foo{}'])assert.throws(()=>compileRule({id:'x',example}));
  const v=await checkRules(f.root,[guard,{id:'stop',kind:'forbid-call',callee:'stop'},{id:'mod',kind:'forbid-import',module:'bad',message:'no dependency'}]);
  assert.deepEqual(v.map(r=>[r.ruleId,r.file,r.line]),[3,4,6,7,9,10].map((line,i)=>[["logger","logger","stop","mod","mod","mod"][i],'a.ts',line]));
  assert.equal(v[0].column,1);assert.equal(v.at(-1).message,'no dependency');
  await assert.rejects(checkRules(f.root,[{id:'silent',kind:'typo'}]),/Expected forbid-call/);
});
test('ranked semantic context reaches late TSX stack files and ignores nested locals',async()=>{
  const files=Array.from({length:2050},(_,i)=>`noise/${i}.ts`);
  files[0]='noise/locals.ts';files.push('src/late/target.tsx');
  const texts=new Map([
    ['noise/locals.ts','export function container(){\n'+Array.from({length:3500},(_,i)=>`const targetLocal${i}=${i};`).join('\n')+'\n}\nexport default function(){}'],
    ['src/late/target.tsx','export function repairParser(){\n  return <div/>;\n}\n'],
  ]);
  const root=path.resolve('repo'), stackFile=path.join(root,'src','late','target.tsx');
  const result=await rankedSymbols(root,files,'Repair parser',`Error: ${stackFile}:1:17 - failed`,async(_root,file)=>texts.get(file)??(file.startsWith('noise/')?`export const noise${file.match(/\d+/)?.[0]??'x'}=0;`:''));
  assert.ok(result.some(x=>x.file==='src/late/target.tsx'&&x.symbol==='repairParser'&&x.line===1&&x.column===17&&x.exported));
  assert.equal(result[0].file,'src/late/target.tsx');
  assert.ok(result.some(x=>x.symbol==='container'));
  assert.ok(!result.some(x=>/^targetLocal/.test(x.symbol)));
  assert.ok(!result.some(x=>x.symbol==='export'));
});

test('refresh and ranking retain owner identities and ordinary overload implementation anchors',async()=>{
  const file='parsers.ts', lines=[
    'export function parse(x: number): number;',
    'export function parse(x: string): string;',
    'export function parse(x: number|string){ return x; }',
    'export class First {',
    '  parse(x: string): string;',
    '  parse(x: number): number;',
    '  parse(x: string|number){ return x; }',
    '  constructor(){}',
    '  static {}',
    '}',
    'export class Second {',
    '  parse(x: string){ return x; }',
    '}',
    'declare function resolve(x: number): string;',
    'declare function resolve(x: string): string;',
    'declare class Ambient {',
    '  parse(x: number): string;',
    '  parse(x: string): string;',
    '  static parse(x: string): string;',
    '}',
    'export const Bound = class { parse(){} };',
  ];
  const text=lines.join('\n'), source=ts.createSourceFile(file,text,ts.ScriptTarget.Latest,true);
  const raw=declarationEntries(source,file), ranked=await rankedSymbols('repo',[file],'Fix Second.parse','',async()=>text);
  const anchors=list=>list.filter(e=>e.symbol==='parse'||e.symbol==='resolve').sort((a,b)=>a.line-b.line).map(e=>[e.symbol,e.container,e.line,e.column]);
  const expected=[['parse',undefined,3,17],['parse','First',7,3],['parse','Second',12,3],['resolve',undefined,14,18],['parse','Ambient',17,3],['parse','Ambient',19,10],['parse','Bound',21,30]];
  assert.deepEqual(anchors(raw),expected);assert.deepEqual(anchors(ranked),expected);
  assert.equal(ranked.find(e=>e.symbol==='parse').container,'Second');
  assert.ok(!raw.some(e=>['constructor','static','class'].includes(e.symbol)));
  for(const entry of raw)assert.equal(text.slice(entry._start,entry._start+entry.symbol.length),entry.symbol);
});

test('ranked context keeps distinct case-sensitive file names on case-sensitive platforms',async()=>{
  const result=await rankedSymbols('repo',['src/A.ts','src/a.ts'],'','',async(_root,file)=>`export const ${file.endsWith('A.ts')?'Upper':'lower'}=1;`);
  if(process.platform==='win32')assert.equal(result.length,1);
  else assert.deepEqual(result.map(x=>x.file).sort(),['src/A.ts','src/a.ts']);
});

test('UTF-8 prefixes stop only at complete scalars without exceeding byte budget',()=>{
  const text='Aé水🦊Z';
  assert.equal(utf8Prefix(text,0),'');assert.equal(utf8Prefix(text,1),'A');assert.equal(utf8Prefix(text,3),'Aé');
  assert.equal(utf8Prefix(text,6),'Aé水');assert.equal(utf8Prefix(text,11),text);
  for(let budget=0;budget<=10;budget++)assert.ok(Buffer.byteLength(utf8Prefix(text,budget),'utf8')<=budget);
  assert.throws(()=>utf8Prefix('\uD800',10),/surrogate/);
});

test('CLI enforces the shared semantic slice hop range 0 through 3',t=>{
  assert.equal(MAX_SLICE_HOPS,3);
  const f=fixture(t,{'main.ts':'export const answer=42;'});
  const cli=fileURLToPath(new URL('./cli.mjs',import.meta.url));
  const help=spawnSync(process.execPath,[cli,'--help'],{cwd:path.dirname(cli),encoding:'utf8',timeout:5000});
  assert.equal(help.status,0);assert.match(help.stdout,/--hops 0\.\.3/);
  for(const hops of [0,3]) {
    const result=spawnSync(process.execPath,[cli,'slice',f.root,'answer','--hops',String(hops)],{cwd:path.dirname(cli),encoding:'utf8',timeout:5000});
    assert.equal(result.status,0,result.stderr);assert.equal(JSON.parse(result.stdout).status,'ok');
  }
  for(const hops of [4,8]) {
    const result=spawnSync(process.execPath,[cli,'slice',f.root,'answer','--hops',String(hops)],{cwd:path.dirname(cli),encoding:'utf8',timeout:5000});
    assert.equal(result.status,1);assert.match(result.stderr,/integer from 0 to 3/);
  }
});
test('replaceDeclaration changes one full declaration while preserving identity, container and adjacent source',async t=>{
  const f=fixture(t,{'decl.ts':'export function transform(value: string): string { return value; }\nexport const adjacent = 7;\nexport class Parser {\n  parse(input: string): string { return input; }\n  keep(): number { return 1; }\n}'}),k=await openKernel(f.root);
  const original=f.read('decl.ts'),originalFn=original.slice(0,original.indexOf('\n'));
  const longLiteral='x'.repeat(700),replacement=`export function transform(value: string): string {\n  const message = '${longLiteral}';\n  return value.toUpperCase() + message;\n}`;
  const result=k.replaceDeclaration('decl.ts',1,originalFn.indexOf('transform')+1,replacement);
  assert.deepEqual(result.declaration,{symbol:'transform',kind:'function',line:1,column:17});assert.equal(result.edits,1);
  assert.ok(Buffer.byteLength(replacement,'utf8')>280);assert.ok(f.read('decl.ts').startsWith(replacement+'\nexport const adjacent = 7;'));
  const methodLine=f.read('decl.ts').split('\n').findIndex(line=>line.includes('parse(input'))+1,methodColumn=f.read('decl.ts').split('\n')[methodLine-1].indexOf('parse')+1;
  const method=k.replaceDeclaration('decl.ts',methodLine,methodColumn,'parse(input: string): string { return input.trim(); }');
  assert.equal(method.declaration.container,'Parser');assert.equal(method.declaration.symbol,'parse');
  assert.match(f.read('decl.ts'),/parse\(input: string\): string \{ return input\.trim\(\); \}/);
});

test('replaceDeclaration rejects parse injection, changed identity, overload boundary and denied destinations before writing',async t=>{
  const f=fixture(t,{'decl.ts':'export function stable(x: number): number { return x; }\nexport const neighbor = 1;'}),k=await openKernel(f.root),original=f.read('decl.ts');
  const col=original.split('\n')[0].indexOf('stable')+1;
  for(const replacement of ['export function other(x: number): number { return x; }','export function stable(x: number): number { return x; }\nexport const injected=2;','export function stable(x: number): number;'])assert.throws(()=>k.replaceDeclaration('decl.ts',1,col,replacement));
  assert.throws(()=>k.replaceDeclaration('decl.ts',1,col,'export function stable(x:number){return x}',{allowFile:()=>false}),/destination denied/);
  assert.equal(f.read('decl.ts'),original);
  assert.throws(()=>k.replaceDeclaration('decl.ts',1,col,'export function stable(x:number){return x}',{allowFile:()=>1}),/return a boolean/);
  assert.equal(f.read('decl.ts'),original);
});

test('quickFixes are current compiler text fixes with stable ids and transactional application',async t=>{
  const f=fixture(t,{'broken.ts':'missingName();\nexport const stable=1;\n'}),k=await openKernel(f.root),original=f.read('broken.ts');
  const diagnostic=k.diagnostics().find(item=>item.code===2304&&item.file==='broken.ts');assert.ok(diagnostic);
  const first=k.quickFixes('broken.ts',diagnostic.line,diagnostic.column,diagnostic.code);
  const second=k.quickFixes('broken.ts',diagnostic.line,diagnostic.column,diagnostic.code);
  assert.ok(first.some(fix=>fix.fixName==='fixMissingFunctionDeclaration'));
  assert.deepEqual(first.map(fix=>fix.id),second.map(fix=>fix.id));
  const fix=first.find(item=>item.fixName==='fixMissingFunctionDeclaration');
  assert.throws(()=>k.applyQuickFix('broken.ts',diagnostic.line,diagnostic.column,diagnostic.code,fix.id,{allowFile:()=>false}),/destination denied/);
  assert.equal(f.read('broken.ts'),original);
  const result=k.applyQuickFix('broken.ts',diagnostic.line,diagnostic.column,diagnostic.code,fix.id,{allowFile:file=>file==='broken.ts'});
  assert.deepEqual(result,{files:['broken.ts'],edits:1,id:fix.id});assert.match(f.read('broken.ts'),/function missingName\(\)/);assert.deepEqual(k.diagnostics(),[]);
  assert.throws(()=>k.applyQuickFix('broken.ts',diagnostic.line,diagnostic.column,diagnostic.code,fix.id),/stale|unavailable/);
  assert.deepEqual(k.quickFixes('broken.ts',2,1,2304),[]);
});
