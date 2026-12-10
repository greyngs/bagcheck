import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { open, rename, rm, rmdir } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { errorCode } from '../inspect/fs-safe.ts';
import { makeDirs, writeProblem } from './target.ts';
import type { BuiltPlan } from './types.ts';

const LEDGER_MAX_BYTES = 5_000_000;
// Never through a link, never blocking on a FIFO planted where the record should be.
const READ_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const FILE_MODE = 0o644;
const SCRIPT_MODE = 0o755;

const LedgerEntry = z.object({
  kind: z.enum(['skill', 'command', 'agent', 'rule']),
  name: z.string(),
  plugin: z.string(),
  version: z.string().nullable(),
  license: z.string().nullable(),
  source: z.string(),
  target: z.string(),
  takenAt: z.string(),
  files: z.array(z.object({ path: z.string(), sha256: z.string() })),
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

function entriesOf({ plan }: BuiltPlan, now: Date): Ledger['pieces'] {
  return plan.pieces.map((p) => ({
    kind: p.kind,
    name: p.name,
    plugin: p.plugin,
    version: p.version,
    license: p.license,
    source: plan.candidate,
    target: p.target,
    takenAt: now.toISOString(),
    files: p.files.map((f) => ({ path: f.to, sha256: f.sha256 })),
  }));
}

/** What one apply has created so far, so a failure can remove exactly that and nothing else. */
interface Created {
  files: string[];
  dirs: string[];
}

/** Creates a new file (never an existing one, never through a link) and records it as soon as it exists. */
async function createFile(file: string, bytes: Buffer | string, mode: number, created: Created): Promise<void> {
  const handle = await open(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, mode);
  created.files.push(file);
  try {
    await handle.writeFile(bytes);
  } finally {
    await handle.close();
  }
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

/**
 * Writes every file of the plan and adds the pieces to the record. Files are created, never overwritten, never
 * through links; if anything fails (the record included), what this call created is removed again.
 */
export async function applyPlan(built: BuiltPlan, now: Date): Promise<string[]> {
  const { plan, contents } = built;
  const ledger = await readLedger(plan.ledger);
  const allowBaseLink = plan.scope === 'user';
  const created: Created = { files: [], dirs: [] };
  try {
    for (const file of plan.pieces.flatMap((p) => p.files)) {
      const bytes = contents.get(file.to);
      if (bytes === undefined) throw new Error(`No content for ${file.to}`);
      const problem = await writeProblem(plan.base, file.to, allowBaseLink);
      if (problem !== null) throw new Error(problem.message);
      await makeDirs(plan.base, path.dirname(file.to), created.dirs);
      await createFile(file.to, bytes, file.script ? SCRIPT_MODE : FILE_MODE, created);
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
    const left = await undo(created);
    if (left.length === 0) throw err;
    const reason = err instanceof Error ? err.message : String(err);
    throw new Error(`${reason}. These files could not be removed again: ${left.join(', ')}`, { cause: err });
  }
  return created.files;
}
