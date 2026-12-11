import path from 'node:path';
import ts from 'typescript';

const SOURCE = /\.(?:[cm]?tsx?|[cm]?jsx?)$/i;
const TSX = /\.tsx$/i;
const MAX_FILE_BYTES = 512 * 1024;
export const MAX_RANKED_SYMBOLS = 400;
const pathKey = file => process.platform === 'win32' ? file.toLocaleLowerCase() : file;
const identifierPattern = /[$_\p{ID_Start}][$\u200C\u200D_\p{ID_Continue}]*/gu;
const pathPattern = /(?:file:\/\/)?(?:[A-Za-z]:[\\/])?[^\s()<>"']+\.(?:[cm]?tsx?|[cm]?jsx?)(?::\d+(?::\d+)?)?/gi;

function byteWidth(codePoint) {
  if (codePoint <= 0x7f) return 1;
  if (codePoint <= 0x7ff) return 2;
  if (codePoint <= 0xffff) return 3;
  return 4;
}

/** Return only a complete Unicode-scalar prefix whose UTF-8 encoding fits maxBytes. */
export function utf8Prefix(text, maxBytes) {
  if (typeof text !== 'string') throw new TypeError('text must be a string');
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw new RangeError('maxBytes must be a non-negative safe integer');
  let used = 0;
  let end = 0;
  for (let offset = 0; offset < text.length;) {
    const first = text.charCodeAt(offset);
    let codePoint;
    let units;
    if (first >= 0xd800 && first <= 0xdbff) {
      const second = text.charCodeAt(offset + 1);
      if (!(second >= 0xdc00 && second <= 0xdfff)) throw new TypeError('text contains an unpaired surrogate');
      codePoint = 0x10000 + ((first - 0xd800) << 10) + second - 0xdc00;
      units = 2;
    } else {
      if (first >= 0xdc00 && first <= 0xdfff) throw new TypeError('text contains an unpaired surrogate');
      codePoint = first;
      units = 1;
    }
    const width = byteWidth(codePoint);
    if (used + width > maxBytes) break;
    used += width;
    offset += units;
    end = offset;
  }
  return text.slice(0, end);
}

function normalizedFile(file) {
  if (typeof file !== 'string' || !file) return null;
  const normalized = file.replaceAll('\\', '/');
  if (normalized.startsWith('/') || /^[A-Za-z]:\//.test(normalized)) return null;
  const parts = normalized.split('/');
  if (parts.some((part) => !part || part === '.' || part === '..')) return null;
  return parts.join('/');
}

function sourceKind(file) {
  if (!SOURCE.test(file)) return undefined;
  if (TSX.test(file)) return ts.ScriptKind.TSX;
  if (/\.jsx$/i.test(file)) return ts.ScriptKind.JSX;
  if (/\.tsx?$/i.test(file)) return ts.ScriptKind.TS;
  return ts.ScriptKind.JSX;
}

function sourceText(file, text) {
  return ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, sourceKind(file));
}

function declarationName(node) {
  if (!node?.name) return null;
  const name = node.name;
  if (ts.isIdentifier(name) || ts.isPrivateIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) return name;
  return null;
}

function isExported(node) {
  return !!node?.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword || modifier.kind === ts.SyntaxKind.DefaultKeyword);
}

function bindingNames(node, out = []) {
  if (ts.isIdentifier(node) || ts.isPrivateIdentifier(node)) out.push(node);
  else if (ts.isObjectBindingPattern(node) || ts.isArrayBindingPattern(node)) {
    for (const element of node.elements) {
      if (ts.isBindingElement(element)) bindingNames(element.name, out);
    }
  }
  return out;
}

// For an ordinary TS overload group keep the implementation, or its first signature
// if the group is ambient. Don't merge distinct implementations in invalid input.
function overloadIndex(pending, key, node, next) {
  const index = pending.get(key) ?? next;
  if (node.body) pending.delete(key);
  else if (pending.has(key)) return -1;
  else pending.set(key, index);
  return index;
}

