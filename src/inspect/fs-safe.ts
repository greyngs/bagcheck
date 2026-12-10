import { constants } from 'node:fs';
import { lstat, open, readdir, realpath, stat } from 'node:fs/promises';
import path from 'node:path';

/** Files larger than this are skipped: no skill, manifest or rule needs more. */
export const MAX_FILE_BYTES = 1_000_000;
export const MAX_WALK_DEPTH = 8;
export const MAX_WALK_FILES = 5_000;
/** Directory entries looked at in one inspection, across all folders, so a crafted tree cannot stall it. */
export const MAX_ENTRIES = 20_000;

const MISSING_CODES = new Set(['ENOENT', 'ENOTDIR']);
const BOM = '﻿';
// Read-only, never through a final symlink, and without blocking on a FIFO that appeared after the check.
const OPEN_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

/**
 * Reads files inside one folder and never outside it: every path is resolved through symlinks and
 * refused when it lands outside the root. Nothing here writes or executes anything.
 */
export interface Reader {
  root: string;
  warnings: string[];
  /** Directory entries left before listing stops. */
  entriesLeft: number;
}

export interface Entry {
  name: string;
  /** Path relative to the root, as given (not the symlink target). */
  rel: string;
  isDir: boolean;
  isFile: boolean;
  /** The entry itself is a symlink (its target is inside the root). */
  isLink: boolean;
}

export async function createReader(dir: string): Promise<Reader> {
  return { root: await realpath(dir), warnings: [], entriesLeft: MAX_ENTRIES };
}

/** Adds a warning once: the same file can be reached from several places. */
export function warn(reader: Reader, message: string): void {
  if (!reader.warnings.includes(message)) reader.warnings.push(message);
}

export function errorCode(err: unknown): string | null {
  if (err instanceof Error && 'code' in err && typeof err.code === 'string') return err.code;
  return null;
}

