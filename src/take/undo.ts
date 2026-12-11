import { randomUUID } from 'node:crypto';
import { lstat, open, rename, rm, rmdir } from 'node:fs/promises';
import path from 'node:path';
import { errorCode } from '../inspect/fs-safe.ts';
import { isRecord } from '../inspect/manifest.ts';
import { entryHash, readLedger, writeLedger, type Ledger, type LedgerEntry } from './apply.ts';
import { configEdit, configProblem, readConfig, type ConfigFile } from './config.ts';
import { MAX_PIECE_BYTES, Refused, sha256 } from './source.ts';
import { INSTRUCTIONS_FILE, isInside, LEDGER_FILE, makeDirs, SETTINGS_FILE, writeProblem } from './target.ts';
import type { ConfigEdit, PieceSpec, Refusal, TakeScope } from './types.ts';
import { editConfig, READ_FLAGS, removeCreated, restore, rollbackError, type Created, type Replaced } from './write.ts';

/** Folders a piece lives in; they are never removed, even when empty, and a removed file must lie below one. */
export const TOP_FOLDERS = new Set(['skills', 'commands', 'agents', 'rules', 'hooks']);
/** More files than any take writes for one piece: a record listing more is not one bagcheck wrote. */
const MAX_RECORD_FILES = 1000;
/** More pieces than a kit proposal ever lists (40 pieces and a CLAUDE.md). */
const MAX_KIT_ENTRIES = 50;
const ISO_TIME = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;

/** One taken piece to undo: the files to remove and the config entries to take out. */
export interface UndoPiece {
  spec: string;
  kind: LedgerEntry['kind'];
  name: string;
  plugin: string;
  /** Files written by the take and still as written. */
  remove: Array<{ path: string; sha256: string }>;
  /** Files of the record that are already gone. */
  gone: string[];
  /** Config entries taken out, in words. */
  entries: string[];
}

export interface UndoPlan {
  scope: TakeScope;
  base: string;
  ledger: string;
  /** The record as read, so apply can tell it did not change. */
  ledgerHash: string;
  pieces: UndoPiece[];
  refused: Refusal[];
  configEdits: ConfigEdit[];
  warnings: string[];
  fingerprint: string;
}

export interface BuiltUndo {
  plan: UndoPlan;
  /** New bytes of each edited config file. */
  contents: ReadonlyMap<string, Buffer>;
  /** The record without the undone pieces. */
  remaining: Ledger;
}

const plural = (n: number, one: string): string => `${n} ${n === 1 ? one : `${one}s`}`;

interface ConfigState {
  original: ConfigFile;
  current: ConfigFile;
  changes: string[];
}

interface Input {
  base: string;
  dir: string;
  scope: TakeScope;
  configs: Map<string, ConfigState>;
  /** Files already planned for removal by an earlier piece. */
  claimed: Set<string>;
}

/** The sha256 of a file as it is now, never through a link; null when it is not there. */
export async function hashOf(file: string): Promise<string | null> {
  let handle;
  try {
    handle = await open(file, READ_FLAGS);
  } catch (err) {
    if (errorCode(err) === 'ENOENT') return null;
    if (errorCode(err) === 'ELOOP') throw new Refused(`${file} is now a link; bagcheck does not remove through links`);
    throw err;
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new Refused(`${file} is not a regular file`);
    if (info.size > MAX_PIECE_BYTES) throw new Refused(`${file} is larger than anything bagcheck takes`);
    return sha256(await handle.readFile());
  } finally {
    await handle.close();
  }
}

/**
 * Why a file the record names may not be removed, or null. The record is a file in the project, and a cloned one
 * could name anything: only a plain absolute path below one of the piece folders of the target `.claude`, with no
 * link on the way (the base itself may be a link only for the user's own `~/.claude`), is ever removed.
 */
export async function removalProblem(base: string, file: string, scope: TakeScope, kind?: LedgerEntry['kind']): Promise<string | null> {
  const rel = path.relative(base, file);
  const [top, ...rest] = rel.split(path.sep);
  // A kit's CLAUDE.md is the one file outside the piece folders, and only in a project.
  const instructions = kind === 'instructions' && scope === 'project' && rel === INSTRUCTIONS_FILE;
  if (path.resolve(file) !== file || !isInside(base, file) || (!instructions && (top === undefined || !TOP_FOLDERS.has(top) || rest.length === 0))) {
    return `the record names ${file}, which is not a piece file in ${base}; bagcheck removes nothing there`;
  }
  const problem = await writeProblem(base, file, scope === 'user');
  return problem === null || problem.exists ? null : problem.message;
}

/** Whether a record entry is the piece a spec names. */
function matches(entry: LedgerEntry, spec: PieceSpec): boolean {
  if (entry.kind !== spec.kind || (spec.plugin !== null && entry.plugin !== spec.plugin)) return false;
  if (spec.kind === 'hooks') return true;
  return entry.name === spec.name || path.basename(entry.target, '.md') === spec.name;
}

