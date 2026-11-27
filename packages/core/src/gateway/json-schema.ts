import { z } from 'zod';
import type { JsonSchema } from './types.js';

/** The JSON Schema we send to providers, generated from the same Zod schema that validates the answer. */
export function toJsonSchema(schema: z.ZodType): JsonSchema {
  const { $schema: _ignored, ...rest } = z.toJSONSchema(schema, {
    target: 'draft-2020-12',
    io: 'output',
    unrepresentable: 'any',
  }) as JsonSchema;
  return rest;
}

/**
 * What each provider's structured-output mode accepts. Anything else is dropped before sending;
 * the dropped rules still hold because every answer is validated against the full Zod schema in code.
 */
interface Dialect {
  keywords: ReadonlySet<string>;
  formats: ReadonlySet<string> | 'any';
  /** Every property required, `additionalProperties: false`, optional fields made nullable. */
  strictObjects: boolean;
  /** Rewrite `anyOf: [X, {type: null}]` as `type: [X.type, "null"]`. */
  collapseNullable: boolean;
  constToEnum: boolean;
}

const COMMON = ['type', 'properties', 'required', 'additionalProperties', 'items', 'enum', 'description', 'title'];

export const DIALECTS = {
  // Strict mode, from the OpenAI structured-outputs guide.
  openai: {
    keywords: new Set([
      ...COMMON,
      'const',
      'anyOf',
      '$ref',
      '$defs',
      'pattern',
      'format',
      'minimum',
      'maximum',
      'exclusiveMinimum',
      'exclusiveMaximum',
      'multipleOf',
      'minItems',
      'maxItems',
    ]),
    formats: new Set(['date-time', 'time', 'date', 'duration', 'email', 'hostname', 'ipv4', 'ipv6', 'uuid']),
    strictObjects: true,
    collapseNullable: false,
    constToEnum: false,
  },
  // Gemini's JSON Schema subset; it ignores unknown keywords, but sending fewer keeps schemas under its size limit.
  gemini: {
    // anyOf is kept so nullable unions can be collapsed into type arrays.
    keywords: new Set([...COMMON, 'anyOf', 'format', 'minimum', 'maximum', 'prefixItems', 'minItems', 'maxItems']),
    formats: new Set(['date-time', 'date', 'time']),
    strictObjects: false,
    collapseNullable: true,
    constToEnum: true,
  },
  // Ollama compiles the schema into a grammar and handles most of draft 2020-12.
  ollama: {
    keywords: new Set([
      ...COMMON,
      'const',
      'anyOf',
      '$ref',
      '$defs',
      'pattern',
      'format',
      'minimum',
      'maximum',
      'minLength',
      'maxLength',
      'minItems',
      'maxItems',
    ]),
    formats: 'any',
    strictObjects: false,
    collapseNullable: false,
    constToEnum: false,
  },
} satisfies Record<string, Dialect>;

export type DialectName = keyof typeof DIALECTS;

export function forDialect(schema: JsonSchema, name: DialectName): JsonSchema {
  return clean(schema, DIALECTS[name]) as JsonSchema;
}

function isObject(v: unknown): v is JsonSchema {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function clean(node: unknown, d: Dialect): unknown {
  if (!isObject(node)) return node;
  const out: JsonSchema = {};
  for (const [key, value] of Object.entries(node)) {
    if (key === 'const' && d.constToEnum) {
      out.enum = [value];
      continue;
    }
    if (!d.keywords.has(key)) continue;
    if (key === 'format' && d.formats !== 'any' && !d.formats.has(String(value))) continue;
    if (key === 'properties' || key === '$defs') {
      out[key] = Object.fromEntries(Object.entries(value as JsonSchema).map(([name, sub]) => [name, clean(sub, d)]));
    } else if (key === 'anyOf' || key === 'prefixItems') {
      out[key] = (value as unknown[]).map((sub) => clean(sub, d));
    } else if (key === 'items' || key === 'additionalProperties') {
      out[key] = clean(value, d);
    } else {
      out[key] = value;
    }
  }
  if (d.strictObjects && isObject(out.properties)) makeStrict(out);
  if (d.collapseNullable) return collapseNullable(out);
  return out;
}

function makeStrict(obj: JsonSchema): void {
  const props = obj.properties as JsonSchema;
  const required = new Set(Array.isArray(obj.required) ? (obj.required as string[]) : []);
  for (const name of Object.keys(props)) {
    if (!required.has(name)) props[name] = { anyOf: [props[name], { type: 'null' }] };
  }
  obj.required = Object.keys(props);
  obj.additionalProperties = false;
}

function collapseNullable(node: JsonSchema): JsonSchema {
  const anyOf = node.anyOf;
  if (!Array.isArray(anyOf) || anyOf.length !== 2) return node;
  const nullIndex = anyOf.findIndex((s) => isObject(s) && s.type === 'null' && Object.keys(s).length === 1);
  const other: unknown = anyOf[1 - nullIndex];
  if (nullIndex < 0 || !isObject(other) || typeof other.type !== 'string') return node;
  const { anyOf: _ignored, ...rest } = node;
  const merged: JsonSchema = { ...other, ...rest, type: [other.type, 'null'] };
  if (Array.isArray(other.enum)) merged.enum = [...(other.enum as unknown[]), null];
  return merged;
}