function isInside(root: string, real: string): boolean {
  const rel = path.relative(root, real);
  // `..foo` is a name inside the root; only `..` itself or `../…` leaves it.
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/** Real path of rel inside the root, or null when it does not exist or points outside the root. */
export async function resolveInside(reader: Reader, rel: string): Promise<string | null> {
  const target = path.resolve(reader.root, rel);
  let real: string;
  try {
    real = await realpath(target);
  } catch (err) {
    const code = errorCode(err);
    if (code === null || !MISSING_CODES.has(code)) warn(reader, `Could not read ${rel} (${code ?? 'error'}).`);
    return null;
  }
  if (!isInside(reader.root, real)) {
    warn(reader, `Skipped ${rel}: it points outside the folder being inspected.`);
    return null;
  }
  return real;
}

export interface RawFile {
  bytes: Buffer;
  /** Permission bits of the file, so a copied script stays executable. */
  mode: number;
}

/**
 * Bytes of a regular file inside the root. When `whole` is true a file over maxBytes is skipped with a warning;
 * otherwise only its first maxBytes are returned.
 */
async function readCapped(reader: Reader, rel: string, maxBytes: number, whole: boolean): Promise<RawFile | null> {
  const real = await resolveInside(reader, rel);
  if (real === null) return null;
  try {
    const handle = await open(real, OPEN_FLAGS);
    try {
      const info = await handle.stat();
      if (!info.isFile()) return null;
      if (whole && info.size > maxBytes) {
        warn(reader, `Skipped ${rel}: larger than ${maxBytes} bytes.`);
        return null;
      }
      // Read at most the cap even if the file grows after the check.
      const buffer = Buffer.alloc(Math.min(maxBytes + 1, info.size + 1));
      // A read may return fewer bytes than asked; keep reading until the buffer is full or the file ends.
      let bytesRead = 0;
      while (bytesRead < buffer.length) {
        const { bytesRead: got } = await handle.read(buffer, bytesRead, buffer.length - bytesRead, bytesRead);
        if (got === 0) break;
        bytesRead += got;
      }
      if (whole && bytesRead > maxBytes) {
        warn(reader, `Skipped ${rel}: larger than ${maxBytes} bytes.`);
        return null;
      }
      return { bytes: buffer.subarray(0, Math.min(bytesRead, maxBytes)), mode: info.mode & 0o777 };
    } finally {
      await handle.close();
    }
  } catch (err) {
    warn(reader, `Could not read ${rel} (${errorCode(err) ?? 'error'}).`);
    return null;
  }
}

async function readBytes(reader: Reader, rel: string, maxBytes: number, whole: boolean): Promise<string | null> {
  const raw = await readCapped(reader, rel, maxBytes, whole);
  if (raw === null) return null;
  const text = raw.bytes.toString('utf8');
  return text.startsWith(BOM) ? text.slice(BOM.length) : text;
}

/** The exact bytes of a regular file inside the root, or null (with a warning) when it is missing, outside or too big. */
export async function readRaw(reader: Reader, rel: string, maxBytes = MAX_FILE_BYTES): Promise<RawFile | null> {
  return readCapped(reader, rel, maxBytes, true);
}

export async function readText(reader: Reader, rel: string, maxBytes = MAX_FILE_BYTES): Promise<string | null> {
  return readBytes(reader, rel, maxBytes, true);
}

/** The first maxBytes of a file, for files that may be large but are only needed at the start (transcripts). */
export async function readHead(reader: Reader, rel: string, maxBytes: number): Promise<string | null> {
  return readBytes(reader, rel, maxBytes, false);
}

const byCodePoint = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

export async function listEntries(reader: Reader, relDir: string): Promise<Entry[]> {
  const real = await resolveInside(reader, relDir);
  if (real === null) return [];
  let names: string[];
  try {
    if (!(await stat(real)).isDirectory()) return [];
    names = (await readdir(real)).sort(byCodePoint);
  } catch (err) {
    warn(reader, `Could not read ${relDir} (${errorCode(err) ?? 'error'}).`);
    return [];
  }
  const entries: Entry[] = [];
  for (const name of names) {
    if (reader.entriesLeft <= 0) {
      warn(reader, `Stopped after ${MAX_ENTRIES} files and folders; the report is incomplete.`);
      break;
    }
    reader.entriesLeft -= 1;
    const rel = path.join(relDir, name);
    const target = await resolveInside(reader, rel);
    if (target === null) continue;
    try {
      const [own, info] = await Promise.all([lstat(path.join(real, name)), stat(target)]);
      entries.push({ name, rel, isDir: info.isDirectory(), isFile: info.isFile(), isLink: own.isSymbolicLink() });
    } catch (err) {
      warn(reader, `Could not read ${rel} (${errorCode(err) ?? 'error'}).`);
    }
  }
  return entries;
}

/** Markdown files under relDir, depth-first, sorted, with caps on depth and count. Linked folders are not followed. */
export async function walkMarkdown(reader: Reader, relDir: string, maxDepth = MAX_WALK_DEPTH): Promise<string[]> {
  const found: string[] = [];
  const visit = async (dir: string, depth: number): Promise<boolean> => {
    for (const entry of await listEntries(reader, dir)) {
      if (found.length >= MAX_WALK_FILES) {
        warn(reader, `Stopped at ${MAX_WALK_FILES} files under ${relDir}.`);
        return false;
      }
      if (entry.isFile && entry.name.toLowerCase().endsWith('.md')) found.push(entry.rel);
      else if (entry.isDir && !entry.isLink && depth < maxDepth && !entry.name.startsWith('.') && entry.name !== 'node_modules') {
        if (!(await visit(entry.rel, depth + 1))) return false;
      }
    }
    return true;
  };
  await visit(relDir, 1);
  return found;
}

/** Real path of rel, used to avoid reading the same folder twice when a manifest repeats a default. */
export async function identity(reader: Reader, rel: string): Promise<string | null> {
  return resolveInside(reader, rel);
}
