import { randomUUID } from 'node:crypto';
import { lstat, readdir, rename, rm, rmdir } from 'node:fs/promises';
import path from 'node:path';
import { errorCode } from '../inspect/fs-safe.ts';
import { entryHash } from '../take/apply.ts';
import { makeDirs, writeProblem } from '../take/target.ts';
import { hashOf, moveBack, pruneEmpty, removalProblem } from '../take/undo.ts';
import { sha256 } from '../take/source.ts';
import { createFile, removeCreated, rollbackError, writeRecord, type Created } from '../take/write.ts';
import type { BuiltMove, BuiltMoveUndo } from './plan.ts';
import { ASIDE_DIR, readMoveRecord } from './record.ts';

const changed = (file: string): Error => new Error(`${file} changed since the plan; run it again without --apply and check it`);

/** Moves a file to a place that must be free, checking it is still the one planned, before and after. */
async function moveChecked(from: string, to: string, hash: string, moved: Array<{ from: string; to: string }>): Promise<void> {
  if ((await hashOf(from)) !== hash) throw changed(from);
  try {
    await lstat(to);
    throw new Error(`${to} already exists; bagcheck never overwrites`);
  } catch (err) {
    if (errorCode(err) !== 'ENOENT') throw err;
  }
  await rename(from, to);
  moved.push({ from, to });
  // A file swapped in between the check and the move goes back.
  if ((await hashOf(to)) !== hash) throw new Error(`${from} changed while it was being moved`);
}

/** Puts moved files back, newest first; returns those it could not. */
async function putBack(moved: ReadonlyArray<{ from: string; to: string }>): Promise<string[]> {
  const notBack: string[] = [];
  for (const m of [...moved].reverse()) {
    try {
      if (!(await moveBack(m.from, m.to))) notBack.push(`${m.from} (something new is in its place; the file is in ${m.to})`);
    } catch {
      notBack.push(`${m.from} (it is in ${m.to})`);
    }
  }
  return notBack;
}

/** Removes the empty folders under dir, deepest first, and dir itself if it ends empty. Never follows a link. */
async function removeEmptyTree(dir: string): Promise<void> {
  try {
    if (!(await lstat(dir)).isDirectory()) return;
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) await removeEmptyTree(path.join(dir, entry.name));
    }
    await rmdir(dir);
  } catch {
    // Not empty, or gone: leave it.
  }
}

async function checkRecord(base: string, record: string, hash: string): Promise<void> {
  const problem = await writeProblem(base, record, true);
  if (problem !== null && !problem.exists) throw new Error(problem.message);
  if (entryHash(await readMoveRecord(record)) !== hash) throw changed(record);
}

/**
 * Applies a move: writes the copies into each project (new files only), sets the originals aside under
 * `~/.claude/bagcheck/aside/`, and records it. If anything fails, the originals go back and the copies are removed.
 */
export async function applyMove(built: BuiltMove, now: Date): Promise<{ copied: string[]; setAside: string[] }> {
  const { plan, contents } = built;
  await checkRecord(plan.base, plan.record, plan.recordHash);
  const created: Created = { files: [], dirs: [] };
  const moved: Array<{ from: string; to: string }> = [];
  try {
    for (const piece of plan.pieces) {
      for (const copy of piece.copies) {
        const projectBase = path.join(copy.project, '.claude');
        for (const target of copy.files) {
          const file = piece.files.find((f) => f.from === target.from);
          const bytes = contents.get(target.from);
          if (file === undefined || bytes === undefined || sha256(bytes) !== target.sha256) throw new Error(`No planned content for ${target.path}`);
          const problem = await writeProblem(projectBase, target.path, false);
          if (problem !== null) throw new Error(problem.message);
          await makeDirs(projectBase, path.dirname(target.path), created.dirs);
          await createFile(target.path, bytes, file.mode, created, true);
        }
      }
    }
    for (const file of plan.pieces.flatMap((p) => p.files)) {
      const problem = await removalProblem(plan.base, file.from, 'user');
      if (problem !== null) throw new Error(problem);
      await makeDirs(plan.base, path.dirname(file.aside), created.dirs);
      await moveChecked(file.from, file.aside, file.sha256, moved);
    }
    const record = await readMoveRecord(plan.record);
    const entries = plan.pieces.map((p) => ({
      kind: p.kind,
      name: p.name,
      place: p.place,
      movedAt: now.toISOString(),
      files: p.files.map((f) => ({ path: f.from, sha256: f.sha256, aside: f.aside })),
      copies: p.copies.map((c) => ({ project: c.project, files: c.files.map((f) => ({ path: f.path, sha256: f.sha256 })) })),
    }));
    await writeRecord(plan.base, plan.record, { ...record, serial: record.serial + 1, moves: [...record.moves, ...entries] }, true, created);
  } catch (err) {
    const notBack = await putBack(moved);
    const left = await removeCreated({ files: created.files, dirs: notBack.length > 0 ? [] : created.dirs });
    throw rollbackError(err, [...left, ...notBack], []);
  }
  await pruneEmpty(plan.base, moved.map((m) => m.from));
  return { copied: plan.pieces.flatMap((p) => p.copies.flatMap((c) => c.files.map((f) => f.path))), setAside: moved.map((m) => m.from) };
}

