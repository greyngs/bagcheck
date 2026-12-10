import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { open, rename, rm, rmdir } from 'node:fs/promises';
import path from 'node:path';
import { errorCode } from '../inspect/fs-safe.ts';
import { configProblem, MAX_CONFIG_BYTES } from './config.ts';
import { sha256 } from './source.ts';
import { makeDirs, writeProblem } from './target.ts';
import type { ConfigEdit } from './types.ts';

// Never through a link, never blocking on a FIFO planted where a file should be.
export const READ_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
export const FILE_MODE = 0o644;

/** What one apply has created so far, so a failure can remove exactly that and nothing else. */
export interface Created {
  files: string[];
  dirs: string[];
}

/**
 * Creates a new file (never an existing one, never through a link) and records it as soon as it exists. With
 * `exactMode` the mode is set as given, past the umask, so a replaced file keeps the mode it had.
 */
export async function createFile(file: string, bytes: Buffer | string, mode: number, created: Created, exactMode = false): Promise<void> {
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
export interface Replaced {
  file: string;
  bytes: Buffer | null;
  mode: number;
  written: string;
}

export const BACKUP_MODE = 0o600;

/** The bytes and mode of a file as it is now, never through a link; null when it does not exist. */
export async function current(file: string): Promise<{ bytes: Buffer; mode: number } | null> {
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
export async function replace(file: string, bytes: Buffer, mode: number, created: Created): Promise<void> {
  const temp = `${file}.${randomUUID()}.tmp`;
  await createFile(temp, bytes, mode, created, true);
  await rename(temp, file);
  created.files.splice(created.files.indexOf(temp), 1);
}

/**
 * Adds the planned entries to a config file: only if the file is still the one planned, after keeping a copy of it.
 * Records the old content first, so a later failure can put it back.
 */
export async function editConfig(edit: ConfigEdit, bytes: Buffer, created: Created, replaced: Replaced[]): Promise<void> {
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
export async function restore(replaced: readonly Replaced[], created: Created): Promise<string[]> {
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
export async function removeCreated(created: Created): Promise<string[]> {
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
 * The error to throw after a failed change was rolled back: the cause, plus what could not be put back, if anything.
 * Returns the cause itself when the rollback was complete.
 */
export function rollbackError(err: unknown, left: readonly string[], notRestored: readonly string[]): unknown {
  if (left.length === 0 && notRestored.length === 0) return err;
  const reason = err instanceof Error ? err.message : String(err);
  const parts = [
    left.length > 0 ? `These files could not be removed again: ${left.join(', ')}` : '',
    notRestored.length > 0 ? `These config files were not put back (they could not be, or changed meanwhile); their old content is in the .bak file next to them, if they had one: ${notRestored.join(', ')}` : '',
  ].filter((x) => x !== '');
  return new Error(`${reason}. ${parts.join('. ')}`, { cause: err });
}

/** Replaces a record file with `value` as JSON, through a new file renamed over it, so it is never half written. */
export async function writeRecord(base: string, file: string, value: unknown, allowBaseLink: boolean, created: Created): Promise<void> {
  const temp = `${file}.${randomUUID()}.tmp`;
  const problem = await writeProblem(base, temp, allowBaseLink);
  if (problem !== null) throw new Error(problem.message);
  await makeDirs(base, path.dirname(file), created.dirs);
  await createFile(temp, `${JSON.stringify(value, null, 2)}\n`, 0o600, created);
  // Renaming replaces the record (or a link in its place) without writing through it.
  await rename(temp, file);
  created.files.splice(created.files.indexOf(temp), 1);
}