export function declarationEntries(source, file) {
  const entries = [];
  const functions = new Map();
  const add = (node, nameNode, kind, exported, container, pending) => {
    if (!nameNode?.text) return;
    const index = pending ? overloadIndex(pending, nameNode.text, node, entries.length) : entries.length;
    if (index < 0) return;
    const start = nameNode.getStart(source), location = source.getLineAndCharacterOfPosition(start);
    entries[index] = {
      file, symbol:nameNode.text, line:location.line+1, column:location.character+1,
      kind, exported:!!exported, _start:start, ...(container ? {container} : {}),
    };
  };
  const addClassMembers = (classNode, container, exported) => {
    const instanceMethods = new Map(), staticMethods = new Map();
    for (const member of classNode.members) {
      const name = declarationName(member);
      if (!name) continue; // Constructors, static blocks and computed names have no focus identifier.
      const pending = ts.isMethodDeclaration(member)
        ? (member.modifiers?.some(m => m.kind === ts.SyntaxKind.StaticKeyword) ? staticMethods : instanceMethods)
        : undefined;
      add(member, name, 'class-member', exported, container, pending);
    }
  };
  for (const statement of source.statements) {
    const exported = isExported(statement);
    if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        for (const name of bindingNames(declaration.name)) add(declaration, name, 'variable', exported);
        if (declaration.initializer && ts.isClassExpression(declaration.initializer)) {
          const owner = ts.isIdentifier(declaration.name) ? declaration.name.text : declaration.initializer.name?.text;
          addClassMembers(declaration.initializer, owner, exported);
        }
      }
    } else if (ts.isFunctionDeclaration(statement)) {
      const name = declarationName(statement);
      if (name) add(statement, name, 'function', exported, undefined, functions);
    } else if (ts.isClassDeclaration(statement)) {
      const name = declarationName(statement);
      if (name) add(statement, name, 'class', exported);
      addClassMembers(statement, name?.text, exported);
    } else if (ts.isInterfaceDeclaration(statement)) {
      const name = declarationName(statement);
      if (name) add(statement, name, 'interface', exported);
    } else if (ts.isTypeAliasDeclaration(statement)) {
      const name = declarationName(statement);
      if (name) add(statement, name, 'type', exported);
    } else if (ts.isEnumDeclaration(statement)) {
      const name = declarationName(statement);
      if (name) add(statement, name, 'enum', exported);
    } else if (ts.isModuleDeclaration(statement)) {
      const name = declarationName(statement);
      if (name) add(statement, name, 'namespace', exported);
    }
  }
  return entries;
}

function splitIdentifier(identifier) {
  return identifier.replace(/([a-z\d])([A-Z])/g, '$1 $2').split(/[^\p{L}\p{N}_$]+/u).filter(Boolean).map((part) => part.toLocaleLowerCase());
}

function terms(text) {
  const result = new Map();
  if (typeof text !== 'string') return result;
  for (const match of text.matchAll(identifierPattern)) {
    const value = match[0].toLocaleLowerCase();
    result.set(value, (result.get(value) || 0) + 1);
    for (const part of splitIdentifier(match[0])) if (part !== value) result.set(part, (result.get(part) || 0) + 1);
  }
  return result;
}

