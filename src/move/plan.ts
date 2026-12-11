import { lstat, open, readdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { readUserSetup } from '../fit/setup.ts';
import { errorCode, MAX_WALK_DEPTH } from '../inspect/fs-safe.ts';
import type { ListedPiece } from '../inspect/types.ts';
import { entryHash } from '../take/apply.ts';
import { looksLikeKey, MAX_PIECE_BYTES, MAX_PIECE_FILES, Refused, sha256 } from '../take/source.ts';
import { isInside, writeProblem } from '../take/target.ts';
import type { FileKind, Refusal } from '../take/types.ts';
import { hashOf, removalProblem } from '../take/undo.ts';
import { READ_FLAGS } from '../take/write.ts';
import { ASIDE_DIR, MOVED_FILE, readMoveRecord, type MoveEntry, type MoveRecord } from './record.ts';

/** A piece of `~/.claude` named on the command line: `kind:name`, where a rule may keep its subfolder. */
export interface MoveSpec {
  kind: FileKind;
  name: string;
  text: string;
}

const MOVE_SPEC = /^(skill|command|agent|rule):([\w.@+][\w.@+:/-]*)$/;
const KINDS: readonly FileKind[] = ['skill', 'command', 'agent', 'rule'];
const KIND_DIR: Record<FileKind, string> = { skill: 'skills', command: 'commands', agent: 'agents', rule: 'rules' };
/** File names that may hold secrets or history; they never go into a project, whose `.claude` is often committed. */
const SENSITIVE_NAME = /^\.(?!DS_Store$)|\.(pem|key|p12|pfx)$|^id_|credential|secret|^node_modules$/i;
/** Text that looks like a password or a login: a URL with one, an assignment, an Authorization value. */
export const CREDENTIAL_LIKE = /:\/\/[^/\s:@]+:[^/\s@]+@|\b(?:password|passwd|pwd|secret|api[_-]?key)\s*[:=]\s*['"]?[^\s'"]{4,}|authorization:\s*(?:bearer|basic)\s+\S{8,}/i;

export function parseMoveSpec(text: string): MoveSpec | { error: string } {
  const match = MOVE_SPEC.exec(text);
  const kind = KINDS.find((k) => k === match?.[1]);
  const name = match?.[2];
  if (kind === undefined || name === undefined || name.split('/').some((part) => part === '' || part === '.' || part === '..')) {
    return { error: `Not a piece of ~/.claude: ${text}. Write kind:name (skill, command, agent or rule); a rule may keep its folder, as rule:lang/rust.` };
  }
  return { kind, name, text };
}

export interface MoveFile {
  /** Where it is now, in `~/.claude`. */
  from: string;
  /** Where it is set aside. */
  aside: string;
  sha256: string;
  bytes: number;
  mode: number;
}

export interface MovePiece {
  spec: string;
  kind: FileKind;
  name: string;
  /** Its folder (skill) or file, relative to `~/.claude`. */
  place: string;
  files: MoveFile[];
  /** The copies written into each project: each new file, the file it copies, and its hash. */
  copies: Array<{ project: string; files: Array<{ path: string; from: string; sha256: string }> }>;
}

export interface MovePlan {
  /** `~/.claude`. */
  base: string;
  /** Projects the pieces are copied into; empty when they are only set aside. */
  projects: string[];
  /** The folder the pieces are set aside in. */
  aside: string;
  record: string;
  recordHash: string;
  pieces: MovePiece[];
  refused: Refusal[];
  warnings: string[];
  fingerprint: string;
}

export interface BuiltMove {
  plan: MovePlan;
  /** The bytes of each file as planned, by its path in `~/.claude`. */
  contents: Map<string, Buffer>;
}

/** Whether a project folder is `~/.claude`, inside it, or holds it. */
const clashes = (base: string, project: string): boolean => isInside(base, project) || isInside(project, base);

/** Where a listed piece lives, relative to `~/.claude`: its folder for a skill, its file otherwise. */
export const placeOf = (piece: ListedPiece): string => (piece.kind === 'skill' ? path.dirname(piece.path) : piece.path);
/** The name a piece answers to besides its listed name: its folder or file name, and a rule's path in `rules/`. */
const keysOf = (rel: string): string[] => {
  const noExt = rel.replace(/\.md$/i, '');
  return [path.basename(noExt), noExt.split(path.sep).slice(1).join('/')];
};
/** Sorted, so the plan and its fingerprint do not depend on the order the file system lists a folder in. */
const byName = (a: { name: string }, b: { name: string }): number => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

function find(pieces: readonly ListedPiece[], spec: MoveSpec): ListedPiece {
  const ofKind = pieces.filter((p) => p.kind === spec.kind);
  // By listed name or by folder or file name, together: two pieces answering to the name is a refusal, not a guess.
  const matches = ofKind.filter((p) => p.name === spec.name || keysOf(placeOf(p)).includes(spec.name));
  const first = matches[0];
  if (first === undefined) throw new Refused(`no ${spec.kind} named ${spec.name} in ~/.claude`);
  if (matches.length > 1) throw new Refused(`several pieces match (${matches.map((m) => m.path).join(', ')}); name it by its folder or file`);
  return first;
}

/** Every file of a piece, refusing links and anything that is not a plain file, within the take caps. */
async function walk(dir: string, depth: number, out: string[]): Promise<void> {
  for (const entry of (await readdir(dir, { withFileTypes: true })).sort(byName)) {
    const full = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) throw new Refused(`${full} is a link; move this piece by hand`);
    if (entry.isDirectory()) {
      if (depth >= MAX_WALK_DEPTH) throw new Refused(`${full} is nested too deep`);
      await walk(full, depth + 1, out);
    } else if (entry.isFile()) out.push(full);
    else throw new Refused(`${full} is not a regular file`);
    if (out.length > MAX_PIECE_FILES) throw new Refused(`it has more than ${MAX_PIECE_FILES} files`);
  }
}

async function readFile(file: string): Promise<{ bytes: Buffer; mode: number }> {
  let handle;
  try {
    handle = await open(file, READ_FLAGS);
  } catch (err) {
    if (errorCode(err) === 'ELOOP') throw new Refused(`${file} is a link; move it by hand`);
    throw err;
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new Refused(`${file} is not a regular file`);
    if (info.size > MAX_PIECE_BYTES) throw new Refused(`${file} is too large`);
    return { bytes: await handle.readFile(), mode: info.mode & 0o777 };
  } finally {
    await handle.close();
  }
}

interface Input {
  base: string;
  projects: string[];
  aside: string;
  contents: Map<string, Buffer>;
}

/**
 * The files of a piece of `~/.claude` (its folder for a skill), read without following links and within the take
 * caps. With `shared`, the files are going somewhere others may see (a project, a bundle): files named like secrets
 * and text that looks like a key are refused.
 */
export async function readPieceFiles(base: string, rel: string, kind: FileKind, shared: boolean): Promise<Array<{ from: string; bytes: Buffer; mode: number }>> {
  const place = path.join(base, rel);
  const problem = await writeProblem(base, place, true);
  if (problem !== null && !problem.exists) throw new Refused(problem.message);
  if ((await lstat(place)).isSymbolicLink()) throw new Refused(`${place} is a link; move this piece by hand`);
  const paths: string[] = [];
  if (kind === 'skill') await walk(place, 1, paths);
  else paths.push(place);
  let total = 0;
  const out: Array<{ from: string; bytes: Buffer; mode: number }> = [];
  for (const from of paths) {
    const { bytes, mode } = await readFile(from);
    total += bytes.length;
    if (total > MAX_PIECE_BYTES) throw new Refused('it is larger than anything bagcheck moves');
    // Every folder on the way counts too: a `.git` inside a skill holds its remote, often with a login.
    if (shared && path.relative(base, from).split(path.sep).some((part) => SENSITIVE_NAME.test(part))) throw new Refused(`${from} is named like a file that holds secrets or history, and where it goes may be shared or committed; move it by hand if it does not`);
    if (shared && (looksLikeKey(bytes.toString('utf8')) || CREDENTIAL_LIKE.test(bytes.toString('utf8')))) throw new Refused(`${from} looks like it holds a key or a password, and where it goes may be shared or committed; move it by hand if it does not`);
    out.push({ from, bytes, mode });
  }
  return out;
}

async function planPiece(input: Input, listed: readonly ListedPiece[], spec: MoveSpec): Promise<MovePiece> {
  const piece = find(listed, spec);
  const read = await readPieceFiles(input.base, placeOf(piece), spec.kind, input.projects.length > 0);
  const files: MoveFile[] = read.map((f) => ({ from: f.from, aside: path.join(input.aside, path.relative(input.base, f.from)), sha256: sha256(f.bytes), bytes: f.bytes.length, mode: f.mode }));
  const contents = new Map(read.map((f) => [f.from, f.bytes]));
  const copies: MovePiece['copies'] = [];
  for (const project of input.projects) {
    const projectBase = path.join(project, '.claude');
    const targets = files.map((f) => ({ path: path.join(projectBase, path.relative(input.base, f.from)), from: f.from, sha256: f.sha256 }));
    for (const target of targets) {
      const where = await writeProblem(projectBase, target.path, false);
      if (where !== null) throw new Refused(where.exists ? `${target.path} already exists; bagcheck never overwrites` : where.message);
    }
    copies.push({ project, files: targets });
  }
  for (const [from, bytes] of contents) input.contents.set(from, bytes);
  return { spec: spec.text, kind: spec.kind, name: piece.name, place: placeOf(piece), files, copies };
}

export interface MoveOptions {
  home: string;
  specs: readonly MoveSpec[];
  /** Absolute project folders; empty to only set the pieces aside. */
  projects: readonly string[];
}

/** Plans copying pieces of `~/.claude` into projects (or none) and setting the originals aside. Writes nothing. */
export async function buildMove(opts: MoveOptions): Promise<BuiltMove> {
  const base = path.join(opts.home, '.claude');
  const record = path.join(base, MOVED_FILE);
  const current = await readMoveRecord(record);
  const recordHash = entryHash(current);
  // Real paths: two names for one folder are one project, and a link to the home folder is the home folder.
  const projects = [...new Set(await Promise.all(opts.projects.map((p) => realpath(path.resolve(p)))))];
  const realBase = await realpath(base).catch(() => base);
  const inHome = projects.find((p) => clashes(base, p) || clashes(realBase, p));
  if (inHome !== undefined) throw new Error(`${inHome} is ~/.claude or holds it; move pieces into a project folder`);
  const id = `${current.serial + 1}-${sha256(JSON.stringify({ recordHash, specs: opts.specs.map((s) => s.text), projects })).slice(0, 8)}`;
  const aside = path.join(base, ASIDE_DIR, id);
  const asideProblem = await writeProblem(base, aside, true);
  if (asideProblem !== null) throw new Error(asideProblem.exists ? `${aside} already exists; move it out of the way and run this again` : asideProblem.message);
  const { setup } = await readUserSetup(opts.home);
  const listed = [...setup.user.skills, ...setup.user.commands, ...setup.user.agents, ...setup.user.rules];
  const input: Input = { base, projects, aside, contents: new Map() };
  const pieces: MovePiece[] = [];
  const refused: Refusal[] = [];
  for (const spec of opts.specs) {
    try {
      const piece = await planPiece(input, listed, spec);
      if (pieces.some((p) => p.place === piece.place)) throw new Refused('another --piece already names it');
      pieces.push(piece);
    } catch (err) {
      if (!(err instanceof Refused)) throw err;
      refused.push({ spec: spec.text, reason: err.message });
    }
  }
  const warnings = projects.length > 0 ? ["A project's .claude is often committed: check the copies before you commit them."] : [];
  const plan: Omit<MovePlan, 'fingerprint'> = { base, projects, aside, record, recordHash, pieces, refused, warnings };
  return { plan: { ...plan, fingerprint: sha256(JSON.stringify(plan)) }, contents: input.contents };
}

export interface MoveUndoPiece {
  spec: string;
  kind: FileKind;
  name: string;
  /** Files put back into `~/.claude` from where they were set aside. */
  restore: Array<{ path: string; aside: string; sha256: string }>;
  /** Copies removed from projects, with the project's `.claude`. */
  remove: Array<{ path: string; sha256: string; root: string }>;
  /** Copies already gone. */
  gone: string[];
}

export interface MoveUndoPlan {
  base: string;
  record: string;
  recordHash: string;
  pieces: MoveUndoPiece[];
  refused: Refusal[];
  fingerprint: string;
}

export interface BuiltMoveUndo {
  plan: MoveUndoPlan;
  remaining: MoveRecord;
}

const entryMatches = (entry: MoveEntry, spec: MoveSpec): boolean =>
  entry.kind === spec.kind && (entry.name === spec.name || keysOf(entry.place).includes(spec.name));

/**
 * Plans undoing moves from the record. The record is a file in `~/.claude`; it is still checked like any record:
 * originals go back only into free places of the piece folders, only from the aside folder, and copies are removed
 * only from piece folders of a project's `.claude`, only while they hash as written.
 */
async function planUndoEntry(base: string, spec: MoveSpec, entry: MoveEntry): Promise<MoveUndoPiece> {
  const piece: MoveUndoPiece = { spec: spec.text, kind: entry.kind, name: entry.name, restore: [], remove: [], gone: [] };
  const asideRoot = path.join(base, ASIDE_DIR);
  if (entry.files.length > MAX_PIECE_FILES) throw new Refused('the record lists more files than bagcheck ever moves for one piece');
  // Everything is checked against where a move of this piece would have put it, never taken from the record alone.
  const place = path.join(base, entry.place);
  if (path.resolve(place) !== place || path.relative(base, place).split(path.sep)[0] !== KIND_DIR[entry.kind]) throw new Refused(`the record names ${entry.place}, which is not a ${entry.kind} of ~/.claude`);
  for (const file of entry.files) {
    const shape = await removalProblem(base, file.path, 'user');
    if (shape !== null) throw new Refused(shape);
    if (!(file.path === place || (entry.kind === 'skill' && isInside(place, file.path)))) throw new Refused(`the record names ${file.path}, which is not part of ${entry.place}`);
    const asideWay = await writeProblem(base, file.aside, true);
    if (asideWay !== null && !asideWay.exists) throw new Refused(asideWay.message);
    const free = await writeProblem(base, file.path, true);
    if (free !== null) throw new Refused(free.exists ? `${file.path} is back in its place already; remove it first, or leave the move as it is` : free.message);
    if (path.resolve(file.aside) !== file.aside || !isInside(asideRoot, file.aside) || file.aside === asideRoot) throw new Refused(`the record names ${file.aside}, outside ${asideRoot}`);
    const now = await hashOf(file.aside);
    if (now === null) throw new Refused(`${file.aside} is gone; the piece cannot be put back`);
    if (now !== file.sha256) throw new Refused(`${file.aside} changed since it was set aside`);
    piece.restore.push({ path: file.path, aside: file.aside, sha256: file.sha256 });
  }
  const realBase = await realpath(base).catch(() => base);
  for (const copy of entry.copies) {
    if (path.resolve(copy.project) !== copy.project || clashes(base, copy.project) || clashes(realBase, copy.project)) throw new Refused(`the record names ${copy.project}, which is not a project folder`);
    const projectBase = path.join(copy.project, '.claude');
    const expected = new Set(entry.files.map((f) => path.join(projectBase, path.relative(base, f.path))));
    for (const file of copy.files) {
      if (!expected.has(file.path)) throw new Refused(`the record names ${file.path}, which is not a copy of this piece`);
      const problem = await removalProblem(projectBase, file.path, 'project');
      if (problem !== null) throw new Refused(problem);
      const now = await hashOf(file.path);
      if (now === null) piece.gone.push(file.path);
      else if (now !== file.sha256) throw new Refused(`${file.path} changed since it was copied; remove it yourself if you want it gone, then run this again`);
      else piece.remove.push({ ...file, root: projectBase });
    }
  }
  return piece;
}

export async function buildMoveUndo(opts: { home: string; specs: readonly MoveSpec[] }): Promise<BuiltMoveUndo> {
  const base = path.join(opts.home, '.claude');
  const record = path.join(base, MOVED_FILE);
  const current = await readMoveRecord(record);
  const pieces: MoveUndoPiece[] = [];
  const refused: Refusal[] = [];
  const undone = new Set<MoveEntry>();
  for (const spec of opts.specs) {
    try {
      const all = current.moves.filter((e) => entryMatches(e, spec));
      const pending = all.filter((e) => !undone.has(e));
      const entry = pending[0];
      if (entry === undefined) throw new Refused(all.length > 0 ? 'another --piece already names it' : `nothing moved by that name is in ${record}`);
      if (pending.length > 1) throw new Refused('several moves answer to that name; put them back by hand');
      pieces.push(await planUndoEntry(base, spec, entry));
      undone.add(entry);
    } catch (err) {
      if (!(err instanceof Refused)) throw err;
      refused.push({ spec: spec.text, reason: err.message });
    }
  }
  const plan: Omit<MoveUndoPlan, 'fingerprint'> = { base, record, recordHash: entryHash(current), pieces, refused };
  return { plan: { ...plan, fingerprint: sha256(JSON.stringify(plan)) }, remaining: { ...current, moves: current.moves.filter((e) => !undone.has(e)) } };
}
