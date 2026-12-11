import { lstat } from 'node:fs/promises';
import path from 'node:path';
import { errorCode } from '../inspect/fs-safe.ts';
import { looksLikeKey, Refused, sha256 } from './source.ts';
import { INSTRUCTIONS_FILE, writeProblem } from './target.ts';
import type { PlannedPiece } from './types.ts';

/** A CLAUDE.md is read every turn: a kit's first one stays short. */
export const MAX_INSTRUCTIONS_BYTES = 16_384;
// Tabs and newlines only: other control, format (zero-width, direction, tag characters) and separator characters
// could hide text from the user who approves it.
const HIDDEN = /[^\P{Cc}\t\n]|\p{Cf}|\p{Zl}|\p{Zp}|[\u034F\u115F\u1160\u3164\uFFA0]/u;

/** Why the project cannot get a new CLAUDE.md, or null. Any file, link or folder of either name counts. */
async function existing(dir: string): Promise<string | null> {
  for (const file of [path.join(dir, 'CLAUDE.md'), path.join(dir, '.claude', INSTRUCTIONS_FILE)]) {
    try {
      await lstat(file);
      return `${file} already exists; bagcheck never overwrites it`;
    } catch (err) {
      if (errorCode(err) !== 'ENOENT') return `${file} could not be checked (${errorCode(err) ?? 'error'})`;
    }
  }
  return null;
}

/**
 * A kit's CLAUDE.md, written as `<project>/.claude/CLAUDE.md` (Claude Code reads it as the project's) only when the
 * project has none. The whole text is in the plan, so the user approves exactly what is written.
 */
export async function planInstructions(dir: string, text: string): Promise<{ planned: PlannedPiece; bytes: Buffer }> {
  const taken = await existing(dir);
  if (taken !== null) throw new Refused(taken);
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.length === 0) throw new Refused('the CLAUDE.md is empty');
  if (bytes.length > MAX_INSTRUCTIONS_BYTES) throw new Refused(`the CLAUDE.md is ${bytes.length} bytes; keep it under ${MAX_INSTRUCTIONS_BYTES}, since it is read every turn`);
  if (bytes.toString('utf8') !== text || text.includes('\uFFFD')) throw new Refused('the CLAUDE.md is not plain UTF-8 text');
  if (HIDDEN.test(text)) throw new Refused('the CLAUDE.md holds control or direction characters that would hide text');
  if (looksLikeKey(text)) throw new Refused('the CLAUDE.md holds something that looks like a key or token');
  const base = path.join(dir, '.claude');
  const target = path.join(base, INSTRUCTIONS_FILE);
  const problem = await writeProblem(base, target, false);
  if (problem !== null) throw new Refused(problem.message);
  const planned: PlannedPiece = {
    spec: INSTRUCTIONS_FILE,
    kind: 'instructions',
    name: INSTRUCTIONS_FILE,
    plugin: 'bagcheck',
    version: null,
    license: null,
    own: true,
    target,
    files: [{ from: '(drafted for this project)', to: target, bytes: bytes.length, sha256: sha256(bytes), mode: 0o644, script: false }],
    rewrites: [],
    powers: [],
    source: '(drafted for this project)',
    text,
  };
  return { planned, bytes };
}
