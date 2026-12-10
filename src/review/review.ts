import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { stackSources, type Described } from '../fit/applies.ts';
import { activePlugins, gatherProjects, merge, ownedPlugin, ownedScope, EMPTY, type Owned } from '../fit/fit.ts';
import { LANGUAGES, type Stack } from '../fit/keywords.ts';
import { pieceOverlaps, serverOverlaps } from '../fit/overlap.ts';
import { readUserSetup } from '../fit/setup.ts';
import { withImplied } from '../fit/stacks.ts';
import type { FitOptions, InstalledPlugin, Overlap, PieceRef, Project, ScopeSetup } from '../fit/types.ts';
import { costOf, tokensFor } from '../inspect/cost.ts';
import type { ListedPiece } from '../inspect/types.ts';
import type { Duplicate, Placement, Profile, ReviewItem, ReviewReport } from './types.ts';
import { mcpToolName, readUsage, type Usage, type UsageKey } from './usage.ts';

const within = (dir: string, parent: string): boolean => dir === parent || dir.startsWith(parent + path.sep);

/** The names a piece can be called by: its listed name, its file or folder name, and `sub:name` for subfolders. */
function callNames(piece: ListedPiece): string[] {
  const file = piece.kind === 'skill' ? path.dirname(piece.path) : piece.path.replace(/\.md$/i, '');
  const own = file.split(path.sep).slice(1);
  return [...new Set([piece.name, path.basename(file), own.join(':')].filter((n) => n !== ''))];
}

function pieceKeys(piece: ListedPiece, prefix: string): UsageKey[] {
  if (piece.kind === 'rule') return [];
  const kind = piece.kind === 'agent' ? 'agent' : 'listed';
  return callNames(piece).map((n): UsageKey => `${kind}:${prefix}${n}`);
}

const tokensOf = (piece: ListedPiece): number =>
  piece.kind === 'rule' ? (piece.scoped === true ? 0 : tokensFor(piece.bodyChars)) : tokensFor(piece.listingChars);

interface Context {
  usage: Usage;
  projects: readonly Project[];
  /** Session folders as real paths, the form project paths are kept in (`/var` and `/private/var` are one). */
  real: ReadonlyMap<string, string>;
  /** Call names each project's own scope answers to: there, a user piece of the same name is not the one called. */
  shadows: ReadonlyMap<string, ReadonlySet<UsageKey>>;
  /** `plugin:name` keys an active plugin answers to: a user's `commands/plugin/name.md` does not get those calls. */
  claimed: ReadonlySet<UsageKey>;
}

interface Used {
  uses: number;
  /** Projects whose sessions called it. */
  usedIn: string[];
  /** Whether sessions outside every project called it. */
  usedOutside: boolean;
}

/** Calls of any of the keys, by project; calls in a project `skip` names are left out. */
function usesOf(ctx: Context, keys: readonly UsageKey[], skip: (project: string) => boolean = () => false): Used {
  const used: Used = { uses: 0, usedIn: [], usedOutside: false };
  for (const key of new Set(keys)) {
    for (const [folder, count] of ctx.usage.uses.get(key) ?? []) {
      const real = ctx.real.get(folder) ?? folder;
      const project = real === '' ? undefined : ctx.projects.find((p) => within(real, p.path));
      if (project !== undefined && skip(project.path)) continue;
      used.uses += count;
      if (project === undefined) used.usedOutside = true;
      else if (!used.usedIn.includes(project.path)) used.usedIn.push(project.path);
    }
  }
  used.usedIn.sort();
  return used;
}

/**
 * The stacks a piece is about. When its name or path names a stack (`lang/rust`, `typescript-reviewer`), only
 * those: the description and `paths:` are not read. Otherwise the stacks its description says, plus the languages
 * its `paths:` show; a framework seen only in `paths:` does not count (`*.tsx` shows TypeScript, not a React rule).
 */
export function stacksOf(piece: Readonly<Described>): Stack[] {
  const { named, said, inPaths } = stackSources(piece);
  const chosen = named.length > 0 ? named : [...said, ...inPaths.filter((s) => LANGUAGES.has(s))];
  return [...new Set(chosen)].sort();
}

/**
 * Where a user-scope piece belongs. A piece about no stack, or about stacks every project uses, is base. One
 * about stacks only some projects use goes to their profile, and the projects whose sessions called it join it.
 * A piece no project needs but called outside them stays where it is. A piece that names a framework or tool is
 * about that, not about its language: React rules that mention TypeScript fit React projects only.
 */
