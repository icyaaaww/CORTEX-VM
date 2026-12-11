import { registerHooks, createRequire } from 'node:module';
import { readdirSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
const ts = createRequire(import.meta.url)('typescript');
if (ts.version !== '5.9.3') throw Error('This fixture requires TypeScript 5.9.3.');
const root = fileURLToPath(new URL('../src/', import.meta.url));
const options = { module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler, target: ts.ScriptTarget.ES2022, types: [] };
const program = ts.createProgram(readdirSync(root).filter(name => name.endsWith('.ts')).map(name => path.join(root, name)), options);
const emitted = new Map();
program.emit(undefined, (_name, text, _bom, _error, inputs) => {
  if (inputs?.length === 1) emitted.set(pathToFileURL(inputs[0].fileName).href, text);
});
registerHooks({
  resolve(name, context, next) {
    if (name === 'copy-anything' || name === 'is-what') return { url: new URL('../vendor/' + name + '/dist/index.js', import.meta.url).href, shortCircuit: true };
    if (context.parentURL?.endsWith('.ts') && name.startsWith('.') && name.endsWith('.js')) return { url: new URL(name.slice(0, -3) + '.ts', context.parentURL).href, shortCircuit: true };
    return next(name, context);
  },
  load(url, context, next) {
    if (!emitted.has(url)) return next(url, context);
    return { format: 'module', source: emitted.get(url), shortCircuit: true };
  }
});
