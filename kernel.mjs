import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import ts from 'typescript';
import { declarationEntries } from './context.mjs';

const extensions = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'];
const lib = path.dirname(ts.getDefaultLibFilePath({}));
const fold = ts.sys.useCaseSensitiveFileNames ? s => s : s => s.toLowerCase();
const slash = s => s.split(path.sep).join('/');
const within = (base, file) => { const r = path.relative(base, file); return !path.isAbsolute(r) && r !== '..' && !r.startsWith('..' + path.sep); };
const rootOf = repo => {
  const root = path.resolve(repo);
  if (fold(fs.realpathSync.native(root)) !== fold(root) || !fs.statSync(root).isDirectory()) throw Error('Expected a real repository directory, not a symlink');
  return root;
};
const sameReal = p => { try { return fold(fs.realpathSync.native(p)) === fold(path.resolve(p)); } catch (e) { if (['ENOENT', 'ENOTDIR', 'ELOOP'].includes(e.code)) return false; throw e; } };
const projectSource = (root, p) => within(root, p) && !slash(path.relative(root, p)).split('/').some(s => s === 'node_modules' || s === '.git');
function targetPath(root, file) {
  if (typeof file !== 'string' || !file) throw TypeError('Expected a project file');
  const p = path.resolve(root, file);
  if (!projectSource(root, p) || (process.platform === 'win32' && /[:]/.test(p.slice(path.parse(p).root.length))) || !sameReal(p)) throw Error('Not a real, in-repository source: ' + file);
  return p;
}
function entries(dir) {
  const files = [], directories = [];
  if (sameReal(dir)) for (const e of fs.readdirSync(dir, {withFileTypes:true})) {
    if (e.isFile()) files.push(e.name);
    else if (e.isDirectory() && e.name !== '.git') directories.push(e.name);
  }
  return {files, directories};
}
function reader(root) {
  const allowed = f => within(root, f) || within(lib, f);
  const projectEntries = p => within(root,p) ? entries(p) : {files:[],directories:[]};
  const readDirectory = (dir, exts, exclude, include, depth) => !within(root, path.resolve(dir)) ? [] : ts.matchFiles(dir, exts, exclude, include, ts.sys.useCaseSensitiveFileNames, root, depth, projectEntries, x => x);
  const is = (p, directory) => allowed(p) && sameReal(p) && (directory ? fs.statSync(p).isDirectory() : fs.statSync(p).isFile());
  const fileExists = p => is(path.resolve(p), false);
  const readFile = p => fileExists(p) ? ts.sys.readFile(p) : undefined;
  return {readDirectory, fileExists, readFile, directoryExists: p => is(path.resolve(p), true), getDirectories: p => allowed(p) ? entries(p).directories : [], useCaseSensitiveFileNames:ts.sys.useCaseSensitiveFileNames};
}
function config(root, io) {
  const cfg = ['tsconfig.json', 'jsconfig.json'].map(f => slash(path.join(root,f))).find(f => fs.lstatSync(f,{throwIfNoEntry:false}));
  if (!cfg) return {options:{target:ts.ScriptTarget.ES2022, module:ts.ModuleKind.NodeNext, moduleResolution:ts.ModuleResolutionKind.NodeNext, allowJs:true, checkJs:true, skipLibCheck:true, noEmit:true}, fileNames:io.readDirectory(root,extensions,['**/node_modules/**'],['**/*']), errors:[]};
  if (!io.fileExists(cfg)) throw Error('Unsafe project configuration: ' + cfg);
  const src = ts.readJsonConfigFile(cfg, io.readFile);
  const parsed = ts.parseJsonSourceFileConfigFileContent(src,io,root,undefined,cfg);
  parsed.errors = [...src.parseDiagnostics, ...parsed.errors];
  parsed.fileNames = parsed.fileNames.filter(f => {
    if (projectSource(root, f) && (!fs.existsSync(f) || sameReal(f))) return true;
    parsed.errors.push({code:90001,category:ts.DiagnosticCategory.Error,messageText:'Project input is outside the editable repository or is a symlink: ' + f});
    return false;
  });
  return parsed;
}
const stamp = p => { const s = fs.statSync(p,{throwIfNoEntry:false,bigint:true}); return s?.isFile() ? `${s.ino}/${s.size}/${s.mtimeNs}/${s.ctimeNs}` : ''; };
function session(root) {
  const io = reader(root), cache = new Map(), probes = new Map();
  let parsed, structure, service, generation = 0;
  const canonical = f => fold(path.resolve(f));
  const record = f => {
    const key = canonical(f);
    let r = cache.get(key);
    if (!r) {
      const text = io.readFile(f);
      if (text === undefined) return;
      r = {file:f,stamp:stamp(f),snapshot:ts.ScriptSnapshot.fromString(text),version:1}; cache.set(key,r);
    }
    return r;
  };
  const probe = (p, directory = false) => {
    const present = directory ? io.directoryExists(p) : io.fileExists(p);
    if (within(root,p)) probes.set(canonical(p), {p,directory,present});
    return present;
  };
  const host = {...io, useCaseSensitiveFileNames:() => ts.sys.useCaseSensitiveFileNames, getCompilationSettings:() => parsed.options, getScriptFileNames:() => parsed.fileNames, getProjectReferences:() => parsed.projectReferences,
    getScriptVersion:f => String(record(f)?.version ?? 0), getScriptSnapshot:f => record(f)?.snapshot,
    getCurrentDirectory:() => root, getDefaultLibFileName:o => ts.getDefaultLibFilePath(o), getProjectVersion:() => String(generation),
    fileExists:p => probe(p), directoryExists:p => probe(p,true), readFile:f => { const s = record(f)?.snapshot; return s?.getText(0,s.getLength()); }, realpath:p => p};
  function refresh() {
    parsed = config(root,io);
    // Compiler option objects can include the config source tree; its text is sufficient here.
    const {configFile, ...options} = parsed.options;
    const shape = JSON.stringify([options,parsed.fileNames,parsed.projectReferences?.map(r => r.path)]);
    let reset = structure !== shape, dirty = reset;
    for (const [k,r] of cache) {
      if (!within(root,r.file)) continue; // Installed compiler libraries are immutable during a session.
      const s = sameReal(r.file) ? stamp(r.file) : '';
      if (s === r.stamp) continue;
      dirty = true;
      if (!s) { cache.delete(k); reset = true; continue; }
      const text = io.readFile(r.file);
      r.snapshot = ts.ScriptSnapshot.fromString(text); r.stamp = s; r.version++;
      if (r.file.endsWith('.json')) reset = true;
    }
    if (!reset) for (const {p,directory,present} of probes.values()) {
      if ((directory ? io.directoryExists(p) : io.fileExists(p)) !== present) { reset = true; break; }
    }
    if (dirty || reset) generation++;
    if (reset) { service?.dispose(); probes.clear(); service = ts.createLanguageService(host); structure = shape; }
    return {service,program:service.getProgram(),errors:parsed.errors};
  }
  return refresh;
}
function place(root, sf, pos) {
  const {line,character} = sf.getLineAndCharacterOfPosition(pos);
  return {file:slash(path.relative(root,sf.fileName)),line:line+1,column:character+1};
}
function position(sf,line,column) {
  if (!Number.isSafeInteger(line) || line < 1 || !Number.isSafeInteger(column) || column < 1) throw RangeError('Expected positive, 1-based line and column');
  const starts = sf.getLineStarts();
  const pos = starts[line-1] + column-1;
  if (!Number.isSafeInteger(pos) || pos >= (starts[line] ?? sf.text.length) || /[\r\n]/.test(sf.text[pos])) throw RangeError('Position outside source line');
  return pos;
}
const idPattern = /^[$_\p{ID_Start}][$\u200C\u200D_\p{ID_Continue}]*$/u;
const dotted = s => typeof s === 'string' && s.split('.').every(part => idPattern.test(part));
function symbolAt(checker,node) {
  const s = checker.getSymbolAtLocation(node);
  return s && (s.flags & ts.SymbolFlags.Alias) ? checker.getAliasedSymbol(s) : s;
}
const declName = d => d.name ?? d;
const testFile = /(?:^|\/)(?:__tests__|tests?)(?:\/)|(?:^|[.\/-])(?:test|spec)\.[cm]?[jt]sx?$/i;
export const MAX_SLICE_HOPS = 3;
const snippetCap = 48, candidateCap = 16, windowWidth = 280;
// Selectors: `identifier`, `Class.method`, `src/x.ts#identifier` (or #Class.method),
// and `src/x.ts:line:column`. Coordinates are 1-based UTF-16 code units (TypeScript convention).
function makeSlice(root, {service,program}, query, hops) {
  if (typeof query !== 'string' || !query.length || query.length > 1024) throw TypeError('Expected a selector of 1–1024 characters');
  if (!Number.isSafeInteger(hops) || hops < 0 || hops > MAX_SLICE_HOPS) throw RangeError(`hops must be 0–${MAX_SLICE_HOPS}`);
  const checker = program.getTypeChecker(), matches = new Map();
  const result = {query,status:'not-found',candidates:[],snippets:[],truncated:false};
  const local = sf => sf && projectSource(root,path.resolve(sf.fileName)) && sameReal(path.resolve(sf.fileName));
  const source = p => program.getSourceFile(p);
  const addMatch = node => {
    const s = symbolAt(checker,node), decl = s?.declarations?.find(d => local(d.getSourceFile()));
    if (decl && !matches.has(s)) matches.set(s, declName(decl));
  };
  const coord = /^(.*):(\d+):(\d+)$/.exec(query);
  if (coord) {
    const sf = source(targetPath(root,coord[1]));
    if (sf) { const pos = position(sf,+coord[2],+coord[3]); const n = ts.getTokenAtPosition(sf,pos); if (pos >= n.getStart(sf)) addMatch(n); }
  } else {
    const sep = query.lastIndexOf('#'), file = sep < 0 ? undefined : targetPath(root,query.slice(0,sep)), qualified = query.slice(sep+1);
    if (!dotted(qualified)) throw TypeError('Expected identifier, path#identifier or path:line:column');
    const parts = qualified.split('.'), name = parts.pop();
    for (const item of service.getNavigateToItems(name,undefined,file,true)) {
      if (item.name !== name || (file && fold(path.resolve(item.fileName)) !== fold(file))) continue;
      const sf = source(item.fileName); if (!local(sf)) continue;
      const tok = ts.getTokenAtPosition(sf,item.textSpan.start);
      // NavigateTo reports declaration spans (often beginning at `export`), not name spans.
      let decl = tok;
      while (decl && !(decl.name?.getText(sf) === name)) decl = decl.parent;
      if (!decl) continue;
      if (parts.length) {
        const containers = []; for (let n = decl.parent; n; n=n.parent) if (n.name) containers.unshift(n.name.getText(sf));
        if (containers.slice(-parts.length).join('.') !== parts.join('.')) continue;
      }
      addMatch(decl.name);
      if (matches.size > candidateCap) { result.truncated = true; break; }
    }
  }
  for (const [s,n] of matches) {
    if (result.candidates.length === candidateCap) break;
    result.candidates.push({name:s.getName(),...place(root,n.getSourceFile(),n.getStart())});
  }
  if (matches.size !== 1) { if (matches.size) result.status='ambiguous'; return result; }
  result.status = 'ok';
  const seen = new Set(), seenSnips = new Set(), queue = [];
  function enqueue(s,depth) {
    if (!s || seen.has(s) || !s.declarations?.some(d=>local(d.getSourceFile()))) return;
    if (queue.length >= snippetCap) {result.truncated=true;return;}
    seen.add(s); queue.push([s,depth]);
  }
  function emit(kind,sf,pos,label) {
    if (!local(sf)) return;
    const key = `${kind}:${sf.fileName}:${pos}`; if (seenSnips.has(key)) return;
    if (result.snippets.length >= snippetCap) {result.truncated=true;return;}
    const at = place(root,sf,pos);
    let text;
    if (label !== undefined) text = label.length > windowWidth ? label.slice(0,windowWidth-1)+'…' : label;
    else {
      const starts=sf.getLineStarts(), lo=Math.max(starts[at.line-1],pos-Math.floor(windowWidth/3));
      text=sf.text.slice(lo,Math.min(starts[at.line] ?? sf.text.length,lo+windowWidth)).trim();
    }
    seenSnips.add(key); result.snippets.push({kind,...at,text});
  }
  const emitNode = (kind,n) => emit(kind,n.getSourceFile(),n.getStart());
  enqueue(matches.keys().next().value,0);
  for (let i=0;i<queue.length && !result.truncated;i++) {
    const [s,depth] = queue[i];
    for (const d of s.declarations) {
      const sf = d.getSourceFile(); if (!local(sf)) continue;
      const name = declName(d); emitNode('definition', name);
      if (depth >= hops) continue;
      const start = name.getStart(sf);
      const signature = service.getQuickInfoAtPosition(sf.fileName,start)?.displayParts;
      if (signature?.length) emit('signature',sf,start,ts.displayPartsToString(signature));
      for (const td of service.getTypeDefinitionAtPosition(sf.fileName,start) ?? []) {
        const t = source(td.fileName); if (local(t) && !(t===sf && td.textSpan.start===start)) emit('type',t,td.textSpan.start);
      }
      function visit(n) {
        if (result.truncated || (n!==d && ts.isFunctionLike(n))) return;
        if (ts.isCallExpression(n) || ts.isNewExpression(n) || ts.isTypeReferenceNode(n)) {
          const isType = ts.isTypeReferenceNode(n), target = isType ? n.typeName : n.expression;
          const symbol = symbolAt(checker,ts.isPropertyAccessExpression(target) ? target.name : ts.isQualifiedName(target) ? target.right : target);
          for (const t of symbol?.declarations ?? []) if (local(t.getSourceFile())) emitNode(isType?'type':'callee',declName(t));
          enqueue(symbol,depth+1);
        }
        ts.forEachChild(n,visit);
      }
      // Include bodies of arrow/function-expression initializers assigned to variables.
      visit(d.initializer && ts.isFunctionLike(d.initializer) ? d.initializer.body ?? d : d);
      for (const group of service.findReferences(sf.fileName,start) ?? []) {
        for (const ref of group.references) {
          const rf = source(ref.fileName); if (!local(rf) || ref.isDefinition || (rf===sf && ref.textSpan.start===start)) continue;
          const n = ts.getTokenAtPosition(rf,ref.textSpan.start);
          let e = n; if (ts.isPropertyAccessExpression(e.parent) && e.parent.name===e) e=e.parent;
          const call = (ts.isCallExpression(e.parent) || ts.isNewExpression(e.parent)) && e.parent.expression === e;
          emit(testFile.test(slash(path.relative(root,rf.fileName)))?'test':call?'caller':'reference',rf,ref.textSpan.start);
          if (call) {
            for (let ancestor = e.parent; ancestor; ancestor=ancestor.parent) if (ts.isFunctionLike(ancestor)) {
              const owner = ancestor.name ?? ancestor.parent?.name;
              if (owner) enqueue(symbolAt(checker,owner),depth+1);
              break;
            }
          }
          if (result.truncated) break;
        }
        if (result.truncated) break;
      }
    }
  }
  return result;
}

