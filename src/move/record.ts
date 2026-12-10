import { open } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { errorCode } from '../inspect/fs-safe.ts';
import { READ_FLAGS } from '../take/write.ts';

/** The record of moves, under `~/.claude`: what left it, where it was set aside, and the copies made in projects. */
export const MOVED_FILE = path.join('bagcheck', 'moved.json');
/** Where pieces are set aside, under `~/.claude`: Claude Code loads nothing from there. */
export const ASIDE_DIR = path.join('bagcheck', 'aside');
const RECORD_MAX_BYTES = 5_000_000;

const Hashed = z.object({ path: z.string(), sha256: z.string() });
const MoveEntry = z.object({
  kind: z.enum(['skill', 'command', 'agent', 'rule']),
  name: z.string(),
  /** The piece's folder (skill) or file, relative to `~/.claude`. */
  place: z.string(),
  movedAt: z.string(),
  /** The piece's files where they were, and where each was set aside. */
  files: z.array(z.object({ path: z.string(), sha256: z.string(), aside: z.string() })),
  /** The copies written into projects. */
  copies: z.array(z.object({ project: z.string(), files: z.array(Hashed) })),
});
/** `serial` counts every move ever applied, so a new move never reuses an aside folder, even after an undo. */
const MoveRecord = z.object({ version: z.literal(1), serial: z.number().int().nonnegative().default(0), moves: z.array(MoveEntry) });
export type MoveRecord = z.infer<typeof MoveRecord>;
export type MoveEntry = z.infer<typeof MoveEntry>;

/** The record of moves so far, or an empty one. A record that cannot be read stops the change. */
export async function readMoveRecord(file: string): Promise<MoveRecord> {
  let handle;
  try {
    handle = await open(file, READ_FLAGS);
  } catch (err) {
    if (errorCode(err) === 'ENOENT') return { version: 1, serial: 0, moves: [] };
    throw new Error(`Could not read ${file} (${errorCode(err) ?? 'error'}); bagcheck will not change it`);
  }
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > RECORD_MAX_BYTES) throw new Error(`${file} is not a small regular file; bagcheck will not change it`);
    const parsed = MoveRecord.safeParse(JSON.parse(await handle.readFile('utf8')));
    if (!parsed.success) throw new Error(`${file} is not a record bagcheck can read; it was left as it is`);
    return parsed.data;
  } catch (err) {
    if (err instanceof SyntaxError) throw new Error(`${file} is not valid JSON; it was left as it is`);
    throw err;
  } finally {
    await handle.close();
  }
}
