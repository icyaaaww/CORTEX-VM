import path from 'node:path';
import ts from 'typescript';
import { URL } from 'node:url';
import { types } from 'node:util';
import { encodeGraph, decodeGraph } from '../kernel.mjs';

const MAX_CASES = 256;
const MAX_OPS_PER_CALL = 20_000;
const MAX_DEPTH = 64;
const MAX_RESULT_BYTES = 24 * 1024;
const MAX_SOURCE_BYTES = 512 * 1024;
const MAX_COLLECTION_SIZE = 1024;
const MAX_GRAPH_DEPTH = 32;
const MAX_JSON_PARSE_BYTES = 8 * 1024;
const INTERNAL = new WeakMap();
const UNINITIALIZED = Symbol('uninitialized');
const BUILTIN_NAMES = new Set(['Number', 'String', 'Boolean', 'BigInt', 'parseInt', 'parseFloat', 'Array', 'Object', 'JSON', 'URL']);
const BUILTINS = new Map([...BUILTIN_NAMES].map((name) => {
  const value = Object.create(null);
  INTERNAL.set(value, { kind: 'builtin', name });
  return [name, value];
}));

function internal(kind, fields = {}) {
  const value = Object.create(null);
  INTERNAL.set(value, { kind, ...fields });
  return value;
}

function marker(value) {
  return value !== null && (typeof value === 'object' || typeof value === 'function') ? INTERNAL.get(value) : undefined;
}

function completion(value) { return internal('return', { value }); }
function returned(value) { return marker(value)?.kind === 'return'; }

function boundedString(value) {
  if (Buffer.byteLength(value, 'utf8') > MAX_RESULT_BYTES) throw new Abstain('string exceeded the static interpreter byte limit');
  return value;
}

function supportedParameter(parameter) {
  return ts.isIdentifier(parameter.name) && !parameter.dotDotDotToken && !parameter.questionToken && !parameter.initializer;
}

function primitiveString(value) {
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  if (['string', 'number', 'boolean', 'bigint'].includes(typeof value)) return String(value);
  throw new Abstain('implicit object-to-primitive conversion is unsupported');
}

function prepareScope(statements, env) {
  for (const statement of statements) {
    if (!ts.isVariableStatement(statement)) continue;
    if (!(statement.declarationList.flags & ts.NodeFlags.BlockScoped)) throw new Abstain('var declarations are unsupported');
    for (const declaration of statement.declarationList.declarations) {
      if (!ts.isIdentifier(declaration.name) || !declaration.initializer) throw new Abstain('only initialized local identifiers are supported');
      if (env.has(declaration.name.text)) throw new Abstain('duplicate or shadowed local declarations are unsupported');
      env.set(declaration.name.text, UNINITIALIZED);
    }
  }
}

class Abstain extends Error {}


function touch(state, depth = 0) {
  state.ops += 1;
  if (state.ops > MAX_OPS_PER_CALL || depth > MAX_DEPTH) throw new Abstain('static interpreter budget exceeded');
}

function unwrap(node) {
  while (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isTypeAssertionExpression(node) ||
         ts.isNonNullExpression(node) || ts.isSatisfiesExpression(node)) node = node.expression;
  return node;
}