async function configFor(input: Input, file: string, section: string): Promise<ConfigState> {
  const known = input.configs.get(file);
  if (known !== undefined) return known;
  const problem = await configProblem(file);
  if (problem !== null) throw new Refused(problem);
  let original: ConfigFile;
  try {
    original = await readConfig(file, section);
  } catch (err) {
    if (errorCode(err) !== null) throw err;
    throw new Refused(err instanceof Error ? err.message : String(err));
  }
  if (original.bytes === null) throw new Refused(`${file} is gone`);
  const state: ConfigState = { original, current: original, changes: [] };
  input.configs.set(file, state);
  return state;
}

/** The project's `.mcp.json` without the recorded server; a server changed since is left, and the piece refused. */
function withoutServer(config: ConfigFile, server: NonNullable<LedgerEntry['server']>): { next: ConfigFile; label: string } {
  const servers = isRecord(config.data['mcpServers']) ? config.data['mcpServers'] : {};
  if (!Object.hasOwn(servers, server.name)) return { next: config, label: `server ${server.name} (already gone)` };
  if (entryHash(servers[server.name]) !== server.sha256) throw new Refused(`server ${server.name} in ${config.file} changed since it was taken; remove it yourself if you want it gone`);
  const rest = Object.fromEntries(Object.entries(servers).filter(([name]) => name !== server.name));
  return { next: { ...config, data: { ...config.data, mcpServers: rest } }, label: `server ${server.name}` };
}

/** The settings without the recorded hook groups; groups changed or removed since are left as they are. */
function withoutHooks(config: ConfigFile, hooks: NonNullable<LedgerEntry['hooks']>): { next: ConfigFile; label: string } {
  const all = isRecord(config.data['hooks']) ? config.data['hooks'] : {};
  const next: Record<string, unknown> = { ...all };
  let removed = 0;
  for (const group of hooks.groups) {
    const list = Object.hasOwn(next, group.event) ? next[group.event] : undefined;
    if (!Array.isArray(list)) continue;
    const at = list.findIndex((g) => entryHash(g) === group.sha256);
    if (at === -1) continue;
    const left = list.filter((_, i) => i !== at);
    if (left.length > 0) next[group.event] = left;
    else delete next[group.event];
    removed += 1;
  }
  const missing = hooks.groups.length - removed;
  if (missing > 0 && removed > 0) {
    throw new Refused(`${plural(missing, 'hook group')} of it in ${config.file} changed or were removed since it was taken; remove the rest yourself`);
  }
  const label = removed === 0 ? 'hooks (already gone)' : plural(removed, 'hook group');
  if (removed === 0) return { next: config, label };
  // A `hooks` left empty goes too; any other key of the file stays.
  const data = Object.keys(next).length > 0 ? { ...config.data, hooks: next } : Object.fromEntries(Object.entries(config.data).filter(([k]) => k !== 'hooks'));
  return { next: { ...config, data }, label };
}

/** The undo of one record entry, after checking everything it would touch is still what bagcheck wrote. */
async function planEntry(input: Input, spec: PieceSpec, entry: LedgerEntry): Promise<UndoPiece> {
  const piece: UndoPiece = { spec: spec.text, kind: entry.kind, name: entry.name, plugin: entry.plugin, remove: [], gone: [], entries: [] };
  if (entry.files.length > MAX_RECORD_FILES) throw new Refused(`the record lists ${entry.files.length} files for it, more than bagcheck ever writes for one piece`);
  for (const file of entry.files) {
    const problem = await removalProblem(input.base, file.path, input.scope, entry.kind);
    if (problem !== null) throw new Refused(problem);
    if (input.claimed.has(file.path) || piece.remove.some((f) => f.path === file.path)) throw new Refused(`the record names ${file.path} twice`);
    const now = await hashOf(file.path);
    if (now === null) piece.gone.push(file.path);
    else if (now !== file.sha256) throw new Refused(`${file.path} changed since it was taken; remove it yourself if you want it gone`);
    else piece.remove.push(file);
  }
  const edits: Array<{ file: string; apply: (c: ConfigFile) => { next: ConfigFile; label: string }; section: string }> = [];
  if (entry.server !== undefined) {
    const expected = path.join(input.dir, '.mcp.json');
    if (entry.server.file !== expected) throw new Refused(`the record names ${entry.server.file}, not ${expected}; bagcheck edits nothing there`);
    const server = entry.server;
    edits.push({ file: expected, section: 'mcpServers', apply: (c) => withoutServer(c, server) });
  }
  if (entry.hooks !== undefined) {
    const expected = path.join(input.base, SETTINGS_FILE[input.scope]);
    if (entry.hooks.file !== expected) throw new Refused(`the record names ${entry.hooks.file}, not ${expected}; bagcheck edits nothing there`);
    const hooks = entry.hooks;
    edits.push({ file: expected, section: 'hooks', apply: (c) => withoutHooks(c, hooks) });
  }
  // Every check runs before any state changes, so a refused piece leaves the other pieces' edits as they were.
  const results: Array<{ state: ConfigState; next: ConfigFile; label: string }> = [];
  for (const edit of edits) {
    const state = await configFor(input, edit.file, edit.section);
    const { next, label } = edit.apply(state.current);
    results.push({ state, next, label });
  }
  for (const f of piece.remove) input.claimed.add(f.path);
  for (const { state, next, label } of results) {
    if (next !== state.current) {
      state.current = next;
      state.changes.push(`remove ${label}`);
    }
    piece.entries.push(`${label} from ${state.original.file}`);
  }
  return piece;
}

