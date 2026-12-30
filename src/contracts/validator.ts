import type { TSchema, Static } from '@sinclair/typebox';
import { TypeCompiler, type TypeCheck } from '@sinclair/typebox/compiler';
import { Value } from '@sinclair/typebox/value';

const compiledValidators = new WeakMap<TSchema, TypeCheck<TSchema> | null>();

function getCompiledValidator(schema: TSchema): TypeCheck<TSchema> | null {
  const cached = compiledValidators.get(schema);
  if (cached !== undefined) return cached;
  try {
    const compiled = TypeCompiler.Compile(schema);
    compiledValidators.set(schema, compiled);
    return compiled;
  } catch {
    compiledValidators.set(schema, null);
    return null;
  }
}

export function assertValidContract<T extends TSchema>(
  schema: T,
  payload: unknown,
  label: string
): Static<T> {
  const compiled = getCompiledValidator(schema);
  if (compiled ? compiled.Check(payload) : Value.Check(schema, payload)) {
    return payload as Static<T>;
  }
  const issues = [...(compiled ? compiled.Errors(payload) : Value.Errors(schema, payload))]
    .slice(0, 5)
    .map((err) => `${err.path || '/'} ${err.message}`)
    .join('; ');
  throw new Error(`[TypeBox Contract Violation] ${label}: ${issues}`);
}
