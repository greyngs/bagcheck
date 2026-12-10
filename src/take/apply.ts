import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { open, rename, rm, rmdir } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { errorCode } from '../inspect/fs-safe.ts';
import { configProblem, MAX_CONFIG_BYTES } from './config.ts';
import { sha256 } from './source.ts';
import { isInside, makeDirs, writeProblem } from './target.ts';
import type { BuiltPlan, ConfigEdit } from './types.ts';

const LEDGER_MAX_BYTES = 5_000_000;
// Never through a link, never blocking on a FIFO planted where the record should be.
const READ_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const FILE_MODE = 0o644;
const SCRIPT_MODE = 0o755;

const LedgerEntry = z.object({
  kind: z.enum(['skill', 'command', 'agent', 'rule', 'mcp', 'hooks']),
  name: z.string(),
  plugin: z.string(),
  version: z.string().nullable(),
  license: z.string().nullable(),
  source: z.string(),
  target: z.string(),
  takenAt: z.string(),
  files: z.array(z.object({ path: z.string(), sha256: z.string() })),
  /** For an MCP server: the config file it was added to, the entry's hash, and the copy of the file before. */
  server: z.object({ file: z.string(), name: z.string(), sha256: z.string(), backup: z.string().nullable() }).optional(),
  /** For hooks: the settings file they were added to, the events, the groups' hash, and the copy of the file before. */
  hooks: z.object({ file: z.string(), events: z.array(z.string()), sha256: z.string(), backup: z.string().nullable() }).optional(),
});
const Ledger = z.object({ version: z.literal(1), pieces: z.array(LedgerEntry) });
export type Ledger = z.infer<typeof Ledger>;

/** The record of pieces taken so far, or an empty one. A record that cannot be read stops the change. */
export async function readLedger(file: string): Promise<Ledger> {
  let handle;
  try {
    handle = await open(file, READ_FLAGS);
  } catch (err) {
    if (errorCode(err) === 'ENOENT') return { version: 1, pieces: [] };
    if (errorCode(err) === 'ELOOP') throw new Error(`${file} is a link; move it before taking pieces`);
    throw err;
  }
  let text: string;
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new Error(`${file} is not a regular file`);
    if (info.size > LEDGER_MAX_BYTES) throw new Error(`${file} is larger than ${LEDGER_MAX_BYTES} bytes`);
    text = (await handle.readFile({ encoding: 'utf8' })).slice(0, LEDGER_MAX_BYTES);
  } finally {
    await handle.close();
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error(`${file} is not valid JSON; fix or move it before taking pieces`);
  }
  const parsed = Ledger.safeParse(raw);
  if (!parsed.success) throw new Error(`${file} is not a bagcheck record; fix or move it before taking pieces`);
  return parsed.data;
}

/** The record's entries for what this apply writes; a server the user adds by command is not bagcheck's to record. */
function entriesOf({ plan }: BuiltPlan, now: Date): Ledger['pieces'] {
  const backupOf = (file: string): string | null => plan.configEdits.find((e) => e.file === file)?.backup ?? null;
  return plan.pieces.filter((p) => p.server === undefined || p.server.file !== null).map((p) => ({
    kind: p.kind,
    name: p.name,
    plugin: p.plugin,
    version: p.version,
    license: p.license,
    source: plan.candidate,
    target: p.target,
    takenAt: now.toISOString(),
    files: p.files.map((f) => ({ path: f.to, sha256: f.sha256 })),
    ...(p.server === undefined || p.server.file === null ? {} : { server: { file: p.server.file, name: p.server.name, sha256: sha256(JSON.stringify(p.server.config)), backup: backupOf(p.server.file) } }),
    ...(p.hooks === undefined
      ? {}
      : { hooks: { file: p.hooks.file, events: [...new Set(p.hooks.groups.map((g) => g.event))], sha256: sha256(JSON.stringify(p.hooks.groups)), backup: backupOf(p.hooks.file) } }),
  }));
}

/** What one apply has created so far, so a failure can remove exactly that and nothing else. */
interface Created {
  files: string[];
  dirs: string[];
}

/**
 * Creates a new file (never an existing one, never through a link) and records it as soon as it exists. With
 * `exactMode` the mode is set as given, past the umask, so a replaced file keeps the mode it had.
 */
async function createFile(file: string, bytes: Buffer | string, mode: number, created: Created, exactMode = false): Promise<void> {
  const handle = await open(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, mode);
  created.files.push(file);
  try {
    if (exactMode) await handle.chmod(mode);
    await handle.writeFile(bytes);
  } finally {
    await handle.close();
  }
}

/** A config file this call replaced, with what it held before (null: it did not exist) and the hash it wrote. */
interface Replaced {
  file: string;
  bytes: Buffer | null;
  mode: number;
  written: string;
}

const BACKUP_MODE = 0o600;

/** The bytes and mode of a file as it is now, never through a link; null when it does not exist. */
async function current(file: string): Promise<{ bytes: Buffer; mode: number } | null> {
  let handle;
  try {
    handle = await open(file, READ_FLAGS);
  } catch (err) {
    if (errorCode(err) === 'ENOENT') return null;
    throw err;
  }
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > MAX_CONFIG_BYTES) throw new Error(`${file} is not a small regular file`);
    return { bytes: await handle.readFile(), mode: info.mode & 0o777 };
  } finally {
    await handle.close();
  }
}

/** Puts a file in place by writing a new file next to it and renaming it over, so it is never half written. */
async function replace(file: string, bytes: Buffer, mode: number, created: Created): Promise<void> {
  const temp = `${file}.${randomUUID()}.tmp`;
  await createFile(temp, bytes, mode, created, true);
  await rename(temp, file);
  created.files.splice(created.files.indexOf(temp), 1);
}

