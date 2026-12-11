import path from 'node:path';
import { readRaw, type Reader } from '../inspect/fs-safe.ts';
import { describeCommand, HOOK_EVENTS } from '../inspect/hooks.ts';
import { rawHookSources } from '../inspect/inspect.ts';
import { isRecord } from '../inspect/manifest.ts';
import type { PluginInspection } from '../inspect/types.ts';
import type { ConfigFile } from './config.ts';
import { asText, importCandidates, isJs, isScript, jsImports, readsOwnFolder, usesPluginData, usesPluginRoot } from './deps.ts';
import { filesUnder, FORBIDDEN_REF, looksLikeKey, lookup, MAX_PIECE_BYTES, MAX_PIECE_FILES, Refused, refuseSecrets } from './source.ts';
import { isInside } from './target.ts';
import type { HookGroup, TakeScope } from './types.ts';

/** Where copied hook files go, under the target `.claude`. */
export const HOOKS_DIR = 'hooks';
const GROUP_KEYS = new Set(['matcher', 'hooks']);
/** The keys bagcheck copies, by hook type, in the order they are written; any other key makes it refuse. */
const HOOK_KEYS: ReadonlyMap<string, readonly string[]> = new Map([
  ['command', ['type', 'command', 'timeout', 'async', 'statusMessage']],
  ['prompt', ['type', 'prompt', 'model', 'timeout', 'statusMessage']],
  ['agent', ['type', 'prompt', 'model', 'timeout', 'statusMessage']],
]);
const TOOL_EVENTS = new Set(['PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'PermissionRequest']);
/** Events whose command hooks can allow or block a tool call. */
const DECIDING_EVENTS = new Set(['PreToolUse', 'PermissionRequest']);
const MAX_SHOWN_COMMAND = 200;

/** `${CLAUDE_PLUGIN_ROOT}/<ref>` with its position, so the quoting around it can be read. */
const ROOT_REF = /\$\{CLAUDE_PLUGIN_ROOT\}\/([\w.\-/@+]+)|\$CLAUDE_PLUGIN_ROOT\/([\w.\-/@+]+)/g;
// Punctuation that ends a sentence rather than a path, as in deps.ts.
const TRAILING = /[.\-+@]+$/;
/** A path the shell reads as one word in any quoting. */
const SHELL_SAFE_PATH = /^[\w./@+-]+$/;
const DOWNLOADER = /\b(?:curl|wget|Invoke-WebRequest|iwr)\b/i;
const NETWORK = /\bfetch\s*\(|\bhttps?\.(?:get|request)\s*\(|\brequests\.(?:get|post)\b|\burllib\b|\bsocket\b/;
// `import x from 'pkg'`, `require('pkg')`: a package, not a relative file and not a Node built-in.
const BARE_IMPORT = /(?:require\(\s*|from\s+|import\s*\(\s*|import\s+)(['"])(?![./]|node:)([^'"\n]{1,200})\1/;
const MATCH_ALL = new Set(['', '*', '.*']);
/** Events whose hook output Claude Code adds to what Claude reads. */
const CONTEXT_EVENTS = new Set(['SessionStart', 'UserPromptSubmit']);
// A plugin name becomes a folder name inside a shell command: plain characters only, never `.` or `..`.
const SAFE_NAME = /^[\w@+-][\w.@+-]*$/;
const MAX_SHOWN_PROMPT = 300;

/** Copied files: source in the plugin → target path, and what to write there. */
export interface HookFiles {
  files: Map<string, string>;
  out: Map<string, { bytes: Buffer; mode: number; script: boolean }>;
}

export interface HooksDraft extends HookFiles {
  groups: HookGroup[];
  changed: Array<{ before: string; after: string }>;
  powers: string[];
  warnings: Set<string>;
}

interface Context extends HookFiles {
  reader: Reader;
  plugin: PluginInspection;
  /** `<base>/hooks/<plugin>`: copied files keep their place relative to the plugin root, so relative imports hold. */
  target: string;
  queue: string[];
  warnings: Set<string>;
}

/**
 * How a command names the copied files' folder. For a project, `${CLAUDE_PROJECT_DIR}`, which the shell expands, so
 * it works wherever the project is; for the user, the folder's own path, which needs no expansion.
 */
type Folder = { kind: 'project'; rest: string } | { kind: 'path'; path: string };

function folderOf(scope: TakeScope, target: string, plugin: string): Folder {
  if (scope === 'project') return { kind: 'project', rest: `/.claude/${HOOKS_DIR}/${plugin}` };
  if (!SHELL_SAFE_PATH.test(target)) throw new Refused(`${target} has characters a shell would split or expand, so a hook command cannot name it safely`);
  return { kind: 'path', path: target };
}

/** Whether position `index` of a command is inside single quotes, double quotes or neither. */
export function quoteAt(command: string, index: number): 'single' | 'double' | 'none' {
  let state: 'single' | 'double' | 'none' = 'none';
  for (let i = 0; i < index; i += 1) {
    const c = command[i];
    if (state === 'single') {
      if (c === "'") state = 'none';
    } else if (c === '\\') {
      i += 1;
    } else if (state === 'double') {
      if (c === '"') state = 'none';
    } else if (c === "'") state = 'single';
    else if (c === '"') state = 'double';
  }
  return state;
}

/**
 * The command with each `${CLAUDE_PLUGIN_ROOT}/<ref>` pointing at the copy, and the refs to copy. A ref must name
 * something strictly inside the plugin (`/..` would reach the other taken hooks); inside single quotes the shell
 * would not expand the project folder, so that is refused.
 */
function rewriteCommand(ctx: Context, command: string, folder: Folder): { after: string; refs: string[] } {
  const refs: string[] = [];
  const after = command.replace(ROOT_REF, (whole: string, a: string | undefined, b: string | undefined, offset: number) => {
    const raw = a ?? b ?? '';
    const ref = raw.replace(TRAILING, '');
    for (const part of [raw, ref]) {
      const rel = path.relative(ctx.plugin.root, path.normalize(path.join(ctx.plugin.root, part)));
      if (rel === '' || !isInside(ctx.plugin.root, path.join(ctx.plugin.root, rel))) throw new Refused(`a hook points at \${CLAUDE_PLUGIN_ROOT}/${raw}, which is not a file or folder inside its plugin`);
    }
    refs.push(ref);
    const quote = quoteAt(command, offset);
    if (folder.kind === 'path') return `${folder.path}/${ref}${raw.slice(ref.length)}`;
    if (quote === 'single') throw new Refused(`a hook names \${CLAUDE_PLUGIN_ROOT} inside single quotes, where the project folder would not be expanded: ${whole}`);
    const variable = quote === 'double' ? '${CLAUDE_PROJECT_DIR}' : '"${CLAUDE_PROJECT_DIR}"';
    return `${variable}${folder.rest}/${ref}${raw.slice(ref.length)}`;
  });
  return { after, refs };
}

function enqueue(ctx: Context, from: string): void {
  if (ctx.files.has(from)) return;
  if (ctx.files.size >= MAX_PIECE_FILES) throw new Refused(`its hooks need more than ${MAX_PIECE_FILES} files`);
  const to = path.join(ctx.target, path.relative(ctx.plugin.root, from));
  // Every caller checks that `from` is inside the plugin; this keeps a copy inside its folder even if one does not.
  if (!isInside(ctx.target, to) || to === ctx.target) throw new Refused(`${from} would be copied outside ${ctx.target}`);
  ctx.files.set(from, to);
  ctx.queue.push(from);
}

/** Queues what `${CLAUDE_PLUGIN_ROOT}/<ref>` names; a hook whose file is missing would fail, so it is refused. */
async function addRef(ctx: Context, ref: string): Promise<void> {
  const rel = path.normalize(path.join(ctx.plugin.root, ref));
  if (!isInside(ctx.plugin.root, rel) || rel === path.normalize(ctx.plugin.root)) throw new Refused(`a hook points at ${ref}, outside its plugin or the whole plugin`);
  if (FORBIDDEN_REF.test(ref)) throw new Refused(`a hook points at ${ref}, which bagcheck does not copy`);
  const kind = await lookup(ctx.reader, rel, ctx.plugin.root);
  if (kind === null) throw new Refused(`a hook runs \${CLAUDE_PLUGIN_ROOT}/${ref}, which is not in the plugin`);
  if (kind === 'dir') for (const file of await filesUnder(ctx.reader, rel)) enqueue(ctx, file);
  else enqueue(ctx, rel);
}

/** Copies the queued files, following relative JavaScript imports; scripts that need the plugin are refused. */
async function copyFiles(ctx: Context): Promise<void> {
  let total = 0;
  for (let from = ctx.queue.shift(); from !== undefined; from = ctx.queue.shift()) {
    await refuseSecrets(ctx.reader, ctx.plugin, from);
    const raw = await readRaw(ctx.reader, from, MAX_PIECE_BYTES);
    if (raw === null) throw new Refused(`${from} could not be read`);
    const text = asText(raw.bytes);
    const script = isScript(from, text) || (raw.mode & 0o111) !== 0;
    if (text === null && script) ctx.warnings.add(`${from} is an executable file that is not text; bagcheck cannot show what it does.`);
    if (text !== null) checkText(ctx, from, text, script);
    if (text !== null && isJs(from)) await followImports(ctx, from, text);
    else if (script) ctx.warnings.add(`bagcheck follows only JavaScript imports; check that ${from} needs no other files of its plugin.`);
    total += raw.bytes.length;
    if (total > MAX_PIECE_BYTES) throw new Refused(`its hook files are larger than ${MAX_PIECE_BYTES} bytes`);
    ctx.out.set(ctx.files.get(from) ?? from, { bytes: raw.bytes, mode: raw.mode, script });
  }
}

/** Refuses a copied file that downloads, holds a key or needs the plugin when it runs; flags network use. */
function checkText(ctx: Context, from: string, text: string, script: boolean): void {
  if (looksLikeKey(text)) throw new Refused(`${from} holds something that looks like a key or token`);
  if (!script) {
    if (usesPluginData(text) || usesPluginRoot(text)) ctx.warnings.add(`${from} mentions CLAUDE_PLUGIN_ROOT or CLAUDE_PLUGIN_DATA, which are not set outside a plugin; check it.`);
    return;
  }
  if (usesPluginData(text) || usesPluginRoot(text)) throw new Refused(`the script ${from} uses CLAUDE_PLUGIN_ROOT or CLAUDE_PLUGIN_DATA, which are not set outside a plugin`);
  if (DOWNLOADER.test(text)) throw new Refused(`the script ${from} downloads something when it runs (curl, wget…)`);
  if (NETWORK.test(text)) ctx.warnings.add(`${from} may reach the network when it runs; read it before saying yes.`);
  const bare = BARE_IMPORT.exec(text)?.[2];
  if (isJs(from) && bare !== undefined) ctx.warnings.add(`${from} imports the package ${bare}; once copied it is looked up in the project's node_modules, not the plugin's.`);
}

async function followImports(ctx: Context, from: string, text: string): Promise<void> {
  if (readsOwnFolder(text)) ctx.warnings.add(`${from} reads files next to it (__dirname or import.meta); check that they are copied.`);
  for (const target of jsImports(from, text)) {
    const found = await firstFile(ctx, importCandidates(target));
    if (found === null) ctx.warnings.add(`${from} imports ${path.relative(path.dirname(from), target)}, which bagcheck could not find in the plugin; check it.`);
    else enqueue(ctx, found);
  }
}

async function firstFile(ctx: Context, candidates: readonly string[]): Promise<string | null> {
  for (const candidate of candidates) {
    if ((await lookup(ctx.reader, candidate, ctx.plugin.root)) === 'file') return path.normalize(candidate);
  }
  return null;
}

/** Why one hook cannot be copied, or null. */
function hookProblem(hook: Readonly<Record<string, unknown>>): string | null {
  const { type, command, prompt, model, timeout, async, statusMessage } = hook;
  const keys = typeof type === 'string' ? HOOK_KEYS.get(type) : undefined;
  if (keys === undefined) return `a hook has type ${String(type)}; bagcheck copies command, prompt and agent hooks`;
  const extra = Object.keys(hook).filter((k) => !keys.includes(k));
  if (extra.length > 0) return `a ${String(type)} hook has settings bagcheck does not copy (${extra.slice(0, 5).join(', ')})`;
  if (type === 'command' && (typeof command !== 'string' || command.trim() === '')) return 'a command hook has no command';
  if (type !== 'command' && typeof prompt !== 'string') return `a ${type} hook has no prompt`;
  if (model !== undefined && typeof model !== 'string') return 'a hook has a model that is not text';
  if (timeout !== undefined && (typeof timeout !== 'number' || !Number.isFinite(timeout) || timeout <= 0)) return 'a hook has a timeout that is not a positive number';
  if (async !== undefined && typeof async !== 'boolean') return 'a hook has an async setting that is not true or false';
  if (statusMessage !== undefined && typeof statusMessage !== 'string') return 'a hook has a status message that is not text';
  const texts = [command, prompt, statusMessage].filter((t): t is string => typeof t === 'string');
  if (texts.some(usesPluginData)) return 'a hook uses CLAUDE_PLUGIN_DATA, which exists only for an installed plugin';
  if (texts.some(looksLikeKey)) return 'a hook holds something that looks like a key or token';
  if (typeof prompt === 'string' && usesPluginRoot(prompt)) return 'a prompt hook points into its plugin';
  if (typeof command === 'string' && (describeCommand(command).downloads || DOWNLOADER.test(command))) return 'a hook downloads something when it runs (curl, wget…)';
  return null;
}

/** What one hook does, in plain words, for the plan. */
function hookPower(event: string, matcher: string | undefined, hook: Readonly<Record<string, unknown>>): string {
  const when = HOOK_EVENTS.get(event) ?? event;
  const scope = !TOOL_EVENTS.has(event) ? '' : matcher === undefined || MATCH_ALL.has(matcher.trim()) ? ' (every tool call)' : ` (tools matching ${matcher})`;
  const lines: string[] = [];
  if (typeof hook['command'] === 'string') {
    lines.push(`${when}${scope}: runs \`${hook['command']}\``);
    const shape = describeCommand(hook['command']);
    if (shape.inlineCode) lines.push('it carries inline code (node -e, python -c…), which is harder to review');
    if (shape.chained) lines.push('it chains several commands (|, &&, ;)');
    if (DECIDING_EVENTS.has(event)) lines.push('it can allow or block tool calls without asking you');
  } else {
    const prompt = String(hook['prompt']);
    const shown = prompt.length > MAX_SHOWN_PROMPT ? `${prompt.slice(0, MAX_SHOWN_PROMPT)}… (${prompt.length - MAX_SHOWN_PROMPT} more characters)` : prompt;
    const model = typeof hook['model'] === 'string' ? `, ${hook['model']}` : '';
    const does = hook['type'] === 'agent' ? `runs an agent that can use tools (agent hook${model})` : `asks a model (prompt hook${model})`;
    lines.push(`${when}${scope}: ${does}, which costs tokens each time: "${shown}"`);
  }
  if (hook['async'] === true) lines.push('it runs in the background');
  if (CONTEXT_EVENTS.has(event)) lines.push('what it prints is added to what Claude reads');
  return lines.join('; ');
}

interface Collected {
  groups: HookGroup[];
  changed: Array<{ before: string; after: string }>;
  powers: string[];
}

/** Checks one source's events and rewrites their commands; files they name are queued. */
async function collect(ctx: Context, events: Readonly<Record<string, unknown>>, source: string, folder: Folder, out: Collected): Promise<void> {
  for (const [event, groups] of Object.entries(events)) {
    if (!HOOK_EVENTS.has(event)) throw new Refused(`${source} has hooks on ${event}, an event bagcheck does not know`);
    if (!Array.isArray(groups)) throw new Refused(`${source}: the hooks of ${event} are not a list`);
    for (const group of groups) {
      if (!isRecord(group) || Object.keys(group).some((k) => !GROUP_KEYS.has(k))) throw new Refused(`${source}: a group of ${event} hooks has an unexpected shape`);
      const { matcher, hooks } = group;
      if (matcher !== undefined && typeof matcher !== 'string') throw new Refused(`${source}: a matcher of ${event} is not text`);
      if (!Array.isArray(hooks) || hooks.length === 0 || !hooks.every(isRecord)) throw new Refused(`${source}: a group of ${event} hooks has no list of hooks`);
      const copied: Array<Record<string, unknown>> = [];
      for (const hook of hooks) {
        const problem = hookProblem(hook);
        if (problem !== null) throw new Refused(problem);
        const command = typeof hook['command'] === 'string' ? hook['command'] : null;
        let after = command;
        if (command !== null) {
          const rewritten = rewriteCommand(ctx, command, folder);
          for (const ref of rewritten.refs) await addRef(ctx, ref);
          after = rewritten.after;
          if (usesPluginRoot(after)) throw new Refused(`a hook uses CLAUDE_PLUGIN_ROOT in a way bagcheck cannot point at a copy: ${command.length > MAX_SHOWN_COMMAND ? `${command.slice(0, MAX_SHOWN_COMMAND)}…` : command}`);
          if (after !== command) out.changed.push({ before: command, after });
        }
        // Rebuilt from the checked keys only, in a fixed order.
        const entry: Record<string, unknown> = {};
        for (const key of HOOK_KEYS.get(String(hook['type'])) ?? []) {
          const value = key === 'command' ? after : hook[key];
          if (value !== undefined && value !== null) entry[key] = value;
        }
        copied.push(entry);
        out.powers.push(hookPower(event, matcher, entry));
      }
      out.groups.push({ event, config: { ...(matcher === undefined ? {} : { matcher }), hooks: copied } });
    }
  }
}

/** All of a plugin's hooks, ready to add to a settings file, with the files they run copied next to `base`. */
export async function draftHooks(reader: Reader, plugin: PluginInspection, base: string, scope: TakeScope): Promise<HooksDraft> {
  if (!SAFE_NAME.test(plugin.name)) throw new Refused(`the plugin name ${plugin.name} cannot be a folder name in a command`);
  const sources = await rawHookSources(reader, plugin.root);
  if (sources.length === 0) throw new Refused(`plugin ${plugin.name} has no hooks`);
  const target = path.join(base, HOOKS_DIR, plugin.name);
  const ctx: Context = { reader, plugin, target, queue: [], warnings: new Set(), files: new Map(), out: new Map() };
  const collected: Collected = { groups: [], changed: [], powers: [] };
  const folder = folderOf(scope, target, plugin.name);
  for (const { events, source } of sources) await collect(ctx, events, source, folder, collected);
  if (collected.groups.length === 0) throw new Refused(`plugin ${plugin.name} has no hooks`);
  await copyFiles(ctx);
  return { ...collected, files: ctx.files, out: ctx.out, warnings: ctx.warnings };
}

/** The settings with the groups added after the ones already there; nothing already there is changed. */
export function withHooks(config: ConfigFile, groups: readonly HookGroup[]): ConfigFile | { error: string } {
  const hooks = isRecord(config.data['hooks']) ? config.data['hooks'] : {};
  const next: Record<string, unknown> = { ...hooks };
  for (const { event, config: group } of groups) {
    const existing = next[event] ?? [];
    if (!Array.isArray(existing)) return { error: `${config.file} has hooks on ${event} that are not a list` };
    if (existing.some((g) => JSON.stringify(g) === JSON.stringify(group))) return { error: `${config.file} already has one of these ${event} hooks` };
    next[event] = [...existing, group];
  }
  return { ...config, data: { ...config.data, hooks: next } };
}
