import path from 'node:path';
import { createReader, errorCode, readRaw, type Reader } from '../inspect/fs-safe.ts';
import { inspectPath, rawMcpServers, readJson } from '../inspect/inspect.ts';
import type { ListedPiece, PluginInspection } from '../inspect/types.ts';
import { readLedger } from './apply.ts';
import {
  asText,
  changedLines,
  importCandidates,
  isJs,
  isScript,
  jsImports,
  PLUGIN_FILES,
  pluginRootRefs,
  readsOwnFolder,
  rewriteRootRefs,
  SKILL_DIR_VAR,
  usesPluginData,
  usesPluginRoot,
} from './deps.ts';
import { configEdit, configProblem, readConfig, type ConfigFile } from './config.ts';
import { draftHooks, HOOKS_DIR, withHooks } from './hooks.ts';
import { serverEntry, userCommand, withServer } from './mcp.ts';
import { powersOf } from './powers.ts';
import { filesUnder, FORBIDDEN_REF, LICENSE_FILES, licenseOf, lookup, MAX_PIECE_BYTES, MAX_PIECE_FILES, Refused, refuseSecrets, sha256, type License } from './source.ts';
import { planInstructions } from './instructions.ts';
import { INSTRUCTIONS_FILE, isInside, LEDGER_FILE, SETTINGS_FILE, writeProblem } from './target.ts';
import { TAKE_KINDS, type BuiltPlan, type ConfigEdit, type FileKind, type PieceSpec, type PlannedFile, type PlannedPiece, type Refusal, type Rewrite, type TakePlan, type TakeScope } from './types.ts';

export { MAX_PIECE_BYTES, MAX_PIECE_FILES } from './source.ts';
export { LEDGER_FILE, SETTINGS_FILE } from './target.ts';
const KIND_DIR: Record<FileKind, string> = { skill: 'skills', command: 'commands', agent: 'agents', rule: 'rules' };
// Plain names only: a spec ends up in a shell command, so no quotes, `$`, `;`, backticks or spaces.
// The name may not start with `-`, so it is never read as an option of a printed command.
const SPEC = /^(?:([\w.@+-]+)\/)?(skill|command|agent|rule|mcp):([\w.@+][\w.@+:/-]*)$/;
const HOOKS_SPEC = /^(?:([\w.@+-]+)\/)?hooks$/;
const DEFAULT_MODE = 0o644;
const NO_PLUGIN_FILES =
  'it needs files from its plugin (${CLAUDE_PLUGIN_ROOT}), and outside a plugin a command, subagent or rule has no way to point at them. Install the plugin instead.';

export function parseSpec(text: string): PieceSpec | { error: string } {
  const hooks = HOOKS_SPEC.exec(text);
  if (hooks !== null) return { plugin: hooks[1] ?? null, kind: 'hooks', name: 'hooks', text };
  const match = SPEC.exec(text);
  const kind = TAKE_KINDS.find((k) => k === match?.[2]);
  const name = match?.[3];
  if (kind === undefined || name === undefined || name.split('/').some((part) => part === '' || part === '.' || part === '..')) {
    return { error: `Not a piece: ${text}. Write kind:name (skill, command, agent, rule or mcp) or hooks, with plugin/ in front if needed.` };
  }
  return { plugin: match?.[1] ?? null, kind, name, text };
}

export interface PlanOptions {
  candidate: string;
  specs: readonly PieceSpec[];
  scope: TakeScope;
  /** The home folder for the user scope, the project folder for the project scope. */
  dir: string;
  /** The user's own files (a bundle made by `pack`): no license to check. */
  own?: boolean;
}

function piecesOf(plugin: PluginInspection, kind: FileKind): ListedPiece[] {
  return { skill: plugin.skills, command: plugin.commands, agent: plugin.agents, rule: plugin.rules }[kind];
}

