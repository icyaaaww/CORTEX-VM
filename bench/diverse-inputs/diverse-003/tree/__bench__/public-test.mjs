import './register.mjs';
import assert from 'node:assert/strict';
const { Context } = await import('../src/context.ts');
const { streamText } = await import('../src/helper/streaming/text.ts');
const c = new Context(new Request('https://example.test/'));
const response = streamText(c, async output => { await output.write('hello'); });
assert.equal(await response.text(), 'hello');
assert.match(response.headers.get('Content-Type'), /^text\/plain/);
