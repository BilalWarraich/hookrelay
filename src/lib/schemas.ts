import { Ajv, type ErrorObject, type ValidateFunction } from 'ajv';

/**
 * JSON Schema support for the event type catalog. Schemas are compiled once
 * and cached by (tenant, type, version), where the version is the row's
 * updated_at, so an edited schema is picked up on the next event without any
 * cache invalidation messages between API replicas.
 */
const ajv = new Ajv({
  allErrors: true,
  // Unknown keywords are a schema bug, so reject them. The other strict checks
  // reject common, valid schemas (a "required" list without "properties", for
  // example), so they stay off.
  strictSchema: true,
  strictNumbers: true,
  strictTypes: false,
  strictTuples: false,
  strictRequired: false,
  // No loadSchema: remote $refs are never fetched, so a schema can't make the
  // API call out to the network.
});

export const MAX_SCHEMA_BYTES = 64 * 1024;
const MAX_CACHED = 1000;
const cache = new Map<string, ValidateFunction>();

export class SchemaError extends Error {}

/** Compile a schema, throwing SchemaError if it is not a valid JSON Schema. */
export function compileSchema(schema: unknown): ValidateFunction {
  if (JSON.stringify(schema).length > MAX_SCHEMA_BYTES) {
    throw new SchemaError(`schema is larger than ${MAX_SCHEMA_BYTES} bytes`);
  }
  try {
    return ajv.compile(schema as object);
  } catch (err) {
    throw new SchemaError((err as Error).message);
  }
}

export function cachedValidator(key: string, schema: unknown): ValidateFunction {
  let fn = cache.get(key);
  if (!fn) {
    if (cache.size >= MAX_CACHED) cache.clear(); // crude, but bounded
    fn = compileSchema(schema);
    cache.set(key, fn);
  }
  return fn;
}

export interface PayloadIssue {
  path: string;
  message: string;
}

export function describeErrors(errors: ErrorObject[] | null | undefined): PayloadIssue[] {
  return (errors ?? []).slice(0, 20).map((e) => ({
    path: e.instancePath || '/',
    message: e.message ?? e.keyword,
  }));
}