const MAX_EDIT_FILE_BYTES=8*1024*1024;

function allowFileCallback(options){
  if(options===undefined)return()=>true;
  if(!options||typeof options!=='object'||typeof options.allowFile!=='function')throw TypeError('options.allowFile must be a function');
  return options.allowFile;
}

function compilerChanges(root,program,changes,options){
  const allowFile=allowFileCallback(options),ordered=[...changes.entries()].map(([file,edits])=>({file:targetPath(root,file),edits}));
  const destinations=ordered.map(item=>slash(path.relative(root,item.file))).sort();
  const permitted=destinations.map(relative=>{const result=allowFile(relative);if(typeof result!=='boolean')throw TypeError('options.allowFile must return a boolean');return{relative,allowed:result};});
  const denied=permitted.find(item=>!item.allowed);if(denied)throw Error('Edit destination denied: '+denied.relative);
  const plans=[];
  for(const item of ordered){
    const info=fs.lstatSync(item.file);
    if(!info.isFile()||info.isSymbolicLink())throw Error('Edit target is not a regular file: '+item.file);
    if(info.size>MAX_EDIT_FILE_BYTES)throw Error('Edit target exceeds the 8 MiB safety limit: '+item.file);
    const original=fs.readFileSync(item.file),bom=original.subarray(0,3).equals(Buffer.from([239,187,191]));
    const text=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bom?original.subarray(3):original);
    if(text!==program.getSourceFile(item.file)?.text)throw Error('Stale or unsupported source encoding: '+item.file);
    const edits=item.edits.map(edit=>({start:edit.start??edit.textSpan?.start,length:edit.length??edit.textSpan?.length,newText:edit.newText??`${edit.prefixText??''}${edit.replacement??''}${edit.suffixText??''}`})).sort((a,b)=>a.start-b.start||a.length-b.length);
    const parts=[];let cursor=0,priorStart=-1;
    for(const edit of edits){
      if(!Number.isSafeInteger(edit.start)||!Number.isSafeInteger(edit.length)||edit.start<cursor||edit.start===priorStart||edit.start+edit.length>text.length||typeof edit.newText!=='string'||Buffer.from(edit.newText,'utf8').toString('utf8')!==edit.newText)throw Error('Invalid, overlapping or unsupported compiler text edits');
      parts.push(text.slice(cursor,edit.start),edit.newText);cursor=edit.start+edit.length;priorStart=edit.start;
    }
    parts.push(text.slice(cursor));const next=Buffer.from((bom?'\uFEFF':'')+parts.join(''));
    if(next.length>MAX_EDIT_FILE_BYTES)throw Error('Edited source exceeds the 8 MiB safety limit: '+item.file);
    plans.push({...item,original,next,mode:info.mode&0o777});
  }
  const staged=[];
  function stage(file,bytes,mode){
    targetPath(root,file);const temporary=path.join(path.dirname(file),`.cortex-${randomUUID()}.tmp`),fd=fs.openSync(temporary,'wx',mode);
    try{try{fs.writeFileSync(fd,bytes);fs.fchmodSync(fd,mode);}finally{fs.closeSync(fd);}}
    catch(error){fs.rmSync(temporary,{force:true});throw error;}
    return temporary;
  }
  try{
    for(const plan of plans)staged.push({...plan,temporary:stage(plan.file,plan.next,plan.mode)});
    for(const plan of staged)if(!fs.readFileSync(targetPath(root,plan.file)).equals(plan.original))throw Error('File changed during compiler edit: '+plan.file);
    const committed=[];
    try{for(const plan of staged){
      targetPath(root,plan.file);
      if(!fs.readFileSync(plan.file).equals(plan.original))throw Error('File changed during compiler edit: '+plan.file);
      fs.renameSync(plan.temporary,plan.file);plan.temporary=undefined;committed.push(plan);
    }}
    catch(error){
      const errors=[error];
      for(const plan of committed.reverse())try{
        if(!fs.readFileSync(targetPath(root,plan.file)).equals(plan.next))throw Error('Concurrent edit; cannot roll back '+plan.file);
        const rollback=stage(plan.file,plan.original,plan.mode);try{fs.renameSync(rollback,plan.file);}finally{fs.rmSync(rollback,{force:true});}
      }catch(rollback){errors.push(rollback);}
      if(errors.length>1)throw new AggregateError(errors,'Compiler edit rollback failed');throw error;
    }
  }finally{for(const plan of staged)if(plan.temporary)fs.rmSync(plan.temporary,{force:true});}
  return{files:plans.map(plan=>slash(path.relative(root,plan.file))).sort(),edits:plans.reduce((sum,plan)=>sum+plan.edits.length,0)};
}