const fileName = (piece: ListedPiece): string => path.basename(piece.kind === 'skill' ? path.dirname(piece.path) : piece.path, '.md');

/** The plugin and piece a spec names (by listed name first, then by file name), or why it cannot be taken. */
function find(plugins: readonly PluginInspection[], spec: PieceSpec & { kind: FileKind }): { plugin: PluginInspection; piece: ListedPiece } {
  const inPlugins = plugins.filter((p) => spec.plugin === null || p.name === spec.plugin);
  const matching = (test: (p: ListedPiece) => boolean) =>
    inPlugins.flatMap((plugin) => piecesOf(plugin, spec.kind).filter(test).map((piece) => ({ plugin, piece })));
  const byName = matching((p) => p.name === spec.name);
  const matches = byName.length > 0 ? byName : matching((p) => fileName(p) === spec.name);
  const first = matches[0];
  if (first === undefined) throw new Refused(`no ${spec.kind} named ${spec.name}${spec.plugin === null ? '' : ` in plugin ${spec.plugin}`}`);
  if (matches.length > 1) {
    const where = matches.map((m) => `${m.plugin.name}: ${m.piece.path}`).join('; ');
    throw new Refused(`several pieces match (${where}); write plugin/${spec.kind}:<name> with the name it lists`);
  }
  return first;
}

interface Draft {
  /** Source path in the candidate → absolute target path. */
  files: Map<string, string>;
  out: Map<string, { bytes: Buffer; mode: number; script: boolean }>;
  rewrites: Rewrite[];
  powers: string[];
  warnings: Set<string>;
}

interface SkillContext {
  reader: Reader;
  plugin: PluginInspection;
  skillDir: string;
  target: string;
  base: string;
  draft: Draft;
  queue: string[];
}

const zoneOf = (ctx: SkillContext, from: string): 'skill' | 'plugin' => (isInside(ctx.skillDir, from) ? 'skill' : 'plugin');

function enqueue(ctx: SkillContext, from: string): void {
  if (ctx.draft.files.has(from)) return;
  if (ctx.draft.files.size >= MAX_PIECE_FILES) throw new Refused(`it needs more than ${MAX_PIECE_FILES} files`);
  const to =
    zoneOf(ctx, from) === 'skill'
      ? path.join(ctx.target, path.relative(ctx.skillDir, from))
      : path.join(ctx.target, PLUGIN_FILES, path.relative(ctx.plugin.root, from));
  if ([...ctx.draft.files.values()].includes(to)) throw new Refused(`two of its files would be written to ${to}`);
  ctx.draft.files.set(from, to);
  ctx.queue.push(from);
}

/** The new text for a `${CLAUDE_PLUGIN_ROOT}/<ref>`, copying what it names, or null to leave it (often an example). */
async function resolveRef(ctx: SkillContext, from: string, ref: string): Promise<string | null> {
  const rel = path.normalize(path.join(ctx.plugin.root, ref));
  if (!isInside(ctx.plugin.root, rel)) throw new Refused(`${from} points at ${ref}, outside its plugin`);
  if (FORBIDDEN_REF.test(ref)) throw new Refused(`${from} points at ${ref}, which bagcheck does not copy`);
  const kind = await lookup(ctx.reader, rel, ctx.plugin.root);
  if (kind === null) {
    ctx.draft.warnings.add(`${from} mentions \${CLAUDE_PLUGIN_ROOT}/${ref}, which is not in the plugin; left as it is (it may be an example).`);
    return null;
  }
  if (kind === 'dir') for (const file of await filesUnder(ctx.reader, rel)) enqueue(ctx, file);
  else enqueue(ctx, rel);
  const inSkill = zoneOf(ctx, rel) === 'skill' ? path.relative(ctx.skillDir, rel) : path.join(PLUGIN_FILES, path.relative(ctx.plugin.root, rel));
  const slash = ref.endsWith('/') && inSkill !== '' ? '/' : '';
  return `${SKILL_DIR_VAR}/${inSkill.split(path.sep).join('/')}${slash}`;
}

