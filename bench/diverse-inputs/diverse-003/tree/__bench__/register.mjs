import { registerHooks, createRequire } from 'node:module';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
const ts = createRequire(import.meta.url)('typescript');
if (ts.version !== '5.9.3') throw Error('This fixture requires TypeScript 5.9.3.');
registerHooks({
  resolve(name, context, next) {
    if (name.startsWith('.') && context.parentURL) {
      const url = new URL(name, context.parentURL);
      for (const candidate of [url.href.replace(/\.js$/, '.ts'), url.href + '.ts', url.href.replace(/\/$/, '') + '/index.ts']) {
        if (candidate.endsWith('.ts') && existsSync(new URL(candidate))) return { url: candidate, shortCircuit: true };
      }
    }
    return next(name, context);
  },
  load(url, context, next) {
    if (!url.startsWith('file:') || !url.endsWith('.ts')) return next(url, context);
    const source = ts.transpileModule(readFileSync(fileURLToPath(url), 'utf8'), { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText;
    return { format: 'module', source, shortCircuit: true };
  }
});
