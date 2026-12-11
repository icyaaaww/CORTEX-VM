import { getDotPath } from './getDotPath.ts';

declare function expect(value: unknown): { toBe(value: unknown): void; toStrictEqual(value: unknown): void; toEqual(value: unknown): void };
declare function test(name: string, fn: () => unknown): void;
declare const it: typeof test;
test('should return the dot path of an empty key', () => {
    const input = { '': 123 };
    expect(
      getDotPath({
        kind: 'schema',
        type: 'string',
        input: 123,
        expected: 'string',
        received: '123',
        message: 'Invalid type: Expected string but received 123',
        path: [
          {
            type: 'object',
            origin: 'value',
            input,
            key: '',
            value: input[''],
          },
        ],
      })
    ).toBe('');
  });
test('should return the dot path with a leading empty key', () => {
    const input = { '': { key: 123 } };
    expect(
      getDotPath({
        kind: 'schema',
        type: 'string',
        input: 123,
        expected: 'string',
        received: '123',
        message: 'Invalid type: Expected string but received 123',
        path: [
          {
            type: 'object',
            origin: 'value',
            input,
            key: '',
            value: input[''],
          },
          {
            type: 'object',
            origin: 'value',
            input: input[''],
            key: 'key',
            value: input[''].key,
          },
        ],
      })
    ).toBe('.key');
  });
test('should return the dot path with multiple leading empty keys', () => {
    const input = { '': { '': { key: 123 } } };
    expect(
      getDotPath({
        kind: 'schema',
        type: 'string',
        input: 123,
        expected: 'string',
        received: '123',
        message: 'Invalid type: Expected string but received 123',
        path: [
          {
            type: 'object',
            origin: 'value',
            input,
            key: '',
            value: input[''],
          },
          {
            type: 'object',
            origin: 'value',
            input: input[''],
            key: '',
            value: input[''][''],
          },
          {
            type: 'object',
            origin: 'value',
            input: input[''][''],
            key: 'key',
            value: input[''][''].key,
          },
        ],
      })
    ).toBe('..key');
  });
test('should return the dot path with a trailing empty key', () => {
    const input = { key: { '': 123 } };
    expect(
      getDotPath({
        kind: 'schema',
        type: 'string',
        input: 123,
        expected: 'string',
        received: '123',
        message: 'Invalid type: Expected string but received 123',
        path: [
          {
            type: 'object',
            origin: 'value',
            input,
            key: 'key',
            value: input.key,
          },
          {
            type: 'object',
            origin: 'value',
            input: input.key,
            key: '',
            value: input.key[''],
          },
        ],
      })
    ).toBe('key.');
  });
test('should return the dot path with a leading index of zero', () => {
    const input = [{ key: 123 }];
    expect(
      getDotPath({
        kind: 'schema',
        type: 'string',
        input: 123,
        expected: 'string',
        received: '123',
        message: 'Invalid type: Expected string but received 123',
        path: [
          {
            type: 'array',
            origin: 'value',
            input,
            key: 0,
            value: input[0],
          },
          {
            type: 'object',
            origin: 'value',
            input: input[0],
            key: 'key',
            value: input[0].key,
          },
        ],
      })
    ).toBe('0.key');
  });