export function placeOf(stacks: readonly Stack[], usedIn: readonly string[], projects: ReadonlyArray<Pick<Project, 'path' | 'stacks'>>, usedOutside = false): Placement {
  if (stacks.length === 0 || projects.length === 0) return { where: 'base' };
  const frameworks = stacks.filter((s) => !LANGUAGES.has(s));
  const about = new Set(frameworks.length > 0 ? frameworks : stacks);
  const fits = projects.filter((p) => withImplied(p.stacks).some((s) => about.has(s)) || usedIn.includes(p.path));
  if (fits.length === projects.length) return { where: 'base' };
  if (fits.length === 0) return usedOutside ? { where: 'base' } : { where: 'none' };
  return { where: 'profile', projects: fits.map((p) => p.path).sort() };
}

function item(ctx: Context, base: Pick<ReviewItem, 'kind' | 'name' | 'origin' | 'path' | 'tokensPerTurn' | 'stacks'>, used: Used | null): ReviewItem {
  const place = placeOf(base.stacks, used?.usedIn ?? [], ctx.projects, used?.usedOutside ?? false);
  return { ...base, place, uses: used?.uses ?? null, usedIn: used?.usedIn ?? [] };
}

/** A piece's call keys, less the namespaced ones a plugin claims. */
const ownKeys = (ctx: Context, piece: ListedPiece): UsageKey[] => pieceKeys(piece, '').filter((k) => !ctx.claimed.has(k));

function userItems(ctx: Context, scope: ScopeSetup): ReviewItem[] {
  return [...scope.skills, ...scope.commands, ...scope.agents, ...scope.rules].map((piece) => {
    const keys = ownKeys(ctx, piece);
    const shadowed = (project: string): boolean => keys.some((k) => ctx.shadows.get(project)?.has(k) === true);
    const base = { kind: piece.kind, name: piece.name, origin: scope.origin, path: path.join(scope.root, piece.path), tokensPerTurn: tokensOf(piece), stacks: stacksOf(piece) };
    return item(ctx, base, piece.kind === 'rule' ? null : usesOf(ctx, keys, shadowed));
  });
}

function projectItems(ctx: Context, project: Project): ReviewItem[] {
  const scope = project.setup;
  return [...scope.skills, ...scope.commands, ...scope.agents, ...scope.rules].map((piece) => {
    const used = piece.kind === 'rule' ? null : usesOf(ctx, ownKeys(ctx, piece), (p) => p !== project.path);
    return {
      kind: piece.kind,
      name: piece.name,
      origin: scope.origin,
      path: path.join(scope.root, piece.path),
      tokensPerTurn: tokensOf(piece),
      stacks: stacksOf(piece),
      place: { where: 'project' },
      uses: used === null ? null : used.uses,
      usedIn: used?.usedIn ?? [],
    };
  });
}

const pluginName = (plugin: InstalledPlugin): string => plugin.key.split('@')[0] ?? plugin.key;
const piecesOf = (plugin: InstalledPlugin): ListedPiece[] =>
  plugin.inspection === null ? [] : [...plugin.inspection.skills, ...plugin.inspection.commands, ...plugin.inspection.agents];
const namespacedKeys = (plugin: InstalledPlugin): UsageKey[] => piecesOf(plugin).flatMap((p) => pieceKeys(p, `${pluginName(plugin)}:`));

function pluginItem(ctx: Context, plugin: InstalledPlugin): ReviewItem {
  const name = pluginName(plugin);
  const inspection = plugin.inspection;
  const pieces = piecesOf(plugin);
  const servers = inspection?.mcp.map((s): UsageKey => `mcp:plugin_${mcpToolName(name)}_${mcpToolName(s.name)}`) ?? [];
  // Skills and commands answer to /name too when no other piece has it: counted, at the risk of counting a namesake.
  const bare = pieces.filter((p) => p.kind !== 'agent').flatMap((p) => pieceKeys(p, ''));
  const keys = [...namespacedKeys(plugin), ...bare, ...servers];
  const stacks = stacksOf({ name, path: '', description: inspection?.description ?? '' });
  const base = { kind: 'plugin' as const, name: plugin.key, origin: 'user' as const, path: plugin.installPath, tokensPerTurn: inspection === null ? null : costOf(inspection).tokensPerTurn, stacks };
  // A plugin bagcheck could not read has nothing to count: not measured, rather than unused.
  return item(ctx, base, inspection === null ? null : usesOf(ctx, keys));
}

function serverItem(ctx: Context, name: string): ReviewItem {
  const base = { kind: 'mcp' as const, name, origin: 'user' as const, path: '~/.claude.json', tokensPerTurn: null, stacks: stacksOf({ name, path: '', description: '' }) };
  return item(ctx, base, usesOf(ctx, [`mcp:${mcpToolName(name)}`]));
}

/** The real path of each session folder; a folder that is gone keeps its recorded path. */
async function realFolders(usage: Usage): Promise<Map<string, string>> {
  const folders = new Set([...usage.uses.values()].flatMap((use) => [...use.keys()]).filter((f) => f !== ''));
  const real = new Map<string, string>();
  for (const folder of folders) real.set(folder, await realpath(folder).catch(() => folder));
  return real;
}

