import { createHash } from 'node:crypto';
import ts from 'typescript';

export function gitBlob(bytes) {
  return createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
}

export function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

export function verifySelectedFixture({ sourceBytes, expectedBlob, fixtureBytes, expectedFixtureSha256, selector, names }) {
  const actualBlob = gitBlob(sourceBytes);
  if (actualBlob !== expectedBlob) throw new Error(`Upstream test blob mismatch: expected ${expectedBlob}, got ${actualBlob}`);
  const actualFixtureSha256 = sha256(fixtureBytes);
  if (actualFixtureSha256 !== expectedFixtureSha256) throw new Error('Selected fixture hash mismatch.');
  const source = ts.createSourceFile('upstream-test.ts', sourceBytes.toString('utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const selected = new Map();
  function visit(node) {
    if (ts.isExpressionStatement(node) && ts.isCallExpression(node.expression) && node.expression.expression.getText(source) === selector) {
      const title = node.expression.arguments[0];
      if (title && ts.isStringLiteral(title) && names.includes(title.text)) {
        if (selected.has(title.text)) throw new Error(`Duplicate upstream selection: ${title.text}`);
        selected.set(title.text, node.getText(source));
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  if (selected.size !== names.length) throw new Error('Missing upstream test selector.');
  const fixture = fixtureBytes.toString('utf8');
  for (const [name, body] of selected) if (!fixture.includes(body)) throw new Error(`Selected fixture is not derived from upstream assertion: ${name}`);
  return { sourceBlob: actualBlob, fixtureSha256: actualFixtureSha256, selector, names: [...selected.keys()] };
}