function resolveExport(source, file, exportName) {
  if (source.length > MAX_SOURCE_BYTES || Buffer.byteLength(source, 'utf8') > MAX_SOURCE_BYTES) return { error: 'source exceeds the static interpreter limit' };
  const kind = file.toLowerCase().endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(path.posix.basename(file), source, ts.ScriptTarget.Latest, true, kind);
  if (sf.parseDiagnostics.length) return { error: 'source has syntax errors' };
  let declaration = null, matches = 0;
  for (const statement of sf.statements) {
    if (!ts.canHaveModifiers(statement) || !ts.getModifiers(statement)?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)) continue;
    if (ts.isFunctionDeclaration(statement) && statement.body && statement.name?.text === exportName) { declaration = statement; matches += 1; }
    else if (ts.isVariableStatement(statement)) {
      const item = statement.declarationList.declarations.find((entry) => ts.isIdentifier(entry.name) && entry.name.text === exportName);
      const value = item?.initializer && unwrap(item.initializer);
      if (value && (ts.isArrowFunction(value) || ts.isFunctionExpression(value))) { declaration = value; matches += 1; }
    }
  }
  if (matches > 1) return { error: 'exported transform identity is ambiguous' };
  if (!declaration) return { error: 'named exported function or arrow transform not found' };
  if (declaration.parameters.length > 8 || declaration.parameters.some((parameter) => !supportedParameter(parameter))) return { error: 'only required simple named parameters are supported' };
  const parameters = declaration.parameters.map((parameter) => parameter.name.text);
  if (new Set(parameters).size !== parameters.length) return { error: 'duplicate transform parameters are unsupported' };
  if (declaration.asteriskToken || declaration.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.AsyncKeyword)) return { error: 'async and generator transforms are unsupported' };
  const body = declaration.body;
  if (!body || !ts.isBlock(body) && !ts.isExpression(body)) return { error: 'unsupported transform body' };
  // Never resolve an ambient name to a host builtin when source bindings might shadow it.
  const shadowed = new Set(), globals = new Set([...BUILTIN_NAMES, 'undefined', 'NaN', 'Infinity']);
  function collect(node, depth) {
    if (depth > 256) throw new Abstain('source nesting exceeds the static limit');
    if (ts.isIdentifier(node) && globals.has(node.text) && ts.isDeclarationName(node)) shadowed.add(node.text);
    if (ts.isVariableDeclarationList(node) && !(node.flags & ts.NodeFlags.BlockScoped) && node.pos >= body.pos && node.end <= body.end) throw new Abstain('function-scoped var is unsupported');
    ts.forEachChild(node, child => { collect(child, depth + 1); });
  }
  collect(sf, 0);
  return { parameters, body, shadowed };
}

function callFunction(fn, args, state, depth) {
  const value = marker(fn);
  if (value?.kind !== 'callback') throw new Abstain('callback is not a statically supported arrow function');
  const env = new Map(value.parentEnv);
  for (let index = 0; index < value.node.parameters.length; index += 1) {
    const parameter = value.node.parameters[index];
    if (!supportedParameter(parameter) || env.has(parameter.name.text)) throw new Abstain('callback parameters are unsupported or shadow an outer binding');
    env.set(parameter.name.text, args[index]);
  }
  if (ts.isBlock(value.node.body)) {
    const result = runStatements(value.node.body.statements, env, state, depth + 1);
    return returned(result) ? marker(result).value : undefined;
  }
  return evaluate(value.node.body, env, state, depth + 1);
}

function inheritedProperty(proto, key) {
  for (let current = proto; current; current = Object.getPrototypeOf(current)) if (Object.hasOwn(current, key)) return true;
  return false;
}

