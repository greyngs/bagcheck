import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { createReader } from '../inspect/fs-safe.ts';
import { inspectPath, readJson } from '../inspect/inspect.ts';
import { lookup, sha256 } from '../take/source.ts';
import { isInside } from '../take/target.ts';
import { applyPlan } from '../take/apply.ts';
import { buildPlan, parseSpec } from '../take/plan.ts';
import type { BuiltPlan, PieceSpec, TakePlan, TakeScope } from '../take/types.ts';
import { Bundle, BUNDLE_FILE } from './bundle.ts';

/** More pieces than any real setup carries in one group. */
const MAX_GROUP_PIECES = 2000;

export interface UnpackOptions {
  bundle: string;
  home: string;
  /** Profile folder → the project on this machine it goes to. */
  profiles: ReadonlyMap<string, string>;
}

export interface UnpackGroup {
  folder: string;
  scope: TakeScope;
  /** The home folder for the base, the project folder for a profile. */
  dir: string;
  plan: TakePlan;
  /** Pieces in the folder whose names cannot be written as a spec. */
  unnamed: string[];
}

export interface UnpackPlan {
  bundle: string;
  groups: UnpackGroup[];
  /** Where each group goes: `~/.claude` for the base, a project for a profile. */
  targets: Array<{ folder: string; dir: string }>;
  /** Groups asked for that are not recreated, and why. */
  notes: string[];
  /** Profiles with no --profile given: listed, not recreated. */
  unmapped: Array<{ folder: string; stacks: string[]; projects: string[] }>;
  plugins: Bundle['plugins'];
  mcp: Bundle['mcp'];
  skipped: Bundle['skipped'];
  fingerprint: string;
}

export interface BuiltUnpack {
  plan: UnpackPlan;
  /** Each group's take plan, by folder. */
  built: Array<{ folder: string; built: BuiltPlan }>;
}

/** Every skill, command, subagent and rule in a group folder, as take specs. */
async function specsOf(folder: string): Promise<{ specs: PieceSpec[]; unnamed: string[] }> {
  const inspection = await inspectPath(folder);
  const plugin = inspection.plugins[0];
  if (plugin === undefined) return { specs: [], unnamed: [] };
  const specs: PieceSpec[] = [];
  const unnamed: string[] = [];
  const pieces = [...plugin.skills, ...plugin.commands, ...plugin.agents, ...plugin.rules];
  if (pieces.length > MAX_GROUP_PIECES) throw new Error(`${folder} holds ${pieces.length} pieces, more than a setup has; it was not read`);
  for (const piece of pieces) {
    const spec = parseSpec(`${piece.kind}:${piece.name}`);
    if ('error' in spec) unnamed.push(piece.path);
    else specs.push(spec);
  }
  return { specs, unnamed };
}

/** Each profile goes to its own project, never into the home folder or `~/.claude`. */
async function checkProjects(home: string, profiles: ReadonlyMap<string, string>): Promise<void> {
  const realHome = await realpath(home).catch(() => home);
  const seen = new Map<string, string>();
  for (const [name, dir] of profiles) {
    const real = await realpath(dir);
    if (real === realHome || isInside(path.join(realHome, '.claude'), real) || isInside(real, path.join(realHome, '.claude'))) throw new Error(`${dir} is your home folder or ~/.claude; a profile goes to a project`);
    const other = seen.get(real);
    if (other !== undefined) throw new Error(`${other} and ${name} both go to ${dir}; give each profile its own project, or recreate them one at a time`);
    seen.set(real, name);
  }
}

/**
 * Plans recreating a bundle made by `pack`: the base into `~/.claude`, each profile given with --profile into its
 * project, through take's plan (new files only, recorded in taken.json, so `take --undo` removes them). The bundle
 * comes from another machine and is read as untrusted, like a plugin. Writes nothing.
 */
export async function buildUnpack(opts: UnpackOptions): Promise<BuiltUnpack> {
  const reader = await createReader(opts.bundle);
  const parsed = Bundle.safeParse(await readJson(reader, BUNDLE_FILE));
  if (!parsed.success) throw new Error(`${path.join(reader.root, BUNDLE_FILE)} is missing or is not a bundle bagcheck made`);
  const bundle = parsed.data;
  const known = new Set(bundle.groups.map((g) => g.folder));
  const unknown = [...opts.profiles.keys()].find((f) => !known.has(f) || f === 'base');
  if (unknown !== undefined) throw new Error(`The bundle has no profile ${unknown}; its profiles are ${[...known].filter((f) => f !== 'base').join(', ') || 'none'}`);
  await checkProjects(opts.home, opts.profiles);
  const groups: UnpackGroup[] = [];
  const built: BuiltUnpack['built'] = [];
  const unmapped: UnpackPlan['unmapped'] = [];
  const notes: string[] = [];
  const targets: UnpackPlan['targets'] = [];
  for (const group of bundle.groups) {
    const dir = group.folder === 'base' ? opts.home : opts.profiles.get(group.folder);
    if (dir === undefined) {
      unmapped.push(group);
      continue;
    }
    targets.push({ folder: group.folder, dir });
    // Only a real folder inside the bundle: a link out of it is not read.
    if ((await lookup(reader, group.folder, '.')) !== 'dir') {
      notes.push(`${group.folder} has no folder in the bundle (or it is a link, which is not followed); nothing of it is recreated.`);
      continue;
    }
    const candidate = path.join(reader.root, group.folder);
    const scope: TakeScope = group.folder === 'base' ? 'user' : 'project';
    const { specs, unnamed } = await specsOf(candidate);
    if (specs.length === 0 && unnamed.length === 0) {
      notes.push(`${group.folder} holds no pieces; nothing of it is recreated.`);
      continue;
    }
    const one = await buildPlan({ candidate, specs, scope, dir, own: true });
    groups.push({ folder: group.folder, scope, dir, plan: one.plan, unnamed });
    built.push({ folder: group.folder, built: one });
  }
  const plan: Omit<UnpackPlan, 'fingerprint'> = { bundle: reader.root, groups, targets, notes, unmapped, plugins: bundle.plugins, mcp: bundle.mcp, skipped: bundle.skipped };
  return { plan: { ...plan, fingerprint: sha256(JSON.stringify(plan)) }, built };
}

/**
 * Applies each group's plan in turn. Each one is all or nothing; if a later one fails, the earlier ones stay, and
 * the error names them so `take --undo` can remove them.
 */
export async function applyUnpack(built: BuiltUnpack, now: Date): Promise<{ written: number; done: string[] }> {
  const done: string[] = [];
  let written = 0;
  for (const { folder, built: one } of built.built) {
    if (one.plan.pieces.length === 0) continue;
    try {
      written += (await applyPlan(one, now)).created.length;
    } catch (err) {
      const reason = (err instanceof Error ? err.message : String(err)).replace(/\.$/, '');
      const before = done.length > 0 ? ` These were already recreated (${written} files) and stay: ${done.join(', ')}; take --undo --piece <group>/<kind>:<name> --to <user, or the project> removes a piece.` : '';
      throw new Error(`${folder} was not recreated: ${reason}.${before}`, { cause: err });
    }
    done.push(folder);
  }
  return { written, done };
}
