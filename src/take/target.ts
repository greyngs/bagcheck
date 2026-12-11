import { lstat, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { errorCode } from '../inspect/fs-safe.ts';

const MISSING = new Set(['ENOENT', 'ENOTDIR']);
/** The record of taken pieces, under the target `.claude`. */
export const LEDGER_FILE = path.join('bagcheck', 'taken.json');
/** The settings file hooks are taken into, by scope. */
export const SETTINGS_FILE = { user: 'settings.json', project: 'settings.local.json' } as const;

export const isInside = (parent: string, child: string): boolean => {
  const rel = path.relative(parent, child);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
};

/** What sits at a path, without following a final link. */
async function kindAt(file: string): Promise<'missing' | 'link' | 'dir' | 'other'> {
  try {
    const info = await lstat(file);
    if (info.isSymbolicLink()) return 'link';
    return info.isDirectory() ? 'dir' : 'other';
  } catch (err) {
    if (MISSING.has(errorCode(err) ?? '')) return 'missing';
    throw err;
  }
}

/** Folders from base (excluded) down to file (excluded). */
function between(base: string, file: string): string[] {
  const parts = path.relative(base, path.dirname(file)).split(path.sep).filter((p) => p !== '');
  return parts.map((_, i) => path.join(base, ...parts.slice(0, i + 1)));
}

/**
 * Why a file cannot be written safely, or null. Nothing under the target folder may be a link (a cloned project
 * could plant `.claude/skills -> ~/.ssh`), and the target folder itself may be a link only for the user's own
 * `~/.claude`. Whatever is already at the file's place is reported too: bagcheck never overwrites.
 */
export interface WriteProblem {
  message: string;
  /** Only that something is already at the file's place; the folders on the way are safe. */
  exists: boolean;
}

const unsafe = (message: string): WriteProblem => ({ message, exists: false });

export async function writeProblem(base: string, file: string, allowBaseLink: boolean): Promise<WriteProblem | null> {
  if (!isInside(base, file)) return unsafe(`${file} would land outside ${base}`);
  const baseKind = await kindAt(base);
  if (baseKind === 'link' && !allowBaseLink) return unsafe(`${base} is a link; bagcheck does not write through links (if a dotfiles manager links it, take into a project instead)`);
  if (baseKind === 'other') return unsafe(`${base} is not a folder`);
  for (const dir of between(base, file)) {
    const kind = await kindAt(dir);
    if (kind === 'missing') return null;
    if (kind === 'link') return unsafe(`${dir} is a link; bagcheck does not write through links (if a dotfiles manager links it, take into a project instead)`);
    if (kind === 'other') return unsafe(`${dir} is a file, not a folder`);
  }
  if ((await kindAt(file)) === 'missing') return null;
  return { message: `${file} already exists, and bagcheck never overwrites`, exists: true };
}

/** Creates the folders from base down to dir, one level at a time, and adds each one it made to `created`. */
export async function makeDirs(base: string, dir: string, created: string[]): Promise<void> {
  for (const folder of [base, ...between(base, path.join(dir, 'x'))]) {
    try {
      await mkdir(folder);
      created.push(folder);
    } catch (err) {
      if (errorCode(err) !== 'EEXIST') throw err;
      const kind = await kindAt(folder);
      if (kind === 'link' && folder !== base) throw new Error(`${folder} is a link; bagcheck does not write through links (if a dotfiles manager links it, take into a project instead)`);
      if (kind === 'other') throw new Error(`${folder} is a file, not a folder`);
    }
  }
}

/** A kit's CLAUDE.md, inside the project's `.claude`. */
export const INSTRUCTIONS_FILE = 'CLAUDE.md';