function safeProperty(value, key) {
  if (value === null || value === undefined) throw new Abstain('property access on nullish value');
  if (marker(value)) throw new Abstain('properties on function or namespace values are unsupported');
  if (typeof value === 'object' && Object.hasOwn(value, key)) return value[key];
  if (typeof value === 'string') {
    if (key === 'length') return value.length;
    if (/^(0|[1-9][0-9]*)$/.test(key)) { const index = Number(key); if (Number.isSafeInteger(index) && index < value.length) return value[index]; }
    if (inheritedProperty(String.prototype, key)) throw new Abstain('inherited string properties are outside the static interpreter subset');
    return undefined;
  }
  if (Array.isArray(value)) {
    if (key === 'length') return value.length;
    if (inheritedProperty(Array.prototype, key)) throw new Abstain('inherited array properties are outside the static interpreter subset');
  } else if (value instanceof Map) {
    if (key === 'size') return value.size;
    if (inheritedProperty(Map.prototype, key)) throw new Abstain('inherited Map properties are outside the static interpreter subset');
  } else if (value instanceof Set) {
    if (key === 'size') return value.size;
    if (inheritedProperty(Set.prototype, key)) throw new Abstain('inherited Set properties are outside the static interpreter subset');
  } else if (value instanceof URL) {
    if (['href', 'protocol', 'username', 'password', 'host', 'hostname', 'port', 'pathname', 'search', 'hash', 'origin'].includes(key)) return value[key];
    if (inheritedProperty(URL.prototype, key)) throw new Abstain('inherited URL properties are outside the static interpreter subset');
  } else if (typeof value === 'object' || typeof value === 'function') {
    const proto = Object.getPrototypeOf(value);
    if (inheritedProperty(proto, key)) throw new Abstain('inherited object properties are outside the static interpreter subset');
  } else {
    const proto = typeof value === 'number' ? Number.prototype : typeof value === 'boolean' ? Boolean.prototype : typeof value === 'bigint' ? BigInt.prototype : undefined;
    if (inheritedProperty(proto, key)) throw new Abstain('inherited primitive properties are outside the static interpreter subset');
  }
  return undefined;
}

function callMethod(receiver, name, args, state, depth) {
  if (Array.isArray(receiver)) {
    if (['map', 'filter', 'some', 'every', 'find'].includes(name)) {
      if (marker(args[0])?.kind !== 'callback' || args.length !== 1) throw new Abstain('expected one supported callback');
      return receiver[name]((item, index) => callFunction(args[0], [item, index, receiver], state, depth + 1));
    }
    if (name === 'includes' || name === 'indexOf') {
      if (args.length > 1) primitiveString(args[1]);
      return receiver[name](...args);
    }
    if (name === 'slice' || name === 'at') { args.forEach(primitiveString); return receiver[name](...args); }
    if (name === 'join') {
      const sep = args[0] === undefined ? ',' : primitiveString(args[0]);
      let units = Math.max(receiver.length - 1, 0) * sep.length;
      for (const item of receiver) if (item != null) units += primitiveString(item).length;
      if (units > MAX_RESULT_BYTES) throw new Abstain('array join exceeds the string limit');
      return boundedString(receiver.join(sep));
    }
  }
  if (typeof receiver === 'string') {
    args.forEach(primitiveString);
    if (['trim', 'trimStart', 'trimEnd', 'toLowerCase', 'toUpperCase', 'toString', 'includes', 'startsWith', 'endsWith', 'indexOf', 'lastIndexOf', 'charAt', 'at', 'slice', 'substring'].includes(name)) return receiver[name](...args);
    if (name === 'split') {
      const limit = args[1] === undefined ? 0xffffffff : args[1] >>> 0;
      const parts = receiver.split(args[0], Math.min(limit, MAX_COLLECTION_SIZE + 1));
      if (parts.length > MAX_COLLECTION_SIZE) throw new Abstain('split exceeds the collection limit');
      return parts;
    }
  }
  if (receiver instanceof Map && (name === 'get' || name === 'has')) return receiver[name](args[0]);
  if (receiver instanceof Set && name === 'has') return receiver.has(args[0]);
  throw new Abstain(`method ${name} is outside the static interpreter subset`);
}

const MAX_BIGINT = (1n << 4096n) - 1n;
function boundedValue(value, state) {
  if (typeof value === 'string') { boundedString(value); state.allocated += value.length * 2; }
  if (typeof value === 'bigint' && (value > MAX_BIGINT || value < -MAX_BIGINT)) throw new Abstain('bigint exceeds the static limit');
  if (Array.isArray(value)) {
    if (value.length > MAX_COLLECTION_SIZE) throw new Abstain('array exceeds the collection limit');
    state.allocated += value.length * 8;
  }
  if (state.allocated > 1024 * 1024) throw new Abstain('evaluation exceeds the allocation budget');
  return value;
}

