import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync, mkdirSync, rmSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import test from 'node:test';

const project = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function run(file, args, options = {}) {
  const result = spawnSync(file, args, {encoding: 'utf8', timeout: 15_000, windowsHide: true, ...options});
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return result.stdout;
}

test('runAgent refuses missing credentials before invoking its provider transport', () => {
  const scratch = mkdtempSync(path.join(os.tmpdir(), 'cortex-no-credential-guard-'));
  const repo = path.join(scratch, 'repo');
  mkdirSync(repo);
  writeFileSync(path.join(scratch, 'empty.gitconfig'), '');
  writeFileSync(path.join(repo, 'index.ts'), 'export function parseCount(value: string): number { return Number(value); }\n');
  const env = Object.fromEntries(['PATH', 'Path', 'SYSTEMROOT', 'SystemRoot', 'TEMP', 'TMP'].filter((key) => process.env[key]).map((key) => [key, process.env[key]]));
  Object.assign(env, {GIT_CONFIG_GLOBAL: path.join(scratch, 'empty.gitconfig'), GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0'});
  try {
    run('git', ['init', '-q', repo], {env});
    run('git', ['-C', repo, 'add', 'index.ts'], {env});
    run('git', ['-C', repo, '-c', 'user.name=CORTEX guard test', '-c', 'user.email=guard@invalid', 'commit', '-qm', 'Add one TypeScript source'], {env});

    const script = `
      import assert from 'node:assert/strict';
      import {runAgent} from ${JSON.stringify(pathToFileURL(path.join(project, 'runtime.mjs')).href)};
      let providerCalls = 0;
      try {
        await runAgent({
          repo: process.argv[1],
          goal: 'Correct parseCount to reject invalid numeric input.',
          testCommand: [process.execPath, '-e', "console.error('AssertionError: intentional baseline failure'); process.exit(1)"],
          maxRounds: 1,
          testTimeoutMs: 3000,
          fetchImpl: async () => { providerCalls++; throw new Error('provider transport must not be called'); },
        });
        assert.fail('runAgent unexpectedly completed without provider credentials');
      } catch (error) {
        assert.match(error.message, /OPENAI_API_KEY is required/);
      }
      assert.equal(providerCalls, 0);
      console.log('missing-credential guard passed; provider calls=0');
    `;
    const dataDir = path.join(scratch, 'cortex-data');
    const result = run(process.execPath, ['--input-type=module', '-e', script, repo], {
      cwd: project,
      env: {...env, CORTEX_DATA_DIR: dataDir},
    });
    assert.match(result, /missing-credential guard passed; provider calls=0/);
  } finally {
    rmSync(scratch, {recursive: true, force: true});
  }
});