/** Rewrites plugin paths in a text file of the skill; returns the bytes to write. */
async function rewriteText(ctx: SkillContext, from: string, text: string): Promise<Buffer> {
  const replacements = new Map<string, string | null>();
  for (const ref of pluginRootRefs(text)) replacements.set(ref, await resolveRef(ctx, from, ref));
  const rewritten = rewriteRootRefs(text, (ref) => replacements.get(ref) ?? null);
  if (usesPluginRoot(rewritten)) ctx.draft.warnings.add(`${from} still mentions \${CLAUDE_PLUGIN_ROOT} where bagcheck could not tell what it points at; check it.`);
  const file = path.relative(ctx.base, ctx.draft.files.get(from) ?? from);
  ctx.draft.rewrites.push(...changedLines(text, rewritten).map((c) => ({ file, ...c })));
  return Buffer.from(rewritten, 'utf8');
}

/** Copies the files a JavaScript file imports, as long as they keep the same place relative to it. */
async function followImports(ctx: SkillContext, from: string, text: string): Promise<void> {
  if (readsOwnFolder(text)) ctx.draft.warnings.add(`${from} reads files next to it (__dirname or import.meta); check that they are copied.`);
  for (const target of jsImports(from, text)) {
    let found: string | null = null;
    for (const candidate of importCandidates(target)) {
      if ((await lookup(ctx.reader, candidate, ctx.plugin.root)) === 'file') {
        found = path.normalize(candidate);
        break;
      }
    }
    if (found === null) {
      ctx.draft.warnings.add(`${from} imports ${path.relative(path.dirname(from), target)}, which bagcheck could not find in the plugin; check it.`);
      continue;
    }
    if (zoneOf(ctx, found) !== zoneOf(ctx, from)) {
      throw new Refused(`${from} imports ${found}; one is inside the skill folder and the other is not, so the import would break once copied`);
    }
    enqueue(ctx, found);
  }
}

async function draftSkill(reader: Reader, plugin: PluginInspection, piece: ListedPiece, target: string, base: string): Promise<Draft> {
  const skillDir = path.dirname(piece.path);
  if (path.normalize(skillDir) === path.normalize(plugin.root)) throw new Refused('the skill is the whole plugin folder; install the plugin instead');
  const draft: Draft = { files: new Map(), out: new Map(), rewrites: [], powers: [], warnings: new Set() };
  const ctx: SkillContext = { reader, plugin, skillDir, target, base, draft, queue: [] };
  for (const file of await filesUnder(reader, skillDir)) enqueue(ctx, file);
  let total = 0;
  for (let from = ctx.queue.shift(); from !== undefined; from = ctx.queue.shift()) {
    await refuseSecrets(reader, plugin, from);
    const raw = await readRaw(reader, from, MAX_PIECE_BYTES);
    if (raw === null) throw new Refused(`${from} could not be read`);
    const text = asText(raw.bytes);
    const script = isScript(from, text) || (raw.mode & 0o111) !== 0;
    let bytes = raw.bytes;
    if (text === null && script) draft.warnings.add(`${from} is an executable file that is not text; bagcheck cannot show what it does.`);
    if (text !== null) {
      if (script && (usesPluginData(text) || usesPluginRoot(text))) {
        throw new Refused(`the script ${from} mentions CLAUDE_PLUGIN_ROOT or CLAUDE_PLUGIN_DATA, which are not set outside a plugin`);
      }
      if (usesPluginData(text)) draft.warnings.add(`${from} mentions \${CLAUDE_PLUGIN_DATA}, which exists only for an installed plugin; check what it is used for.`);
      if (from.endsWith('.md')) draft.powers.push(...powersOf(text).map((p) => (from === piece.path ? p : `${path.relative(skillDir, from)}: ${p}`)));
      if (usesPluginRoot(text)) bytes = await rewriteText(ctx, from, text);
      if (isJs(from)) await followImports(ctx, from, text);
      else if (script) draft.warnings.add(`bagcheck follows only JavaScript imports; check that ${from} needs no other files of its plugin.`);
    }
    total += bytes.length;
    if (total > MAX_PIECE_BYTES) throw new Refused(`it is larger than ${MAX_PIECE_BYTES} bytes`);
    draft.out.set(draft.files.get(from) ?? from, { bytes, mode: raw.mode, script });
  }
  return draft;
}

