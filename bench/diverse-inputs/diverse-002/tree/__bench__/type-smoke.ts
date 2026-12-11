import { pick } from '../library/src/methods/pick/pick.ts';
import { omit } from '../library/src/methods/omit/omit.ts';
import { object, string, number } from '../library/src/schemas/index.ts';
import type { InferOutput } from '../library/src/types/index.ts';
const model = object({ name: string(), count: number() });
const selected = pick(model, ['name']);
const remaining = omit(model, ['name']);
const value: InferOutput<typeof selected> = { name: 'one' };
const other: InferOutput<typeof remaining> = { count: 1 };
// @ts-expect-error A number-valued field must not widen to string.
const wrong: InferOutput<typeof remaining> = { count: 'one' };
