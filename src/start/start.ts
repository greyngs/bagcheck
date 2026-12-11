import { lstat, realpath, stat } from 'node:fs/promises';
import { errorCode } from '../inspect/fs-safe.ts';
import { within } from '../review/by-project.ts';
import path from 'node:path';
import { STACKS, type Stack } from '../fit/keywords.ts';
import { readProjectScope } from '../fit/setup.ts';
import { detectStacks, withImplied } from '../fit/stacks.ts';
import type { FitOptions } from '../fit/types.ts';
import { reviewSetup } from '../review/review.ts';
import type { ReviewItem, ReviewWindow } from '../review/types.ts';
import { suggest, type Suggestion } from '../suggest/suggest.ts';
import { detectCommands, draftClaudeMd, type DetectedCommand } from './claude-md.ts';
import type { FileKind } from '../take/types.ts';

/** Most pieces of each list; a kit is meant to be small, and Claude picks from these. */
const MAX_PIECES = 40;
const MAX_PLUGINS = 10;

export interface StartOptions extends FitOptions {
  /** The new project's folder; it may be empty. */
  target: string;
  /** Stacks the user says the project will use, added to those its files show. */
  stacks: readonly Stack[];
  /** A marketplace folder for plugin suggestions; the official marketplace's copy by default. */
  from: string | null;
}

/** A project of the user's that shares stacks with the new one. */
export interface Sibling {
  path: string;
  stacks: Stack[];
  /** The stacks it shares with the new project. */
  shared: Stack[];
  /** Its CLAUDE.md files, for Claude to borrow conventions from with the user's yes. */
  instructions: string[];
}

/** A piece in a sibling project's `.claude` that the new project could take. */
export interface KitPiece {
  kind: FileKind;
  name: string;
  /** The sibling project it lives in. */
  project: string;
  /** The folder `take` reads it from (the sibling's `.claude`), and the spec that names it there. */
  source: string;
  spec: string;
  stacks: Stack[];
  tokensPerTurn: number | null;
  /** Calls in that project's sessions; null for rules, which leave no trace by name. */
  uses: number | null;
  /** Other siblings with a piece of the same kind and name. */
  alsoIn: string[];
}

/** A piece of the user scope that already reaches the new project: nothing to take. */
export interface HavePiece {
  kind: ReviewItem['kind'];
  name: string;
  stacks: Stack[];
  tokensPerTurn: number | null;
  uses: number | null;
  /** Sibling projects whose sessions called it. */
  usedInSiblings: string[];
}

export interface StartReport {
  target: {
    path: string;
    /** Stacks its files show, plus those given. */
    stacks: Stack[];
    /** Stacks given with --stack. */
    declared: Stack[];
    /** Whether it has a CLAUDE.md (in its root or in .claude). */
    hasInstructions: boolean;
    /** Commands its files show (install, build, test, lint…). */
    commands: DetectedCommand[];
    /** A first CLAUDE.md from its stacks and commands; null when it has one. */
    claudeMdDraft: string | null;
    /** Pieces already in its .claude, as `kind:name`. */
    own: string[];
  };
  window: ReviewWindow;
  siblings: Sibling[];
  /** Pieces of sibling projects that fit the new one, about its stacks first, then by uses. */
  pieces: KitPiece[];
  /** User-scope pieces and plugins already on everywhere that are about the new project's stacks, or no stack. */
  have: HavePiece[];
  /** Marketplace plugins for its stacks the user does not have; null when the marketplace could not be read. */
  plugins: Suggestion[] | null;
  warnings: string[];
}

const FILE_KINDS: ReadonlySet<string> = new Set<FileKind>(['skill', 'command', 'agent', 'rule']);
const isFileKind = (kind: string): kind is FileKind => FILE_KINDS.has(kind);

/**
 * The folder's own CLAUDE.md files, in its root or in .claude. Only regular files are listed for reading; with
 * `anyKind`, a link or folder of that name counts too (it is taken, so no new CLAUDE.md can go there).
 */
async function claudeMdFiles(dir: string, warnings: string[], anyKind = false): Promise<string[]> {
  const found: string[] = [];
  for (const file of ['CLAUDE.md', path.join('.claude', 'CLAUDE.md')].map((f) => path.join(dir, f))) {
    try {
      const info = await lstat(file);
      if (info.isFile() || anyKind) found.push(file);
      else warnings.push(`${file} is not a regular file; it was not read.`);
    } catch (err) {
      if (errorCode(err) !== 'ENOENT') warnings.push(`${file} could not be checked (${errorCode(err) ?? 'error'}).`);
    }
  }
  return found;
}

/** Parses a stack name given by the user. */
export function parseStack(text: string): Stack | null {
  const lower = text.toLowerCase();
  return STACKS.find((s) => s === lower) ?? null;
}

/** A piece about no stack fits anywhere; else at least one of its stacks must be the project's. */
const fits = (stacks: readonly Stack[], target: ReadonlySet<Stack>): boolean => stacks.length === 0 || stacks.some((s) => target.has(s));

const about = (item: Pick<ReviewItem, 'stacks'>, target: ReadonlySet<Stack>): number => Number(item.stacks.some((s) => target.has(s)));