function applyRename(root,{service,program},file,line,column,newName,options){
  if(typeof newName!=='string'||!idPattern.test(newName)||ts.stringToToken(newName)!==undefined)throw TypeError('Expected a non-keyword identifier');
  const target=targetPath(root,file),sf=program.getSourceFile(target);if(!sf)throw Error('File is not part of this project');
  const pos=position(sf,line,column),token=ts.getTokenAtPosition(sf,pos);
  if(!ts.isIdentifier(token)||pos<token.getStart(sf))throw Error('Position must be on an identifier');
  const info=service.getRenameInfo(target,pos,{allowRenameOfImportPath:false});if(!info.canRename)throw Error(info.localizedErrorMessage);
  const locations=service.findRenameLocations(target,pos,false,false,{providePrefixAndSuffixTextForRename:true});if(!locations?.length)throw Error('No editable rename locations');
  const changes=new Map();
  for(const loc of locations){const p=targetPath(root,loc.fileName);if(!changes.has(p))changes.set(p,[]);changes.get(p).push({start:loc.textSpan.start,length:loc.textSpan.length,newText:`${loc.prefixText??''}${newName}${loc.suffixText??''}`});}
  return compilerChanges(root,program,changes,options);
}

function supportedDeclaration(node){return ts.isVariableDeclaration(node)||ts.isFunctionDeclaration(node)||ts.isClassDeclaration(node)||ts.isInterfaceDeclaration(node)||ts.isTypeAliasDeclaration(node)||ts.isEnumDeclaration(node)||ts.isModuleDeclaration(node)||ts.isMethodDeclaration(node)||ts.isPropertyDeclaration(node)||ts.isGetAccessorDeclaration(node)||ts.isSetAccessorDeclaration(node);}

function declarationTarget(root,sf,line,column){
  const pos=position(sf,line,column),token=ts.getTokenAtPosition(sf,pos),start=token.getStart(sf);
  if(!(ts.isIdentifier(token)||ts.isPrivateIdentifier(token))||pos<start||pos>=token.getEnd())throw Error('Position must be on a named declaration');
  const entries=declarationEntries(sf,slash(path.relative(root,sf.fileName))).filter(entry=>entry._start===start);
  if(entries.length!==1)throw Error(entries.length?'Declaration anchor is ambiguous':'Position is not an editable named declaration');
  const entry=entries[0];let node=token.parent;while(node&&!((node.name===token)&&supportedDeclaration(node)))node=node.parent;
  if(!node)throw Error('Compiler could not locate the named declaration');
  let unit=node,classNode,memberIndex=-1,container;
  if(ts.isVariableDeclaration(node)){
    const statement=node.parent?.parent;
    if(!statement||!ts.isVariableStatement(statement)||statement.parent!==sf||statement.declarationList.declarations.length!==1)throw Error('Replacing one binding in a multi-declaration statement is not supported');
    unit=statement;
  }else if(node.parent===sf)unit=node;
  else if((ts.isMethodDeclaration(node)||ts.isPropertyDeclaration(node)||ts.isGetAccessorDeclaration(node)||ts.isSetAccessorDeclaration(node))&&(ts.isClassDeclaration(node.parent)||ts.isClassExpression(node.parent))){
    classNode=node.parent;container=classNode.name?.text;
    if(!container&&ts.isVariableDeclaration(classNode.parent)&&ts.isIdentifier(classNode.parent.name))container=classNode.parent.name.text;
    if(entry.container!==container)throw Error('Class member container changed; refusing stale focus');
    memberIndex=classNode.members.indexOf(node);
  }else throw Error('Only top-level declarations and direct class members can be replaced');
  let top=unit;while(top.parent&&top.parent!==sf)top=top.parent;
  const topIndex=sf.statements.indexOf(top);if(topIndex<0)throw Error('Declaration is not a direct project source member');
  const nodePath=[];let pathNode=classNode;
  while(pathNode&&pathNode!==top){const children=[];pathNode.parent.forEachChild(child=>children.push(child));const index=children.indexOf(pathNode);if(index<0)throw Error('Could not anchor enclosing class');nodePath.unshift(index);pathNode=pathNode.parent;}
  return{entry,node,unit,topIndex,classNode,memberIndex,nodePath,position:pos};
}

function declarationModifiers(node){
  const relevant=new Set([ts.SyntaxKind.ExportKeyword,ts.SyntaxKind.DefaultKeyword,ts.SyntaxKind.DeclareKeyword,ts.SyntaxKind.AbstractKeyword,ts.SyntaxKind.AsyncKeyword,ts.SyntaxKind.StaticKeyword,ts.SyntaxKind.ReadonlyKeyword,ts.SyntaxKind.PublicKeyword,ts.SyntaxKind.ProtectedKeyword,ts.SyntaxKind.PrivateKeyword,ts.SyntaxKind.OverrideKeyword]);
  return(node.modifiers??[]).filter(m=>relevant.has(m.kind)).map(m=>m.kind).join(',');
}

function parseReplacement(sf,text,member){
  const wrapped=member?`class __CortexGuard__ {\n${text}\n}`:text,parsed=ts.createSourceFile(sf.fileName,wrapped,sf.languageVersion,true,sf.scriptKind);
  if(parsed.parseDiagnostics.length)throw Error('Replacement has TypeScript parse errors');
  if(member){if(parsed.statements.length!==1||!ts.isClassDeclaration(parsed.statements[0])||parsed.statements[0].members.length!==1)throw Error('Replacement must contain exactly one class member');return parsed.statements[0].members[0];}
  if(parsed.statements.length!==1)throw Error('Replacement must contain exactly one declaration');
  const statement=parsed.statements[0];
  if(ts.isVariableStatement(statement)){if(statement.declarationList.declarations.length!==1)throw Error('Replacement variable statement must declare exactly one binding');return statement;}
  if(!(ts.isFunctionDeclaration(statement)||ts.isClassDeclaration(statement)||ts.isInterfaceDeclaration(statement)||ts.isTypeAliasDeclaration(statement)||ts.isEnumDeclaration(statement)||ts.isModuleDeclaration(statement)))throw Error('Replacement must be a supported named declaration');
  return statement;
}

function candidateClass(top,nodePath){let node=top;for(const index of nodePath){const children=[];node.forEachChild(child=>children.push(child));node=children[index];if(!node)return undefined;}return node;}

function parseErrorCounts(sf){const counts=new Map();for(const d of sf.parseDiagnostics??[]){const key=`${d.code}:${ts.flattenDiagnosticMessageText(d.messageText,' ')}`;counts.set(key,(counts.get(key)??0)+1);}return counts;}

function applyDeclaration(root,{program},file,line,column,replacement,options){
  if(typeof replacement!=='string'||!replacement.trim()||Buffer.byteLength(replacement,'utf8')>MAX_EDIT_FILE_BYTES||Buffer.from(replacement,'utf8').toString('utf8')!==replacement)throw TypeError('Replacement must be non-empty, well-formed text under 8 MiB');
  const target=targetPath(root,file),sf=program.getSourceFile(target);if(!sf)throw Error('File is not part of this project');
  const found=declarationTarget(root,sf,line,column),old=found.node,newNode=parseReplacement(sf,replacement,Boolean(found.classNode));
  const newDeclaration=ts.isVariableStatement(newNode)?newNode.declarationList.declarations[0]:newNode;
  const newName=ts.isVariableDeclaration(newDeclaration)&&ts.isIdentifier(newDeclaration.name)?newDeclaration.name.text:newDeclaration.name?.text;
  if(!newName||newName!==found.entry.symbol||newDeclaration.kind!==old.kind)throw Error('Replacement must preserve declaration kind and name');
  const oldModifiers=ts.isVariableDeclaration(old)?old.parent.parent:old,newModifiers=ts.isVariableStatement(newNode)?newNode:newDeclaration;
  if(declarationModifiers(newModifiers)!==declarationModifiers(oldModifiers))throw Error('Replacement must preserve declaration modifiers');
  if(ts.isVariableDeclaration(old)&&newNode.declarationList.flags!==old.parent.flags)throw Error('Replacement must preserve const/let/var binding kind');
  if((ts.isFunctionDeclaration(old)||ts.isMethodDeclaration(old))&&Boolean(old.body)!==Boolean(newDeclaration.body))throw Error('Replacement must preserve overload signature/implementation status');
  const start=found.unit===old?old.getStart(sf):found.unit.getStart(sf),end=found.unit===old?old.getEnd():found.unit.getEnd();
  const nextText=sf.text.slice(0,start)+replacement+sf.text.slice(end),updated=ts.createSourceFile(sf.fileName,nextText,sf.languageVersion,true,sf.scriptKind);
  if(updated.statements.length!==sf.statements.length)throw Error('Replacement changes adjacent top-level declaration boundaries');
  const before=parseErrorCounts(sf),after=parseErrorCounts(updated);for(const[key,count]of after)if(count>(before.get(key)??0))throw Error('Replacement introduces TypeScript parse errors');
  if(found.classNode){
    const oldTop=sf.statements[found.topIndex],newTop=updated.statements[found.topIndex],newClass=candidateClass(newTop,found.nodePath);
    if(!newClass||(!ts.isClassDeclaration(newClass)&&!ts.isClassExpression(newClass))||newClass.members.length!==found.classNode.members.length)throw Error('Replacement changes adjacent class member boundaries');
    for(let i=0;i<found.classNode.members.length;i++)if(i!==found.memberIndex&&found.classNode.members[i].getText(sf)!==newClass.members[i].getText(updated))throw Error('Replacement alters an adjacent class member');
    if(oldTop.kind!==newTop.kind)throw Error('Replacement changes enclosing declaration kind');
  }else for(let i=0;i<sf.statements.length;i++)if(i!==found.topIndex&&sf.statements[i].getText(sf)!==updated.statements[i].getText(updated))throw Error('Replacement alters an adjacent top-level declaration');
  const result=compilerChanges(root,program,new Map([[target,[{start,length:end-start,newText:replacement}]]]),options);
  return{...result,declaration:{symbol:found.entry.symbol,...(found.entry.container?{container:found.entry.container}:{}),kind:found.entry.kind,line:found.entry.line,column:found.entry.column}};
}

