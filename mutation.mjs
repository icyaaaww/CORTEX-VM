import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { promisify } from 'node:util';
import { execFile as nodeExecFile } from 'node:child_process';
import ts from 'typescript';
import { createHash } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';

const execFile = promisify(nodeExecFile);
const DEFAULT_MAX_MUTATIONS = 20;
const MAX_MUTATIONS = 100;
const MAX_CHANGED_FILES = 256;
const MAX_SOURCE_BYTES = 2 * 1024 * 1024;
const MAX_TOTAL_SOURCE_BYTES = 16 * 1024 * 1024;
const GIT_TIMEOUT_MS = 15_000;
const RESULT_TEXT_LIMIT = 400;
const EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts']);
const OPERATOR_ALTERNATIVES = new Map([
  [ts.SyntaxKind.PlusToken, '-'],
  [ts.SyntaxKind.MinusToken, '+'],
  [ts.SyntaxKind.AsteriskToken, '/'],
  [ts.SyntaxKind.SlashToken, '*'],
  [ts.SyntaxKind.PercentToken, '*'],
  [ts.SyntaxKind.EqualsEqualsEqualsToken, '!=='],
  [ts.SyntaxKind.ExclamationEqualsEqualsToken, '==='],
  [ts.SyntaxKind.EqualsEqualsToken, '!='],
  [ts.SyntaxKind.ExclamationEqualsToken, '=='],
  [ts.SyntaxKind.GreaterThanToken, '<='],
  [ts.SyntaxKind.GreaterThanEqualsToken, '<'],
  [ts.SyntaxKind.LessThanToken, '>='],
  [ts.SyntaxKind.LessThanEqualsToken, '>'],
  [ts.SyntaxKind.AmpersandAmpersandToken, '||'],
  [ts.SyntaxKind.BarBarToken, '&&'],
  [ts.SyntaxKind.QuestionQuestionToken, '||'],
]);

function foldPath(value) {
  return process.platform === 'win32' ? value.toLowerCase() : value;
}