function lookup(name, env, state) {
  if (env.has(name)) {
    const value = env.get(name);
    if (value === UNINITIALIZED) throw new Abstain('uninitialized binding');
    return value;
  }
  if (state.shadowed.has(name)) throw new Abstain(`unresolved source binding ${name}`);
  if (name === 'undefined') return undefined;
  if (name === 'NaN') return NaN;
  if (name === 'Infinity') return Infinity;
  if (BUILTINS.has(name)) return BUILTINS.get(name);
  throw new Abstain(`identifier ${name} is not in the local interpreter scope`);
}

function evaluate(node, env, state, depth = 0) {
  return boundedValue(evaluateNode(node, env, state, depth), state);
}

function evaluateNode(node, env, state, depth) {
  touch(state, depth);
  node = unwrap(node);
  if (ts.isOptionalChain(node)) throw new Abstain('optional chains are outside the static subset');
  if (ts.isStringLiteralLike(node) || ts.isNumericLiteral(node)) return ts.isNumericLiteral(node) ? Number(node.text.replaceAll('_', '')) : node.text;
  if (node.kind === ts.SyntaxKind.TrueKeyword) return true;
  if (node.kind === ts.SyntaxKind.FalseKeyword) return false;
  if (node.kind === ts.SyntaxKind.NullKeyword) return null;
  if (ts.isTemplateExpression(node)) {
    let text = boundedString(node.head.text);
    for (const span of node.templateSpans) text = boundedString(text + primitiveString(evaluate(span.expression, env, state, depth + 1)) + span.literal.text);
    return text;
  }
  if (ts.isIdentifier(node)) return lookup(node.text, env, state);
  if (ts.isArrayLiteralExpression(node)) {
    const array = [];
    for (const element of node.elements) {
      if (array.length >= MAX_COLLECTION_SIZE) throw new Abstain('array literal exceeds the collection limit');
      if (ts.isOmittedExpression(element)) { array.length++; continue; }
      if (!ts.isSpreadElement(element)) { array.push(evaluate(element, env, state, depth + 1)); continue; }
      const spread = evaluate(element.expression, env, state, depth + 1);
      if (!Array.isArray(spread) || array.length + spread.length > MAX_COLLECTION_SIZE) throw new Abstain('array spread exceeded supported bounds');
      array.push(...spread);
    }
    return array;
  }
  if (ts.isObjectLiteralExpression(node)) {
    const object = {};
    let count = 0;
    function define(key, value) {
      if (key === '__proto__') throw new Abstain('special __proto__ literal semantics are unsupported');
      if (++count > MAX_COLLECTION_SIZE) throw new Abstain('object literal exceeds the collection limit');
      Object.defineProperty(object, key, { value, enumerable: true, configurable: true, writable: true });
    }
    for (const property of node.properties) {
      if (ts.isSpreadAssignment(property)) {
        const value = evaluate(property.expression, env, state, depth + 1);
        if (!value || typeof value !== 'object' || marker(value) || ![null, Object.prototype].includes(Object.getPrototypeOf(value))) throw new Abstain('object spread supports plain data objects only');
        for (const key of Object.keys(value)) define(key, value[key]);
      } else if (ts.isPropertyAssignment(property)) {
        const key = property.name && (ts.isIdentifier(property.name) || ts.isStringLiteralLike(property.name) || ts.isNumericLiteral(property.name)) ? property.name.text : null;
        if (key === null) throw new Abstain('computed object keys are unsupported');
        define(key, evaluate(property.initializer, env, state, depth + 1));
      } else if (ts.isShorthandPropertyAssignment(property)) {
        define(property.name.text, lookup(property.name.text, env, state));
      } else throw new Abstain('methods and accessors in object literals are unsupported');
    }
    return object;
  }
  if (ts.isPropertyAccessExpression(node)) return safeProperty(evaluate(node.expression, env, state, depth + 1), node.name.text);
  if (ts.isElementAccessExpression(node)) {
    const target = evaluate(node.expression, env, state, depth + 1);
    const key = evaluate(node.argumentExpression, env, state, depth + 1);
    if (typeof key !== 'string' && typeof key !== 'number') throw new Abstain('computed property key must be string or number');
    return safeProperty(target, String(key));
  }
  if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) {
    if (node.name || node.asteriskToken || node.modifiers?.some(m => m.kind === ts.SyntaxKind.AsyncKeyword) || node.parameters.length > 8 || node.parameters.some(p => !supportedParameter(p))) throw new Abstain('unsupported callback signature');
    return internal('callback', { node, parentEnv: env });
  }
  if (ts.isCallExpression(node)) {
    if (node.arguments.length > 8 || node.arguments.some(ts.isSpreadElement)) throw new Abstain('unsupported call argument list');
    const argumentsOf = () => node.arguments.map((argument) => evaluate(argument, env, state, depth + 1));
    if (ts.isPropertyAccessExpression(node.expression)) {
      const receiverNode = node.expression.expression;
      const member = node.expression.name.text;
      const receiver = evaluate(receiverNode, env, state, depth + 1), args = argumentsOf();
      const builtin = marker(receiver);
      if (builtin?.kind === 'builtin') return callBuiltinMethod(builtin.name, member, args);
      return callMethod(receiver, member, args, state, depth + 1);
    }
    const callee = marker(evaluate(node.expression, env, state, depth + 1));
    if (callee?.kind !== 'builtin') throw new Abstain('only whitelisted built-ins may be called');
    const args = argumentsOf();
    if (callee.name === 'Boolean') return Boolean(...args);
    args.forEach(primitiveString);
    const fn = { Number, String, BigInt, parseInt, parseFloat }[callee.name];
    if (!fn) throw new Abstain('unsupported builtin call');
    if (callee.name === 'BigInt' && typeof args[0] === 'string' && args[0].length > 1024) throw new Abstain('bigint input exceeds the limit');
    return fn(...args);
  }
  if (ts.isNewExpression(node)) {
    if (node.arguments?.length > 2 || node.arguments?.some(ts.isSpreadElement)) throw new Abstain('unsupported constructor arguments');
    const ctor = marker(evaluate(node.expression, env, state, depth + 1));
    if (ctor?.kind === 'builtin' && ctor.name === 'URL' && node.arguments?.length) {
      const args = node.arguments.map(argument => evaluate(argument, env, state, depth + 1));
      args.forEach(primitiveString);
      return new URL(...args);
    }
    throw new Abstain('only the side-effect-free URL parser constructor is supported');
  }
  if (ts.isConditionalExpression(node)) return evaluate(evaluate(node.condition, env, state, depth + 1) ? node.whenTrue : node.whenFalse, env, state, depth + 1);
  if (ts.isPrefixUnaryExpression(node)) {
    const value = evaluate(node.operand, env, state, depth + 1);
    if (node.operator === ts.SyntaxKind.ExclamationToken) return !value;
    primitiveString(value);
    if (node.operator === ts.SyntaxKind.PlusToken) return +value;
    if (node.operator === ts.SyntaxKind.MinusToken) return -value;
    throw new Abstain('prefix operator is unsupported');
  }
  if (ts.isBinaryExpression(node)) {
    const left = evaluate(node.left, env, state, depth + 1);
    if (node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) return left && evaluate(node.right, env, state, depth + 1);
    if (node.operatorToken.kind === ts.SyntaxKind.BarBarToken) return left || evaluate(node.right, env, state, depth + 1);
    if (node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken) return left ?? evaluate(node.right, env, state, depth + 1);
    const right = evaluate(node.right, env, state, depth + 1);
    if (![ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken].includes(node.operatorToken.kind)) { primitiveString(left); primitiveString(right); }
    switch (node.operatorToken.kind) {
      case ts.SyntaxKind.PlusToken: return left + right;
      case ts.SyntaxKind.MinusToken: return left - right;
      case ts.SyntaxKind.AsteriskToken: return left * right;
      case ts.SyntaxKind.SlashToken: return left / right;
      case ts.SyntaxKind.PercentToken: return left % right;
      case ts.SyntaxKind.EqualsEqualsEqualsToken: return left === right;
      case ts.SyntaxKind.ExclamationEqualsEqualsToken: return left !== right;
      case ts.SyntaxKind.EqualsEqualsToken: return left == right;
      case ts.SyntaxKind.ExclamationEqualsToken: return left != right;
      case ts.SyntaxKind.LessThanToken: return left < right;
      case ts.SyntaxKind.LessThanEqualsToken: return left <= right;
      case ts.SyntaxKind.GreaterThanToken: return left > right;
      case ts.SyntaxKind.GreaterThanEqualsToken: return left >= right;
      default: throw new Abstain('binary operator is unsupported');
    }
  }
  throw new Abstain(`syntax ${ts.SyntaxKind[node.kind]} is outside the static interpreter subset`);
}