function fixActions(root,{service,program,errors},file,line,column,code){
  if(!Number.isSafeInteger(code)||code<=0)throw TypeError('Expected a positive TypeScript diagnostic code');
  const target=targetPath(root,file),sf=program.getSourceFile(target);if(!sf)throw Error('File is not part of this project');
  const pos=position(sf,line,column),diagnostics=ts.sortAndDeduplicateDiagnostics([...errors,...ts.getPreEmitDiagnostics(program)]);
  const current=diagnostics.filter(d=>d.file&&fold(path.resolve(d.file.fileName))===fold(target)&&d.code===code&&d.start!==undefined&&pos>=d.start&&pos<=d.start+Math.max(1,d.length??0));
  const fixes=new Map();
  for(const diagnostic of current){
    const actions=service.getCodeFixesAtPosition(target,diagnostic.start,diagnostic.start+(diagnostic.length??0),[code],{},{});
    for(const action of actions){
      if(action.commands?.length||!action.fixName||!action.changes?.length||action.changes.some(change=>change.isNewFile))continue;
      const changes=new Map(),descriptor=[];let edits=0,unsafe=false;
      for(const change of action.changes){
        let p;try{p=targetPath(root,change.fileName);const info=fs.lstatSync(p);if(!info.isFile()||info.isSymbolicLink()||info.size>MAX_EDIT_FILE_BYTES||!program.getSourceFile(p))throw Error('Quick-fix destination is not an editable project source');}catch{unsafe=true;break;}
        const list=change.textChanges.map(edit=>({start:edit.span.start,length:edit.span.length,newText:edit.newText}));
        if(!list.length){unsafe=true;break;}if(!changes.has(p))changes.set(p,[]);changes.get(p).push(...list);edits+=list.length;
        descriptor.push({file:slash(path.relative(root,p)),edits:list.map(edit=>({start:edit.start,length:edit.length,newText:edit.newText})).sort((a,b)=>a.start-b.start||a.length-b.length||a.newText.localeCompare(b.newText))});
      }
      if(unsafe||!edits)continue;
      descriptor.sort((a,b)=>a.file.localeCompare(b.file));
      const identity=JSON.stringify({file:slash(path.relative(root,target)),code,start:diagnostic.start,fixName:action.fixName,description:action.description,changes:descriptor});
      const id=createHash('sha256').update(identity).digest('hex'),files=descriptor.map(item=>item.file);
      fixes.set(id,{id,title:action.description,fixName:action.fixName,description:action.description,files,edits,changes});
    }
  }
  return[...fixes.values()].sort((a,b)=>a.title.localeCompare(b.title)||a.fixName.localeCompare(b.fixName)||a.id.localeCompare(b.id));
}

