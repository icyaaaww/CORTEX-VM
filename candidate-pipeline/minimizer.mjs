import path from 'node:path';
import ts from 'typescript';

const LOGICAL_KINDS = new Set([
  ts.SyntaxKind.AmpersandAmpersandToken,
  ts.SyntaxKind.BarBarToken,
  ts.SyntaxKind.QuestionQuestionToken,
]);

function lineOf(sourceFile, position) {
  return sourceFile.getLineAndCharacterOfPosition(position).line + 1;
}

// Diff provenance is line-granular: a rewritten line is indistinguishable from a wholly new one.
function entirelyAdded(start, end, sourceFile, addedLines) {
  const first = lineOf(sourceFile, start);
  const last = lineOf(sourceFile, end - 1);
  for (let line = first; line <= last; line += 1) if (!addedLines.has(line)) return false;
  return true;
}

function isDirectStatementSlot(node) {
  return ts.isStatement(node) && (ts.isSourceFile(node.parent) || ts.isBlock(node.parent) ||
    ts.isCaseClause(node.parent) || ts.isDefaultClause(node.parent));
}

function isDirective(node) {
  return ts.isExpressionStatement(node) && ts.isStringLiteral(node.expression);
}

function protectedStatement(node) {
  if (!ts.isStatement(node)) return false;
  if (ts.isDeclarationStatement(node) || isDirective(node)) return true;
  if (node.modifiers?.some(m => m.kind === ts.SyntaxKind.ExportKeyword || m.kind === ts.SyntaxKind.DeclareKeyword)) return true;
  // A file-scoped variable can be exported elsewhere or belong to a global script.
  if (!ts.isVariableStatement(node)) return false;
  if (ts.isSourceFile(node.parent) || ts.isModuleBlock(node.parent)) return true;
  if (node.declarationList.flags & ts.NodeFlags.BlockScoped || ts.isExternalModule(node.getSourceFile())) return false;
  // `var` is global even inside a top-level control-flow statement in a script.
  return !ts.findAncestor(node, ts.isFunctionLike);
}

function isWithinCondition(node) {
  let child = node;
  for (let parent = node.parent; parent; child = parent, parent = parent.parent) {
    if (ts.isIfStatement(parent)) return child === parent.expression || parent.expression.getStart() <= node.getStart() && node.getEnd() <= parent.expression.getEnd();
    if (ts.isWhileStatement(parent) || ts.isDoStatement(parent)) return child === parent.expression || parent.expression.getStart() <= node.getStart() && node.getEnd() <= parent.expression.getEnd();
    if (ts.isForStatement(parent)) return !!parent.condition && parent.condition.getStart() <= node.getStart() && node.getEnd() <= parent.condition.getEnd();
    if (ts.isConditionalExpression(parent)) return parent.condition.getStart() <= node.getStart() && node.getEnd() <= parent.condition.getEnd();
    if (ts.isStatement(parent) || ts.isFunctionLike(parent)) return false;
  }
  return false;
}

function candidate(file, sourceFile, source, node, replacement, kind) {
  const start = node.getStart(sourceFile);
  const end = node.getEnd();
  const before = source.slice(start, end);
  if (!before || replacement === before || Buffer.byteLength(replacement, 'utf8') >= Buffer.byteLength(before, 'utf8')) return null;
  return { file, start, end, before, replacement, kind, line: lineOf(sourceFile, start) };
}

/** Parse added lines from a unified Git diff with zero context. */
export function addedLinesByFile(diff) {
  const result = new Map();
  let file = null;
  let line = 0;
  for (const text of String(diff || '').split(/\r?\n/)) {
    if (text.startsWith('+++ b/')) {
      file = text.slice(6);
      if (!result.has(file)) result.set(file, new Set());
      continue;
    }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(text);
    if (hunk) { line = Number(hunk[1]); continue; }
    if (!file || !line) continue;
    if (text.startsWith('+') && !text.startsWith('+++')) {
      result.get(file).add(line);
      line += 1;
    } else if (text.startsWith(' ')) line += 1;
  }
  return result;
}

/** Return bounded, deterministic AST deletions grounded in lines added by the candidate. */
export function deletionCandidates({ file, source, addedLines, limit = 12 } = {}) {
  if (typeof file !== 'string' || typeof source !== 'string' || !(addedLines instanceof Set) ||
      !Number.isInteger(limit) || limit < 1 || limit > 32) throw new TypeError('Invalid minimizer inputs.');
  const normalized = file.replaceAll('\\', '/');
  if (!/\.(?:ts|tsx|mts|cts)$/i.test(normalized) || /(?:^|\/)(?:tests?|specs?|fixtures?|__tests__)(?:\/|$)/i.test(normalized) || /\.(?:test|spec)\.[^.]+$/i.test(normalized) || /\.d\.[cm]?ts$/i.test(normalized)) return [];
  if (!addedLines.size) return [];
  const kind = normalized.toLowerCase().endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sourceFile = ts.createSourceFile(path.posix.basename(normalized), source, ts.ScriptTarget.Latest, true, kind);
  if (sourceFile.parseDiagnostics.length) return [];
  const found = [];
  const seen = new Set();
  const add = (node, replacement, type) => {
    const item = candidate(normalized, sourceFile, source, node, replacement, type);
    if (!item) return;
    const key = `${item.start}:${item.end}:${item.replacement}`;
    if (seen.has(key)) return;
    seen.add(key);
    found.push(item);
  };
  function visit(node) {
    let protectedSubtree = protectedStatement(node);
    ts.forEachChild(node, child => { if (visit(child)) protectedSubtree = true; });
    if (protectedSubtree) return true;
    if (isDirectStatementSlot(node) && !ts.isBlock(node) &&
        entirelyAdded(node.getStart(sourceFile), node.end, sourceFile, addedLines)) {
      add(node, '', 'statement');
    }
    if (ts.isBinaryExpression(node) && LOGICAL_KINDS.has(node.operatorToken.kind) && isWithinCondition(node)) {
      const start = node.getStart(sourceFile);
      const operator = node.operatorToken;
      // Keep even the trivia on the surviving side, and preserve its operator grouping.
      if (entirelyAdded(operator.getStart(sourceFile), node.end, sourceFile, addedLines)) {
        add(node, `(${source.slice(start, operator.getStart(sourceFile))})`, 'condition-right');
      }
      if (entirelyAdded(start, operator.end, sourceFile, addedLines)) {
        add(node, `(${source.slice(operator.end, node.end)})`, 'condition-left');
      }
    }
    return false;
  }
  visit(sourceFile);
  found.sort((a, b) => Buffer.byteLength(b.before, 'utf8') - Buffer.byteLength(a.before, 'utf8') || a.start - b.start || a.kind.localeCompare(b.kind));
  return found.slice(0, limit);
}

export function applyDeletionCandidate(source, item) {
  if (typeof source !== 'string' || !item || !Number.isInteger(item.start) || !Number.isInteger(item.end) ||
      item.start < 0 || item.end < item.start || source.slice(item.start, item.end) !== item.before || typeof item.replacement !== 'string') return null;
  return source.slice(0, item.start) + item.replacement + source.slice(item.end);
}