function runStatements(statements, env, state, depth = 0) {
  prepareScope(statements, env);
  for (const statement of statements) {
    touch(state, depth);
    if (ts.isReturnStatement(statement)) return completion(statement.expression ? evaluate(statement.expression, env, state, depth + 1) : undefined);
    if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        if (!ts.isIdentifier(declaration.name) || !declaration.initializer) throw new Abstain('only initialized local identifiers are supported');
        env.set(declaration.name.text, evaluate(declaration.initializer, env, state, depth + 1));
      }
      continue;
    }
    if (ts.isIfStatement(statement)) {
      const result = evaluate(statement.expression, env, state, depth + 1);
      const selected = result ? statement.thenStatement : statement.elseStatement;
      if (!selected) continue;
      const flow = ts.isBlock(selected) ? runStatements(selected.statements, new Map(env), state, depth + 1) : runStatements([selected], env, state, depth + 1);
      if (returned(flow)) return flow;
      continue;
    }
    if (ts.isBlock(statement)) {
      const flow = runStatements(statement.statements, new Map(env), state, depth + 1);
      if (returned(flow)) return flow;
      continue;
    }
    if (ts.isExpressionStatement(statement)) { evaluate(statement.expression, env, state, depth + 1); continue; }
    throw new Abstain(`statement ${ts.SyntaxKind[statement.kind]} is outside the static interpreter subset`);
  }
  return undefined;
}

