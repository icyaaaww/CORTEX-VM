import {
  boolean,
  type BooleanIssue,
  type BooleanSchema,
  looseObject,
  looseObjectAsync,
  type LooseObjectIssue,
  type LooseObjectSchema,
  type LooseObjectSchemaAsync,
  number,
  type NumberIssue,
  type NumberSchema,
  object,
  objectAsync,
  type ObjectIssue,
  type ObjectSchema,
  type ObjectSchemaAsync,
  objectWithRest,
  objectWithRestAsync,
  type ObjectWithRestIssue,
  type ObjectWithRestSchema,
  type ObjectWithRestSchemaAsync,
  strictObject,
  strictObjectAsync,
  type StrictObjectIssue,
  type StrictObjectSchema,
  type StrictObjectSchemaAsync,
  string,
  type StringIssue,
  type StringSchema,
} from '../../schemas/index.ts';
import type { InferInput, InferIssue, InferOutput } from '../../types/index.ts';
import { omit, type SchemaWithOmit } from './omit.ts';
declare function test(name: string, fn: () => void): void;
declare const describe: typeof test;
type Equal<A,B> = (<T>()=>T extends A ? 1:2) extends (<T>()=>T extends B ? 1:2) ? true : false;
declare function expectTypeOf<T>(value?: T): { toEqualTypeOf<U>(...mismatch: Equal<T,U> extends true ? [] : [never]): void };
describe('objectWithRestAsync with async rest', () => {
    type Schema = SchemaWithOmit<
      ObjectWithRestSchemaAsync<
        {
          readonly key1: StringSchema<undefined>;
          readonly key2: NumberSchema<undefined>;
          readonly key3: StringSchema<undefined>;
          readonly key4: NumberSchema<undefined>;
        },
        ObjectSchemaAsync<
          { readonly key: BooleanSchema<undefined> },
          undefined
        >,
        undefined
      >,
      ['key2', 'key3']
    >;

    test('should return schema object', () => {
      expectTypeOf(
        omit(
          objectWithRestAsync(
            { key1: string(), key2: number(), key3: string(), key4: number() },
            objectAsync({ key: boolean() })
          ),
          ['key2', 'key3']
        )
      ).toEqualTypeOf<Schema>();
    });

    describe('should infer correct types', () => {
      test('of input', () => {
        expectTypeOf<InferInput<Schema>>().toEqualTypeOf<
          { key1: string; key4: number } & { [key: string]: { key: boolean } }
        >();
      });

      test('of output', () => {
        expectTypeOf<InferOutput<Schema>>().toEqualTypeOf<
          { key1: string; key4: number } & { [key: string]: { key: boolean } }
        >();
      });

      test('of issue', () => {
        expectTypeOf<InferIssue<Schema>>().toEqualTypeOf<
          | ObjectWithRestIssue
          | StringIssue
          | NumberIssue
          | ObjectIssue
          | BooleanIssue
        >();
      });
    });
  });
