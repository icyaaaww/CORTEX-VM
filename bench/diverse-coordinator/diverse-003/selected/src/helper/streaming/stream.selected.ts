import { stream } from './index.ts';
import { Context } from '../../context.ts';
const c = new Context(new Request('http://localhost/'));
declare function expect(value: unknown): { toBe(value: unknown): void; toStrictEqual(value: unknown): void; toEqual(value: unknown): void };
declare function test(name: string, fn: () => unknown): void;
declare const it: typeof test;
it('Check stream Response if error occurred with a sync onError', async () => {
    const res = stream(
      c,
      async () => {
        throw new Error('error')
      },
      (e, stream) => {
        stream.write(`caught: ${e.message}`)
      }
    )
    if (!res.body) {
      throw new Error('Body is null')
    }
    const { value } = await res.body.getReader().read()
    expect(new TextDecoder().decode(value)).toBe('caught: error')
  })