// Bound host operations before their allocation. Typed graphs charge aliases only once;
// JSON charges every occurrence, so a tiny shared DAG cannot expand exponentially.
function inspectData(root, expand = false) {
  const seen = new Set();
  let edges = 0, bytes = 0;
  function charge(count) {
    bytes += count;
    if (bytes > MAX_RESULT_BYTES) throw new Abstain('data exceeds the byte limit');
  }
  function visit(value, depth) {
    if (depth > MAX_GRAPH_DEPTH || ++edges > 1536) throw new Abstain('data exceeds the traversal limit');
    if (value === null || typeof value !== 'object') {
      if (typeof value === 'string') { if (value.length > MAX_RESULT_BYTES) throw new Abstain('string exceeds the limit'); charge(Buffer.byteLength(value)); }
      else if (typeof value === 'bigint') { if (expand || value < -MAX_BIGINT || value > MAX_BIGINT) throw new Abstain('unsupported bigint serialization'); charge(value.toString().length); }
      else if (!['boolean', 'number', 'undefined'].includes(typeof value) && value !== null) throw new Abstain('unsupported graph primitive');
      return;
    }
    if (types.isProxy(value) || marker(value)) throw new Abstain('non-data graph value');
    if (!expand && seen.has(value)) return;
    if (!expand) seen.add(value);
    const proto = Object.getPrototypeOf(value);
    if (proto === Map.prototype || proto === Set.prototype || proto === URL.prototype) {
      if (expand || Reflect.ownKeys(value).length) throw new Abstain('unsupported branded object serialization');
      if (proto === URL.prototype) { visit(value.href, depth + 1); return; }
      if (value.size > MAX_COLLECTION_SIZE) throw new Abstain('collection exceeds the limit');
      if (proto === Map.prototype) for (const [k,v] of value) { visit(k, depth + 1); visit(v, depth + 1); }
      else for (const v of value) visit(v, depth + 1);
      return;
    }
    const array = Array.isArray(value);
    if (array ? proto !== Array.prototype || value.length > MAX_COLLECTION_SIZE : proto !== null && proto !== Object.prototype) throw new Abstain('unsupported graph container');
    if (array) charge(value.length);
    const keys = Reflect.ownKeys(value);
    if (keys.length > MAX_COLLECTION_SIZE + +array) throw new Abstain('object exceeds the property limit');
    for (const key of keys) {
      if (array && key === 'length') continue;
      if (typeof key !== 'string' || (array && !/^(?:0|[1-9]\d*)$/.test(key))) throw new Abstain('unsupported data property');
      if (key.length > MAX_RESULT_BYTES) throw new Abstain('key exceeds the byte limit');
      const desc = Object.getOwnPropertyDescriptor(value, key);
      if (!desc.enumerable || !Object.hasOwn(desc, 'value')) throw new Abstain('accessors and hidden fields are unsupported');
      charge(Buffer.byteLength(key) + 1);
      visit(desc.value, depth + 1);
    }
  }
  visit(root, 0);
}