/**
 * Adds the planned entries to a config file: only if the file is still the one planned, after keeping a copy of it.
 * Records the old content first, so a later failure can put it back.
 */
async function editConfig(edit: ConfigEdit, bytes: Buffer, created: Created, replaced: Replaced[]): Promise<void> {
  const problem = await configProblem(edit.file);
  if (problem !== null) throw new Error(problem);
  const now = await current(edit.file);
  if ((now === null ? null : sha256(now.bytes)) !== edit.before) throw new Error(`${edit.file} changed since the plan; run it again without --apply and check it`);
  // The copy may hold the user's own secrets and sits in the project, so only its owner can read it.
  if (now !== null && edit.backup !== null) await createFile(edit.backup, now.bytes, BACKUP_MODE, created, true);
  const mode = now?.mode ?? FILE_MODE;
  await replace(edit.file, bytes, mode, created);
  replaced.push({ file: edit.file, bytes: now?.bytes ?? null, mode, written: edit.after });
}

/**
 * Puts back the config files this call replaced; returns those it could not. A file that no longer holds what this
 * call wrote was changed by someone else meanwhile, and is left as it is.
 */
async function restore(replaced: readonly Replaced[], created: Created): Promise<string[]> {
  const left: string[] = [];
  for (const r of [...replaced].reverse()) {
    try {
      const now = await current(r.file);
      if (now === null || sha256(now.bytes) !== r.written) {
        left.push(r.file);
        continue;
      }
      if (r.bytes === null) await rm(r.file, { force: true });
      else await replace(r.file, r.bytes, r.mode, created);
    } catch {
      left.push(r.file);
    }
  }
  return left;
}

/** Removes what this call created; returns the files it could not remove. */
async function undo(created: Created): Promise<string[]> {
  // Every removal is tried even if one fails, so one odd file does not leave the rest behind.
  const removed = await Promise.allSettled(created.files.map((f) => rm(f, { force: true })));
  const left = created.files.filter((_, i) => removed[i]?.status === 'rejected');
  // Deepest first, and only if empty: a folder someone else wrote into meanwhile is left alone.
  for (const dir of [...created.dirs].reverse()) {
    try {
      await rmdir(dir);
    } catch {
      // Not empty or already gone: leave it.
    }
  }
  return left;
}

export interface Applied {
  created: string[];
  /** Config files that gained entries. */
  edited: string[];
}

/**
 * Writes every file of the plan, adds the planned entries to config files, and adds the pieces to the record.
 * Files are created, never overwritten, never through links; a config file is replaced only if it is still the
 * one planned, after a copy of it is kept. If anything fails (the record included), config files are put back and
 * what this call created is removed again.
 */
export async function applyPlan(built: BuiltPlan, now: Date): Promise<Applied> {
  const { plan, contents } = built;
  const ledger = await readLedger(plan.ledger);
  const allowBaseLink = plan.scope === 'user';
  const created: Created = { files: [], dirs: [] };
  const replaced: Replaced[] = [];
  try {
    for (const file of plan.pieces.flatMap((p) => p.files)) {
      const bytes = contents.get(file.to);
      if (bytes === undefined) throw new Error(`No content for ${file.to}`);
      const problem = await writeProblem(plan.base, file.to, allowBaseLink);
      if (problem !== null) throw new Error(problem.message);
      await makeDirs(plan.base, path.dirname(file.to), created.dirs);
      await createFile(file.to, bytes, file.script ? SCRIPT_MODE : FILE_MODE, created);
    }
    for (const edit of plan.configEdits) {
      const bytes = contents.get(edit.file);
      if (bytes === undefined || sha256(bytes) !== edit.after) throw new Error(`No planned content for ${edit.file}`);
      // A settings file lives in the target .claude, which may not exist yet; .mcp.json sits next to it.
      if (isInside(plan.base, edit.file)) {
        const problem = await writeProblem(plan.base, edit.file, allowBaseLink);
        if (problem !== null && !problem.exists) throw new Error(problem.message);
        await makeDirs(plan.base, path.dirname(edit.file), created.dirs);
      }
      await editConfig(edit, bytes, created, replaced);
    }
    const temp = `${plan.ledger}.${randomUUID()}.tmp`;
    const problem = await writeProblem(plan.base, temp, allowBaseLink);
    if (problem !== null) throw new Error(problem.message);
    await makeDirs(plan.base, path.dirname(plan.ledger), created.dirs);
    await createFile(temp, `${JSON.stringify({ version: 1, pieces: [...ledger.pieces, ...entriesOf(built, now)] }, null, 2)}\n`, 0o600, created);
    // Renaming replaces the record (or a link in its place) without writing through it.
    await rename(temp, plan.ledger);
    created.files.splice(created.files.indexOf(temp), 1);
  } catch (err) {
    const notRestored = await restore(replaced, created);
    // A backup of a file that could not be put back is kept: it is the only copy of what was there.
    const keep = new Set(plan.configEdits.filter((e) => notRestored.includes(e.file)).flatMap((e) => (e.backup === null ? [] : [e.backup])));
    const left = await undo({ files: created.files.filter((f) => !keep.has(f)), dirs: created.dirs });
    if (left.length === 0 && notRestored.length === 0) throw err;
    const reason = err instanceof Error ? err.message : String(err);
    const parts = [
      left.length > 0 ? `These files could not be removed again: ${left.join(', ')}` : '',
      notRestored.length > 0 ? `These config files were not put back (they could not be, or changed meanwhile); their old content is in the .bak file next to them, if they had one: ${notRestored.join(', ')}` : '',
    ].filter((x) => x !== '');
    throw new Error(`${reason}. ${parts.join('. ')}`, { cause: err });
  }
  return { created: created.files, edited: replaced.map((r) => r.file) };
}