/** Commands, subagents and rules are one file each, copied as they are. */
async function draftFile(reader: Reader, plugin: PluginInspection, piece: ListedPiece, target: string): Promise<Draft> {
  const raw = await readRaw(reader, piece.path, MAX_PIECE_BYTES);
  if (raw === null) throw new Refused(`${piece.path} could not be read`);
  const text = asText(raw.bytes) ?? '';
  for (const ref of pluginRootRefs(text)) {
    if ((await lookup(reader, path.normalize(path.join(plugin.root, ref)), plugin.root)) !== null) throw new Refused(NO_PLUGIN_FILES);
  }
  const warnings = new Set<string>();
  if (usesPluginRoot(text) || usesPluginData(text)) {
    warnings.add(`${piece.path} mentions \${CLAUDE_PLUGIN_ROOT} or \${CLAUDE_PLUGIN_DATA}, which are not set outside a plugin; check it.`);
  }
  return {
    files: new Map([[piece.path, target]]),
    out: new Map([[target, { bytes: raw.bytes, mode: DEFAULT_MODE, script: false }]]),
    rewrites: [],
    powers: powersOf(text),
    warnings,
  };
}

/** Where a piece goes; commands, subagents and rules keep their subfolder, which is part of their name. */
function targetOf(base: string, plugin: PluginInspection, piece: ListedPiece, kind: FileKind): string {
  const dir = path.join(base, KIND_DIR[kind]);
  if (kind === 'skill') return path.join(dir, path.basename(path.dirname(piece.path)));
  const own = path.join(plugin.root, KIND_DIR[kind]);
  return path.join(dir, isInside(own, piece.path) ? path.relative(own, piece.path) : path.basename(piece.path));
}

async function addLicense(reader: Reader, kind: FileKind, target: string, draft: Draft, license: License): Promise<void> {
  if (license.file === null) {
    draft.warnings.add(`No license file was found${license.name === null ? '' : ` (it declares ${license.name})`}; check whether you may copy this piece.`);
    return;
  }
  if (kind !== 'skill') {
    draft.warnings.add(`${kind === 'agent' ? 'An agent' : `A ${kind}`} is one file, so it is copied without the license text in ${license.file}; keep it if the license asks for it.`);
    return;
  }
  if ([...draft.out.keys()].some((to) => LICENSE_FILES.includes(path.basename(to)))) return;
  const raw = await readRaw(reader, license.file);
  if (raw === null) {
    draft.warnings.add(`The license file ${license.file} could not be copied.`);
    return;
  }
  const to = path.join(target, path.basename(license.file));
  draft.files.set(license.file, to);
  draft.out.set(to, { bytes: raw.bytes, mode: DEFAULT_MODE, script: false });
}

async function packageWarning(reader: Reader, plugin: PluginInspection, draft: Draft): Promise<void> {
  if (![...draft.files.keys()].some(isJs)) return;
  const pkg = await readJson(reader, path.join(plugin.root, 'package.json'));
  const deps = typeof pkg === 'object' && pkg !== null && 'dependencies' in pkg ? pkg.dependencies : null;
  if (typeof deps === 'object' && deps !== null && Object.keys(deps).length > 0) {
    draft.warnings.add(`${plugin.name} lists npm dependencies; copied scripts that use them fail until they are installed.`);
  }
}

