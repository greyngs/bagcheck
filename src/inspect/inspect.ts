import path from 'node:path';
import { z } from 'zod';
import { createReader, identity, listEntries, readText, warn, type Reader } from './fs-safe.ts';
import { summarizeHooks } from './hooks.ts';
import {
  inlineOf,
  isRecord,
  MarketplaceManifest,
  parseHookEvents,
  parseLspServers,
  parseMcpServers,
  pathsOf,
  PluginManifest,
  type Parsed,
} from './manifest.ts';
import { readMarkdownPieces, readRules, readSkills } from './pieces.ts';
import { summarizeLsp, summarizeMcp } from './servers.ts';
import type { HookSummary, Inspection, ListedPiece, PluginInspection, RemotePlugin, ServerSummary } from './types.ts';

const PLUGIN_MANIFEST = '.claude-plugin/plugin.json';
const MARKETPLACE_MANIFEST = '.claude-plugin/marketplace.json';
const INSTALL_SCRIPT = /^(install|setup|bootstrap)[\w.-]*\.(sh|bash|zsh|ps1|py|js|mjs)$/i;
const NPM_INSTALL_HOOKS = ['preinstall', 'install', 'postinstall', 'prepare'];
const REMOTE_SOURCE = /^[a-z][a-z0-9+.-]*:/i;
/** Plugins read from one marketplace; a crafted manifest could list thousands that all point to one folder. */
export const MAX_MARKETPLACE_PLUGINS = 500;
const MANIFEST_TEXT_FIELDS = ['name', 'version', 'description', 'author'] as const;
const PackageScripts = z.object({ scripts: z.record(z.string(), z.string()).optional() }).loose();

/** Parsed JSON of rel, or undefined when the file is missing or not JSON. */
export async function readJson(reader: Reader, rel: string): Promise<unknown> {
  const text = await readText(reader, rel);
  if (text === null) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    warn(reader, `${rel}: not valid JSON; ignored.`);
    return undefined;
  }
}

/** Existing paths among rels, each real folder or file once, in order. */
async function unique(reader: Reader, rels: readonly string[]): Promise<string[]> {
  const seen = new Set<string>();
  const kept: string[] = [];
  for (const rel of rels) {
    const real = await identity(reader, rel);
    if (real === null || seen.has(real)) continue;
    seen.add(real);
    kept.push(rel);
  }
  return kept;
}

const within = (root: string, rel: string): string => path.normalize(path.join(root, rel));

async function readManifest(reader: Reader, root: string): Promise<PluginManifest | null> {
  const rel = within(root, PLUGIN_MANIFEST);
  const raw = await readJson(reader, rel);
  if (raw === undefined) return null;
  const parsed = PluginManifest.safeParse(raw);
  if (parsed.success) {
    // Fields of the wrong type are dropped one by one; say which, so the report is not silently thinner.
    const dropped = MANIFEST_TEXT_FIELDS.filter((key) => isRecord(raw) && Object.hasOwn(raw, key) && parsed.data[key] === undefined);
    if (dropped.length > 0) warn(reader, `${rel}: ignored ${dropped.join(', ')} (unexpected type).`);
    return parsed.data;
  }
  warn(reader, `${rel}: unexpected shape; read the default folders only.`);
  return null;
}

/** Warns about the entries of a file that did not match the schema, so a bad file never reads as empty. */
function report<T>(reader: Reader, parsed: Parsed<T> | null, file: string, what: string): Record<string, T> {
  if (parsed === null) {
    warn(reader, `${file}: no ${what} in a known shape.`);
    return {};
  }
  if (parsed.invalid.length > 0) warn(reader, `${file}: skipped ${what} in an unexpected shape: ${parsed.invalid.join(', ')}.`);
  return parsed.items;
}

const MAX_MODULES = 50;
const MAX_MODULE_CHARS = 200;

/** A hooks file's `modules` (code the desktop app runs), and the rest of it, which holds hook events. */
function splitModules(raw: unknown): { modules: string[]; rest: unknown } {
  if (!isRecord(raw) || !Object.hasOwn(raw, 'modules')) return { modules: [], rest: raw };
  const { modules, ...rest } = raw;
  const list = Array.isArray(modules) ? modules.filter((m): m is string => typeof m === 'string').slice(0, MAX_MODULES) : [];
  return { modules: list.map((m) => m.slice(0, MAX_MODULE_CHARS)), rest };
}

async function readHooks(reader: Reader, root: string, manifest: PluginManifest | null): Promise<{ hooks: HookSummary[]; modules: string[] }> {
  const files = await unique(reader, [within(root, 'hooks/hooks.json'), ...pathsOf(manifest?.hooks).map((p) => within(root, p))]);
  const found: HookSummary[] = [];
  const modules: string[] = [];
  for (const file of files) {
    const raw = await readJson(reader, file);
    if (raw === undefined) continue;
    const split = splitModules(raw);
    modules.push(...split.modules);
    if (isRecord(split.rest) && Object.keys(split.rest).length === 0) continue;
    found.push(...summarizeHooks(report(reader, parseHookEvents(split.rest), file, 'hooks'), file));
  }
  const inline = inlineOf(manifest?.hooks);
  if (inline !== null) {
    const source = within(root, PLUGIN_MANIFEST);
    found.push(...summarizeHooks(report(reader, parseHookEvents(inline), source, 'hooks'), source));
  }
  return { hooks: found, modules };
}

