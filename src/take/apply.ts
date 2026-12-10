import { randomUUID } from 'node:crypto';
import { open, rename } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { errorCode } from '../inspect/fs-safe.ts';
import { sha256 } from './source.ts';
import { isInside, makeDirs, writeProblem } from './target.ts';
import type { BuiltPlan } from './types.ts';
import { createFile, editConfig, FILE_MODE, READ_FLAGS, removeCreated, restore, rollbackError, type Created, type Replaced } from './write.ts';

const LEDGER_MAX_BYTES = 5_000_000;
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
  /** For hooks: the settings file they were added to, each group's event and hash, and the copy of the file before. */
  hooks: z
    .object({ file: z.string(), events: z.array(z.string()), groups: z.array(z.object({ event: z.string(), sha256: z.string() })), backup: z.string().nullable() })
    .optional(),
});
const Ledger = z.object({ version: z.literal(1), pieces: z.array(LedgerEntry) });
export type Ledger = z.infer<typeof Ledger>;
export type LedgerEntry = z.infer<typeof LedgerEntry>;

/** The hash a config entry is recorded and found by: of its JSON, as written. */
export const entryHash = (value: unknown): string => sha256(JSON.stringify(value));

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
    ...(p.server === undefined || p.server.file === null ? {} : { server: { file: p.server.file, name: p.server.name, sha256: entryHash(p.server.config), backup: backupOf(p.server.file) } }),
    ...(p.hooks === undefined
      ? {}
      : {
          hooks: {
            file: p.hooks.file,
            events: [...new Set(p.hooks.groups.map((g) => g.event))],
            groups: p.hooks.groups.map((g) => ({ event: g.event, sha256: entryHash(g.config) })),
            backup: backupOf(p.hooks.file),
          },
        }),
  }));
}

/** Replaces the record with `ledger`, through a new file renamed over it, so it is never half written. */
export async function writeLedger(base: string, file: string, ledger: Ledger, allowBaseLink: boolean, created: Created): Promise<void> {
  const temp = `${file}.${randomUUID()}.tmp`;
  const problem = await writeProblem(base, temp, allowBaseLink);
  if (problem !== null) throw new Error(problem.message);
  await makeDirs(base, path.dirname(file), created.dirs);
  await createFile(temp, `${JSON.stringify(ledger, null, 2)}\n`, 0o600, created);
  // Renaming replaces the record (or a link in its place) without writing through it.
  await rename(temp, file);
  created.files.splice(created.files.indexOf(temp), 1);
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
    await writeLedger(plan.base, plan.ledger, { version: 1, pieces: [...ledger.pieces, ...entriesOf(built, now)] }, allowBaseLink, created);
  } catch (err) {
    const notRestored = await restore(replaced, created);
    // A backup of a file that could not be put back is kept: it is the only copy of what was there.
    const keep = new Set(plan.configEdits.filter((e) => notRestored.includes(e.file)).flatMap((e) => (e.backup === null ? [] : [e.backup])));
    const left = await removeCreated({ files: created.files.filter((f) => !keep.has(f)), dirs: created.dirs });
    throw rollbackError(err, left, notRestored);
  }
  return { created: created.files, edited: replaced.map((r) => r.file) };
}