function applyQuickFix(root,state,file,line,column,code,id,options){
  if(typeof id!=='string'||!id)throw TypeError('Expected a compiler quick-fix id');
  const fix=fixActions(root,state,file,line,column,code).find(item=>item.id===id);if(!fix)throw Error('Quick-fix id is stale or unavailable');
  return{...compilerChanges(root,state.program,fix.changes,options),id};
}
const PROBE_TEXT_LIMIT = 4096, PROBE_NODE_LIMIT = 1200;
const unknownDiagnosticCodes = new Set([2304, 2307, 2339, 2503, 2551, 2552, 2694]);
const deniedProbeGlobals = new Set(['process','global','globalThis','Deno','Bun','require','eval','Function','fetch','XMLHttpRequest','WebSocket','__dirname','__filename']);
const deniedProbeMembers = new Set(['readFile','readFileSync','writeFile','writeFileSync','appendFile','appendFileSync','rm','rmSync','unlink','unlinkSync','mkdir','mkdirSync','readdir','readdirSync','exec','execFile','execSync','spawn','spawnSync','fork','connect','request','fetch','get','post','put','delete','createReadStream','createWriteStream']);
function probeFailure(code,message){return{ok:false,error:{code,message}};}
function parseProbeExpression(expression){
  if(typeof expression!=='string'||!expression.trim())return{error:probeFailure('invalid-expression','Expected a nonempty expression')};
  if(expression.length>PROBE_TEXT_LIMIT)return{error:probeFailure('limit-exceeded','Expression exceeds the probe limit')};
  const sf=parseSource('probe.ts',expression),statement=sf.statements[0];
  if(sf.parseDiagnostics.length||sf.statements.length!==1||!ts.isExpressionStatement(statement)||statement.expression.end!==expression.trimEnd().length)
    return{error:probeFailure('invalid-expression','Expected exactly one TypeScript expression')};
  return{sf,expression:statement.expression};
}
function parseProbeExpected(expected){
  if(typeof expected!=='string'||!expected.trim())return{error:probeFailure('invalid-expected','Expected a nonempty type expression')};
  if(expected.length>PROBE_TEXT_LIMIT)return{error:probeFailure('limit-exceeded','Expected type exceeds the probe limit')};
  const sf=parseSource('expected.ts','type __ProbeExpected = '+expected+';'),statement=sf.statements[0];
  if(sf.parseDiagnostics.length||sf.statements.length!==1||!ts.isTypeAliasDeclaration(statement))
    return{error:probeFailure('invalid-expected','Expected exactly one TypeScript type')};
  return{sf,type:statement.type};
}
function inspectProbeNode(sf,rootNode){
  if((sf.referencedFiles?.length??0)||(sf.typeReferenceDirectives?.length??0)||(sf.libReferenceDirectives?.length??0)||(sf.commentDirectives?.length??0))
    return 'References and TypeScript diagnostic directives are not allowed';
  const scanner=ts.createScanner(ts.ScriptTarget.Latest,false,ts.LanguageVariant.Standard,sf.text);
  for(let token=scanner.scan();token!==ts.SyntaxKind.EndOfFileToken;token=scanner.scan()){
    if(token===ts.SyntaxKind.SingleLineCommentTrivia||token===ts.SyntaxKind.MultiLineCommentTrivia){
      const comment=scanner.getTokenText();
      if(/@ts-(?:ignore|expect-error|nocheck|check)\b/i.test(comment)||/^\/\/\/\s*<reference\b/i.test(comment))return 'Triple-slash references and TypeScript diagnostic directives are not allowed';
    }
  }
  let count=0,reason;
  function visit(node){
    if(reason)return;
    if(++count>PROBE_NODE_LIMIT){reason='Probe expression exceeds the syntax limit';return;}
    if(ts.isImportTypeNode(node)||node.kind===ts.SyntaxKind.ImportKeyword){reason='Import expressions and types are not allowed';return;}
    if(ts.isIdentifier(node)&&deniedProbeGlobals.has(node.text)){reason='Global access is not allowed';return;}
    if(ts.isPropertyAccessExpression(node)&&ts.isIdentifier(node.name)&&deniedProbeMembers.has(node.name.text)){reason='File, network, and process access are not allowed';return;}
    if(ts.isElementAccessExpression(node)&&node.argumentExpression&&ts.isStringLiteralLike(node.argumentExpression)&&deniedProbeMembers.has(node.argumentExpression.text)){reason='File, network, and process access are not allowed';return;}
    ts.forEachChild(node,visit);
  }
  visit(rootNode);
  return reason;
}
function checkerEqual(checker,left,right){
  if(left===right)return true;
  if(left.flags!==right.flags)return false;
  const special=ts.TypeFlags.Any|ts.TypeFlags.Unknown|ts.TypeFlags.Never;
  if((left.flags&special)!==0)return left.flags===right.flags;
  if(!checker.isTypeAssignableTo(left,right)||!checker.isTypeAssignableTo(right,left))return false;
  if(left.flags&ts.TypeFlags.StringLiteral)return left.value===right.value;
  if(left.flags&ts.TypeFlags.NumberLiteral)return left.value===right.value;
  if(left.flags&ts.TypeFlags.BooleanLiteral)return left.intrinsicName===right.intrinsicName;
  return true;
}
function boundedTypeText(checker,type,location){
  const full=checker.typeToString(type,location,ts.TypeFormatFlags.NoTruncation);
  if(full.length<=PROBE_TEXT_LIMIT)return{text:full,truncated:false};
  let text=full.slice(0,PROBE_TEXT_LIMIT);
  if(/[\uD800-\uDBFF]$/.test(text))text=text.slice(0,-1);
  return{text,truncated:true};
}
function evalTypeInProject(root,state,file,expression,expected){
  const fail=probeFailure;
  let target;
  try{target=targetPath(root,file);}catch{return fail('invalid-file','Probe file must be an existing in-project source file');}
  const source=state.program.getSourceFile(target);
  if(!source||source.isDeclarationFile||!/\.(?:ts|tsx|mts|cts)$/i.test(target))
    return fail('invalid-file','Probe file must be an existing TypeScript project source file');
  const parsedExpression=parseProbeExpression(expression);
  if(parsedExpression.error)return parsedExpression.error;
  const exprReason=inspectProbeNode(parsedExpression.sf,parsedExpression.expression);
  if(exprReason)return fail(exprReason.includes('syntax limit')?'limit-exceeded':'invalid-expression',exprReason);
  let parsedExpected;
  if(expected!==undefined){
    parsedExpected=parseProbeExpected(expected);
    if(parsedExpected.error)return parsedExpected.error;
    const expectedReason=inspectProbeNode(parsedExpected.sf,parsedExpected.type);
    if(expectedReason)return fail(expectedReason.includes('syntax limit')?'limit-exceeded':'invalid-expected',expectedReason);
  }
  const original=source.text,hash=createHash('sha256').update(target+'\0'+expression+'\0'+(expected??'')).digest('hex').slice(0,16);
  let name='__cortex_type_probe_'+hash,salt=0;
  while(original.includes(name))name='__cortex_type_probe_'+hash+'_'+(++salt);
  const prefix='\nconst '+name+' = (';
  const suffix=expected===undefined?');':' );\ntype '+name+'_expected = '+expected+';';
  const exprOffset=original.length+prefix.length,expectedStart=expected===undefined?-1:exprOffset+expression.length+suffix.indexOf('type '+name+'_expected = ')+('type '+name+'_expected = ').length;
  const text=original+prefix+expression+suffix;
  const io=reader(root),options=state.program.getCompilerOptions(),oldProgram=state.program,key=fold(path.resolve(target));
  const base=ts.createCompilerHost(options,true),baseGet=base.getSourceFile.bind(base);
  const accessible=p=>{const absolute=path.resolve(p);return within(root,absolute)||within(lib,absolute);};
  base.fileExists=p=>accessible(p)&&(oldProgram.getSourceFile(p)!==undefined||io.fileExists(p));
  base.readFile=p=>accessible(p)?(oldProgram.getSourceFile(p)?.text??io.readFile(p)):undefined;
  base.directoryExists=p=>accessible(p)&&io.directoryExists(p);
  base.getDirectories=p=>accessible(p)?io.getDirectories(p):[];
  base.realpath=p=>path.resolve(p);
  base.getSourceFile=(p,languageVersion,onError,shouldCreateNewSourceFile)=>{
    if(fold(path.resolve(p))===key)return ts.createSourceFile(target,text,languageVersion,true,source.scriptKind);
    const prior=oldProgram.getSourceFile(p);
    if(prior)return prior;
    return accessible(p)?baseGet(p,languageVersion,onError,shouldCreateNewSourceFile):undefined;
  };
  if(base.getSourceFileByPath)base.getSourceFileByPath=(p,canonical,languageVersion,onError,shouldCreateNewSourceFile)=>base.getSourceFile(p,languageVersion,onError,shouldCreateNewSourceFile);
  const rootNames=oldProgram.getRootFileNames();
  if(!rootNames.some(p=>fold(path.resolve(p))===key))rootNames.push(target);
  const program=ts.createProgram({rootNames,options,host:base,oldProgram}),overlay=program.getSourceFile(target);
  if(!overlay)return fail('invalid-file','Could not create the in-memory source overlay');
  const expressionEnd=exprOffset+expression.length,expectedEnd=expected===undefined?-1:expectedStart+expected.length;
  const diagnostics=[...program.getSyntacticDiagnostics(overlay),...program.getSemanticDiagnostics(overlay)].filter(d=>d.start!=null&&(
    d.start>=exprOffset&&d.start<=expressionEnd||(expected!==undefined&&d.start>=expectedStart&&d.start<=expectedEnd)
  ));
  for(const diagnostic of diagnostics){
    if(diagnostic.start>=exprOffset&&diagnostic.start<=expressionEnd&&unknownDiagnosticCodes.has(diagnostic.code))
      return fail('unknown-symbol','Expression contains an unresolved symbol');
    if(expected!==undefined&&diagnostic.start>=expectedStart&&diagnostic.start<=expectedEnd&&unknownDiagnosticCodes.has(diagnostic.code))
      return fail('invalid-expected','Expected type contains an unresolved symbol');
  }
  if(diagnostics.length){
    const expectedDiagnostic=expected!==undefined&&diagnostics.some(d=>d.start>=expectedStart&&d.start<=expectedEnd);
    return fail(expectedDiagnostic?'invalid-expected':'invalid-expression','TypeScript reported an error in the probe');
  }
  const checker=program.getTypeChecker(),declaration=overlay.statements.flatMap(statement=>ts.isVariableStatement(statement)?statement.declarationList.declarations:[]).find(decl=>ts.isIdentifier(decl.name)&&decl.name.text===name);
  if(!declaration?.initializer)return fail('invalid-expression','Could not read the expression type');
  const type=checker.getTypeAtLocation(declaration.initializer),rendered=boundedTypeText(checker,type,declaration.initializer),result={ok:true,type:rendered.text,typeTruncated:rendered.truncated};
  if(expected!==undefined){
    const expectedAlias=overlay.statements.find(statement=>ts.isTypeAliasDeclaration(statement)&&statement.name.text===name+'_expected');
    if(!expectedAlias)return fail('invalid-expected','Could not read the expected type');
    const expectedType=checker.getTypeFromTypeNode(expectedAlias.type),expectedText=boundedTypeText(checker,expectedType,expectedAlias.type);
    result.expected=expectedText.text;result.expectedTruncated=expectedText.truncated;result.matches=checkerEqual(checker,type,expectedType);
  }
  return result;
}
const GRAPH_VERSION=1,GRAPH_NODE_LIMIT=1024,GRAPH_DEPTH_LIMIT=32;
function graphTypeError(message){const error=new TypeError(message);error.code='unsupported-graph-value';return error;}
function encodeNumber(value){
  if(Number.isNaN(value))return{kind:'number',value:'NaN'};
  if(value===Infinity)return{kind:'number',value:'Infinity'};
  if(value===-Infinity)return{kind:'number',value:'-Infinity'};
  if(Object.is(value,-0))return{kind:'number',value:'-0'};
  return{kind:'number',value};
}
function encodePrimitive(value){
  if(value===null)return{kind:'null'};
  switch(typeof value){
    case 'undefined':return{kind:'undefined'};
    case 'string':return{kind:'string',value};
    case 'boolean':return{kind:'boolean',value};
    case 'number':return encodeNumber(value);
    case 'bigint':return{kind:'bigint',value:value.toString()};
    default:throw graphTypeError('Unsupported graph primitive: '+typeof value);
  }
}
export function encodeGraph(value,options={}){
  const nodeLimit=Number.isSafeInteger(options.nodeLimit)?Math.min(Math.max(options.nodeLimit,1),GRAPH_NODE_LIMIT):GRAPH_NODE_LIMIT;
  const depthLimit=Number.isSafeInteger(options.depthLimit)?Math.min(Math.max(options.depthLimit,1),GRAPH_DEPTH_LIMIT):GRAPH_DEPTH_LIMIT;
  const nodes=[],ids=new Map();
  const ref=(item,depth)=>{
    if(item===null||typeof item!=='object')return encodePrimitive(item);
    if(depth>depthLimit)throw graphTypeError('Graph exceeds depth limit');
    const known=ids.get(item);if(known!==undefined)return{kind:'ref',id:known};
    if(nodes.length>=nodeLimit)throw graphTypeError('Graph exceeds node limit');
    const id=nodes.length;ids.set(item,id);nodes.push(null);
    if(typeof URL!=='undefined'&&item instanceof URL){nodes[id]={kind:'url',value:item.href};return{kind:'ref',id};}
    if(item instanceof Set){const items=[];for(const entry of item)items.push(ref(entry,depth+1));nodes[id]={kind:'set',items};return{kind:'ref',id};}
    if(item instanceof Map){const entries=[];for(const [key,entry] of item)entries.push([ref(key,depth+1),ref(entry,depth+1)]);nodes[id]={kind:'map',entries};return{kind:'ref',id};}
    if(Array.isArray(item)){
      const items=[];for(let i=0;i<item.length;i++)items.push(Object.prototype.hasOwnProperty.call(item,i)?ref(item[i],depth+1):{kind:'hole'});
      for(const key of Object.keys(item)){const index=Number(key);if(String(index)!==key||!Number.isSafeInteger(index)||index<0||index>=item.length)throw graphTypeError('Unsupported array property');}
      nodes[id]={kind:'array',items};return{kind:'ref',id};
    }
    const prototype=Object.getPrototypeOf(item);
    if(prototype!==Object.prototype&&prototype!==null)throw graphTypeError('Unsupported graph object prototype');
    const properties=[],keys=Object.keys(item);
    // Keep canonical encoding by default; execution evidence needs enumeration order.
    if(options.preserveObjectKeyOrder!==true)keys.sort();
    for(const key of keys){
      const descriptor=Object.getOwnPropertyDescriptor(item,key);
      if(!descriptor||!('value' in descriptor))throw graphTypeError('Accessor properties are unsupported');
      properties.push([key,ref(descriptor.value,depth+1)]);
    }
    nodes[id]={kind:'object',prototype:prototype===null?'null':'object',properties};return{kind:'ref',id};
  };
  return{version:GRAPH_VERSION,root:ref(value,0),nodes};
}
function decodeNumber(value){
  if(value==='NaN')return NaN;if(value==='Infinity')return Infinity;if(value==='-Infinity')return-Infinity;if(value==='-0')return-0;
  if(typeof value!=='number'||!Number.isFinite(value))throw graphTypeError('Invalid encoded number');return value;
}
export function decodeGraph(graph,options={}){
  if(!graph||graph.version!==GRAPH_VERSION||!Array.isArray(graph.nodes))throw graphTypeError('Invalid graph encoding');
  if(graph.nodes.length>GRAPH_NODE_LIMIT)throw graphTypeError('Graph exceeds node limit');
  const objects=new Array(graph.nodes.length);
  for(let i=0;i<graph.nodes.length;i++){
    const node=graph.nodes[i];if(!node||typeof node.kind!=='string')throw graphTypeError('Invalid graph node');
    if(node.kind==='array')objects[i]=[];
    else if(node.kind==='object')objects[i]=node.prototype==='null'?Object.create(null):{};
    else if(node.kind==='set')objects[i]=new Set();
    else if(node.kind==='map')objects[i]=new Map();
    else if(node.kind==='url'){if(typeof node.value!=='string')throw graphTypeError('Invalid URL node');objects[i]=new URL(node.value);}
    else throw graphTypeError('Invalid graph node kind: '+node.kind);
  }
  const resolve=encoded=>{
    if(!encoded||typeof encoded.kind!=='string')throw graphTypeError('Invalid graph reference');
    if(encoded.kind==='ref'){if(!Number.isSafeInteger(encoded.id)||encoded.id<0||encoded.id>=objects.length)throw graphTypeError('Invalid graph reference id');return objects[encoded.id];}
    if(encoded.kind==='hole')return encoded;
    if(encoded.kind==='null')return null;if(encoded.kind==='undefined')return undefined;
    if(encoded.kind==='string'||encoded.kind==='boolean'){if(typeof encoded.value!==(encoded.kind==='string'?'string':'boolean'))throw graphTypeError('Invalid primitive');return encoded.value;}
    if(encoded.kind==='number')return decodeNumber(encoded.value);
    if(encoded.kind==='bigint'){if(typeof encoded.value!=='string'||!/^[-]?[0-9]+$/.test(encoded.value))throw graphTypeError('Invalid bigint');return BigInt(encoded.value);}
    throw graphTypeError('Invalid graph reference kind: '+encoded.kind);
  };
  for(let i=0;i<graph.nodes.length;i++){
    const node=graph.nodes[i],target=objects[i];
    if(node.kind==='array'){if(!Array.isArray(node.items))throw graphTypeError('Invalid array node');for(const item of node.items){if(item.kind==='hole')target.length++;else target.push(resolve(item));}}
    else if(node.kind==='object'){if(!Array.isArray(node.properties))throw graphTypeError('Invalid object node');for(const [key,value] of node.properties){if(typeof key!=='string')throw graphTypeError('Invalid object key');Object.defineProperty(target,key,{value:resolve(value),enumerable:true,writable:true,configurable:true});}}
    else if(node.kind==='set'){if(!Array.isArray(node.items))throw graphTypeError('Invalid set node');for(const item of node.items)target.add(resolve(item));}
    else if(node.kind==='map'){if(!Array.isArray(node.entries))throw graphTypeError('Invalid map node');for(const pair of node.entries){if(!Array.isArray(pair)||pair.length!==2)throw graphTypeError('Invalid map entry');target.set(resolve(pair[0]),resolve(pair[1]));}}
  }
  return resolve(graph.root);
}
export function graphEqual(left,right){return JSON.stringify(encodeGraph(left))===JSON.stringify(encodeGraph(right));}
export const equalGraph=graphEqual;
const INPUT_CASE_LIMIT=512,INPUT_DEPTH_LIMIT=8,INPUT_VALUES_PER_TYPE=8;
function inputFailure(reason){return{supported:false,reason,cases:[]};}
function uniqueInputValues(values,limit=INPUT_VALUES_PER_TYPE){
  const result=[],seen=new Set();
  for(const value of values){let key;try{key=JSON.stringify(encodeGraph(value));}catch{continue;}if(!seen.has(key)){seen.add(key);result.push(value);}}
  return result.slice(0,Math.min(limit,INPUT_CASE_LIMIT));
}
function typeArguments(checker,type){try{return checker.getTypeArguments(type);}catch{return[];}}
function inputValuesForType(checker,type,source,depth=0,seen=new Set()){
  if(depth>INPUT_DEPTH_LIMIT)return{reason:'type nesting exceeds the input limit'};
  if(type.flags&ts.TypeFlags.Any)return{reason:'any parameter type is unsupported'};
  if(type.flags&ts.TypeFlags.Unknown)return{reason:'unknown parameter type is unsupported'};
  if(type.flags&ts.TypeFlags.Never)return{reason:'never parameter type is unsupported'};
  if(type.isUnion?.()){
    const branches=[];for(const branch of type.types){const nested=inputValuesForType(checker,branch,source,depth+1,seen);if(nested.reason)return nested;branches.push(nested.values.slice(0,INPUT_VALUES_PER_TYPE));}
    return{values:uniqueInputValues(branches.flat(),INPUT_VALUES_PER_TYPE*Math.max(1,branches.length))};
  }
  if(type.isIntersection?.()){
    const properties=checker.getPropertiesOfType(type);if(!properties.length)return{reason:'empty intersection parameter type is unsupported'};
    return inputObjectValues(checker,type,source,depth,seen);
  }
  if(type.flags&ts.TypeFlags.Undefined)return{values:[undefined]};
  if(type.flags&ts.TypeFlags.Null)return{values:[null]};
  if(type.flags&ts.TypeFlags.StringLiteral)return{values:[type.value]};
  if(type.flags&ts.TypeFlags.NumberLiteral)return{values:[type.value]};
  if(type.flags&ts.TypeFlags.BooleanLiteral)return{values:[type.intrinsicName==='true']};
  if(type.flags&ts.TypeFlags.Boolean)return{values:[false,true]};
  if(type.flags&ts.TypeFlags.Number)return{values:[0,-0,1,-1,NaN,Infinity,Number.MIN_SAFE_INTEGER,Number.MAX_SAFE_INTEGER]};
  if(type.flags&ts.TypeFlags.String)return{values:['','é','/','//host','?k=/','foo?k=/','https://example.com/a?x=1#f','edge']};
  if(type.flags&ts.TypeFlags.BigInt||type.flags&ts.TypeFlags.BigIntLiteral)return{values:[0n,1n,-1n]};
  if(type.flags&ts.TypeFlags.ESSymbol)return{reason:'symbol parameter type is unsupported'};
  if(type.flags&ts.TypeFlags.Void)return{values:[undefined]};
  const name=type.symbol?.name??type.aliasSymbol?.name;
  if(name==='URL')return{values:[new URL('https://example.com/'),new URL('https://example.com/a?x=1#f'),new URL('http://user:pass@example.test:8080/')]};
  if(name==='Date'||name==='RegExp'||name==='Function'||name==='Promise'||name==='WeakMap'||name==='WeakSet')return{reason:name+' parameter type is unsupported'};
  if(checker.isArrayType?.(type)||checker.isTupleType?.(type))return inputArrayValues(checker,type,source,depth,seen);
  if(name==='Set'||name==='ReadonlySet'){
    const [element]=typeArguments(checker,type);if(!element)return{reason:'unresolved Set element type'};const nested=inputValuesForType(checker,element,source,depth+1,seen);if(nested.reason)return nested;
    return{values:uniqueInputValues([new Set(),new Set([nested.values[0]]),new Set(nested.values.slice(0,2))])};
  }
  if(name==='Map'||name==='ReadonlyMap'){
    const [key,value]=typeArguments(checker,type);if(!key||!value)return{reason:'unresolved Map entry type'};const keys=inputValuesForType(checker,key,source,depth+1,seen),values=inputValuesForType(checker,value,source,depth+1,seen);if(keys.reason)return keys;if(values.reason)return values;
    const map=new Map();map.set(keys.values[0],values.values[0]);return{values:[new Map(),map]};
  }
  if(type.getCallSignatures?.().length||type.getConstructSignatures?.().length)return{reason:'callable parameter type is unsupported'};
  if(type.flags&ts.TypeFlags.Object)return inputObjectValues(checker,type,source,depth,seen);
  return{reason:'unsupported parameter type'};
}
function inputArrayValues(checker,type,source,depth,seen){
  if(checker.isTupleType?.(type)){
    const target=type.target??type,argumentsList=typeArguments(checker,type),items=[];
    for(let i=0;i<argumentsList.length;i++){const nested=inputValuesForType(checker,argumentsList[i],source,depth+1,seen);if(nested.reason)return nested;items.push(nested.values[0]);}
    return{values:[[],items]};
  }
  const element=checker.getIndexTypeOfType(type,ts.IndexKind.Number);if(!element)return{reason:'unresolved array element type'};
  const nested=inputValuesForType(checker,element,source,depth+1,seen);if(nested.reason)return nested;
  return{values:uniqueInputValues([[],[nested.values[0]],[nested.values[0],nested.values[1]??nested.values[0]]])};
}
function inputObjectValues(checker,type,source,depth,seen){
  const identity=type.id??type; if(seen.has(identity))return{values:[{}]};seen.add(identity);
  const properties=checker.getPropertiesOfType(type);if(properties.length>24)return{reason:'object parameter has too many properties'};
  const required=[],optional=[];
  for(const property of properties){
    if(property.flags&ts.SymbolFlags.Method)return{reason:'method property is unsupported'};
    const declaration=property.valueDeclaration??property.declarations?.[0]??source;
    const nested=inputValuesForType(checker,checker.getTypeOfSymbolAtLocation(property,declaration),source,depth+1,seen);
    if(nested.reason)return nested;
    const item={name:property.name,values:nested.values,optional:!!(property.flags&ts.SymbolFlags.Optional)};
    (item.optional?optional:required).push(item);
  }
  const rows=[{}];
  for(const property of required){const next=[];for(const row of rows)for(const value of property.values.slice(0,3)){const copy={...row};Object.defineProperty(copy,property.name,{value,enumerable:true,writable:true,configurable:true});next.push(copy);if(next.length>=INPUT_CASE_LIMIT)break;}rows.splice(0,rows.length,...next.slice(0,INPUT_CASE_LIMIT));}
  for(const property of optional.slice(0,12)){const next=rows.slice();for(const row of rows)for(const value of property.values.slice(0,2)){const copy={...row};Object.defineProperty(copy,property.name,{value,enumerable:true,writable:true,configurable:true});next.push(copy);if(next.length>=INPUT_CASE_LIMIT)break;}rows.splice(0,rows.length,...next.slice(0,INPUT_CASE_LIMIT));}
  seen.delete(identity);return{values:uniqueInputValues(rows)};
}
function exportedInputFunction(checker,source,symbol){
  if(typeof symbol!=='string'||!dotted(symbol))return{reason:'Expected an exported identifier or dotted symbol'};
  const parts=symbol.split('.'),moduleSymbol=checker.getSymbolAtLocation(source);if(!moduleSymbol)return{reason:'Source module has no checker symbol'};
  let current=checker.getExportsOfModule(moduleSymbol).find(item=>item.name===parts[0]);if(!current)return{reason:'Named symbol is not exported'};
  if(current.flags&ts.SymbolFlags.Alias)current=checker.getAliasedSymbol(current);
  for(const part of parts.slice(1)){
    const type=checker.getTypeOfSymbolAtLocation(current,source),property=type.getProperty?.(part);if(!property)return{reason:'Named symbol member is unavailable'};current=property;
  }
  const declaration=current.valueDeclaration??current.declarations?.[0];if(!declaration)return{reason:'Named symbol has no local declaration'};
  const type=checker.getTypeOfSymbolAtLocation(current,declaration),signatures=type.getCallSignatures();if(signatures.length!==1)return{reason:'Named symbol must have one callable signature'};
  if(ts.isFunctionDeclaration(declaration)&&(declaration.modifiers?.some(m=>m.kind===ts.SyntaxKind.AsyncKeyword)||declaration.asteriskToken))return{reason:'Async and generator transforms are unsupported'};
  return{current,declaration,type,signature:signatures[0]};
}
function generateInputsInProject(root,state,{file,symbol,maxCases=256}={}){
  if(!Number.isSafeInteger(maxCases)||maxCases<1)return inputFailure('maxCases must be a positive safe integer');
  maxCases=Math.min(maxCases,INPUT_CASE_LIMIT);
  let target;try{target=targetPath(root,file);}catch{return inputFailure('Input source must be an existing in-project file');}
  if(!/\.(?:ts|tsx|mts|cts)$/i.test(target))return inputFailure('Input source must be a TypeScript project file');
  const source=state.program.getSourceFile(target);if(!source||source.isDeclarationFile)return inputFailure('Input source must be an existing in-project file');
  const checker=state.program.getTypeChecker(),resolved=exportedInputFunction(checker,source,symbol);if(resolved.reason)return inputFailure(resolved.reason);
  const parameters=resolved.signature.parameters,parameterValues=[];
  if(parameters.length>12)return inputFailure('Transform has too many parameters');
  for(const parameter of parameters){const declaration=parameter.valueDeclaration??parameter.declarations?.[0]??resolved.declaration,nested=inputValuesForType(checker,checker.getTypeOfSymbolAtLocation(parameter,declaration),source);if(nested.reason)return inputFailure(parameter.name+': '+nested.reason);parameterValues.push({name:parameter.name,values:nested.values});}
  let rows=[[]];
  for(const parameter of parameterValues){
    const next=[];
    outer:for(const row of rows)for(const value of parameter.values){
      next.push([...row,value]);
      if(next.length>=maxCases)break outer;
    }
    rows=next;
    if(!rows.length)break;
  }
  if(parameters.length>1){
    let sharedRow;
    outer:for(let first=0;first<parameterValues.length;first++)for(const firstValue of parameterValues[first].values){
      if(!firstValue||typeof firstValue!=='object')continue;
      const signature=JSON.stringify(encodeGraph(firstValue));
      for(let second=first+1;second<parameterValues.length;second++){
        if(parameterValues[second].values.some(value=>value&&typeof value==='object'&&JSON.stringify(encodeGraph(value))===signature)){
          sharedRow=parameterValues.map((item,index)=>index===first||index===second?firstValue:item.values[0]);
          break outer;
        }
      }
    }
    if(sharedRow&&rows.length<maxCases)rows.push(sharedRow);
  }
  const cases=rows.slice(0,maxCases).map((args,index)=>({id:`input-${String(index+1).padStart(3,'0')}`,args,encoded:encodeGraph(args)}));
  return{supported:true,symbol,parameters:parameterValues.map(parameter=>parameter.name),cases};
}
const HISTORY_LIMIT=5,HISTORY_OUTPUT_LIMIT=128*1024,HISTORY_SUMMARY_LIMIT=2000;
function historyAbstain(reason){return{supported:false,abstained:true,reason,records:[]};}
function runGit(root,args){
  if(!Array.isArray(args)||args.length>16||args.some(arg=>typeof arg!=='string'||arg.length>512||arg.includes('\0')))return undefined;
  const result=spawnSync('git',args,{cwd:root,shell:false,encoding:'utf8',windowsHide:true,timeout:5000,maxBuffer:HISTORY_OUTPUT_LIMIT});
  if(result.error||result.status!==0||typeof result.stdout!=='string')return undefined;
  if(Buffer.byteLength(result.stdout,'utf8')>HISTORY_OUTPUT_LIMIT)return undefined;
  return result.stdout;
}
function historyDeclaration(root,state,file,symbol,line,column){
  let target;try{target=targetPath(root,file);}catch{return{reason:'invalid-file'};}
  if(!/\.(?:ts|tsx|mts|cts)$/i.test(target))return{reason:'not-typescript'};
  const source=state.program.getSourceFile(target);if(!source||source.isDeclarationFile)return{reason:'not-project-source'};
  let anchor;
  if(line!==undefined||column!==undefined){
    if(line===undefined||column===undefined)return{reason:'ambiguous-declaration'};
    try{anchor=declarationTarget(root,source,line,column);}catch{return{reason:'ambiguous-declaration'};}
  }else{
    if(typeof symbol!=='string'||!dotted(symbol))return{reason:'missing-symbol'};
    const parts=symbol.split('/').join('.').split('.'),name=parts.at(-1),container=parts.length>1?parts.at(-2):undefined;
    const entries=declarationEntries(source,slash(path.relative(root,target))).filter(entry=>entry.symbol===name&&(!container||entry.container===container));
    if(entries.length!==1)return{reason:'ambiguous-declaration'};
    try{anchor=declarationTarget(root,source,entries[0].line,entries[0].column);}catch{return{reason:'ambiguous-declaration'};}
  }
  const start=source.getLineAndCharacterOfPosition(anchor.unit.getStart(source)),end=source.getLineAndCharacterOfPosition(anchor.unit.getEnd());
  return{target,relative:slash(path.relative(root,target)),start:start.line+1,end:end.line+1,symbol:anchor.entry.symbol,container:anchor.entry.container,scriptKind:source.scriptKind};
}
function parentHistoryRange(root,parent,declaration){
  const text=runGit(root,['show',`${parent}:${declaration.relative}`]);
  if(text===undefined)return{reason:'parent-source-unavailable'};
  const source=ts.createSourceFile(declaration.target,text,ts.ScriptTarget.Latest,true,declaration.scriptKind);
  const entries=declarationEntries(source,declaration.relative).filter(entry=>entry.symbol===declaration.symbol&&entry.container===declaration.container);
  if(entries.length!==1)return{reason:entries.length?'ambiguous-parent-declaration':'parent-declaration-absent'};
  let anchor;try{anchor=declarationTarget(root,source,entries[0].line,entries[0].column);}catch{return{reason:'ambiguous-parent-declaration'};}
  const start=source.getLineAndCharacterOfPosition(anchor.unit.getStart(source)),end=source.getLineAndCharacterOfPosition(anchor.unit.getEnd());
  return{start:start.line+1,end:end.line+1};
}
function historyRecords(raw){
  const records=[];
  for(const segment of raw.split('\x1e').slice(1)){
    if(records.length>=HISTORY_LIMIT)break;
    const split=segment.indexOf('\n');if(split<0)continue;
    const fields=segment.slice(0,split).split('\0');if(fields.length<3||!/^[0-9a-f]{40}$/i.test(fields[0]))continue;
    const diff=segment.slice(split+1),lines=diff.split(/\r?\n/),changed=lines.filter(line=>/^[+-]/.test(line)&&!/^[-+]{3}/.test(line));
    const subject=fields[2].replace(/[\u0000-\u001f\u007f]/g,' ').slice(0,240);
    const summary=changed.slice(0,32).join('\n').slice(0,HISTORY_SUMMARY_LIMIT);
    records.push({commit:fields[0].toLowerCase(),parents:fields[1].split(' ').filter(Boolean).slice(0,2),subject,added:changed.filter(line=>line[0]==='+').length,removed:changed.filter(line=>line[0]==='-').length,summary});
  }
  return records;
}
function diffHistoryInProject(root,state,options={}){
  const limit=options.limit===undefined?HISTORY_LIMIT:options.limit;if(!Number.isSafeInteger(limit)||limit<1)return historyAbstain('invalid-limit');
  const boundedLimit=Math.min(limit,HISTORY_LIMIT),declaration=historyDeclaration(root,state,options.file,options.symbol,options.line,options.column);if(declaration.reason)return historyAbstain(declaration.reason);
  if(declaration.relative.startsWith('-')||declaration.relative.includes(':')||declaration.relative.includes('\\0')||declaration.relative.split('/').some(part=>part==='..'||part===''))return historyAbstain('unsafe-path');
  if(runGit(root,['ls-files','--error-unmatch','--',declaration.relative])===undefined)return historyAbstain('untracked-file');
  const shallow=runGit(root,['rev-parse','--is-shallow-repository']);if(shallow===undefined)return historyAbstain('git-unavailable');
  if(shallow.trim()==='true')return historyAbstain('shallow-history');
  const parent=runGit(root,['rev-parse','--verify','HEAD^'])?.trim();if(!parent||!/^[0-9a-f]{40}$/i.test(parent))return historyAbstain('no-parent-commit');
  const pinned=parentHistoryRange(root,parent,declaration);if(pinned.reason)return historyAbstain(pinned.reason);
  if(runGit(root,['cat-file','-e',`${parent}:${declaration.relative}`])===undefined)return historyAbstain('file-absent-at-parent');
  const range=`${pinned.start},${pinned.end}:${declaration.relative}`;
  const raw=runGit(root,['log','--no-color','--no-ext-diff','--no-textconv',`--format=%x1e%H%x00%P%x00%s`,`--max-count=${boundedLimit}`,'-L',range,parent]);
  if(raw===undefined)return historyAbstain('history-command-failed');
  return{supported:true,abstained:false,untrusted:true,parent:parent.toLowerCase(),file:declaration.relative,range:{start:pinned.start,end:pinned.end},records:historyRecords(raw).slice(0,boundedLimit)};
}
export async function openKernel(repo) {
  const root=rootOf(repo),refresh=session(root);
  return {
    slice(query,hops=1){return makeSlice(root,refresh(),query,hops);},
    rename(file,line,column,newName,options){return applyRename(root,refresh(),file,line,column,newName,options);},
    replaceDeclaration(file,line,column,text,options){return applyDeclaration(root,refresh(),file,line,column,text,options);},
    quickFixes(file,line,column,code){return fixActions(root,refresh(),file,line,column,code).map(({changes,...item})=>item);},
    applyQuickFix(file,line,column,code,id,options){return applyQuickFix(root,refresh(),file,line,column,code,id,options);},
    evalType({file,expression,expected}={}){return evalTypeInProject(root,refresh(),file,expression,expected);},
    generateInputs({file,symbol,maxCases}={}){return generateInputsInProject(root,refresh(),{file,symbol,maxCases});},
    diffHistory(options={}){return diffHistoryInProject(root,refresh(),options);},
    history(options={}){return diffHistoryInProject(root,refresh(),options);},
    diagnostics(){
      const{program,errors}=refresh(),all=ts.sortAndDeduplicateDiagnostics([...errors,...ts.getPreEmitDiagnostics(program)]);
      return all.filter(d=>d.category===ts.DiagnosticCategory.Error).map(d=>({code:d.code,message:ts.flattenDiagnosticMessageText(d.messageText,'\n'),...(d.file&&d.start!=null?place(root,d.file,d.start):{})}));
    }
  };
}