function callBuiltinMethod(name, member, args) {
  const key = `${name}.${member}`;
  if (args.length !== 1) throw new Abstain('expected exactly one argument to this builtin');
  const value = args[0];
  switch (key) {
    case 'Array.isArray': return Array.isArray(value);
    case 'Number.isFinite': return Number.isFinite(value);
    case 'Number.isNaN': return Number.isNaN(value);
    case 'Number.isInteger': return Number.isInteger(value);
    case 'Object.keys': case 'Object.values': case 'Object.entries':
      if (marker(value) || typeof value === 'string' && value.length > MAX_COLLECTION_SIZE) throw new Abstain('unsupported object enumeration');
      return Object[member](value);
    case 'JSON.stringify': inspectData(value, true); return JSON.stringify(value);
    case 'JSON.parse': {
      if (typeof value !== 'string' || Buffer.byteLength(value) > MAX_JSON_PARSE_BYTES) throw new Abstain('JSON parse input exceeds supported bounds');
      const result = JSON.parse(value); inspectData(result); return result;
    }
    default: throw new Abstain(`built-in ${key} is unsupported`);
  }
}

export function encodeTypedGraph(root, { maxBytes = MAX_RESULT_BYTES } = {}) {
  inspectData(root);
  const encoded = JSON.stringify(encodeGraph(root, { preserveObjectKeyOrder: true }));
  if (Buffer.byteLength(encoded) > maxBytes) throw new Abstain('encoded graph exceeded byte budget');
  return encoded;
}

export function decodeTypedGraph(encoded) {
  return decodeGraph(typeof encoded === 'string' ? JSON.parse(encoded) : encoded);
}


function evaluateOne(resolved, args) {
  const state = { ops: 0, allocated: 0, shadowed: resolved.shadowed };
  const env = new Map();
  resolved.parameters.forEach((name, index) => env.set(name, args[index]));
  if (!ts.isBlock(resolved.body)) return evaluate(resolved.body, env, state);
  const flow = runStatements(resolved.body.statements, env, state);
  return returned(flow) ? marker(flow).value : undefined;
}

