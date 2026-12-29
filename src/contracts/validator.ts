import type { TSchema, Static } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';

export function assertValidContract<T extends TSchema>(
  schema: T,
  payload: unknown,
  label: string
): Static<T> {
  if (Value.Check(schema, payload)) {
    return payload;
  }
  const issues = [...Value.Errors(schema, payload)]
    .slice(0, 5)
    .map((err) => `${err.path || '/'} ${err.message}`)
    .join('; ');
  throw new Error(`[TypeBox Contract Violation] ${label}: ${issues}`);
}