export interface UndoOptions {
  specs: readonly PieceSpec[];
  scope: TakeScope;
  /** The home folder for the user scope, the project folder for the project scope. */
  dir: string;
  /** Undo the last kit `start` applied, instead of the pieces `specs` names. */
  lastKit?: boolean;
}

/** What undoing the pieces would remove, without removing anything. */
export async function buildUndo(opts: UndoOptions): Promise<BuiltUndo> {
  const dir = path.resolve(opts.dir);
  const base = path.join(dir, '.claude');
  const ledgerFile = path.join(base, LEDGER_FILE);
  const baseProblem = await writeProblem(base, ledgerFile, opts.scope === 'user');
  if (baseProblem !== null && !baseProblem.exists) throw new Error(baseProblem.message);
  const ledger = await readLedger(ledgerFile);
  const input: Input = { base, dir, scope: opts.scope, configs: new Map(), claimed: new Set() };
  const pieces: UndoPiece[] = [];
  const refused: Refusal[] = [];
  const undone = new Set<LedgerEntry>();
  if (opts.lastKit === true) {
    // The record may be forged: only a mark that is a real ISO time, and a kit of plausible size, are undone.
    const kit = ledger.pieces.map((e) => e.kit).filter((k): k is string => k !== undefined && ISO_TIME.test(k) && !Number.isNaN(Date.parse(k))).sort().at(-1);
    if (kit === undefined) throw new Error(`No kit applied by start is in ${ledgerFile}.`);
    const entries = ledger.pieces.filter((e) => e.kit === kit);
    if (entries.length > MAX_KIT_ENTRIES) throw new Error(`The record marks ${entries.length} pieces as the last kit, more than start ever writes; undo them by name with take --undo.`);
    for (const entry of entries) {
      const spec = { plugin: entry.plugin, kind: entry.kind, name: entry.name, text: `${entry.kind}:${entry.name}` };
      try {
        pieces.push(await planEntry(input, spec, entry));
        undone.add(entry);
      } catch (err) {
        if (err instanceof Refused) refused.push({ spec: spec.text, reason: err.message });
        else if (errorCode(err) !== null) refused.push({ spec: spec.text, reason: `a file could not be read or checked (${errorCode(err)})` });
        else throw err;
      }
    }
  }
  for (const spec of opts.specs.filter((s, i) => opts.specs.findIndex((o) => o.text === s.text) === i)) {
    try {
      const all = ledger.pieces.filter((e) => matches(e, spec));
      const found = all.filter((e) => !undone.has(e));
      const entry = found[0];
      if (entry === undefined) throw new Refused(all.length > 0 ? 'another --piece already names it' : `nothing taken by that name is in ${ledgerFile}`);
      if (found.length > 1) throw new Refused(`several taken pieces match (${found.map((e) => `${e.plugin}/${e.kind}:${e.name}`).join(', ')}); write plugin/kind:name`);
      pieces.push(await planEntry(input, spec, entry));
      undone.add(entry);
    } catch (err) {
      if (err instanceof Refused) refused.push({ spec: spec.text, reason: err.message });
      else if (errorCode(err) !== null) refused.push({ spec: spec.text, reason: `a file could not be read or checked (${errorCode(err)})` });
      else throw err;
    }
  }
  const contents = new Map<string, Buffer>();
  const configEdits: ConfigEdit[] = [];
  for (const state of input.configs.values()) {
    if (state.changes.length === 0) continue;
    const { edit, bytes } = await configEdit(state.original, state.current, state.changes);
    configEdits.push(edit);
    contents.set(edit.file, bytes);
  }
  const warnings = configEdits.length > 0 ? ['The .bak copies made when the pieces were taken are left where they are, and so are the new ones above.'] : [];
  const plan: Omit<UndoPlan, 'fingerprint'> = { scope: opts.scope, base, ledger: ledgerFile, ledgerHash: entryHash(ledger), pieces, refused, configEdits, warnings };
  return { plan: { ...plan, fingerprint: sha256(JSON.stringify(plan)) }, contents, remaining: { version: 1, pieces: ledger.pieces.filter((e) => !undone.has(e)) } };
}

