import {createHash} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {chmod, copyFile, lstat, mkdir, readFile, readdir, realpath, rm, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {pathToFileURL} from 'node:url';

// Coordinator only. Never invoke git, an agent, an oracle, or a network client.
const sha = data => createHash('sha256').update(data).digest('hex');
const privateName = /^(?:\.git|\.svn|\.hg|\.gitmodules|\.npmrc|\.netrc|\.env(?:\..*)?|\.ssh|\.claude|\.codex|\.omp|\.cortex(?:[.-].*)?|CLAUDE\.md|AGENTS\.md|node_modules)$/i;
const compareName = (a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b));
const isInside = (root, child) => child === root || child.startsWith(root.endsWith(path.sep) ? root : root + path.sep);

async function publicTask(file) {
  const task = JSON.parse(await readFile(file, 'utf8'));
  if (!task || Object.keys(task).sort().join(',') !== 'brief,publicTest' ||
      typeof task.brief !== 'string' || !task.brief.trim() || !Array.isArray(task.publicTest) ||
      !task.publicTest.length || !task.publicTest.every(s => typeof s === 'string' && s.length && !s.includes('\0'))) {
    throw new Error('Public task must contain only a nonempty brief and a publicTest argv array.');
  }
  return JSON.stringify({brief: task.brief, publicTest: task.publicTest}) + '\n';
}

// Precondition: trusted, quiescent, independently reviewed export of the pinned parent.
// This rejects common accidental leaks. File names cannot attest that contents are public.
async function fingerprintTree(source, copyRoot) {
  const tree = createHash('sha256').update('blind-public-tree-v1\n');
  const visit = async (prefix) => {
    const names = (await readdir(path.join(source, prefix))).sort(compareName);
    const seen = new Set();
    for (const name of names) {
      const lower = name.normalize('NFC').toLowerCase();
      if (seen.has(lower) || privateName.test(name) || /[<>:"\\|?*\x00-\x1f]|[. ]$/.test(name) ||
          /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name)) throw new Error('Excluded or ambiguous path in public export.');
      seen.add(lower);
      const rel = prefix ? prefix + '/' + name : name;
      const from = path.join(source, rel);
      const stat = await lstat(from);
      if (!stat.isDirectory() && (!stat.isFile() || stat.nlink !== 1)) throw new Error('Links and special files are not public inputs.');
      const to = copyRoot && path.join(copyRoot, rel);
      if (stat.isDirectory()) {
        tree.update(JSON.stringify(['dir', rel]) + '\n');
        if (to) await mkdir(to, {mode: 0o755});
        await visit(rel);
      } else {
        if (to) {
          await copyFile(from, to);
          await chmod(to, 0o644);
        }
        const hash = createHash('sha256');
        for await (const chunk of createReadStream(to || from)) hash.update(chunk);
        tree.update(JSON.stringify(['file', rel, hash.digest('hex')]) + '\n');
      }
    }
  };
  await visit('');
  return tree.digest('hex');
}

export async function publicInput(sourcePath, taskFile, expected, destination) {
  if (!(await lstat(sourcePath)).isDirectory()) throw new Error('Expected a plain public directory.');
  const source = await realpath(sourcePath);
  const taskPath = await realpath(taskFile);
  if (isInside(source, taskPath)) throw new Error('Keep the task envelope outside the parent tree.');
  const task = await publicTask(taskPath);
  let created;
  try {
    let work;
    if (destination !== undefined) {
      if (!/^[a-f0-9]{64}$/.test(expected ?? '')) throw new Error('Staging requires a committed input SHA-256.');
      const dest = path.resolve(destination);
      const parent = await realpath(path.dirname(dest));
      const outside = path.join(parent, path.basename(dest));
      if (isInside(source, outside)) throw new Error('Staging destination must be outside the input.');
      await mkdir(outside, {mode: 0o700}); // Must not exist. Never merge with a previous attempt.
      created = outside;
      work = path.join(created, 'work');
      await mkdir(work);
    }
    const publicTreeSha256 = await fingerprintTree(source, work);
    const taskSha256 = sha(task);
    const inputSha256 = sha(`blind-input-v1\n${publicTreeSha256}\n${taskSha256}\n`);
    if (destination !== undefined) {
      if (inputSha256 !== expected) throw new Error('Public input digest mismatch; staging rejected.');
      await writeFile(path.join(created, 'task.json'), task, {flag: 'wx', mode: 0o644});
    }
    return {publicTreeSha256, taskSha256, inputSha256};
  } catch (error) {
    if (created) await rm(created, {recursive: true, force: true});
    throw error;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [cmd, ...args] = process.argv.slice(2);
  if ((cmd === 'fingerprint' && args.length === 2) || (cmd === 'stage' && args.length === 4)) {
    try { console.log(JSON.stringify(await publicInput(...args))); }
    catch (error) { console.error(error.message); process.exitCode = 1; }
  } else {
    console.log('fingerprint PUBLIC_PARENT_TREE PUBLIC_TASK_JSON\nstage PUBLIC_PARENT_TREE PUBLIC_TASK_JSON EXPECTED_INPUT_SHA256 NEW_DESTINATION');
    if (cmd !== '--help') process.exitCode = 2;
  }
}