/**
 * Undoes moves: the copies in projects are moved into a folder of their own, the originals put back in `~/.claude`,
 * and the record rewritten; only then are the copies deleted. If anything fails before that, all goes back.
 */
export async function applyMoveUndo(built: BuiltMoveUndo): Promise<{ restored: string[]; removed: string[]; leftover: string[] }> {
  const { plan, remaining } = built;
  await checkRecord(plan.base, plan.record, plan.recordHash);
  const created: Created = { files: [], dirs: [] };
  const stashed: Array<{ from: string; to: string }> = [];
  const restored: Array<{ from: string; to: string }> = [];
  const stashes = new Map<string, string>();
  try {
    for (const [i, file] of plan.pieces.flatMap((p) => p.remove).entries()) {
      const root = file.root;
      const problem = await removalProblem(root, file.path, 'project');
      if (problem !== null) throw new Error(problem);
      let stash = stashes.get(root);
      if (stash === undefined) {
        stash = path.join(root, 'bagcheck', `undo-${randomUUID()}`);
        await makeDirs(root, stash, created.dirs);
        stashes.set(root, stash);
      }
      await moveChecked(file.path, path.join(stash, String(i)), file.sha256, stashed);
    }
    for (const file of plan.pieces.flatMap((p) => p.restore)) {
      const problem = await writeProblem(plan.base, file.path, true);
      if (problem !== null) throw new Error(problem.message);
      const asideWay = await writeProblem(plan.base, file.aside, true);
      if (asideWay !== null && !asideWay.exists) throw new Error(asideWay.message);
      await makeDirs(plan.base, path.dirname(file.path), created.dirs);
      // Moved from the aside folder back to its place: `restored` holds it as aside → place.
      await moveChecked(file.aside, file.path, file.sha256, restored);
    }
    await writeRecord(plan.base, plan.record, remaining, true, created);
  } catch (err) {
    const notBack = [...(await putBack(restored)), ...(await putBack(stashed))];
    const left = await removeCreated({ files: created.files, dirs: notBack.length > 0 ? [] : created.dirs });
    throw rollbackError(err, [...left, ...notBack], []);
  }
  const leftover: string[] = [];
  for (const stash of stashes.values()) {
    try {
      await rm(stash, { recursive: true, force: true });
      // The `bagcheck` folder made for it goes too, if nothing else is in it.
      await rmdir(path.dirname(stash)).catch(() => undefined);
    } catch {
      leftover.push(stash);
    }
  }
  for (const root of stashes.keys()) await pruneEmpty(root, stashed.map((m) => m.from).filter((f) => f.startsWith(root + path.sep)));
  const asideRoot = path.join(plan.base, ASIDE_DIR);
  const asideDirs = new Set(restored.map((m) => path.join(asideRoot, path.relative(asideRoot, m.from).split(path.sep)[0] ?? '')));
  for (const dir of asideDirs) await removeEmptyTree(dir);
  return { restored: restored.map((m) => m.to), removed: stashed.map((m) => m.from), leftover };
}
