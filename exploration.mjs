import path from 'node:path';
import ts from 'typescript';
import { declarationEntries, rankedSymbols, utf8Prefix } from './context.mjs';

const MAX_QUERY_BYTES = 1024;
const MAX_HOPS = 3;
const MAX_RESULT_COUNT = 16;
const MAX_SNIPPET_BYTES = 1536;
const MAX_SEARCH_FILES = 128;
const slash = (value) => value.replaceAll('\\', '/');
const sourcePath = (file) => typeof file === 'string' && /\.(?:[cm]?tsx?)$/i.test(file);

const eligibleSourceFile = (file) => sourcePath(file) && !/\.d\.(?:ts|mts|cts)$/i.test(file) &&
  !/(^|\/)(?:node_modules|vendor|dist|build|out|coverage|generated|__generated__|types|typings|declarations?|configs?|__tests__|tests?|specs?|fixtures?)(\/|$)/i.test(file) &&
  !/(^|\/)[^/]+\.(?:test|spec|config|generated|gen)\.(?:[cm]?tsx?)$/i.test(file);

function safeRelativeFile(input) {
  if (typeof input !== 'string' || !input || input.includes('\0') || input.startsWith('/') || /^[a-z]:/i.test(input)) return null;
  const normalized = slash(input);
  const parts = normalized.split('/');
  if (parts.some((part) => !part || part === '.' || part === '..')) return null;
  return parts.join('/');
}

function selector(query) {
  const coordinate = /^(.+):(\d+):(\d+)$/.exec(query);
  if (coordinate) {
    const file = safeRelativeFile(coordinate[1]);
    const line = Number(coordinate[2]);
    const column = Number(coordinate[3]);
    return file && Number.isSafeInteger(line) && line > 0 && Number.isSafeInteger(column) && column > 0
      ? { file, line, column }
      : null;
  }
  const separator = query.lastIndexOf('#');
  if (separator < 1 || separator === query.length - 1) return null;
  const file = safeRelativeFile(query.slice(0, separator));
  const symbol = query.slice(separator + 1);
  return file && /^[$_\p{ID_Start}][$\u200c\u200d_\p{ID_Continue}]*$/u.test(symbol) ? { file, symbol } : null;
}

function candidateIdentity(item) {
  return {
    file: item.file,
    symbol: item.symbol,
    ...(typeof item.container === 'string' ? { container: item.container } : {}),
    kind: item.kind,
    line: item.line,
    column: item.column,
  };
}

function focusAt(root, text, file, candidate) {
  if (!candidate || typeof candidate.name !== 'string' || candidate.file !== file || !Number.isInteger(candidate.line) || !Number.isInteger(candidate.column)) return null;
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const matches = declarationEntries(source, file).filter((entry) => entry.symbol === candidate.name && entry.line === candidate.line && entry.column === candidate.column);
  if (matches.length !== 1) return null;
  const { _start, ...entry } = matches[0];
  return entry;
}

