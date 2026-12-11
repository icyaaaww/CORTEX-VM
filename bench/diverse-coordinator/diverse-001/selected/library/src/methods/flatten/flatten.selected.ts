import { flatten } from './flatten.ts';
const commonIssueInfo = {
    abortEarly: undefined,
    abortPipeEarly: undefined,
    issues: undefined,
    lang: undefined,
  };
declare function expect(value: unknown): { toBe(value: unknown): void; toStrictEqual(value: unknown): void; toEqual(value: unknown): void };
declare function test(name: string, fn: () => unknown): void;
declare const it: typeof test;
test('should return nested error with empty key', () => {
    const nestedIssue: StringIssue = {
      ...commonIssueInfo,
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
          input: { '': 123 },
          key: '',
          value: 123,
        } satisfies ObjectPathItem,
      ],
    };
    expect(flatten([nestedIssue])).toStrictEqual({
      nested: {
        '': ['Invalid type: Expected string but received 123'],
      },
    });
  });
test('should return nested errors with leading empty keys', () => {
    const input = { '': { key: 123, '': { key: 456 } }, key: 789 };
    const nestedIssues: [StringIssue, StringIssue, StringIssue] = [
      {
        ...commonIssueInfo,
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
          } satisfies ObjectPathItem,
          {
            type: 'object',
            origin: 'value',
            input: input[''],
            key: 'key',
            value: input[''].key,
          } satisfies ObjectPathItem,
        ],
      },
      {
        ...commonIssueInfo,
        kind: 'schema',
        type: 'string',
        input: 456,
        expected: 'string',
        received: '456',
        message: 'Invalid type: Expected string but received 456',
        path: [
          {
            type: 'object',
            origin: 'value',
            input,
            key: '',
            value: input[''],
          } satisfies ObjectPathItem,
          {
            type: 'object',
            origin: 'value',
            input: input[''],
            key: '',
            value: input[''][''],
          } satisfies ObjectPathItem,
          {
            type: 'object',
            origin: 'value',
            input: input[''][''],
            key: 'key',
            value: input[''][''].key,
          } satisfies ObjectPathItem,
        ],
      },
      {
        ...commonIssueInfo,
        kind: 'schema',
        type: 'string',
        input: 789,
        expected: 'string',
        received: '789',
        message: 'Invalid type: Expected string but received 789',
        path: [
          {
            type: 'object',
            origin: 'value',
            input,
            key: 'key',
            value: input.key,
          } satisfies ObjectPathItem,
        ],
      },
    ];
    expect(flatten(nestedIssues)).toStrictEqual({
      nested: {
        '.key': ['Invalid type: Expected string but received 123'],
        '..key': ['Invalid type: Expected string but received 456'],
        key: ['Invalid type: Expected string but received 789'],
      },
    });
  });
