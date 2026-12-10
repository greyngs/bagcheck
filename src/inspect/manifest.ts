import { z } from 'zod';

// Everything read from a plugin is untrusted. Each field, server and hook event is checked on its own: a bad
// one is dropped with a warning and the rest is still read. Maps are rebuilt with Object.fromEntries so a key
// such as `__proto__` stays a plain key.

/** A field that is kept only when it has the expected type; anything else becomes undefined. */
const optionalString = z.string().optional().catch(undefined);

export const PluginManifest = z
  .object({
    name: optionalString,
    version: optionalString,
    description: optionalString,
    author: z
      .union([z.string(), z.object({ name: optionalString }).loose()])
      .optional()
      .catch(undefined),
    // Paths (a string or a list) or an inline object; read with pathsOf / inlineOf.
    skills: z.unknown().optional(),
    commands: z.unknown().optional(),
    agents: z.unknown().optional(),
    hooks: z.unknown().optional(),
    mcpServers: z.unknown().optional(),
    lspServers: z.unknown().optional(),
  })
  .loose();
export type PluginManifest = z.infer<typeof PluginManifest>;

export const MarketplaceManifest = z
  .object({
    name: optionalString,
    plugins: z.array(
      z
        .object({
          name: z.string(),
          description: optionalString,
          source: z.union([z.string(), z.record(z.string(), z.unknown())]),
        })
        .loose(),
    ),
  })
  .loose();
export type MarketplaceManifest = z.infer<typeof MarketplaceManifest>;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The string paths of a manifest field: a string, or the strings of a list. Objects give none. */
export function pathsOf(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.filter((v): v is string => typeof v === 'string');
  return [];
}

/** The inline object of a manifest field, when it is one. */
export function inlineOf(value: unknown): Record<string, unknown> | null {
  return isRecord(value) ? value : null;
}

export interface Parsed<T> {
  items: Record<string, T>;
  /** Names of the entries that did not match the schema. */
  invalid: string[];
}

function parseEach<T>(map: Record<string, unknown>, schema: z.ZodType<T>): Parsed<T> {
  const good: Array<[string, T]> = [];
  const invalid: string[] = [];
  for (const [name, value] of Object.entries(map)) {
    const parsed = schema.safeParse(value);
    if (parsed.success) good.push([name, parsed.data]);
    else invalid.push(name);
  }
  return { items: Object.fromEntries(good), invalid };
}

/** `{ wrapperKey: {…} }` when that key is present, else the map itself; null when neither is an object. */
function unwrap(raw: unknown, wrapperKey: string): Record<string, unknown> | null {
  if (!isRecord(raw)) return null;
  if (!Object.hasOwn(raw, wrapperKey)) return raw;
  const inner = raw[wrapperKey];
  return isRecord(inner) ? inner : null;
}

export const HookCommand = z
  .object({
    type: z.string(),
    command: z.string().optional(),
    timeout: z.number().optional().catch(undefined),
    async: z.boolean().optional().catch(undefined),
  })
  .loose();

export const HookMatcher = z.object({ matcher: optionalString, hooks: z.array(HookCommand) }).loose();
export type HookMatcher = z.infer<typeof HookMatcher>;
const HookMatchers = z.array(HookMatcher);
export type HookEvents = Record<string, HookMatcher[]>;

/** hooks.json wraps the events in `hooks`; an inline `hooks` value in plugin.json may or may not. */
export function parseHookEvents(raw: unknown): Parsed<HookMatcher[]> | null {
  const map = unwrap(raw, 'hooks');
  return map === null ? null : parseEach(map, HookMatchers);
}

// Values are not kept (only env names and the host are), so any JSON value is accepted for them.
const StringMap = z.record(z.string(), z.unknown()).optional().catch(undefined);
const Args = z.array(z.unknown()).optional().catch(undefined);

export const McpServer = z
  .object({
    type: optionalString,
    command: optionalString,
    args: Args,
    url: optionalString,
    env: StringMap,
    headers: StringMap,
  })
  .loose();
export type McpServer = z.infer<typeof McpServer>;

/** .mcp.json is either `{ "mcpServers": { … } }` or the map of servers itself. */
export function parseMcpServers(raw: unknown): Parsed<McpServer> | null {
  const map = unwrap(raw, 'mcpServers');
  return map === null ? null : parseEach(map, McpServer);
}

export const LspServer = z.object({ command: optionalString, args: Args, env: StringMap }).loose();
export type LspServer = z.infer<typeof LspServer>;

export function parseLspServers(raw: unknown): Parsed<LspServer> | null {
  return isRecord(raw) ? parseEach(raw, LspServer) : null;
}
