import { createHash } from 'node:crypto';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { listEntries, MAX_WALK_DEPTH, resolveInside, type Reader } from '../inspect/fs-safe.ts';
import { readJson } from '../inspect/inspect.ts';
import type { PluginInspection } from '../inspect/types.ts';
import { isInside } from './target.ts';

export const MAX_PIECE_FILES = 200;
export const MAX_PIECE_BYTES = 5_000_000;
const SKIP_NAMES = new Set(['node_modules', '.git', '.DS_Store']);
const SECRET_NAME = /^\.env/;
/** Parts of a plugin a reference may not pull in: secrets, history, installed packages. */
export const FORBIDDEN_REF = /(^|\/)(\.git|node_modules|\.env[^/]*)(\/|$)/;
export const LICENSE_FILES = ['LICENSE', 'LICENSE.md', 'LICENSE.txt', 'COPYING'];
/** Why a piece is not taken; the plan lists it with this message. */
export class Refused extends Error {
  override name = 'Refused';
}

/** Files under a folder, links and junk left out, stopping at the cap. */
export async function filesUnder(reader: Reader, dir: string): Promise<string[]> {
  const found: string[] = [];
  const visit = async (rel: string, depth: number): Promise<boolean> => {
    for (const entry of await listEntries(reader, rel)) {
      if (found.length > MAX_PIECE_FILES) return false;
      if (entry.isLink || SKIP_NAMES.has(entry.name) || SECRET_NAME.test(entry.name)) continue;
      if (entry.isFile) found.push(entry.rel);
      else if (entry.isDir && depth < MAX_WALK_DEPTH && !(await visit(entry.rel, depth + 1))) return false;
    }
    return true;
  };
  await visit(dir, 1);
  return found;
}

/** Whether rel is a folder or a file whose real path stays inside `within` (a plugin root), or null. */
export async function lookup(reader: Reader, rel: string, within: string): Promise<'dir' | 'file' | null> {
  const real = await resolveInside(reader, rel);
  const realRoot = await resolveInside(reader, within);
  if (real === null || realRoot === null || !isInside(realRoot, real)) return null;
  try {
    return (await stat(real)).isDirectory() ? 'dir' : 'file';
  } catch {
    // Gone or unreadable since it was resolved: treated as not there.
    return null;
  }
}

/**
 * Refuses a file that is, or through a link resolves to, part of `.git`, `node_modules` or an `.env` file: a
 * local folder may hold real secrets, and a reference, an import or a link must not carry them into a copy.
 */
export async function refuseSecrets(reader: Reader, plugin: PluginInspection, from: string): Promise<void> {
  const real = await resolveInside(reader, from);
  const realRoot = await resolveInside(reader, plugin.root);
  const relReal = real !== null && realRoot !== null ? path.relative(realRoot, real) : '';
  for (const rel of [path.relative(plugin.root, from), relReal]) {
    if (FORBIDDEN_REF.test(rel.split(path.sep).join('/'))) throw new Refused(`${from} is (or points at) ${rel}, which bagcheck does not copy`);
  }
}

export interface License {
  name: string | null;
  file: string | null;
}

export async function licenseOf(reader: Reader, pluginRoot: string): Promise<License> {
  const manifest = await readJson(reader, path.join(pluginRoot, '.claude-plugin', 'plugin.json'));
  const declared = typeof manifest === 'object' && manifest !== null && 'license' in manifest && typeof manifest.license === 'string' ? manifest.license : null;
  for (const dir of [...new Set([pluginRoot, '.'])]) {
    for (const name of LICENSE_FILES) {
      const rel = path.join(dir, name);
      if ((await lookup(reader, rel, '.')) === 'file') return { name: declared ?? `see ${name}`, file: rel };
    }
  }
  return { name: declared, file: null };
}

export const sha256 = (bytes: Buffer | string): string => createHash('sha256').update(bytes).digest('hex');

/** Text that looks like a key: well-known token prefixes, a private key, or a JWT. */
export const KEY_LIKE =
  /\b(?:sk-[\w-]{8,}|sk_(?:live|test)_\w{8,}|gh[pousr]_\w{20,}|github_pat_\w{20,}|xox[abposr]-[\w-]{10,}|AKIA[0-9A-Z]{16}|AIza[\w-]{30,}|glpat-[\w-]{20,}|eyJ[\w-]{10,}\.[\w-]{10,})|-----BEGIN/;
export const looksLikeKey = (text: string): boolean => KEY_LIKE.test(text);