function byteSize(value) {
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

/** Read-only branch navigation over tracked editable source paths. */
export function createReadOnlyExplorer({ root, trackedFiles, kernel, readFile, canReadFile, maxCalls = 8, maxBytes = 8192, maxResults = 12 } = {}) {
  if (typeof root !== 'string' || !root || !kernel || typeof kernel.slice !== 'function' || typeof readFile !== 'function') throw new TypeError('Explorer requires a repository, semantic kernel and readFile callback.');
  if (!Number.isInteger(maxCalls) || maxCalls < 0 || maxCalls > 32 || !Number.isInteger(maxBytes) || maxBytes < 0 || maxBytes > 64 * 1024) throw new RangeError('Invalid navigation budget.');
  const allow = new Set([...trackedFiles || []].map(safeRelativeFile).filter((file) => file && eligibleSourceFile(file) && (!canReadFile || canReadFile(file))));
  const allowedFiles = [...allow];
  let calls = 0;
  let bytes = 0;

  const charge = (result) => {
    const size = byteSize(result);
    if (size > maxBytes - bytes) throw new RangeError('Navigation byte budget exhausted; no partial result was exposed.');
    bytes += size;
    return result;
  };
  const begin = () => {
    if (calls >= maxCalls) throw new RangeError('Navigation call budget exhausted.');
    calls += 1;
  };
  const assertFile = (file) => {
    const normalized = safeRelativeFile(file);
    if (!normalized || !allow.has(normalized)) throw new Error('Navigation target is outside the tracked editable-source allowlist.');
    return normalized;
  };

  return Object.freeze({
    get budget() { return { calls, maxCalls, bytes, maxBytes }; },
    includeFile(input) {
      const file = safeRelativeFile(input);
      if (!file || !eligibleSourceFile(file) || canReadFile && !canReadFile(file)) throw new Error('Only an admitted editable TypeScript source can enter the navigation allowlist.');
      if (allow.has(file)) return;
      allow.add(file);
      allowedFiles.push(file);
    },
    async searchSymbols(query) {
      begin();
      if (typeof query !== 'string' || !query.trim() || Buffer.byteLength(query, 'utf8') > MAX_QUERY_BYTES) throw new TypeError('search_symbols requires a nonempty query up to 1 KiB.');
      const scanFiles = allowedFiles.length > MAX_SEARCH_FILES ? allowedFiles.slice(0, MAX_SEARCH_FILES) : allowedFiles;
      const ranked = await rankedSymbols(root, scanFiles, query.trim(), '', readFile);
      const results = ranked.slice(0, Math.min(MAX_RESULT_COUNT, maxResults)).map(candidateIdentity);
      return charge({ operation: 'search_symbols', query: query.trim().slice(0, 256), results, more: Math.max(0, ranked.length - results.length), filesTruncated: allowedFiles.length > scanFiles.length });
    },
    async slice(query, hops = 1) {
      begin();
      if (typeof query !== 'string' || Buffer.byteLength(query, 'utf8') > MAX_QUERY_BYTES) throw new TypeError('slice requires a selector up to 1 KiB.');
      if (!Number.isInteger(hops) || hops < 0 || hops > MAX_HOPS) throw new RangeError(`slice hops must be from 0 to ${MAX_HOPS}.`);
      const selected = selector(query);
      if (!selected) throw new Error('slice requires a file-qualified path#symbol or path:line:column selector.');
      const file = assertFile(selected.file);
      const result = await kernel.slice(query, hops);
      const candidates = (result.candidates || []).filter((item) => allow.has(safeRelativeFile(item.file))).slice(0, MAX_RESULT_COUNT);
      const snippets = (result.snippets || []).filter((item) => allow.has(safeRelativeFile(item.file))).slice(0, MAX_RESULT_COUNT).map((item) => {
        const text = typeof item.text === 'string' ? item.text : '';
        const bounded = utf8Prefix(text, MAX_SNIPPET_BYTES);
        return { kind: item.kind, file: item.file, ...(Number.isInteger(item.line) ? { line: item.line } : {}), ...(Number.isInteger(item.column) ? { column: item.column } : {}), text: bounded, ...(bounded.length < text.length ? { truncated: true } : {}) };
      });
      let focus = null;
      if (result.status === 'ok') {
        const match = candidates.filter((candidate) => candidate.file === file &&
          (!selected.line || (candidate.line === selected.line && candidate.column === selected.column)) &&
          (!selected.symbol || candidate.name === selected.symbol));
        if (match.length === 1) focus = focusAt(root, await readFile(root, file), file, match[0]);
      }
      return charge({ operation: 'slice', query, status: result.status, candidates, snippets, truncated: Boolean(result.truncated), ...(focus ? { focus } : {}) });
    },
    async quickFixes() {
      begin();
      const diagnostics = kernel.diagnostics().filter((item) => item.file && Number.isInteger(item.line) && Number.isInteger(item.column) && allow.has(safeRelativeFile(item.file)) && Number.isInteger(item.code));
      const fixes = [];
      for (const item of diagnostics.slice(0, 24)) {
        const file = assertFile(item.file);
        for (const fix of kernel.quickFixes(file, item.line, item.column, item.code)) {
          if (!Array.isArray(fix.files) || !fix.files.length || fix.files.some((target) => !allow.has(safeRelativeFile(target)))) continue;
          fixes.push({ id: fix.id, title: fix.title, fixName: fix.fixName, ...(fix.description ? { description: fix.description } : {}), file, line: item.line, column: item.column, code: item.code, files: fix.files.map(safeRelativeFile).sort(), edits: fix.edits });
          if (fixes.length >= Math.min(MAX_RESULT_COUNT, maxResults)) break;
        }
        if (fixes.length >= Math.min(MAX_RESULT_COUNT, maxResults)) break;
      }
      return charge({ operation: 'quick_fixes', diagnostics: diagnostics.length, fixes });
    },
  });
}

export const navigationSelector = selector;