/** A config file as read, and as it becomes with the entries planned so far. */
interface ConfigState {
  original: ConfigFile;
  current: ConfigFile;
  adds: string[];
}

interface PieceInput {
  reader: Reader;
  plugins: readonly PluginInspection[];
  base: string;
  scope: TakeScope;
  /** The project folder, or the home folder for the user scope. */
  dir: string;
  /** The user's own files: no license to check. */
  own: boolean;
  warnings: Set<string>;
  /** Config files that gain entries, by path, read once. */
  configs: Map<string, ConfigState>;
}

/** The state of a config file, read the first time a piece adds to it. */
async function configFor(input: PieceInput, file: string, section: string): Promise<ConfigState> {
  const known = input.configs.get(file);
  if (known !== undefined) return known;
  const problem = await configProblem(file);
  if (problem !== null) throw new Refused(problem);
  let original: ConfigFile;
  try {
    original = await readConfig(file, section);
  } catch (err) {
    // A file system error is reported by buildPlan as a file that could not be read.
    if (errorCode(err) !== null) throw err;
    throw new Refused(err instanceof Error ? err.message : String(err));
  }
  const state: ConfigState = { original, current: original, adds: [] };
  input.configs.set(file, state);
  return state;
}

/** All of a plugin's hooks: groups added to a settings file, the files they run copied under `hooks/<plugin>`. */
async function planHooks(input: PieceInput, spec: PieceSpec): Promise<{ planned: PlannedPiece; contents: Map<string, Buffer> }> {
  const { reader, base, scope } = input;
  const withHooksDeclared = input.plugins.filter((p) => (spec.plugin === null || p.name === spec.plugin) && p.hooks.length > 0);
  const plugin = withHooksDeclared[0];
  const withModules = input.plugins.find((p) => (spec.plugin === null || p.name === spec.plugin) && (p.modules ?? []).length > 0);
  // App code modules run inside the desktop app with its own API: copying them is not something bagcheck can check.
  if (withModules !== undefined && (plugin === undefined || plugin === withModules)) throw new Refused(`plugin ${withModules.name} has app code (hooks modules), which bagcheck does not take; install the plugin instead`);
  if (plugin === undefined) throw new Refused(spec.plugin === null ? 'no plugin here has hooks' : `plugin ${spec.plugin} has no hooks`);
  if (withHooksDeclared.length > 1) throw new Refused(`several plugins have hooks (${withHooksDeclared.map((p) => p.name).join(', ')}); write plugin/hooks`);
  const settings = path.join(base, SETTINGS_FILE[scope]);
  const settingsProblem = await writeProblem(base, settings, scope === 'user');
  if (settingsProblem !== null && !settingsProblem.exists) throw new Refused(settingsProblem.message);
  const draft = await draftHooks(reader, plugin, base, scope);
  const contents = new Map<string, Buffer>();
  const files: PlannedFile[] = [];
  for (const [from, to] of draft.files) {
    const problem = await writeProblem(base, to, scope === 'user');
    if (problem !== null) throw new Refused(problem.message);
    const out = draft.out.get(to);
    if (out === undefined) throw new Error(`No content planned for ${to}`);
    contents.set(to, out.bytes);
    files.push({ from, to, bytes: out.bytes.length, sha256: sha256(out.bytes), mode: out.mode, script: out.script });
  }
  const license = await licenseOf(reader, plugin.root);
  const state = await configFor(input, settings, 'hooks');
  const next = withHooks(state.current, draft.groups);
  if ('error' in next) throw new Refused(next.error);
  // Nothing below can fail: a piece refused above leaves the settings and the warnings as they were.
  state.current = next;
  state.adds.push(`hooks of ${plugin.name}`);
  draft.warnings.forEach((w) => input.warnings.add(w));
  if (state.current.data['disableAllHooks'] === true) input.warnings.add(`${settings} sets disableAllHooks, so these hooks will not run until it is removed.`);
  if (license.file === null) input.warnings.add(`No license file was found for ${plugin.name}${license.name === null ? '' : ` (it declares ${license.name})`}; check whether you may copy its hooks.`);
  const planned: PlannedPiece = {
    spec: spec.text,
    kind: 'hooks',
    name: plugin.name,
    plugin: plugin.name,
    version: plugin.version,
    license: license.name,
    target: path.join(base, HOOKS_DIR, plugin.name),
    files,
    rewrites: [],
    powers: draft.powers,
    hooks: { file: settings, groups: draft.groups, changed: draft.changed },
  };
  return { planned, contents };
}