function calleeName(expr) {
  if (ts.isParenthesizedExpression(expr)) return calleeName(expr.expression);
  if (ts.isIdentifier(expr)) return expr.text;
  if (ts.isPropertyAccessExpression(expr) && ts.isIdentifier(expr.name)) {
    const base=calleeName(expr.expression); if (base) return base+'.'+expr.name.text;
  }
}
function parseSource(file,text) {return ts.createSourceFile(file,text,ts.ScriptTarget.Latest,true);}
function validateRule(rule) {
  if (typeof rule?.id !== 'string' || !rule.id.trim()) throw TypeError('Expected a nonempty rule id');
  if (rule.message !== undefined && typeof rule.message !== 'string') throw TypeError('Expected a rule message string');
  if (rule.kind==='forbid-call' && dotted(rule.callee)) return rule.callee;
  if (rule.kind==='forbid-import' && typeof rule.module==='string' && rule.module) return rule.module;
  throw TypeError('Expected forbid-call with a direct/dotted callee, or forbid-import with a module name');
}
export function compileRule({id,example}) {
  if (typeof example !== 'string') throw TypeError('Expected a call expression example');
  const sf=parseSource('example.ts',example), stmt=sf.statements[0];
  if (sf.parseDiagnostics.length || sf.statements.length!==1 || !ts.isExpressionStatement(stmt) || !ts.isCallExpression(stmt.expression)) throw TypeError('Example must be one direct or dotted call statement');
  const rule={id,kind:'forbid-call',callee:calleeName(stmt.expression.expression)}; validateRule(rule); return rule;
}
export async function checkRules(repo,rules) {
  if (!Array.isArray(rules)) throw TypeError('Expected a rule array');
  const root=rootOf(repo), byKind={'forbid-call':new Map(),'forbid-import':new Map()}, violations=[];
  for (const r of rules) { const key=validateRule(r), map=byKind[r.kind]; if (!map.has(key)) map.set(key,[]); map.get(key).push(r); }
  if (!rules.length) return violations;
  const files=reader(root).readDirectory(root,extensions,['**/node_modules/**'],['**/*']);
  for (const p of files) {
    const sf=parseSource(p,ts.sys.readFile(targetPath(root,p)));
    function match(kind,key,n) {for (const r of byKind[kind].get(key) ?? []) violations.push({ruleId:r.id,...place(root,sf,n.getStart(sf)),message:r.message ?? `${kind}: ${key}`});}
    function visit(n) {
      if (ts.isCallExpression(n)) {
        match('forbid-call',calleeName(n.expression),n.expression);
        if ((n.expression.kind===ts.SyntaxKind.ImportKeyword || ts.isIdentifier(n.expression) && n.expression.text==='require') && n.arguments.length===1 && ts.isStringLiteralLike(n.arguments[0])) match('forbid-import',n.arguments[0].text,n.arguments[0]);
      } else if ((ts.isImportDeclaration(n)||ts.isExportDeclaration(n)) && n.moduleSpecifier && ts.isStringLiteralLike(n.moduleSpecifier)) match('forbid-import',n.moduleSpecifier.text,n.moduleSpecifier);
      else if (ts.isExternalModuleReference(n) && ts.isStringLiteral(n.expression)) match('forbid-import',n.expression.text,n.expression);
      ts.forEachChild(n,visit);
    }
    visit(sf);
  }
  return violations;
}

