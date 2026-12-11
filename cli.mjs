#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import { MAX_SLICE_HOPS, openKernel, checkRules, compileRule } from './kernel.mjs';
import { applyCandidate, gitRoot, runAgent } from './runtime.mjs';

const usage = `CORTEX-VM — TypeScript semantic coding agent

Usage:
  node cli.mjs slice <repo> <symbol|path#symbol|path:line:column> [--hops 0..${MAX_SLICE_HOPS}]
  node cli.mjs rename <repo> <file> <line> <column> <newName>
  node cli.mjs diagnostics <repo>
  node cli.mjs rule add <repo> --id ID --example 'console.log(value)'
  node cli.mjs rule list <repo>
  node cli.mjs run <repo> <goal> (--test-command '["node","--test","test/fix.test.mjs"]' | --bootstrap-repro --mutants 1..100) [--test-setup-command JSON_ARGV] [--trace] [--mutants 1..100] [--swarm] [--navigation-calls N] [--navigation-budget-bytes N] [--invariant TEXT] [--max-rounds 1..5] [--budget-bytes N] [--test-timeout-ms N]
    Alternative: --type-contract-mode model|operator [--type-contract '{"id":"shape","file":"src/data.ts","expression":"shape()","expected":"number"}'] [--test-command JSON_SMOKE_ARGV]
    Optional pipeline: [--compare-transform file#export] [--history | --no-history] [--minimize] [--speculative-critic]
  node cli.mjs apply <repo> <run-id>

The operator test must fail at base and pass at candidate in behavior mode. Type-contract mode instead requires a valid frozen baseline mismatch, exact candidate contract matches, and optional public smoke; it never fabricates behavioral red/green evidence. Bootstrap freezes model-generated JSON examples;
they are hypotheses, not an independent oracle. No model-supplied test code or command is executed.
`;

function options(args) {
  const positional = [];
  const flags = new Map();
  for (let i = 0; i < args.length; i += 1) {
    const value = args[i];
    if (!value.startsWith('--')) { positional.push(value); continue; }
    const name = value.slice(2);
    if (name === 'help') return { positional, flags, help: true };
    if (['bootstrap-repro', 'trace', 'swarm', 'minimize', 'history', 'no-history', 'speculative-critic'].includes(name)) {
      if (flags.has(name)) throw new Error(`Duplicate option --${name}`);
      flags.set(name, true);
      continue;
    }
    if (i + 1 >= args.length || args[i + 1].startsWith('--')) throw new Error(`Missing value for --${name}`);
    const option = args[++i];
    if (name === 'invariant' || name === 'type-contract') flags.set(name, [...(flags.get(name) || []), option]);
    else if (flags.has(name)) throw new Error(`Duplicate option --${name}`);
    else flags.set(name, option);
  }
  return { positional, flags, help: false };
}

function required(value, name) {
  if (value === undefined || value === '') throw new Error(`Missing ${name}.`);
  return value;
}

function integerOption(flags, name, fallback, low, high) {
  if (!flags.has(name)) return fallback;
  const n = Number(flags.get(name));
  if (!Number.isSafeInteger(n) || n < low || n > high) throw new Error(`--${name} must be an integer from ${low} to ${high}.`);
  return n;
}