/** An MCP server: an entry added to the project's `.mcp.json`, or a command the user runs for every project. */
async function planServer(input: PieceInput, spec: PieceSpec): Promise<PlannedPiece> {
  const found: Array<{ plugin: PluginInspection; raw: unknown }> = [];
  for (const plugin of input.plugins.filter((p) => spec.plugin === null || p.name === spec.plugin)) {
    for (const server of await rawMcpServers(input.reader, plugin.root)) if (server.name === spec.name) found.push({ plugin, raw: server.raw });
  }
  const first = found[0];
  if (first === undefined) throw new Refused(`no MCP server named ${spec.name}${spec.plugin === null ? '' : ` in plugin ${spec.plugin}`}`);
  if (found.length > 1) {
    const where = [...new Set(found.map((f) => f.plugin.name))].join(', ');
    throw new Refused(`more than one server is named ${spec.name} (in ${where}); write plugin/mcp:${spec.name}, or install the plugin if one plugin declares it twice`);
  }
  const entry = serverEntry(first.raw);
  if ('error' in entry) throw new Refused(entry.error);
  const { plugin } = first;
  const common = { spec: spec.text, kind: 'mcp' as const, name: spec.name, plugin: plugin.name, version: plugin.version, license: (await licenseOf(input.reader, plugin.root)).name, files: [], rewrites: [], powers: entry.powers };
  if (input.scope === 'user') {
    return { ...common, target: 'your user MCP servers (~/.claude.json), by a command you run', server: { name: spec.name, config: entry.config, file: null, command: userCommand(spec.name, entry.config) } };
  }
  const file = path.join(input.dir, '.mcp.json');
  const state = await configFor(input, file, 'mcpServers');
  const next = withServer(state.current, spec.name, entry.config);
  if ('error' in next) throw new Refused(next.error);
  state.current = next;
  state.adds.push(`server ${spec.name}`);
  return { ...common, target: file, server: { name: spec.name, config: entry.config, file, command: null } };
}

async function planPiece(input: PieceInput, spec: PieceSpec & { kind: FileKind }): Promise<{ planned: PlannedPiece; contents: Map<string, Buffer> }> {
  const { reader, base } = input;
  const { plugin, piece } = find(input.plugins, spec);
  const target = targetOf(base, plugin, piece, spec.kind);
  const problem = await writeProblem(base, target, input.scope === 'user');
  if (problem !== null) throw new Refused(problem.message);
  const draft = spec.kind === 'skill' ? await draftSkill(reader, plugin, piece, target, base) : await draftFile(reader, plugin, piece, target);
  const license = await licenseOf(reader, plugin.root);
  if (input.own !== true) await addLicense(reader, spec.kind, target, draft, license);
  await packageWarning(reader, plugin, draft);
  const contents = new Map<string, Buffer>();
  const files: PlannedFile[] = [...draft.files].map(([from, to]) => {
    const out = draft.out.get(to);
    const bytes = out?.bytes ?? Buffer.alloc(0);
    contents.set(to, bytes);
    return { from, to, bytes: bytes.length, sha256: sha256(bytes), mode: out?.mode ?? DEFAULT_MODE, script: out?.script ?? false };
  });
  draft.warnings.forEach((w) => input.warnings.add(w));
  return {
    planned: { spec: spec.text, kind: spec.kind, name: piece.name, plugin: plugin.name, version: plugin.version, license: input.own ? null : license.name, ...(input.own ? { own: true } : {}), target, files, rewrites: draft.rewrites, powers: draft.powers },
    contents,
  };
}

