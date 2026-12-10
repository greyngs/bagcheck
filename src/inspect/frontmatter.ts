import { parse } from 'yaml';
import { z } from 'zod';

const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;
const KEY_VALUE = /^([A-Za-z][\w-]*):[ \t]*(.*)$/;
const Data = z.record(z.string(), z.unknown());
const BLOCK_SCALAR = /^[>|][+-]?\d*$/;
// Untrusted YAML: errors still throw (logLevel 'silent' would swallow them) but warnings are not printed to
// stderr; few aliases, no merge keys, duplicate keys rejected.
const YAML_OPTIONS = { logLevel: 'error', maxAliasCount: 50, merge: false, uniqueKeys: true } as const;

export interface Frontmatter {
  data: Record<string, unknown>;
  body: string;
  /** Set when the YAML did not parse and the simple line reader was used instead. */
  error: string | null;
}

/** Reads `key: value` lines when the YAML is invalid (for example an unquoted colon in a description). */
function readLines(block: string): Record<string, unknown> {
  const pairs: Array<[string, string]> = [];
  for (const line of block.split(/\r?\n/)) {
    const match = KEY_VALUE.exec(line);
    if (!match?.[1]) continue;
    const value = (match[2] ?? '').trim().replace(/^(["'])(.*)\1$/, '$2');
    // A block scalar (`description: >`) continues on the next lines, which this simple reader does not join.
    pairs.push([match[1], BLOCK_SCALAR.test(value) ? '' : value]);
  }
  // fromEntries defines plain keys: a `__proto__:` line cannot change the object's prototype.
  return Object.fromEntries(pairs);
}

export function parseFrontmatter(text: string): Frontmatter {
  const match = FRONTMATTER.exec(text);
  if (!match) return { data: {}, body: text, error: null };
  const block = match[1] ?? '';
  const body = text.slice(match[0].length);
  try {
    const value: unknown = parse(block, YAML_OPTIONS);
    if (value === null || value === undefined) return { data: {}, body, error: null };
    const parsed = Data.safeParse(value);
    if (parsed.success) return { data: parsed.data, body, error: null };
    return { data: readLines(block), body, error: 'frontmatter is not a list of keys' };
  } catch (err) {
    const first = err instanceof Error ? (err.message.split('\n')[0] ?? '') : '';
    return { data: readLines(block), body, error: first || 'invalid YAML' };
  }
}

export function stringField(data: Record<string, unknown>, key: string): string | null {
  const value = Object.hasOwn(data, key) ? data[key] : undefined;
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

/** A comma-separated string or a list of strings, as `tools:` is written in subagent files. */
export function listField(data: Record<string, unknown>, key: string): string[] | null {
  const value = Object.hasOwn(data, key) ? data[key] : undefined;
  if (typeof value === 'string') return value.split(',').map((s) => s.trim()).filter((s) => s !== '');
  if (Array.isArray(value)) return value.filter((v): v is string => typeof v === 'string');
  return null;
}
