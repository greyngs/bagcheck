import path from 'node:path';
import { createReader, errorCode } from '../inspect/fs-safe.ts';
import { inspectPath } from '../inspect/inspect.ts';
import type { Inspection, ListedPiece, PluginInspection } from '../inspect/types.ts';
import { findNotApplying, pluginsNotApplying } from './applies.ts';
import { budgetFindings } from './budget.ts';
import { findClashEvidence, ruleLines } from './clashes.ts';
import { withImplied } from './stacks.ts';
import { hookOverlaps, pieceOverlaps, serverOverlaps, type OwnedHook, type OwnedPiece, type OwnedServer } from './overlap.ts';
import { resolveProjects, transcriptFolders } from './projects.ts';
import { readProjectScope, readUserSetup } from './setup.ts';
import type { FitOptions, FitReport, InstalledPlugin, Origin, Project, ProjectSource, ScopeSetup, SetupSummary } from './types.ts';

/** Pieces, hooks and servers of one source, tagged with where they come from. */
export interface Owned {
  pieces: OwnedPiece[];
  listed: ListedPiece[];
  hooks: OwnedHook[];
  servers: OwnedServer[];
}

export const EMPTY: Owned = { pieces: [], listed: [], hooks: [], servers: [] };

function ownedOf(parts: { skills: ListedPiece[]; commands: ListedPiece[]; agents: ListedPiece[]; rules: ListedPiece[] }, origin: Origin): Owned {
  const all = [...parts.skills, ...parts.commands, ...parts.agents, ...parts.rules];
  return { pieces: all.map((piece) => ({ piece, origin })), listed: [...parts.skills, ...parts.commands], hooks: [], servers: [] };
}

export function ownedScope(scope: ScopeSetup): Owned {
  const base = ownedOf(scope, scope.origin);
  const mcpSource = scope.origin === 'user' ? '~/.claude.json' : '.mcp.json';
  return {
    ...base,
    hooks: scope.hooks.map((hook) => ({ hook, origin: scope.origin })),
    servers: scope.mcp.map((name) => ({ name, origin: scope.origin, path: mcpSource })),
  };
}

export function ownedPlugin(plugin: PluginInspection, origin: Origin, label?: string): Owned {
  const tag = label === undefined ? {} : { plugin: label };
  const base = ownedOf(plugin, origin);
  return {
    ...base,
    pieces: base.pieces.map((p) => ({ ...p, ...tag })),
    hooks: plugin.hooks.map((hook) => ({ hook, origin, ...tag })),
    servers: plugin.mcp.map((s) => ({ name: s.name, origin, path: s.source, ...tag })),
  };
}

export const merge = (parts: readonly Owned[]): Owned => ({
  pieces: parts.flatMap((p) => p.pieces),
  listed: parts.flatMap((p) => p.listed),
  hooks: parts.flatMap((p) => p.hooks),
  servers: parts.flatMap((p) => p.servers),
});

function summarize(owned: Owned, memoryFiles: string[], plugins: string[]): SetupSummary {
  return {
    memoryFiles,
    // Plugins can carry rule files, but Claude Code does not load them.
    rules: owned.pieces.filter((p) => p.piece.kind === 'rule' && !p.origin.startsWith('plugin:')).map((p) => ({ name: p.piece.name, scoped: p.piece.scoped === true, origin: p.origin })),
    listed: owned.pieces.flatMap((p) => (p.piece.kind === 'rule' ? [] : [{ kind: p.piece.kind, name: p.piece.name, origin: p.origin }])),
    hooks: owned.hooks.map((h) => ({ event: h.hook.event, label: h.hook.label, origin: h.origin })),
    servers: owned.servers.map((s) => ({ name: s.name, origin: s.origin })),
    plugins,
  };
}

/** Installed plugins that are the candidate: the same folder, the same plugin, or a plugin of the same marketplace. */
function sameAsCandidate(installed: InstalledPlugin, candidate: Inspection): boolean {
  if (installed.installPath === candidate.path) return true;
  const [name, market] = installed.key.split('@');
  const named = candidate.plugins.some((p) => p.name === name);
  if (candidate.kind === 'marketplace') return named && market === candidate.marketplace;
  return candidate.kind === 'plugin' && named;
}

/** One entry per plugin key, preferring one that could be read; installs in several scopes are one plugin. */
function byKey(plugins: readonly InstalledPlugin[]): Map<string, InstalledPlugin[]> {
  const map = new Map<string, InstalledPlugin[]>();
  for (const p of plugins) map.set(p.key, [...(map.get(p.key) ?? []), p]);
  return map;
}

export interface ActivePlugins {
  user: InstalledPlugin[];
  /** Plugins on in a project and not already on for the user. */
  project: Map<string, InstalledPlugin[]>;
}

/** Which installed plugins are on: settings.local.json already overrode settings.json; a project overrides the user. */
export function activePlugins(installs: readonly InstalledPlugin[], user: ScopeSetup, projects: readonly Project[]): ActivePlugins {
  const userOn = new Set(user.enabledPlugins);
  const groups = [...byKey(installs).values()];
  const pick = (group: readonly InstalledPlugin[]): InstalledPlugin | undefined => group.find((p) => p.inspection !== null);
  const forUser = groups.filter((g) => userOn.has(g[0]?.key ?? '') && g.some((p) => p.scope === 'user'));
  const userKeys = new Set(forUser.map((g) => g[0]?.key));
  const project = new Map<string, InstalledPlugin[]>();
  for (const proj of projects) {
    const on = (key: string): boolean =>
      proj.setup.enabledPlugins.includes(key) || (userOn.has(key) && !proj.setup.disabledPlugins.includes(key));
    const installedHere = (g: readonly InstalledPlugin[]): boolean => g.some((p) => p.scope === 'user' || p.projectPath === proj.path);
    const here = groups.filter((g) => !userKeys.has(g[0]?.key) && on(g[0]?.key ?? '') && installedHere(g));
    project.set(proj.path, here.flatMap((g) => pick(g) ?? []));
  }
  return { user: forUser.flatMap((g) => pick(g) ?? []), project };
}

