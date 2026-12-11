import fs from 'node:fs/promises';
import path from 'node:path';
import ts from 'typescript';

export const TYPE_DRIVEN_LIMITS = Object.freeze({
  maxAnchors: 8,
  maxDiagnosticsPerAnchor: 8,
  maxDeclarationBytes: 8 * 1024,
  maxReplacementBytes: 8 * 1024,
  maxTotalInputBytes: 32 * 1024,
});

const MAX_SOURCE_BYTES = 512 * 1024;
const MAX_DIAGNOSTIC_BYTES = 2 * 1024;
const sourcePattern = /\.(?:[cm]?tsx?)$/i;
const testPathPattern = /(?:^|\/)(?:__tests__|tests?|specs?|fixtures?)(?:\/)|(?:^|[.\/-])(?:test|spec)\.[^.]+$/i;
const protectedDirectoryPattern = /(?:^|\/)(?:\.git|node_modules|\.cortex)(?:\/|$)/i;
const protectedConfigPattern = /(?:^|\/)(?:tsconfig(?:\.[^/]*)?\.json|package(?:-lock)?\.json|pnpm-lock\.yaml|yarn\.lock|vitest\.config\.[^/]+|jest\.config\.[^/]+)$/i;
const slash = value => value.replaceAll('\\', '/');
const compare = (left, right) => left < right ? -1 : left > right ? 1 : 0;
const inside = (base, candidate) => {
  const relative = path.relative(base, candidate);
  return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`));
};
const samePath = (left, right) => process.platform === 'win32'
  ? path.resolve(left).toLowerCase() === path.resolve(right).toLowerCase()
  : path.resolve(left) === path.resolve(right);

function normalizeEditablePath(value) {
  if (typeof value !== 'string' || !value || value.includes('\0') || path.isAbsolute(value) || /^[a-z]:/i.test(value)) {
    throw new TypeError(`Expected a relative editable TypeScript path: ${String(value)}`);
  }
  const normalized = slash(value);
  const parts = normalized.split('/');
  if (parts.some(part => !part || part === '.' || part === '..')) throw new Error(`Unsafe TypeScript path: ${value}`);
  const file = parts.join('/');
  if (!sourcePattern.test(file) || testPathPattern.test(file) || protectedDirectoryPattern.test(file) || protectedConfigPattern.test(file)) {
    throw new Error(`Protected or unsupported TypeScript path: ${value}`);
  }
  return file;
}

function editableSet(files) {
  if (!(files instanceof Set) && !Array.isArray(files)) throw new TypeError('editableFiles must be a Set or array');
  return new Set([...files].map(normalizeEditablePath));
}

function normalizeLimits(input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new TypeError('limits must be an object');
  for (const key of Object.keys(input)) if (!(key in TYPE_DRIVEN_LIMITS)) throw new TypeError(`Unsupported type-driven limit: ${key}`);
  const limits = { ...TYPE_DRIVEN_LIMITS };
  for (const [key, value] of Object.entries(input)) {
    if (!Number.isSafeInteger(value) || value < 1 || value > TYPE_DRIVEN_LIMITS[key]) {
      throw new RangeError(`${key} must be an integer between 1 and ${TYPE_DRIVEN_LIMITS[key]}`);
    }
    limits[key] = value;
  }
  return limits;
}

function isSimpleName(name) {
  return name && ts.isIdentifier(name) ? name : undefined;
}

function bindingIdentifier(name) {
  if (ts.isIdentifier(name)) return name;
  if (ts.isObjectBindingPattern(name) || ts.isArrayBindingPattern(name)) {
    for (const element of name.elements) {
      if (!ts.isBindingElement(element)) continue;
      const result = bindingIdentifier(element.name);
      if (result) return result;
    }
  }
  return undefined;
}

function isDeclarationAnchor(node) {
  return ts.isVariableStatement(node) || ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node) ||
    ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node) || ts.isEnumDeclaration(node) ||
    ts.isModuleDeclaration(node) || ts.isMethodDeclaration(node) || ts.isPropertyDeclaration(node) ||
    ts.isGetAccessorDeclaration(node) || ts.isSetAccessorDeclaration(node) ||
    ts.isMethodSignature(node) || ts.isPropertySignature(node);
}

function anchorName(node) {
  if (ts.isVariableStatement(node)) {
    for (const declaration of node.declarationList.declarations) {
      const name = bindingIdentifier(declaration.name);
      if (name) return name;
    }
    return undefined;
  }
  return isSimpleName(node.name);
}

function containerPath(node, source) {
  const segments = [];
  for (let parent = node.parent; parent && parent !== source; parent = parent.parent) {
    if (ts.isClassDeclaration(parent) || ts.isClassExpression(parent) || ts.isInterfaceDeclaration(parent) ||
        ts.isFunctionDeclaration(parent) || ts.isMethodDeclaration(parent) || ts.isModuleDeclaration(parent) ||
        ts.isEnumDeclaration(parent)) {
      const name = isSimpleName(parent.name);
      if (name) segments.unshift(name.text);
      else if (ts.isClassExpression(parent)) {
        let owner = parent.parent;
        while (owner && owner !== source && !ts.isVariableDeclaration(owner)) owner = owner.parent;
        const variableName = owner && ts.isVariableDeclaration(owner) ? bindingIdentifier(owner.name) : undefined;
        if (variableName) segments.unshift(variableName.text);
      }
    }
  }
  return segments.join('.');
}

function declarationAnchors(source, file) {
  const candidates = [];
  const visit = node => {
    if (isDeclarationAnchor(node)) {
      const name = anchorName(node);
      if (name) {
        const start = node.getStart(source);
        const end = node.getEnd();
        const nameStart = name.getStart(source);
        const location = source.getLineAndCharacterOfPosition(nameStart);
        candidates.push({
          file,
          kind: ts.SyntaxKind[node.kind],
          symbol: name.text,
          ...(containerPath(node, source) ? { container: containerPath(node, source) } : {}),
          line: location.line + 1,
          column: location.character + 1,
          start,
          end,
          text: node.getText(source),
        });
      }
    }
    node.forEachChild(visit);
  };
  visit(source);
  return candidates;
}

function limitsForWorkerInput(group, limits) {
  const inputBytes = Buffer.byteLength(JSON.stringify({
    anchor: group.anchor,
    diagnostics: group.diagnostics,
    declaration: group.declaration,
  }), 'utf8');
  if (inputBytes > limits.maxTotalInputBytes) throw new RangeError('Type-driven worker inputs exceed the configured total byte limit');
  return inputBytes;
}

async function readEditableSource(rootReal, file) {
  const parts = file.split('/');
  const resolved = path.resolve(rootReal, ...parts);
  if (!inside(rootReal, resolved) || resolved === rootReal) throw new Error(`TypeScript source escapes repository: ${file}`);
  const realParent = await fs.realpath(path.dirname(resolved));
  if (!samePath(realParent, path.dirname(resolved)) || !inside(rootReal, realParent)) {
    throw new Error(`TypeScript source parent is not a real in-repository directory: ${file}`);
  }
  const before = await fs.lstat(resolved);
  if (!before.isFile() || before.isSymbolicLink() || before.size > MAX_SOURCE_BYTES) {
    throw new Error(`TypeScript source must be a regular file no larger than ${MAX_SOURCE_BYTES} bytes: ${file}`);
  }
  const realFile = await fs.realpath(resolved);
  if (!samePath(realFile, resolved) || !inside(rootReal, realFile)) throw new Error(`TypeScript source is not a real in-repository file: ${file}`);
  const bytes = await fs.readFile(resolved);
  const after = await fs.lstat(resolved);
  if (!after.isFile() || after.isSymbolicLink() || before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size || before.mtimeMs !== after.mtimeMs) {
    throw new Error(`TypeScript source changed while reading: ${file}`);
  }
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new Error(`TypeScript source is not valid UTF-8: ${file}`);
  }
  return text;
}

function sourceFile(file, text) {
  const kind = /\.tsx$/i.test(file) ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  return ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, kind);
}

function diagnosticPosition(source, item) {
  if (!Number.isSafeInteger(item.line) || item.line < 1 || !Number.isSafeInteger(item.column) || item.column < 1) {
    throw new Error('A diagnostic does not have a valid 1-based source location');
  }
  const starts = source.getLineStarts();
  const lineStart = starts[item.line - 1];
  if (lineStart === undefined) throw new Error('Diagnostic line is outside its current TypeScript source');
  const position = lineStart + item.column - 1;
  const lineEnd = starts[item.line] ?? source.text.length;
  if (position > lineEnd || position > source.text.length) throw new Error('Diagnostic column is outside its current TypeScript source');
  return position;
}

function diagnosticKey(item) {
  return JSON.stringify([item.code, item.message, item.file, item.line, item.column]);
}

function normalizeDiagnostic(item) {
  if (!item || typeof item !== 'object' || !Number.isSafeInteger(item.code) || typeof item.message !== 'string' || Buffer.byteLength(item.message, 'utf8') > MAX_DIAGNOSTIC_BYTES) {
    throw new TypeError('Expected a bounded current TypeScript diagnostic');
  }
  const file = normalizeEditablePath(item.file);
  if (!Number.isSafeInteger(item.line) || item.line < 1 || !Number.isSafeInteger(item.column) || item.column < 1) {
    throw new Error('A TypeScript diagnostic must identify a source line and column');
  }
  return { code: item.code, message: item.message, file, line: item.line, column: item.column };
}

function currentDiagnostics(kernel, diagnostics) {
  if (!kernel || typeof kernel.diagnostics !== 'function') throw new TypeError('A current TypeScript kernel is required');
  const current = kernel.diagnostics();
  if (!Array.isArray(current)) throw new TypeError('kernel.diagnostics() must return an array');
  const counts = new Map();
  for (const item of current) {
    if (!item || !Number.isSafeInteger(item.code) || typeof item.message !== 'string' || typeof item.file !== 'string' || !Number.isSafeInteger(item.line) || !Number.isSafeInteger(item.column)) continue;
    const key = diagnosticKey({ code: item.code, message: item.message, file: slash(item.file), line: item.line, column: item.column });
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  const requestedCounts = new Map();
  for (const item of diagnostics) {
    const key = diagnosticKey(item);
    const count = (requestedCounts.get(key) || 0) + 1;
    requestedCounts.set(key, count);
    if (count > (counts.get(key) || 0)) throw new Error('A passed TypeScript diagnostic is stale or not present in the current kernel');
  }
}

function nearestDeclaration(source, candidates, position) {
  let selected;
  for (const item of candidates) {
    if (item.start > position || item.end < position) continue;
    if (!selected || item.end - item.start < selected.end - selected.start ||
        item.end - item.start === selected.end - selected.start && item.start > selected.start) selected = item;
  }
  return selected;
}

function validateWorkerResult(result, group, limits) {
  if (!result || typeof result !== 'object' || Array.isArray(result) ||
      (Object.getPrototypeOf(result) !== Object.prototype && Object.getPrototypeOf(result) !== null) ||
      Object.keys(result).length !== 2 || result.type !== 'replace_declaration' || typeof result.replacement !== 'string') {
    throw new Error('Tier 1 must return exactly one replace_declaration proposal for its assigned anchor');
  }
  if (Buffer.byteLength(result.replacement, 'utf8') > limits.maxReplacementBytes) throw new RangeError('Type-driven replacement exceeds its byte limit');
  if (result.replacement === group.declaration) throw new Error('Tier 1 returned an unchanged declaration');
  return result.replacement;
}

function validateRoot(root) {
  if (typeof root !== 'string' || !root) throw new TypeError('A repository root is required');
  return path.resolve(root);
}

function sameAnchorIdentity(left, right) {
  return left.file === right.file && left.kind === right.kind && left.symbol === right.symbol && (left.container || '') === (right.container || '');
}

function proposalShape(proposal) {
  if (!proposal || typeof proposal !== 'object' || proposal.type !== 'replace_declaration' || typeof proposal.expectedText !== 'string' || typeof proposal.replacement !== 'string' || !proposal.anchor || typeof proposal.anchor !== 'object') {
    throw new TypeError('Expected a grounded replace_declaration proposal');
  }
  const file = normalizeEditablePath(proposal.anchor.file);
  if (file !== proposal.anchor.file || typeof proposal.anchor.kind !== 'string' || typeof proposal.anchor.symbol !== 'string' ||
      !Number.isSafeInteger(proposal.anchor.line) || proposal.anchor.line < 1 || !Number.isSafeInteger(proposal.anchor.column) || proposal.anchor.column < 1 ||
      !Number.isSafeInteger(proposal.anchor.start) || proposal.anchor.start < 0 || !Number.isSafeInteger(proposal.anchor.end) || proposal.anchor.end <= proposal.anchor.start ||
      (proposal.anchor.container !== undefined && typeof proposal.anchor.container !== 'string')) {
    throw new TypeError('Proposal anchor is invalid');
  }
  if (Buffer.byteLength(proposal.expectedText, 'utf8') > TYPE_DRIVEN_LIMITS.maxDeclarationBytes || Buffer.byteLength(proposal.replacement, 'utf8') > TYPE_DRIVEN_LIMITS.maxReplacementBytes) {
    throw new RangeError('Proposal exceeds the declaration or replacement byte limit');
  }
  return proposal;
}

/**
 * Group only current verifier diagnostics by their smallest supported TypeScript declaration.
 * The injected worker receives bounded read-only context and can return only replacement text.
 */
export async function proposeTypeDrivenRepairs({ root, kernel, diagnostics, editableFiles, runWorker, signal, limits: inputLimits } = {}) {
  const rootPath = validateRoot(root);
  const rootReal = await fs.realpath(rootPath);
  if (!samePath(rootReal, rootPath)) throw new Error('Repository root must not be a symlink');
  if (!Array.isArray(diagnostics)) throw new TypeError('diagnostics must be the verifier introducedDiagnostics array');
  if (typeof runWorker !== 'function') throw new TypeError('runWorker must dispatch a Tier-1 worker');
  const allowed = editableSet(editableFiles);
  const limits = normalizeLimits(inputLimits);
  const current = diagnostics.map(normalizeDiagnostic);
  if (current.length === 0) return [];
  if (current.length > limits.maxAnchors * limits.maxDiagnosticsPerAnchor) throw new RangeError('Too many diagnostics for the bounded type-driven pass');
  currentDiagnostics(kernel, current);
  for (const item of current) if (!allowed.has(item.file)) throw new Error(`Diagnostic target is not a tracked editable source: ${item.file}`);
  if (signal?.aborted) throw signal.reason || new Error('Type-driven repair cancelled');

  const sources = new Map();
  for (const file of [...new Set(current.map(item => item.file))].sort(compare)) {
    const text = await readEditableSource(rootReal, file);
    sources.set(file, { text, source: sourceFile(file, text) });
  }

  const grouped = new Map();
  for (const item of current) {
    const { source } = sources.get(item.file);
    const position = diagnosticPosition(source, item);
    const candidates = declarationAnchors(source, item.file);
    const selected = nearestDeclaration(source, candidates, position);
    if (!selected) throw new Error(`No editable TypeScript declaration anchors ${item.file}:${item.line}:${item.column}`);
    const key = `${item.file}\0${selected.start}\0${selected.end}\0${selected.kind}`;
    let group = grouped.get(key);
    if (!group) {
      if (grouped.size >= limits.maxAnchors) throw new RangeError('Too many declaration anchors for the bounded type-driven pass');
      if (Buffer.byteLength(selected.text, 'utf8') > limits.maxDeclarationBytes) throw new RangeError(`Declaration exceeds the ${limits.maxDeclarationBytes}-byte worker limit: ${item.file}:${selected.line}:${selected.column}`);
      group = { anchor: { ...selected, text: undefined }, declaration: selected.text, diagnostics: [] };
      delete group.anchor.text;
      grouped.set(key, group);
    }
    group.diagnostics.push(item);
    if (group.diagnostics.length > limits.maxDiagnosticsPerAnchor) throw new RangeError('Too many diagnostics for one declaration anchor');
  }

  const groups = [...grouped.entries()].sort(([left], [right]) => compare(left, right)).map(([, group]) => group);
  const byFile = new Map();
  for (const group of groups) {
    const anchors = byFile.get(group.anchor.file) || [];
    anchors.push(group.anchor);
    byFile.set(group.anchor.file, anchors);
  }
  for (const anchors of byFile.values()) {
    anchors.sort((left, right) => left.start - right.start || left.end - right.end || compare(left.kind, right.kind));
    for (let index = 1; index < anchors.length; index += 1) {
      if (anchors[index].start < anchors[index - 1].end) throw new Error('Overlapping declaration anchors cannot be repaired in one pass');
    }
  }

  let totalBytes = 0;
  for (const group of groups) {
    group.diagnostics.sort((left, right) => left.line - right.line || left.column - right.column || left.code - right.code || compare(left.message, right.message));
    totalBytes += limitsForWorkerInput(group, limits);
    if (totalBytes > limits.maxTotalInputBytes) throw new RangeError('Type-driven worker batch exceeds its configured total byte limit');
  }

  const proposals = await Promise.all(groups.map(async group => {
    if (signal?.aborted) throw signal.reason || new Error('Type-driven repair cancelled');
    const response = await runWorker({ anchor: group.anchor, diagnostics: group.diagnostics, declaration: group.declaration, signal });
    if (signal?.aborted) throw signal.reason || new Error('Type-driven repair cancelled');
    const replacement = validateWorkerResult(response, group, limits);
    return { type: 'replace_declaration', anchor: group.anchor, expectedText: group.declaration, replacement };
  }));
  if (signal?.aborted) throw signal.reason || new Error('Type-driven repair cancelled');
  return proposals;
}

/** Re-resolve a proposal against the latest kernel and source before the parent applies it. */
export async function rebindTypeDrivenProposal({ root, kernel, proposal, editableFiles } = {}) {
  const rootPath = validateRoot(root);
  const rootReal = await fs.realpath(rootPath);
  if (!samePath(rootReal, rootPath)) throw new Error('Repository root must not be a symlink');
  proposalShape(proposal);
  const allowed = editableSet(editableFiles);
  const { anchor } = proposal;
  if (!allowed.has(anchor.file)) throw new Error(`Proposal target is not a tracked editable source: ${anchor.file}`);
  if (!kernel || typeof kernel.diagnostics !== 'function' || typeof kernel.slice !== 'function') throw new TypeError('A current TypeScript kernel is required for rebinding');

  // Refresh the kernel first so source coordinates and semantic slices reflect the latest tree.
  kernel.diagnostics();
  const text = await readEditableSource(rootReal, anchor.file);
  const source = sourceFile(anchor.file, text);
  const matching = declarationAnchors(source, anchor.file).filter(candidate =>
    sameAnchorIdentity(candidate, anchor) && candidate.text === proposal.expectedText,
  );
  if (matching.length !== 1) throw new Error(matching.length ? 'Proposal anchor is ambiguous in the current source' : 'Proposal anchor is stale in the current source');
  const current = matching[0];
  const slice = kernel.slice(`${current.file}:${current.line}:${current.column}`, 0);
  if (slice?.status !== 'ok' || slice.candidates?.length !== 1 ||
      slash(slice.candidates[0].file) !== current.file || slice.candidates[0].line !== current.line || slice.candidates[0].column !== current.column) {
    throw new Error('Kernel could not rebind the proposal to one current TypeScript declaration');
  }
  return {
    ...proposal,
    anchor: { ...anchor, line: current.line, column: current.column, start: current.start, end: current.end },
  };
}
