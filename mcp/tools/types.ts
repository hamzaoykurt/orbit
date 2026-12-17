// Shared shapes of the MCP tools. A new tool group (e.g. Kıbleteyn) adds a ToolDef[] to tools/index.ts.
export type Json = Record<string, unknown>;
export type ToolContext = { db: D1Database; now: Date };
export type ToolDef = {
  name: string;
  title: string;
  description: string;
  inputSchema: { type: 'object'; properties: Json; required?: string[]; additionalProperties?: boolean };
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint?: boolean };
  run(args: Json, context: ToolContext): Promise<string>;
};

/** A failure the model should read and correct (returned as isError content, not a protocol error). */
export class ToolError extends Error {}

// ---------------------------------------------------------------- argument readers

export function text(args: Json, name: string, options: { required?: boolean; max: number; label: string }): string | undefined {
  const value = args[name];
  if (value === undefined || value === null || value === '') {
    if (options.required) throw new ToolError(`${options.label} gerekli.`);
    return undefined;
  }
  if (typeof value !== 'string') throw new ToolError(`${options.label} metin olmalı.`);
  const clean = value.replace(/\r\n?/g, '\n').replace(/\u0000/g, '').trim();
  if (!clean && options.required) throw new ToolError(`${options.label} boş olamaz.`);
  if (clean.length > options.max) throw new ToolError(`${options.label} en fazla ${options.max} karakter olabilir.`);
  return clean || undefined;
}

export function flag(args: Json, name: string, fallback: boolean, label: string) {
  const value = args[name];
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'boolean') throw new ToolError(`${label} true ya da false olmalı.`);
  return value;
}

export function choice<T extends string>(args: Json, name: string, options: readonly T[], fallback: T | undefined, label: string): T | undefined {
  const value = args[name];
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value !== 'string' || !(options as readonly string[]).includes(value)) throw new ToolError(`${label} şunlardan biri olmalı: ${options.join(', ')}.`);
  return value as T;
}

export function integer(args: Json, name: string, range: { min: number; max: number; fallback: number }, label: string) {
  const value = args[name];
  if (value === undefined || value === null) return range.fallback;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < range.min || value > range.max) throw new ToolError(`${label} ${range.min}-${range.max} arası bir tam sayı olmalı.`);
  return value;
}

export const record = (value: unknown): Json => value && typeof value === 'object' && !Array.isArray(value) ? value as Json : {};
/** The object at draft[key], created (or replaced if it was not an object) so writers can fill it. */
export function recordIn(draft: Json, key: string): Json {
  const value = draft[key];
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Json;
  return draft[key] = {};
}
