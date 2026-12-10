import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { errorCode } from '../inspect/fs-safe.ts';
import { isRecord } from '../inspect/manifest.ts';
import { safeJson } from '../report/text.ts';
import { sha256 } from './source.ts';
import type { ConfigEdit } from './types.ts';

export const MAX_CONFIG_BYTES = 1_000_000;
const READ_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;


/** A config file as read: its bytes (null when missing) and its JSON object. */
export interface ConfigFile {
  file: string;
  bytes: Buffer | null;
  data: Record<string, unknown>;
}

/**
 * Reads a JSON config file without following a link, refusing anything that is not a small JSON object whose
 * `section` (`mcpServers`, `hooks`), when present, is an object too.
 */
export async function readConfig(file: string, section: string): Promise<ConfigFile> {
  let handle;
  try {
    handle = await open(file, READ_FLAGS);
  } catch (err) {
    if (errorCode(err) === 'ENOENT') return { file, bytes: null, data: {} };
    if (errorCode(err) === 'ELOOP') throw new Error(`${file} is a link; bagcheck does not write through links`);
    throw err;
  }
  let bytes: Buffer;
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new Error(`${file} is not a regular file`);
    if (info.size > MAX_CONFIG_BYTES) throw new Error(`${file} is larger than ${MAX_CONFIG_BYTES} bytes`);
    bytes = await handle.readFile();
  } finally {
    await handle.close();
  }
  let data: unknown;
  try {
    data = JSON.parse(bytes.toString('utf8'));
  } catch {
    throw new Error(`${file} is not valid JSON; fix it before bagcheck adds to it`);
  }
  if (!isRecord(data) || (Object.hasOwn(data, section) && !isRecord(data[section]))) {
    throw new Error(`${file} is not a JSON object with "${section}" as an object`);
  }
  return { file, bytes, data };
}

const configBytes = (data: unknown): Buffer => Buffer.from(`${safeJson(data)}\n`, 'utf8');

/** A backup name next to the file that nothing occupies yet, named after the old file's hash. */
async function freeBackup(file: string, before: string): Promise<string> {
  for (let n = 1; ; n += 1) {
    const candidate = `${file}.bagcheck-${before.slice(0, 12)}${n === 1 ? '' : `-${n}`}.bak`;
    try {
      await lstat(candidate);
    } catch (err) {
      if (errorCode(err) === 'ENOENT') return candidate;
      throw err;
    }
  }
}

/** The edit that turns the file as read into the file with its new entries. */
export async function configEdit(original: ConfigFile, edited: ConfigFile, adds: readonly string[]): Promise<{ edit: ConfigEdit; bytes: Buffer }> {
  const bytes = configBytes(edited.data);
  const before = original.bytes === null ? null : sha256(original.bytes);
  const reformats = original.bytes !== null && !original.bytes.equals(configBytes(original.data));
  return {
    edit: { file: original.file, before, after: sha256(bytes), backup: before === null ? null : await freeBackup(original.file, before), changes: [...adds], reformats },
    bytes,
  };
}

/** Why a config file cannot be edited safely, or null: it must be a regular file, never a link. */
export async function configProblem(file: string): Promise<string | null> {
  try {
    const info = await lstat(file);
    if (info.isSymbolicLink()) return `${file} is a link; bagcheck does not write through links`;
    if (!info.isFile()) return `${file} is not a regular file`;
  } catch (err) {
    if (errorCode(err) !== 'ENOENT') throw err;
  }
  return null;
}