async function projectCandidates(opts: FitOptions, known: readonly string[]) {
  if (opts.projects !== null) {
    return { candidates: opts.projects.map((p) => ({ path: path.resolve(opts.cwd, p), source: 'flag' as const })), warnings: [] };
  }
  const fromTranscripts = await transcriptFolders(path.join(opts.home, '.claude'));
  // The folder the user stands in goes first, so the cap on projects never drops it.
  const candidates: Array<{ path: string; source: ProjectSource }> = [
    { path: opts.cwd, source: 'cwd' },
    ...known.map((p) => ({ path: p, source: 'claude-json' as const })),
    ...fromTranscripts.paths.map((p) => ({ path: p, source: 'transcript' as const })),
  ];
  return { candidates, warnings: fromTranscripts.warnings };
}

export async function gatherProjects(
  opts: FitOptions,
  candidateDir: string | null,
  known: readonly string[],
  projectMcp: ReadonlyMap<string, string[]>,
): Promise<{ projects: Project[]; warnings: string[] }> {
  const { candidates, warnings } = await projectCandidates(opts, known);
  const resolved = await resolveProjects(candidates, opts.home, candidateDir);
  warnings.push(...resolved.warnings);
  const projects: Project[] = [];
  for (const p of resolved.projects) {
    try {
      const { scope, warnings: scopeWarnings } = await readProjectScope(p.path, projectMcp.get(p.path) ?? []);
      warnings.push(...scopeWarnings);
      projects.push({ ...p, setup: scope });
    } catch (err) {
      warnings.push(`${p.path}: could not be read (${errorCode(err) ?? 'error'}); left out.`);
    }
  }
  return { projects, warnings };
}

/** How a candidate plugin, marketplace or folder fits the user's setup and projects. Reads files only. */
export async function fitCandidate(candidateDir: string, opts: FitOptions): Promise<FitReport> {
  const candidate = await inspectPath(candidateDir);
  const { setup, claudeJson } = await readUserSetup(opts.home);
  const { projects, warnings: projectWarnings } = await gatherProjects(opts, candidate.path, claudeJson.projectPaths, claudeJson.projectMcp);
  const same = setup.plugins.filter((p) => sameAsCandidate(p, candidate));
  const active = activePlugins(setup.plugins.filter((p) => !same.includes(p)), setup.user, projects);
  const pluginOwned = (p: InstalledPlugin): Owned => (p.inspection === null ? EMPTY : ownedPlugin(p.inspection, `plugin:${p.key}`));
  const userServers: Owned = { ...EMPTY, servers: setup.mcpNames.map((name) => ({ name, origin: 'user', path: '~/.claude.json' })) };
  const userOwned = merge([ownedScope(setup.user), userServers, ...active.user.map(pluginOwned)]);
  const projectOwned = projects.map((p) => ({
    project: p,
    owned: merge([ownedScope(p.setup), ...(active.project.get(p.path) ?? []).map(pluginOwned)]),
  }));
  // A plugin on in several projects is compared once.
  const projectPlugins = [...new Map([...active.project.values()].flat().map((p) => [p.key, p])).values()];
  const existing = merge([userOwned, ...projects.map((p) => ownedScope(p.setup)), ...projectPlugins.map(pluginOwned)]);
  const isMarket = candidate.kind === 'marketplace';
  const cand = merge(candidate.plugins.map((p) => ownedPlugin(p, 'candidate', isMarket ? p.name : undefined)));
  const userStacks = withImplied(projects.flatMap((p) => p.stacks));
  const reader = await createReader(candidate.path);
  const rules = ruleLines([...setup.user.instructions, ...projects.flatMap((p) => p.setup.instructions)]);
  return {
    candidate,
    alreadyInstalled: [...new Set(same.map((p) => p.key))],
    projects: projects.map(({ path: dir, source, stacks }) => ({ path: dir, source, stacks })),
    userStacks,
    yours: summarize(
      userOwned,
      setup.user.instructions.filter((i) => i.source === 'CLAUDE.md').map((i) => i.source),
      active.user.map((p) => p.key),
    ),
    budget: [
      ...budgetFindings(userOwned.listed, cand.listed, null),
      ...projectOwned
        .filter((p) => p.owned.listed.length > 0)
        .flatMap((p) => budgetFindings([...userOwned.listed, ...p.owned.listed], cand.listed, p.project.path)),
    ],
    overlaps: [
      ...pieceOverlaps(cand.pieces, existing.pieces),
      ...hookOverlaps(cand.hooks, existing.hooks),
      ...serverOverlaps(cand.servers, existing.servers),
    ],
    notApplying: [...(isMarket ? pluginsNotApplying(candidate.plugins, userStacks) : []), ...findNotApplying(cand.pieces, userStacks)],
    clashes: await findClashEvidence(reader, cand.pieces, rules),
    warnings: [...candidate.warnings, ...setup.warnings, ...projectWarnings],
  };
}