/** The JSON of a server config file and of the files or inline value its manifest field names. */
async function jsonSources(reader: Reader, root: string, file: string, field: unknown): Promise<Array<{ raw: unknown; source: string }>> {
  const files = await unique(reader, [within(root, file), ...pathsOf(field).map((p) => within(root, p))]);
  const sources: Array<{ raw: unknown; source: string }> = [];
  for (const f of files) {
    const raw = await readJson(reader, f);
    if (raw !== undefined) sources.push({ raw, source: f });
  }
  const inline = inlineOf(field);
  if (inline !== null) sources.push({ raw: inline, source: within(root, PLUGIN_MANIFEST) });
  return sources;
}

/** Whether a file a manifest names stays inside its plugin; a marketplace plugin may not borrow a sibling's config. */
function inPlugin(root: string, file: string): boolean {
  const rel = path.relative(root, file);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/** Each MCP server a plugin declares, as written (untrusted, unvalidated), with the file it came from. */
export async function rawMcpServers(reader: Reader, root: string): Promise<Array<{ name: string; raw: unknown; source: string }>> {
  const manifest = await readManifest(reader, root);
  const found: Array<{ name: string; raw: unknown; source: string }> = [];
  for (const { raw, source } of await jsonSources(reader, root, '.mcp.json', manifest?.mcpServers)) {
    if (!inPlugin(root, source)) {
      warn(reader, `${source}: MCP servers outside the plugin folder ${root}; not taken.`);
      continue;
    }
    // Same shapes as parseMcpServers: `{ mcpServers: { … } }` or the map itself.
    const map = !isRecord(raw) ? null : Object.hasOwn(raw, 'mcpServers') ? raw['mcpServers'] : raw;
    if (!isRecord(map)) continue;
    for (const [name, server] of Object.entries(map)) found.push({ name, raw: server, source });
  }
  return found;
}

/** Each hook source of a plugin (hooks/hooks.json, files or inline hooks in its manifest), its events unvalidated. */
export async function rawHookSources(reader: Reader, root: string): Promise<Array<{ events: Record<string, unknown>; source: string }>> {
  const manifest = await readManifest(reader, root);
  const found: Array<{ events: Record<string, unknown>; source: string }> = [];
  for (const { raw, source } of await jsonSources(reader, root, 'hooks/hooks.json', manifest?.hooks)) {
    if (!inPlugin(root, source)) {
      warn(reader, `${source}: hooks outside the plugin folder ${root}; not taken.`);
      continue;
    }
    // Same shapes as parseHookEvents: `{ hooks: { … } }` or the events themselves.
    const events = !isRecord(raw) ? null : Object.hasOwn(raw, 'hooks') ? raw['hooks'] : raw;
    if (isRecord(events)) found.push({ events, source });
  }
  return found;
}

async function readServers(reader: Reader, root: string, manifest: PluginManifest | null): Promise<{ mcp: ServerSummary[]; lsp: ServerSummary[] }> {
  const sourcesOf = (file: string, field: unknown) => jsonSources(reader, root, file, field);
  const mcp: ServerSummary[] = [];
  for (const { raw, source } of await sourcesOf('.mcp.json', manifest?.mcpServers)) {
    mcp.push(...summarizeMcp(report(reader, parseMcpServers(raw), source, 'MCP servers'), source));
  }
  const lsp: ServerSummary[] = [];
  for (const { raw, source } of await sourcesOf('.lsp.json', manifest?.lspServers)) {
    lsp.push(...summarizeLsp(report(reader, parseLspServers(raw), source, 'LSP servers'), source));
  }
  return { mcp, lsp };
}

async function readInstallScripts(reader: Reader, root: string): Promise<string[]> {
  const scripts = (await listEntries(reader, root)).filter((e) => e.isFile && INSTALL_SCRIPT.test(e.name)).map((e) => e.rel);
  const pkg = PackageScripts.safeParse(await readJson(reader, within(root, 'package.json')));
  const npmHooks = pkg.success ? Object.keys(pkg.data.scripts ?? {}).filter((k) => NPM_INSTALL_HOOKS.includes(k)) : [];
  return [...scripts, ...npmHooks.map((k) => `${within(root, 'package.json')} (${k})`)];
}

function authorOf(manifest: PluginManifest | null): string | null {
  const author = manifest?.author;
  if (author === undefined) return null;
  return typeof author === 'string' ? author : (author.name ?? null);
}

interface Hint {
  kind: PluginInspection['kind'];
  name: string;
  description: string | null;
}

/** A manifest path inside a default folder (`./skills/b` next to `skills/`) would list the same file twice. */
function onePerFile(pieces: readonly ListedPiece[]): ListedPiece[] {
  const seen = new Set<string>();
  return pieces.filter((p) => (seen.has(p.path) ? false : (seen.add(p.path), true)));
}

/** Where a remote plugin lives, without credentials: no user:token@, query or fragment. */
export function safeLocation(location: string): string {
  try {
    const url = new URL(location);
    return `${url.protocol}//${url.host}${url.pathname}`;
  } catch {
    // scp-like `git@host:owner/repo` or `owner/repo`: drop anything before an @.
    return location.replace(/^[^@/\s]*@/, '').replace(/[?#].*$/, '');
  }
}

export async function inspectPlugin(reader: Reader, root: string, hint: Hint): Promise<PluginInspection> {
  const manifest = await readManifest(reader, root);
  const local = (value: unknown): string[] => pathsOf(value).map((p) => within(root, p));
  const skillDirs = await unique(reader, [within(root, 'skills'), ...local(manifest?.skills)]);
  const commandDirs = await unique(reader, [within(root, 'commands'), ...local(manifest?.commands)]);
  const agentDirs = await unique(reader, [within(root, 'agents'), ...local(manifest?.agents)]);
  const { mcp, lsp } = await readServers(reader, root, manifest);
  const hooks = await readHooks(reader, root, manifest);
  return {
    kind: hint.kind,
    name: manifest?.name ?? hint.name,
    version: manifest?.version ?? null,
    description: manifest?.description ?? hint.description,
    author: authorOf(manifest),
    root,
    skills: onePerFile(await readSkills(reader, skillDirs)),
    commands: onePerFile(await readMarkdownPieces(reader, commandDirs, 'command')),
    agents: onePerFile(await readMarkdownPieces(reader, agentDirs, 'agent')),
    rules: await readRules(reader, within(root, 'rules')),
    hooks: hooks.hooks,
    mcp,
    lsp,
    installScripts: await readInstallScripts(reader, root),
    ...(hooks.modules.length > 0 ? { modules: hooks.modules } : {}),
  };
}

function locationOf(source: Record<string, unknown>): string {
  const pick = (key: string): string | null => {
    const value = source[key];
    return typeof value === 'string' ? value : null;
  };
  const where = pick('url') ?? pick('repo') ?? pick('source');
  const sub = pick('path');
  const shown = where === null ? 'unknown location' : safeLocation(where);
  return sub === null ? shown : `${shown} (${sub})`;
}

async function inspectMarketplace(reader: Reader, market: MarketplaceManifest): Promise<Pick<Inspection, 'plugins' | 'remotePlugins'>> {
  const plugins: PluginInspection[] = [];
  const remotePlugins: RemotePlugin[] = [];
  const read = new Set<string>();
  if (market.plugins.length > MAX_MARKETPLACE_PLUGINS) {
    warn(reader, `The marketplace lists ${market.plugins.length} plugins; read the first ${MAX_MARKETPLACE_PLUGINS}.`);
  }
  for (const entry of market.plugins.slice(0, MAX_MARKETPLACE_PLUGINS)) {
    const description = entry.description ?? null;
    if (typeof entry.source !== 'string') {
      remotePlugins.push({ name: entry.name, description, location: locationOf(entry.source) });
      continue;
    }
    if (REMOTE_SOURCE.test(entry.source)) {
      remotePlugins.push({ name: entry.name, description, location: safeLocation(entry.source) });
      continue;
    }
    const real = await identity(reader, entry.source);
    if (real === null) {
      warn(reader, `Plugin ${entry.name}: folder ${entry.source} not found.`);
    } else if (read.has(real)) {
      warn(reader, `Plugin ${entry.name}: same folder as another plugin (${entry.source}); read once.`);
    } else {
      read.add(real);
      plugins.push(await inspectPlugin(reader, path.normalize(entry.source), { kind: 'plugin', name: entry.name, description }));
    }
  }
  return { plugins, remotePlugins };
}

/** Reads a marketplace, a plugin or a plain folder. Reads files only: nothing is installed, started or run. */
export async function inspectPath(dir: string): Promise<Inspection> {
  const reader = await createReader(dir);
  const folderName = path.basename(reader.root);
  const rawMarket = await readJson(reader, MARKETPLACE_MANIFEST);
  const market = rawMarket === undefined ? null : MarketplaceManifest.safeParse(rawMarket);
  if (market !== null && !market.success) warn(reader, `${MARKETPLACE_MANIFEST}: unexpected shape; read as a plugin.`);
  if (market?.success === true) {
    const { plugins, remotePlugins } = await inspectMarketplace(reader, market.data);
    return { path: reader.root, kind: 'marketplace', marketplace: market.data.name ?? folderName, plugins, remotePlugins, warnings: reader.warnings };
  }
  const isPlugin = (await identity(reader, PLUGIN_MANIFEST)) !== null;
  const kind = isPlugin ? 'plugin' : 'folder';
  const plugin = await inspectPlugin(reader, '.', { kind, name: folderName, description: null });
  return { path: reader.root, kind, marketplace: null, plugins: [plugin], remotePlugins: [], warnings: reader.warnings };
}