const folded = (file: string): string => file.normalize('NFC').toLowerCase();

/** One folder pieces are taken from, and the pieces. */
export interface KitSource {
  candidate: string;
  specs: readonly PieceSpec[];
  /** The user's own files: no license to check. */
  own?: boolean;
}

export interface KitOptions {
  sources: readonly KitSource[];
  /** A CLAUDE.md to create for the project (project scope only); refused if it has one. */
  instructions?: string;
  /** Planned by `start`: its pieces are recorded as one kit. */
  kit?: boolean;
  scope: TakeScope;
  /** The home folder for the user scope, the project folder for the project scope. */
  dir: string;
}

interface Snapshot {
  configs: Map<string, { current: ConfigState['current']; adds: number }>;
  warnings: Set<string>;
}

function snapshot(configs: ReadonlyMap<string, ConfigState>, warnings: ReadonlySet<string>): Snapshot {
  return { configs: new Map([...configs].map(([file, state]) => [file, { current: state.current, adds: state.adds.length }])), warnings: new Set(warnings) };
}

/** Puts the shared config states and warnings back as they were before a piece that was then refused. */
function restore(before: Snapshot, configs: Map<string, ConfigState>, warnings: Set<string>): void {
  for (const [file, state] of configs) {
    const old = before.configs.get(file);
    if (old === undefined) {
      configs.delete(file);
      continue;
    }
    state.current = old.current;
    state.adds.length = old.adds;
  }
  for (const w of warnings) if (!before.warnings.has(w)) warnings.delete(w);
}

/** Most folders a kit takes from at once; each is inspected whole. */
const MAX_KIT_SOURCES = 20;

/** What taking the pieces would write, without writing anything. */
export async function buildPlan(opts: PlanOptions): Promise<BuiltPlan> {
  return buildKitPlan({ sources: [{ candidate: opts.candidate, specs: opts.specs, own: opts.own === true }], scope: opts.scope, dir: opts.dir });
}

/**
 * One plan for pieces from several folders into one target: a single fingerprint, one record update, each
 * config file edited once with every entry, and clashes checked across folders. `applyPlan` writes all of it or
 * none of it.
 */