/** Pieces of the user's projects that share a profile, with what moving them there saves elsewhere. */
export function profilesOf(items: readonly ReviewItem[], projects: ReadonlyArray<Pick<Project, 'path' | 'stacks'>>): Profile[] {
  const groups = new Map<string, ReviewItem[]>();
  for (const item of items) {
    if (item.place.where !== 'profile') continue;
    const key = item.place.projects.join('\n');
    groups.set(key, [...(groups.get(key) ?? []), item]);
  }
  return [...groups].map(([key, group]) => {
    const paths = key.split('\n');
    const used = new Set(withImplied(projects.filter((p) => paths.includes(p.path)).flatMap((p) => p.stacks)));
    return {
      stacks: [...new Set(group.flatMap((i) => i.stacks))].filter((s) => used.has(s)).sort(),
      projects: paths,
      items: group.map(({ kind, name, origin, path: file }) => ({ kind, name, origin, path: file })),
      tokensPerTurn: group.reduce((sum, i) => sum + (i.tokensPerTurn ?? 0), 0),
    };
  });
}

const refKey = (r: PieceRef): string => `${r.origin}|${r.plugin ?? ''}|${r.kind}|${r.path}|${r.name}`;

/** Pairs within the user's own setup that look alike; two pieces of one plugin are left out (it comes whole). */
export function duplicatesOf(found: readonly Overlap[]): Duplicate[] {
  const seen = new Set<string>();
  return found.flatMap((o) => {
    const [a, b] = [o.candidate, o.existing].sort((x, y) => (refKey(x) < refKey(y) ? -1 : 1));
    if (a === undefined || b === undefined) return [];
    const pair = `${refKey(a)}\n${refKey(b)}`;
    const samePlugin = a.origin === b.origin && a.origin.startsWith('plugin:');
    if (refKey(a) === refKey(b) || samePlugin || seen.has(pair)) return [];
    seen.add(pair);
    return [{ certainty: o.certainty, reason: o.reason, a, b, score: o.score }];
  });
}

/** Everything on for the user or in a project, for comparing the setup with itself. */
function allOwned(user: ScopeSetup, mcpNames: readonly string[], plugins: readonly InstalledPlugin[], projects: readonly Project[]): Owned {
  const pluginOwned = (p: InstalledPlugin): Owned => (p.inspection === null ? EMPTY : ownedPlugin(p.inspection, `plugin:${p.key}`));
  const servers: Owned = { ...EMPTY, servers: mcpNames.map((name) => ({ name, origin: 'user', path: '~/.claude.json' })) };
  return merge([ownedScope(user), servers, ...plugins.map(pluginOwned), ...projects.map((p) => ownedScope(p.setup))]);
}

/** Reviews the user's own setup: where each piece belongs, which go unused, which repeat. Reads files only. */
export async function reviewSetup(opts: FitOptions): Promise<ReviewReport> {
  const { setup, claudeJson } = await readUserSetup(opts.home);
  const { projects, warnings: projectWarnings } = await gatherProjects(opts, null, claudeJson.projectPaths, claudeJson.projectMcp);
  const active = activePlugins(setup.plugins, setup.user, projects);
  const usage = await readUsage(path.join(opts.home, '.claude'));
  const shadows = new Map(projects.map((p) => {
    const scope = p.setup;
    return [p.path, new Set([...scope.skills, ...scope.commands, ...scope.agents].flatMap((piece) => pieceKeys(piece, '')))];
  }));
  const projectPlugins = [...new Map([...active.project.values()].flat().map((p) => [p.key, p])).values()];
  const claimed = new Set([...active.user, ...projectPlugins].flatMap(namespacedKeys));
  const ctx: Context = { usage, projects, shadows, claimed, real: await realFolders(usage) };
  const items = [
    ...userItems(ctx, setup.user),
    ...active.user.map((p) => pluginItem(ctx, p)),
    ...setup.mcpNames.map((name) => serverItem(ctx, name)),
    ...projects.flatMap((p) => projectItems(ctx, p)),
  ];
  const owned = allOwned(setup.user, setup.mcpNames, [...active.user, ...projectPlugins], projects);
  return {
    projects: projects.map((p) => ({ path: p.path, stacks: p.stacks })),
    window: { sessions: usage.sessions, from: usage.from, to: usage.to },
    items,
    profiles: profilesOf(items, projects),
    duplicates: duplicatesOf([...pieceOverlaps(owned.pieces, owned.pieces), ...serverOverlaps(owned.servers, owned.servers)]),
    warnings: [...setup.warnings, ...projectWarnings, ...usage.warnings],
  };
}