/** Removes the folders a removed file leaves empty, up to (not including) the top folders and the base. */
export async function pruneEmpty(base: string, files: readonly string[]): Promise<void> {
  const dirs = [...new Set(files.map((f) => path.dirname(f)))].sort((a, b) => b.length - a.length);
  for (let dir of dirs) {
    while (dir !== base && isInside(base, dir) && !(path.dirname(dir) === base && TOP_FOLDERS.has(path.basename(dir)))) {
      try {
        // Only a real, empty folder: never through a link put in its place since.
        if (!(await lstat(dir)).isDirectory()) break;
        await rmdir(dir);
      } catch {
        break;
      }
      dir = path.dirname(dir);
    }
  }
}

export interface Undone {
  removed: string[];
  edited: string[];
  /** What could not be cleaned up after the undo was done (the folder the files were moved to). */
  leftover: string[];
}

/** Moves a file back unless something new now sits at its place; returns whether it did. */
export async function moveBack(from: string, to: string): Promise<boolean> {
  try {
    await lstat(from);
    return false;
  } catch (err) {
    if (errorCode(err) !== 'ENOENT') return false;
  }
  await rename(to, from);
  return true;
}

/**
 * Undoes the plan. Files are first moved into a folder of their own under the record's folder, config entries are
 * taken out (after a copy of each file is kept), and the record is rewritten; only then are the moved files deleted.
 * If anything fails before that, the files go back and the config files are put back.
 */
export async function applyUndo(built: BuiltUndo): Promise<Undone> {
  const { plan, contents, remaining } = built;
  const allowBaseLink = plan.scope === 'user';
  const baseProblem = await writeProblem(plan.base, plan.ledger, allowBaseLink);
  if (baseProblem !== null && !baseProblem.exists) throw new Error(baseProblem.message);
  if (entryHash(await readLedger(plan.ledger)) !== plan.ledgerHash) throw new Error(`${plan.ledger} changed since the plan; run it again without --apply and check it`);
  const created: Created = { files: [], dirs: [] };
  const replaced: Replaced[] = [];
  const moved: Array<{ from: string; to: string }> = [];
  const aside = path.join(path.dirname(plan.ledger), `undo-${randomUUID()}`);
  try {
    await makeDirs(plan.base, aside, created.dirs);
    for (const [i, { file, kind }] of plan.pieces.flatMap((p) => p.remove.map((file) => ({ file, kind: p.kind }))).entries()) {
      const problem = await removalProblem(plan.base, file.path, plan.scope, kind);
      if (problem !== null) throw new Error(problem);
      if ((await hashOf(file.path)) !== file.sha256) throw new Error(`${file.path} changed since the plan; run it again without --apply and check it`);
      const to = path.join(aside, String(i));
      await rename(file.path, to);
      moved.push({ from: file.path, to });
      // What was moved is checked again: a file swapped in between the check and the move goes back.
      if ((await hashOf(to)) !== file.sha256) throw new Error(`${file.path} changed while it was being removed; it was put back`);
    }
    for (const edit of plan.configEdits) {
      const bytes = contents.get(edit.file);
      if (bytes === undefined || sha256(bytes) !== edit.after) throw new Error(`No planned content for ${edit.file}`);
      await editConfig(edit, bytes, created, replaced);
    }
    await writeLedger(plan.base, plan.ledger, remaining, allowBaseLink, created);
  } catch (err) {
    const notRestored = await restore(replaced, created);
    const notBack: string[] = [];
    for (const m of [...moved].reverse()) {
      try {
        if (!(await moveBack(m.from, m.to))) notBack.push(`${m.from} (something new is in its place; the old file is in ${m.to})`);
      } catch {
        notBack.push(`${m.from} (it is in ${m.to})`);
      }
    }
    const keep = new Set(plan.configEdits.filter((e) => notRestored.includes(e.file)).flatMap((e) => (e.backup === null ? [] : [e.backup])));
    const left = await removeCreated({ files: created.files.filter((f) => !keep.has(f)), dirs: notBack.length > 0 ? [] : created.dirs });
    throw rollbackError(err, [...left, ...notBack], notRestored);
  }
  // The undo is done: the record and the config files are written. Cleaning up must not report it as failed.
  const leftover: string[] = [];
  try {
    await rm(aside, { recursive: true, force: true });
  } catch {
    leftover.push(aside);
  }
  await pruneEmpty(plan.base, moved.map((m) => m.from));
  return { removed: moved.map((m) => m.from), edited: replaced.map((r) => r.file), leftover };
}