function fileHints(root, text) {
  const hints = [];
  if (typeof text !== 'string') return hints;
  for (const match of text.matchAll(pathPattern)) {
    let raw = match[0].replace(/^file:\/\//i, '').replace(/[),.;]+$/g, '');
    if (/^\/[A-Za-z]:[\\/]/.test(raw)) raw = raw.slice(1);
    const coordinate = /:(\d+)(?::(\d+))?$/.exec(raw);
    const withoutCoordinate = coordinate ? raw.slice(0, coordinate.index) : raw;
    let file = normalizedFile(withoutCoordinate);
    if (!file && path.isAbsolute(withoutCoordinate)) file = normalizedFile(path.relative(root, withoutCoordinate));
    if (!file && /^[A-Za-z]:[\\/]/.test(withoutCoordinate) && /^[A-Za-z]:[\\/]/.test(root)) file = normalizedFile(path.win32.relative(root, withoutCoordinate));
    file ||= withoutCoordinate.replaceAll('\\', '/').replace(/^.*\//, '');
    hints.push({ file: pathKey(file), line: coordinate ? Number(coordinate[1]) : undefined, column: coordinate?.[2] ? Number(coordinate[2]) : undefined });
  }
  return hints;
}

function fileScore(file, hints) {
  const comparable = pathKey(file), base = path.posix.basename(comparable);
  let score = 0;
  for (const hint of hints) {
    const hintBase = path.posix.basename(hint.file);
    if (hint.file === comparable) score = Math.max(score, 100);
    else if (hintBase === base) score = Math.max(score, 72);
    else if (comparable.endsWith(`/${hint.file}`)) score = Math.max(score, 84);
    else if (hint.file.endsWith(`/${base}`)) score = Math.max(score, 68);
  }
  return score;
}

function relevance(entry, goalTerms, failureTerms, hints, sourceTerms) {
  const symbol = entry.symbol.toLocaleLowerCase(), symbolParts = splitIdentifier(entry.symbol);
  let score = fileScore(entry.file, hints);
  if (entry.exported) score += 4;
  if (entry.kind === 'class-member') score += 1;
  if (entry.container) {
    const owner = entry.container.toLocaleLowerCase();
    score += (goalTerms.get(owner) || 0) * 12 + (failureTerms.get(owner) || 0) * 19;
  }
  for (const part of [symbol, ...symbolParts]) {
    score += (failureTerms.get(part) || 0) * 38;
    score += (goalTerms.get(part) || 0) * 24;
  }
  score += (sourceTerms.get(symbol) || 0) * 2;
  for (const hint of hints) {
    if (hint.file === pathKey(entry.file) || path.posix.basename(hint.file) === path.posix.basename(pathKey(entry.file))) {
      if (hint.line === entry.line) score += 110;
      if (hint.column === entry.column) score += 25;
    }
  }
  return score;
}

const compareCandidates = (a, b) => b.entry.score - a.entry.score || b.entry.exported - a.entry.exported || a.index - b.index || a.entry.file.localeCompare(b.entry.file) || a.entry.line - b.entry.line || a.entry.column - b.entry.column || a.entry.symbol.localeCompare(b.entry.symbol);

/**
 * Parse supplied TypeScript files through the runtime-owned reader and rank only
 * top-level declarations and direct class members. Every input path is considered
 * before the bounded top-K result is returned, so late evidence stays reachable.
 */
export async function rankedSymbols(root, files, goal = '', failureText = '', readFile) {
  if (typeof root !== 'string' || !root || !Array.isArray(files) || typeof readFile !== 'function') throw new TypeError('rankedSymbols requires root, files and readFile(root,file)');
  if (typeof goal !== 'string' || typeof failureText !== 'string') throw new TypeError('goal and failureText must be strings');
  const candidates = [], seen = new Set(), goalTerms = terms(goal), failureTerms = terms(failureText);
  const hints = [...fileHints(root,goal), ...fileHints(root,failureText)];
  for (let index = 0; index < files.length; index += 1) {
    const file = normalizedFile(files[index]), key = file && pathKey(file);
    if (!file || !SOURCE.test(file) || seen.has(key)) continue;
    seen.add(key);
    let text;
    try { text = await readFile(root, file); } catch { continue; }
    if (typeof text !== 'string' || Buffer.byteLength(text, 'utf8') > MAX_FILE_BYTES) continue;
    const source = sourceText(file, text), sourceTerms = terms(text);
    for (const entry of declarationEntries(source, file)) {
      entry.score = relevance(entry, goalTerms, failureTerms, hints, sourceTerms);
      delete entry._start;
      candidates.push({ entry, index });
    }
    if (candidates.length > MAX_RANKED_SYMBOLS * 2) {
      candidates.sort(compareCandidates);
      candidates.length = MAX_RANKED_SYMBOLS;
    }
  }
  candidates.sort(compareCandidates);
  return candidates.slice(0, MAX_RANKED_SYMBOLS).map(({ entry }) => entry);
}