function isWithin(parent, child) {
  const relative = path.relative(parent, child);
  return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`));
}

function validGitPath(value) {
  if (typeof value !== 'string' || !value || value.includes('\0') || value.includes('\\') || value.includes(':') || path.isAbsolute(value) || path.win32.isAbsolute(value)) return false;
  return value.split('/').every((part) => part && part !== '.' && part !== '..' && part.toLowerCase() !== '.git');
}

function editableTypeScript(file) {
  const normalized = file.replaceAll('\\', '/');
  const extension = path.posix.extname(normalized).toLowerCase();
  return EXTENSIONS.has(extension) && !/\.d\.[cm]?ts$/i.test(normalized) &&
    !/(^|\/)(?:__tests__|tests?|specs?|fixtures?)(\/|$)/i.test(normalized) &&
    !/\.(?:test|spec)\.[^.]+$/i.test(normalized) &&
    !/(^|\/)(?:tsconfig(?:\.[^/]*)?\.ts|(?:vitest|jest)\.config\.[cm]?ts)$/i.test(normalized);
}

function decodeUtf8(value, label) {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(value);
  } catch {
    throw new Error(`${label} is not valid UTF-8`);
  }
}

async function git(repo, args, { encoding = 'utf8', maxBuffer = 32 * 1024 * 1024 } = {}) {
  const { stdout } = await execFile('git', args, {
    cwd: repo,
    encoding,
    maxBuffer,
    timeout: GIT_TIMEOUT_MS,
    windowsHide: true,
    shell: false,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' },
  });
  return stdout;
}

async function canonicalRepo(repo) {
  if (typeof repo !== 'string' || !repo) throw new Error('A repository path is required');
  const resolved = path.resolve(repo);
  const real = await fs.realpath(resolved);
  const info = await fs.stat(real);
  if (!info.isDirectory() || foldPath(real) !== foldPath(resolved)) throw new Error('Repository root must be a real directory, not a symlink');
  const top = (await git(real, ['rev-parse', '--show-toplevel'])).trim();
  const realTop = await fs.realpath(top);
  if (foldPath(realTop) !== foldPath(real)) throw new Error('Repository path must be the Git worktree root');
  return real;
}

function parseIndexEntries(raw) {
  const text = decodeUtf8(raw, 'Git index paths');
  const entries = new Map();
  for (const item of text.split('\0')) {
    if (!item) continue;
    const separator = item.indexOf('\t');
    if (separator < 0) throw new Error('Git returned an invalid index entry');
    const header = item.slice(0, separator).split(' ');
    const file = item.slice(separator + 1);
    if (header.length !== 3 || !/^[0-9a-f]{40,64}$/i.test(header[1]) || header[2] !== '0' || !validGitPath(file)) {
      throw new Error('Git index contains an unmerged or unsafe path');
    }
    if (!['100644', '100755'].includes(header[0])) throw new Error('Git index contains a symlink or non-regular file');
    entries.set(file, { mode: header[0], oid: header[1] });
  }
  return entries;
}

function addedLines(diff) {
  const lines = new Set();
  let newLine = 0;
  let inHunk = false;
  for (const line of diff.split(/\r?\n/)) {
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (hunk) {
      newLine = Number(hunk[1]);
      inHunk = true;
      continue;
    }
    if (!inHunk || !line || line.startsWith('\\')) continue;
    if (line.startsWith('+')) {
      lines.add(newLine);
      newLine += 1;
    } else if (line.startsWith('-')) {
      continue;
    } else if (line.startsWith(' ')) {
      newLine += 1;
    }
  }
  return lines;
}

function lineOf(sourceFile, position) {
  return sourceFile.getLineAndCharacterOfPosition(position).line + 1;
}

function isExecutableExpression(node) {
  if (!ts.isExpression(node)) return false;
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (ts.isTypeNode(parent) || ts.isTypeElement(parent) || ts.isInterfaceDeclaration(parent) || ts.isTypeAliasDeclaration(parent) || ts.isImportDeclaration(parent) || ts.isExportDeclaration(parent)) return false;
  }
  return true;
}

function replacementFor(node, sourceFile, source) {
  if (!isExecutableExpression(node)) return null;

  if (ts.isBinaryExpression(node)) {
    const after = OPERATOR_ALTERNATIVES.get(node.operatorToken.kind);
    return after === undefined ? null : {
      start: node.operatorToken.getStart(sourceFile),
      end: node.operatorToken.getEnd(),
      before: node.operatorToken.getText(sourceFile),
      after,
      kind: 'binary-operator',
    };
  }

  if (ts.isConditionalExpression(node)) {
    const start = node.whenTrue.getStart(sourceFile);
    const end = node.whenFalse.getEnd();
    const before = source.slice(start, end);
    const whenTrue = source.slice(start, node.whenTrue.getEnd());
    const whenFalse = source.slice(node.whenFalse.getStart(sourceFile), end);
    const after = `${whenFalse} : ${whenTrue}`;
    return before === after ? null : { start, end, before, after, kind: 'conditional-branches' };
  }

  if (node.kind === ts.SyntaxKind.TrueKeyword || node.kind === ts.SyntaxKind.FalseKeyword) {
    return { start: node.getStart(sourceFile), end: node.getEnd(), before: node.getText(sourceFile), after: node.kind === ts.SyntaxKind.TrueKeyword ? 'false' : 'true', kind: 'boolean-literal' };
  }

  if (ts.isNumericLiteral(node)) {
    const value = Number(node.text.replaceAll('_', ''));
    if (!Number.isFinite(value)) return null;
    const replacement = value === 0 ? 1 : value === 1 ? 0 : value - 1;
    if (replacement === value) return null;
    return { start: node.getStart(sourceFile), end: node.getEnd(), before: node.getText(sourceFile), after: String(replacement), kind: 'numeric-literal' };
  }

  if (ts.isStringLiteral(node) || node.kind === ts.SyntaxKind.NoSubstitutionTemplateLiteral) {
    const value = node.text;
    return { start: node.getStart(sourceFile), end: node.getEnd(), before: node.getText(sourceFile), after: JSON.stringify(value ? '' : 'x'), kind: 'string-literal' };
  }

  return null;
}

function mutationsFor(file, source, changedLines) {
  const scriptKind = file.toLowerCase().endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sourceFile = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, scriptKind);
  if (sourceFile.parseDiagnostics.length) return { mutations: [], error: 'staged TypeScript has syntax diagnostics' };
  const mutations = [];
  const seen = new Set();

  function visit(node) {
    const candidate = replacementFor(node, sourceFile, source);
    if (candidate) {
      let tokenPosition = candidate.start;
      let hasChangedToken = changedLines.has(lineOf(sourceFile, candidate.start));
      if (ts.isBinaryExpression(node)) {
        tokenPosition = node.operatorToken.getStart(sourceFile);
        hasChangedToken = changedLines.has(lineOf(sourceFile, tokenPosition));
      } else if (ts.isConditionalExpression(node)) {
        const questionPosition = node.questionToken.getStart(sourceFile);
        const colonPosition = node.colonToken.getStart(sourceFile);
        hasChangedToken = changedLines.has(lineOf(sourceFile, questionPosition)) || changedLines.has(lineOf(sourceFile, colonPosition));
        tokenPosition = changedLines.has(lineOf(sourceFile, questionPosition)) ? questionPosition : colonPosition;
      }
      if (hasChangedToken) {
        const key = `${candidate.start}:${candidate.end}:${candidate.after}`;
        if (!seen.has(key)) {
          seen.add(key);
          mutations.push({
            file,
            line: lineOf(sourceFile, tokenPosition),
            column: sourceFile.getLineAndCharacterOfPosition(tokenPosition).character + 1,
            kind: candidate.kind,
            before: candidate.before,
            after: candidate.after,
            start: candidate.start,
            end: candidate.end,
          });
        }
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(sourceFile);
  return { mutations, error: null };
}

async function stagedChanges(repo, indexEntries) {
  const changedRaw = await git(repo, ['diff', '--cached', '--name-only', '-z', '--diff-filter=ACMRT', '--no-renames'], { encoding: 'buffer' });
  const files = decodeUtf8(changedRaw, 'Staged paths').split('\0').filter(Boolean);
  if (files.length > MAX_CHANGED_FILES) throw new Error('Staged diff exceeds the changed-file limit');
  const candidates = [];
  const invalid = [];
  let sourceBytes = 0;

  for (const file of files) {
    if (!validGitPath(file)) {
      invalid.push({ file, outcome: 'invalid', reason: 'unsafe staged path' });
      continue;
    }
    if (!editableTypeScript(file)) continue;
    const indexed = indexEntries.get(file);
    if (!indexed) {
      invalid.push({ file, outcome: 'invalid', reason: 'changed TypeScript is absent from the Git index' });
      continue;
    }
    const diff = await git(repo, ['diff', '--cached', '--no-ext-diff', '--no-color', '--no-renames', '--no-textconv', '--unified=0', '--', file]);
    const changedLines = addedLines(diff);
    if (!changedLines.size) continue;
    const raw = await git(repo, ['cat-file', 'blob', indexed.oid], { encoding: 'buffer', maxBuffer: MAX_SOURCE_BYTES + 1 });
    if (raw.length > MAX_SOURCE_BYTES) {
      invalid.push({ file, outcome: 'invalid', reason: 'changed TypeScript exceeds the source-size limit' });
      continue;
    }
    sourceBytes += raw.length;
    if (sourceBytes > MAX_TOTAL_SOURCE_BYTES) throw new Error('Changed TypeScript exceeds the total source-size limit');
    let source;
    try {
      source = decodeUtf8(raw, `Staged TypeScript ${file}`);
    } catch {
      invalid.push({ file, outcome: 'invalid', reason: 'staged TypeScript is not valid UTF-8' });
      continue;
    }
    const generated = mutationsFor(file, source, changedLines);
    if (generated.error) {
      invalid.push({ file, outcome: 'invalid', reason: generated.error });
      continue;
    }
    candidates.push(...generated.mutations.map((mutation) => ({ ...mutation, source })));
  }

  candidates.sort((a, b) => a.file.localeCompare(b.file) || a.start - b.start || a.end - b.end || a.kind.localeCompare(b.kind));
  return { candidates, invalid };
}

async function checkedPath(root, file) {
  if (!validGitPath(file)) throw new Error('Unsafe project path');
  const realRoot = await fs.realpath(root);
  const rootInfo = await fs.lstat(root);
  if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory() || foldPath(realRoot) !== foldPath(root)) throw new Error('Candidate root is not a real directory');
  const target = path.resolve(root, ...file.split('/'));
  if (!isWithin(root, target)) throw new Error('Project path escaped the candidate root');
  let current = root;
  const parts = file.split('/');
  for (let index = 0; index < parts.length; index += 1) {
    current = path.join(current, parts[index]);
    const info = await fs.lstat(current);
    if (info.isSymbolicLink()) throw new Error('Candidate path contains a symlink');
    if (index < parts.length - 1 && !info.isDirectory()) throw new Error('Candidate path traverses a non-directory');
    if (index === parts.length - 1 && !info.isFile()) throw new Error('Candidate path is not a regular file');
  }
  return target;
}

async function copyUntrackedFile(repo, sandbox, file) {
  if (!validGitPath(file)) throw new Error('Untracked path is unsafe');
  let source = repo;
  for (const part of file.split('/')) {
    source = path.join(source, part);
    const info = await fs.lstat(source);
    if (info.isSymbolicLink()) throw new Error('Untracked source contains a symlink');
  }
  const info = await fs.lstat(source);
  if (!info.isFile()) throw new Error('Untracked candidate input is not a regular file');
  const target = path.resolve(sandbox, ...file.split('/'));
  if (!isWithin(sandbox, target)) throw new Error('Untracked path escaped the candidate root');
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.copyFile(source, target);
}

async function createCandidateRoot(repo, indexEntries) {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cortex-mutation-'));
  const realTemp = await fs.realpath(tempRoot);
  if (isWithin(repo, realTemp) || !isWithin(await fs.realpath(os.tmpdir()), realTemp)) {
    await fs.rm(tempRoot, { recursive: true, force: true });
    throw new Error('Temporary candidate root is not isolated from the repository');
  }
  try {
    for (const file of indexEntries.keys()) {
      if (!validGitPath(file)) throw new Error('Git index contains an unsafe path');
    }
    await git(repo, ['checkout-index', '--all', `--prefix=${realTemp}${path.sep}`]);
    const untrackedRaw = await git(repo, ['ls-files', '--others', '--exclude-standard', '-z'], { encoding: 'buffer' });
    const untracked = decodeUtf8(untrackedRaw, 'Untracked paths').split('\0').filter(Boolean);
    for (const file of untracked) await copyUntrackedFile(repo, realTemp, file);
    return realTemp;
  } catch (error) {
    await fs.rm(realTemp, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

export async function fingerprintCandidateTree(root) {
  const resolved = path.resolve(root);
  const info = await fs.lstat(resolved);
  const realRoot = await fs.realpath(resolved);
  if (info.isSymbolicLink() || !info.isDirectory() || foldPath(realRoot) !== foldPath(resolved)) throw new Error('Candidate root must be a real directory');
  const hash = createHash('sha256');

  async function visit(directory, relativeDirectory = '') {
    const names = (await fs.readdir(directory)).sort();
    for (const name of names) {
      const file = path.join(directory, name);
      const relative = relativeDirectory ? `${relativeDirectory}/${name}` : name;
      const item = await fs.lstat(file);
      if (item.isSymbolicLink()) throw new Error('Candidate tree contains a symlink');
      if (item.isDirectory()) {
        hash.update(`dir\0${relative}\0${item.mode & 0o777}\0`);
        await visit(file, relative);
        continue;
      }
      if (!item.isFile()) throw new Error('Candidate tree contains a non-regular file');
      hash.update(`file\0${relative}\0${item.mode & 0o777}\0${item.size}\0`);
      const handle = await fs.open(file, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
      try {
        if (!(await handle.stat()).isFile()) throw new Error('Candidate file changed while fingerprinting');
        for await (const chunk of handle.createReadStream({ autoClose: false })) hash.update(chunk);
      } finally {
        await handle.close().catch(() => {});
      }
    }
  }

  await visit(resolved);
  return hash.digest('hex');
}

async function removeCandidateRoot(root) {
  if (!root) return;
  await fs.rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
}

function shortReason(value, fallback) {
  if (typeof value !== 'string' || !value.trim()) return fallback;
  return value.slice(0, RESULT_TEXT_LIMIT);
}

function classifyResult(result) {
  const candidateTreeUnchanged = result?.candidateTreeUnchanged === true;
  const invalid = (reason) => ({ outcome: 'invalid', candidateTreeUnchanged, reason });
  if (!result || typeof result !== 'object' || Array.isArray(result)) return invalid('callback returned no structured result');
  if (result.timedOut === true) return invalid('behavior command timed out');
  if (result.compilerError === true) return invalid('mutant did not compile');
  if (result.harnessError === true) return invalid('behavior test harness failed');
  if (result.status === 'invalid') return invalid(shortReason(result.reason, 'callback marked result invalid'));
  if (!candidateTreeUnchanged) return invalid('candidate tree integrity was not confirmed');
  if (result.status === 'passed' && result.exitCode === 0) return { outcome: 'survived', candidateTreeUnchanged: true, exitCode: 0, evidenceSummary: shortReason(result.evidenceSummary, '') };
  if (result.status === 'behavioral-failure' && result.evidence === 'assertion' && Number.isInteger(result.exitCode) && result.exitCode !== 0) {
    return { outcome: 'killed', candidateTreeUnchanged: true, exitCode: result.exitCode, evidence: 'assertion', evidenceSummary: shortReason(result.evidenceSummary, 'identified behavioral assertion failure') };
  }
  return invalid(result.status === 'behavioral-failure' ? 'nonzero exit lacked behavioral assertion evidence' : 'callback result did not match the required evidence schema');
}


function reportResult(mutation, outcome) {
  const { source, start, end, ...details } = mutation;
  return { ...details, ...outcome };
}

function finishReport(enabled, results, totalCandidates, limit) {
  const summary = {
    candidates: totalCandidates,
    executed: results.filter((result) => result.executed === true).length,
    killed: results.filter((result) => result.outcome === 'killed').length,
    survived: results.filter((result) => result.outcome === 'survived').length,
    invalid: results.filter((result) => result.outcome === 'invalid').length,
  };
  const truncated = totalCandidates > limit;
  const accepted = enabled && summary.candidates > 0 && summary.invalid === 0 && summary.survived === 0 && summary.killed === summary.candidates && !truncated;
  const status = !enabled ? 'disabled' : summary.candidates === 0 ? (summary.invalid ? 'invalid' : 'no-candidates') : truncated ? 'incomplete' : summary.invalid ? 'invalid' : summary.survived ? 'survived' : accepted ? 'passed' : 'invalid';
  return { version: 1, enabled, status, accepted, truncated, limit, summary, mutations: results };
}

/**
 * Run bounded AST expression mutations from the staged Git diff in disposable candidate trees.
 * A bare process exit code is never enough behavioral evidence.
 */
export async function runDiffMutations({ repo, enabled = false, runBehavior, maxMutations = DEFAULT_MAX_MUTATIONS, timeoutMs = 30_000 } = {}) {
  const emptyReport = (status, reason) => ({
    version: 1,
    enabled: enabled === true,
    status,
    accepted: false,
    truncated: false,
    limit: maxMutations,
    summary: { candidates: 0, executed: 0, killed: 0, survived: 0, invalid: reason ? 1 : 0 },
    mutations: reason ? [{ outcome: 'invalid', reason }] : [],
  });
  if (enabled !== true) return emptyReport('disabled');
  if (!Number.isInteger(maxMutations) || maxMutations < 1 || maxMutations > MAX_MUTATIONS) return emptyReport('invalid', 'maxMutations must be an integer from 1 to 100');
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1_000 || timeoutMs > 120_000) return emptyReport('invalid', 'timeoutMs must be an integer from 1000 to 120000');
  if (typeof runBehavior !== 'function') return emptyReport('invalid', 'trusted behavior callback is required');

  let root;
  let candidateRoot;
  try {
    root = await canonicalRepo(repo);
    const indexEntries = parseIndexEntries(await git(root, ['ls-files', '--stage', '-z'], { encoding: 'buffer' }));
    const { candidates, invalid } = await stagedChanges(root, indexEntries);
    const limited = candidates.slice(0, maxMutations);
    const results = invalid.slice();
    if (!limited.length) return finishReport(true, results, 0, maxMutations);

    for (const mutation of limited) {
      let activeRoot = candidateRoot;
      if (!activeRoot) {
        activeRoot = await createCandidateRoot(root, indexEntries);
        candidateRoot = activeRoot;
      }
      let callbackInvoked = false;
      try {
        const mutantPath = await checkedPath(activeRoot, mutation.file);
        const original = Buffer.from(mutation.source, 'utf8');
        const mutated = `${mutation.source.slice(0, mutation.start)}${mutation.after}${mutation.source.slice(mutation.end)}`;
        await fs.writeFile(mutantPath, mutated, { flag: 'w' });

        const controller = new AbortController();
        let timer;
        let timeoutResolve;
        const timeout = new Promise((resolve) => { timeoutResolve = resolve; });
        timer = setTimeout(() => {
          controller.abort(new Error('Mutation behavior command timed out'));
          timeoutResolve({ mutationTimedOut: true });
        }, timeoutMs);
        const callbackPromise = Promise.resolve().then(() => {
          callbackInvoked = true;
          return runBehavior({ candidateRoot: activeRoot, mutation: reportResult(mutation, {}), signal: controller.signal, timeoutMs });
        });
        // Promise.race attaches a rejection handler to a callback that may outlive its abort signal.
        let raw;
        try {
          raw = await Promise.race([callbackPromise, timeout]);
        } finally {
          clearTimeout(timer);
        }
        if (raw?.mutationTimedOut === true) {
          results.push(reportResult(mutation, { outcome: 'invalid', candidateTreeUnchanged: false, reason: 'behavior command timed out', executed: true }));

          await removeCandidateRoot(activeRoot);
          candidateRoot = null;
          continue;
        }
        const outcome = classifyResult(raw);
        if (raw?.candidateTreeUnchanged === true) {
          const safeMutantPath = await checkedPath(activeRoot, mutation.file);
          await fs.writeFile(safeMutantPath, original);
        } else {
          await removeCandidateRoot(activeRoot);
          candidateRoot = null;
        }
        results.push(reportResult(mutation, { ...outcome, executed: true }));
      } catch (error) {
        results.push(reportResult(mutation, { outcome: 'invalid', candidateTreeUnchanged: false, reason: shortReason(error?.message, 'mutation execution failed'), executed: callbackInvoked }));
        if (activeRoot) {
          await removeCandidateRoot(activeRoot).catch(() => {});
          candidateRoot = null;
        }
      }
    }
    return finishReport(true, results, candidates.length, maxMutations);
  } catch (error) {
    return emptyReport('invalid', shortReason(error?.message, 'mutation setup failed'));
  } finally {
    if (candidateRoot) await removeCandidateRoot(candidateRoot).catch(() => {});
  }
}

export { editableTypeScript };