/** Compare parent and two candidate snapshots without executing repository code. */
export function compareStaticTransform({ sources, file, symbol, inputs = [], maxCases = 256, maxDisagreements = 32 } = {}) {
  if (!Array.isArray(sources) || sources.length !== 3 || sources.some((item) => typeof item?.source !== 'string' || item.label !== undefined && (typeof item.label !== 'string' || item.label.length > 128)) ||
      typeof file !== 'string' || file.length > 512 || typeof symbol !== 'string' || symbol.length > 128 || !/^[A-Za-z_$][\w$]*$/.test(symbol) ||
      !Array.isArray(inputs) || inputs.length > MAX_CASES || !Number.isInteger(maxCases) || maxCases < 1 || maxCases > MAX_CASES ||
      !Number.isInteger(maxDisagreements) || maxDisagreements < 1 || maxDisagreements > 64) throw new TypeError('Invalid static arena inputs.');
  const snapshots = sources.map(item => {
    try { return resolveExport(item.source, file, symbol); }
    catch (error) { if (error instanceof Abstain || error instanceof RangeError) return { error: error.message.slice(0, 200) }; throw error; }
  });
  const missing = snapshots.map((snapshot) => snapshot.error);
  if (missing.some(Boolean) || !inputs.length) return { mode: 'static-ast', status: 'abstain', target: `${file}#${symbol}`, cases: 0, disagreements: [], abstainedCases: 0, reason: !inputs.length ? 'No typed baseline cases available.' : 'The named transform is unsupported.', details: missing.map((error) => error || null) };
  const examples = inputs.slice(0, maxCases).map((args, index) => ({ id: `typed-${index + 1}`, args }));
  const disagreements = [];
  let abstained = 0;
  let totalDisagreements = 0, candidateDisagreements = 0, sharedParentDeviations = 0, rowBytes = 0;
  for (const example of examples) {
    const results = [];
    let unsupported = null;
    let encodedInput;
    try {
      if (!Array.isArray(example.args) || example.args.length > 8) throw new Abstain('expected a bounded argument tuple');
      encodedInput = encodeTypedGraph(example.args);
    }
    catch (error) { unsupported = String(error?.message || error).slice(0, 200); }
    for (const snapshot of snapshots) {
      if (unsupported) break;
      try {
        // No interpreter operation mutates its operands, so snapshots can share validated inputs.
        const value = evaluateOne(snapshot, example.args);
        results.push(encodeTypedGraph(value));
      } catch (error) {
        unsupported = String(error?.message || error).slice(0, 200);
        break;
      }
    }
    if (unsupported) { abstained += 1; continue; }
    if (results[0] !== results[1] || results[0] !== results[2]) {
      totalDisagreements++;
      const candidatesDiffer = results[1] !== results[2];
      if (candidatesDiffer) candidateDisagreements++; else sharedParentDeviations++;
      if (disagreements.length < maxDisagreements && rowBytes < 32 * 1024) {
        const row = { case: example.id, input: encodedInput, outputs: results, candidatesDiffer };
        rowBytes += Buffer.byteLength(JSON.stringify(row)) + 1;
        if (rowBytes < 32 * 1024) disagreements.push(row);
      }
    }
  }
  const report = { mode: 'static-ast', status: abstained === examples.length ? 'abstain' : 'compared', target: `${file}#${symbol}`, columns: sources.map((item) => item.label), cases: examples.length, disagreements, totalDisagreements, candidateDisagreements, sharedParentDeviations, disagreementsTruncated: totalDisagreements > disagreements.length, abstainedCases: abstained,
    note: 'Advisory comparison only; disagreements do not select a winner. Unsupported ASTs abstain. No repository code was executed.' };
  while (Buffer.byteLength(JSON.stringify(report), 'utf8') > 32 * 1024 && report.disagreements.length) { report.disagreements.pop(); report.disagreementsTruncated = true; }
  return report;
}