const jsonBytes = x => Buffer.byteLength(JSON.stringify(x));
const oneLine = (s,n=180) => { const line = s.split(/[\r\n]/,1)[0].trim(); return line.length>n || line.length<s.trim().length ? line.slice(0,n)+'…' : line; };
function deltaSummary(d) {
  if (typeof d==='string') return {summary:oneLine(d)};
  if (!d || typeof d!=='object') throw TypeError('Expected a delta object or summary string');
  const result={}; for (const key of ['file','action','status','summary','result','branch','kind','message']) if (typeof d[key]==='string') result[key]=oneLine(d[key]);
  for (const key of ['before','after']) if (typeof d[key]==='string') result[key+'Bytes']=Buffer.byteLength(d[key]);
  if (!Object.keys(result).length) result.summary='Changed fields: '+oneLine(Object.keys(d).sort().join(', '));
  return result;
}
/** Size is measured on compact JSON encoded as UTF-8, not JS string length. Pins are all-or-error. */
export async function frame({goal,invariants=[],facts=[],slices=[],deltas=[],budgetBytes=32768}) {
  if (typeof goal!=='string' || ![invariants,facts,slices,deltas].every(Array.isArray) || !Number.isSafeInteger(budgetBytes) || budgetBytes<0) throw TypeError('Invalid frame inputs');
  const out={goal,invariants:structuredClone(invariants),facts:[],slices:[],deltas:[],omitted:{facts:facts.length,slices:slices.length,deltas:deltas.length}};
  let size=jsonBytes(out); if(size>budgetBytes) throw RangeError(`Pinned goal, invariants and frame envelope require ${size} UTF-8 bytes`);
  const add=(key,value)=>{
    const count=out.omitted[key], cost=jsonBytes(value)+(out[key].length?1:0)+String(count-1).length-String(count).length;
    if(size+cost>budgetBytes)return false;
    out[key].push(value);out.omitted[key]--;size+=cost;return true;
  };
  const verified=f=>f?.status==='verified' && typeof f.anchor==='string' && f.anchor.length;
  for(const f of facts) if(verified(f)) add('facts',f);
  for(const d of deltas.slice(-3).reverse()) add('deltas',deltaSummary(d));
  out.deltas.reverse();
  for(const s of slices) {
    if(add('slices',s) || !Array.isArray(s?.snippets) || !s.snippets.length)continue;
    const part={...s,snippets:[],truncated:true}; let room=budgetBytes-size-jsonBytes(part)-(out.slices.length?1:0);
    for(const n of s.snippets) {const cost=jsonBytes(n)+(part.snippets.length?1:0);if(cost<=room){part.snippets.push(n);room-=cost;}}
    if(part.snippets.length)add('slices',part);
  }
  for(const status of ['verified','rejected','hypothesis']) for(const f of facts) if(!verified(f)&&f?.status===status)add('facts',f);
  return out;
}
