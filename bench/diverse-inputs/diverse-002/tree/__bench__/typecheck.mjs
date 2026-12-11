import {createRequire} from 'node:module';
import path from 'node:path';
const ts = createRequire(import.meta.url)('typescript');
if (ts.version !== '5.9.3') throw Error('This fixture requires TypeScript 5.9.3.');
const files = process.argv.slice(2).map(file => path.resolve(file));
if (files.length !== 1) throw Error('Expected one public consumer fixture.');
const program = ts.createProgram(files, {
  strict: true,
  noEmit: true,
  skipLibCheck: true,
  allowImportingTsExtensions: true,
  target: ts.ScriptTarget.ES2022,
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  types: [],
});
const diagnostics = ts.getPreEmitDiagnostics(program);
for (const diagnostic of diagnostics) {
  const file = diagnostic.file?.fileName;
  const line = file && diagnostic.start !== undefined ? diagnostic.file.getLineAndCharacterOfPosition(diagnostic.start).line + 1 : null;
  console.error(`${file ?? '<compiler>'}${line ? ':' + line : ''} TS${diagnostic.code}: ${ts.flattenDiagnosticMessageText(diagnostic.messageText, ' ')}`);
}
process.exitCode = diagnostics.length ? 1 : 0;