export async function buildKitPlan(opts: KitOptions): Promise<BuiltPlan> {
  if (opts.sources.length === 0 && opts.instructions === undefined) throw new Error('Name at least one folder to take pieces from.');
  if (opts.instructions !== undefined && opts.scope !== 'project') throw new Error('A CLAUDE.md is only planned for a project.');
  if (opts.sources.length > MAX_KIT_SOURCES) throw new Error(`At most ${MAX_KIT_SOURCES} folders in one plan.`);
  const base = path.join(path.resolve(opts.dir), '.claude');
  const ledger = path.join(base, LEDGER_FILE);
  const warnings = new Set<string>();
  const configs = new Map<string, ConfigState>();
  const contents = new Map<string, Buffer>();
  const ledgerProblem = await writeProblem(base, ledger, opts.scope === 'user');
  if (ledgerProblem !== null && !ledgerProblem.exists) throw new Error(`the record of taken pieces cannot be written: ${ledgerProblem.message}`);
  try {
    await readLedger(ledger);
  } catch (err) {
    warnings.add(`The record ${ledger} cannot be read (${err instanceof Error ? err.message : 'error'}); --apply will stop until it is fixed.`);
  }
  const pieces: PlannedPiece[] = [];
  const refused: Refusal[] = [];
  const candidates: string[] = [];
  const kit = opts.sources.length > 1;
  for (const source of opts.sources) {
    const inspection = await inspectPath(source.candidate);
    if (candidates.includes(inspection.path)) throw new Error(`${inspection.path} is named twice; list its pieces under one folder.`);
    candidates.push(inspection.path);
    const reader = await createReader(inspection.path);
    const input: PieceInput = { reader, plugins: inspection.plugins, base, scope: opts.scope, dir: path.resolve(opts.dir), own: source.own === true, warnings, configs };
    // In a kit a spec is named with its folder, so a refusal says which one it was.
    const label = (text: string): string => (kit ? `${inspection.path}: ${text}` : text);
    for (const spec of source.specs.filter((s, i) => source.specs.findIndex((o) => o.text === s.text) === i)) {
      // A refused piece must leave nothing behind: config entries and warnings it added are put back.
      const before = snapshot(configs, warnings);
      try {
        if (spec.kind === 'mcp') {
          const server = await planServer(input, spec);
          const same = pieces.find((p) => p.server !== undefined && p.server.name === server.server?.name);
          if (same !== undefined) throw new Refused(`a server of that name is already in this plan (${same.spec})`);
          pieces.push({ ...server, spec: label(server.spec), ...(kit ? { source: inspection.path } : {}) });
          continue;
        }
        if (spec.kind === 'instructions') throw new Refused('a CLAUDE.md is planned by start, not named as a piece');
        const { planned: one, contents: bytes } = spec.kind === 'hooks' ? await planHooks(input, spec) : await planPiece(input, { ...spec, kind: spec.kind });
        const planned: PlannedPiece = { ...one, spec: label(one.spec), ...(kit ? { source: inspection.path } : {}) };
        const clash = pieces.find((p) => folded(p.target) === folded(planned.target));
        if (clash !== undefined) throw new Refused(`it would go to the same place as ${clash.spec}`);
        // On a case-insensitive disk (macOS, Windows) such names are one file: the second write would fail.
        const mine = planned.files.map((f) => folded(f.to));
        if (new Set(mine).size !== mine.length) throw new Refused('two of its files have names that differ only in case or accents');
        const near = pieces.find((p) => p.files.some((f) => mine.includes(folded(f.to))));
        if (near !== undefined) throw new Refused(`a file of it has the name of one of ${near.spec}, but for case or accents`);
        pieces.push(planned);
        bytes.forEach((value, key) => contents.set(key, value));
      } catch (err) {
        restore(before, configs, warnings);
        if (err instanceof Refused) refused.push({ spec: label(spec.text), reason: err.message });
        else if (errorCode(err) !== null) refused.push({ spec: label(spec.text), reason: `a file could not be read or checked (${errorCode(err)})` });
        else throw err;
      }
    }
    reader.warnings.forEach((w) => warnings.add(w));
  }
  if (opts.instructions !== undefined) {
    try {
      const { planned, bytes } = await planInstructions(path.resolve(opts.dir), opts.instructions);
      pieces.push(planned);
      contents.set(planned.target, bytes);
    } catch (err) {
      if (err instanceof Refused) refused.push({ spec: INSTRUCTIONS_FILE, reason: err.message });
      else throw err;
    }
  }
  const configEdits: ConfigEdit[] = [];
  for (const state of configs.values()) {
    if (state.adds.length === 0) continue;
    const { edit, bytes } = await configEdit(state.original, state.current, state.adds);
    configEdits.push(edit);
    contents.set(edit.file, bytes);
  }
  const plan: Omit<TakePlan, 'fingerprint'> = {
    candidate: candidates[0] ?? '',
    ...(kit ? { sources: candidates } : {}),
    ...(opts.kit === true ? { kit: true } : {}),
    scope: opts.scope,
    base,
    pieces,
    refused,
    ledger,
    configEdits,
    warnings: [...warnings],
  };
  // The whole plan is hashed: a new file, line, power, refusal or warning gives a new fingerprint.
  return { plan: { ...plan, fingerprint: sha256(JSON.stringify(plan)) }, contents };
}