async function addRule(repo, id, example) {
  const root = await gitRoot(repo);
  const rule = compileRule({ id, example });
  const directory = path.join(root, '.cortex');
  const directoryStat = await fs.lstat(directory).catch((error) => error.code === 'ENOENT' ? null : Promise.reject(error));
  if (directoryStat?.isSymbolicLink() || (directoryStat && !directoryStat.isDirectory())) throw new Error('.cortex must be a real directory.');
  await fs.mkdir(directory, { recursive: true });
  const target = path.join(directory, 'rules.json');
  const targetStat = await fs.lstat(target).catch((error) => error.code === 'ENOENT' ? null : Promise.reject(error));
  if (targetStat?.isSymbolicLink() || (targetStat && !targetStat.isFile())) throw new Error('.cortex/rules.json must be a regular file.');
  const rules = targetStat ? JSON.parse(await fs.readFile(target, 'utf8')) : [];
  if (!Array.isArray(rules)) throw new Error('.cortex/rules.json must contain a JSON array.');
  if (rules.some((existing) => existing?.id === rule.id)) throw new Error(`Rule ID already exists: ${rule.id}`);
  rules.push(rule);
  const temporary = path.join(directory, `.rules-${process.pid}-${Date.now()}.tmp`);
  await fs.writeFile(temporary, `${JSON.stringify(rules, null, 2)}\n`, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
  await fs.rename(temporary, target);
  return rule;
}

async function main(argv) {
  if (argv.length === 0 || argv[0] === '--help' || argv[0] === '-h') { console.log(usage); return; }
  const command = argv[0];
  if (command === 'slice') {
    const { positional, flags } = options(argv.slice(1));
    const [repo, query] = positional;
    if (positional.length !== 2) throw new Error('slice expects <repo> and <query>.');
    const kernel = await openKernel(required(repo, 'repo'));
    console.log(JSON.stringify(await kernel.slice(required(query, 'query'), integerOption(flags, 'hops', 1, 0, MAX_SLICE_HOPS)), null, 2));
    return;
  }
  if (command === 'rename') {
    const { positional } = options(argv.slice(1));
    const [repo, file, line, column, newName] = positional;
    if (positional.length !== 5) throw new Error('rename expects <repo> <file> <line> <column> <newName>.');
    const kernel = await openKernel(repo);
    console.log(JSON.stringify(await kernel.rename(file, Number(line), Number(column), newName), null, 2));
    return;
  }
  if (command === 'diagnostics') {
    const { positional } = options(argv.slice(1));
    if (positional.length !== 1) throw new Error('diagnostics expects <repo>.');
    const kernel = await openKernel(positional[0]);
    console.log(JSON.stringify(kernel.diagnostics(), null, 2));
    return;
  }
  if (command === 'rule') {
    const operation = argv[1];
    if (!['add', 'list'].includes(operation)) throw new Error('rule expects add or list.');
    if (operation === 'list') {
      const { positional } = options(argv.slice(2));
      if (positional.length !== 1) throw new Error('rule list expects <repo>.');
      const root = await gitRoot(positional[0]);
      const file = path.join(root, '.cortex', 'rules.json');
      const rules = JSON.parse(await fs.readFile(file, 'utf8').catch((error) => error.code === 'ENOENT' ? '[]' : Promise.reject(error)));
      if (!Array.isArray(rules)) throw new Error('.cortex/rules.json must contain a JSON array.');
      console.log(JSON.stringify(rules, null, 2));
      return;
    }
    const { positional, flags } = options(argv.slice(2));
    if (positional.length !== 1) throw new Error('rule add expects <repo>.');
    const rule = await addRule(positional[0], required(flags.get('id'), '--id'), required(flags.get('example'), '--example'));
    console.log(JSON.stringify(rule, null, 2));
    return;
  }
  if (command === 'run') {
    const { positional, flags } = options(argv.slice(1));
    if (positional.length !== 2) throw new Error('run expects <repo> and <goal>.');
    const allowed = new Set(['test-command', 'bootstrap-repro', 'test-setup-command', 'trace', 'mutants', 'swarm', 'navigation-calls', 'navigation-budget-bytes', 'invariant', 'max-rounds', 'budget-bytes', 'test-timeout-ms', 'type-contract-mode', 'type-contract', 'compare-transform', 'history', 'no-history', 'minimize', 'speculative-critic']);
    for (const name of flags.keys()) if (!allowed.has(name)) throw new Error(`Unknown run option --${name}`);
    if (!flags.has('type-contract-mode') && flags.has('test-command') === flags.has('bootstrap-repro')) throw new Error('Exactly one of --test-command or --bootstrap-repro is required outside type-contract mode.');
    if (flags.has('history') && flags.has('no-history')) throw new Error('Choose --history or --no-history, not both.');
    const argvOption = (name) => {
      if (!flags.has(name)) return undefined;
      try { return JSON.parse(flags.get(name)); }
      catch { throw new Error(`--${name} must be a JSON argv array.`); }
    };
    const result = await runAgent({
      repo: positional[0], goal: positional[1], invariants: flags.get('invariant') || [], testCommand: argvOption('test-command'),
      typeContractMode: flags.get('type-contract-mode'), typeContracts: (flags.get('type-contract') || []).map((text) => JSON.parse(text)),
      compareTransform: flags.get('compare-transform'), history: flags.has('history'), minimize: flags.has('minimize'), speculativeCritic: flags.has('speculative-critic'),
      bootstrapRepro: flags.has('bootstrap-repro'), testSetupCommand: argvOption('test-setup-command'), trace: flags.has('trace'), swarm: flags.has('swarm'),
      mutants: integerOption(flags, 'mutants', 0, 1, 100), navigationCalls: integerOption(flags, 'navigation-calls', 8, 0, 32), navigationBudgetBytes: integerOption(flags, 'navigation-budget-bytes', 8192, 1024, 65536),
      maxRounds: integerOption(flags, 'max-rounds', 3, 1, 5),
      budgetBytes: integerOption(flags, 'budget-bytes', 24 * 1024, 1024, 64 * 1024),
      testTimeoutMs: integerOption(flags, 'test-timeout-ms', 30_000, 1000, 120_000),
    });
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  if (command === 'apply') {
    const { positional } = options(argv.slice(1));
    if (positional.length !== 2) throw new Error('apply expects <repo> and <run-id>.');
    console.log(JSON.stringify(await applyCandidate(positional[0], positional[1]), null, 2));
    return;
  }
  throw new Error(`Unknown command: ${command}`);
}

main(process.argv.slice(2)).catch((error) => {
  console.error(`CORTEX-VM: ${error.message}`);
  process.exitCode = 1;
});