/** Sibling pieces that fit, one per kind and name (the most used), the rest named in `alsoIn`. */
function kitPieces(items: readonly ReviewItem[], siblings: readonly Sibling[], target: ReadonlySet<Stack>, own: ReadonlySet<string>): KitPiece[] {
  const byKey = new Map<string, KitPiece>();
  const ordered = [...items].sort((a, b) => (b.uses ?? -1) - (a.uses ?? -1));
  for (const item of ordered) {
    if (!isFileKind(item.kind) || !item.origin.startsWith('project:') || !fits(item.stacks, target)) continue;
    const project = item.origin.slice('project:'.length);
    if (!siblings.some((s) => s.path === project)) continue;
    const key = `${item.kind}:${item.name}`;
    if (own.has(key)) continue;
    const known = byKey.get(key);
    if (known !== undefined) {
      known.alsoIn.push(project);
      continue;
    }
    byKey.set(key, {
      kind: item.kind,
      name: item.name,
      project,
      source: path.join(project, '.claude'),
      spec: key,
      stacks: item.stacks,
      tokensPerTurn: item.tokensPerTurn,
      uses: item.uses,
      alsoIn: [],
    });
  }
  return [...byKey.values()].sort((a, b) => about(b, target) - about(a, target) || (b.uses ?? -1) - (a.uses ?? -1) || a.spec.localeCompare(b.spec));
}

function havePieces(items: readonly ReviewItem[], siblings: readonly Sibling[], target: ReadonlySet<Stack>): HavePiece[] {
  const siblingPaths = new Set(siblings.map((s) => s.path));
  return items
    .filter((i) => (i.origin === 'user' || i.kind === 'plugin') && i.place.where !== 'project' && fits(i.stacks, target))
    .map((i) => ({ kind: i.kind, name: i.name, stacks: i.stacks, tokensPerTurn: i.tokensPerTurn, uses: i.uses, usedInSiblings: i.usedIn.filter((p) => siblingPaths.has(p)) }))
    .sort((a, b) => about(b, target) - about(a, target) || (b.uses ?? -1) - (a.uses ?? -1) || a.name.localeCompare(b.name));
}

/**
 * What a new project could start with: pieces of the user's projects of the same stacks (with how much they were
 * used there), what the user scope already brings, and marketplace plugins for its stacks. Reads files only.
 */
export async function startProposal(opts: StartOptions): Promise<StartReport> {
  const given = path.resolve(opts.cwd, opts.target);
  let target: string;
  try {
    // Projects are kept as real paths; so must the target be, or it would be its own sibling.
    target = await realpath(given);
    if (!(await stat(target)).isDirectory()) throw new Error(`Not a folder: ${given}`);
  } catch (err) {
    if (errorCode(err) === 'ENOENT') throw new Error(`Not a folder: ${given}`);
    throw err;
  }
  const detected = await detectStacks(target);
  const stacks = withImplied([...detected.stacks, ...opts.stacks]);
  const targetSet = new Set(stacks);
  const { scope, warnings: scopeWarnings } = await readProjectScope(target, []);
  const own = new Set([...scope.skills, ...scope.commands, ...scope.agents, ...scope.rules].map((p) => `${p.kind}:${p.name}`));

  const review = await reviewSetup(opts);
  const warnings = [...detected.warnings, ...scopeWarnings, ...review.warnings];
  // A project holding the target already reaches it: its pieces are not to take, and it is not a sibling.
  for (const p of review.projects.filter((p) => p.path !== target && within(target, p.path))) {
    warnings.push(`${p.path} holds this folder: its .claude already applies here, so its pieces are not offered.`);
  }
  const matching = review.projects
    .filter((p) => !within(target, p.path))
    .map((p) => ({ path: p.path, stacks: p.stacks, shared: withImplied(p.stacks).filter((s) => targetSet.has(s)) }))
    .filter((p) => p.shared.length > 0)
    .sort((a, b) => b.shared.length - a.shared.length || a.path.localeCompare(b.path));
  const siblings: Sibling[] = [];
  for (const p of matching) siblings.push({ ...p, instructions: await claudeMdFiles(p.path, warnings) });
  const commands = await detectCommands(target);
  warnings.push(...commands.warnings);
  const hasInstructions = (await claudeMdFiles(target, warnings, true)).length > 0;

  if (stacks.length === 0) warnings.push('No stack found in the folder and none given: name them with --stack to match projects and plugins.');
  const pieces = kitPieces(review.items, siblings, targetSet, own);
  const have = havePieces(review.items, siblings, targetSet);
  if (pieces.length > MAX_PIECES) warnings.push(`${pieces.length} pieces of sibling projects fit; the ${MAX_PIECES} best are listed.`);
  if (have.length > MAX_PIECES) warnings.push(`${have.length} pieces you have already fit; the ${MAX_PIECES} best are listed.`);

  let plugins: Suggestion[] | null = null;
  if (stacks.length > 0) {
    try {
      const found = await suggest({ ...opts, projects: [target], from: opts.from, category: null, stacks });
      plugins = found.forStacks.slice(0, MAX_PLUGINS);
      // The new folder may have no marker yet; its stacks were given, so that warning says nothing new.
      warnings.push(...found.warnings.filter((w) => !w.includes('no stack marker found')));
    } catch (err) {
      warnings.push(`Plugin suggestions were left out: ${err instanceof Error ? err.message : 'the marketplace could not be read'}`);
    }
  }

  return {
    target: {
      path: target,
      stacks,
      declared: [...new Set(opts.stacks)].sort(),
      hasInstructions,
      commands: commands.commands,
      claudeMdDraft: hasInstructions ? null : draftClaudeMd(target, stacks, commands.commands),
      own: [...own].sort(),
    },
    window: review.window,
    siblings,
    pieces: pieces.slice(0, MAX_PIECES),
    have: have.slice(0, MAX_PIECES),
    plugins,
    warnings: [...new Set(warnings)],
  };
}
