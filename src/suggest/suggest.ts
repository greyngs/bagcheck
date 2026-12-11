import { stat } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { stackSources, stacksMentioned } from '../fit/applies.ts';
import { gatherProjects } from '../fit/fit.ts';
import type { Stack } from '../fit/keywords.ts';
import { readUserSetup } from '../fit/setup.ts';
import type { FitOptions } from '../fit/types.ts';
import { createReader, resolveInside } from '../inspect/fs-safe.ts';
import { readJson } from '../inspect/inspect.ts';
import { MarketplaceManifest } from '../inspect/manifest.ts';
import { clean } from '../report/text.ts';

/** Claude Code keeps a copy of each marketplace the user added; the official one is added by default. */
export const OFFICIAL = 'claude-plugins-official';
const MANIFEST = '.claude-plugin/marketplace.json';
/** A marketplace or plugin name that may go into a command the user runs. */
const SAFE_NAME = /^[A-Za-z0-9][\w.-]{0,99}$/;
/** A folder path that may go into a command: no quote, no shell character. Others are not offered to `fit`. */
const SAFE_PATH = /^[\w ./@+-]{1,500}$/;
const DATE = /^\d{4}-\d{2}-\d{2}/;
const MAX_DESCRIPTION_CHARS = 300;
const MAX_TAGS = 20;
const MAX_SHOWN = 50;
const MAX_WARNINGS = 20;
const SOURCE_KINDS = new Set(['url', 'git', 'git-subdir', 'github']);

const Known = z.record(
  z.string(),
  z.object({ lastUpdated: z.string().optional().catch(undefined), installLocation: z.string().optional().catch(undefined) }).loose().catch({}),
);

export interface Suggestion {
  name: string;
  description: string;
  category: string | null;
  /** The stacks of the user's projects it is about. */
  stacks: Stack[];
  /** Whether its name says the stack (`rust-analyzer-lsp`), rather than only its description. */
  named: boolean;
  /** The projects that use those stacks. */
  projects: string[];
  /** A folder inside the marketplace copy, which `bagcheck fit` can read; null when the plugin lives elsewhere. */
  folder: string | null;
  /** The command to check it, with the folder quoted; null when there is no folder. */
  fitCommand: string | null;
  /** Where Claude Code would fetch it from when it is not in the marketplace copy (a repository URL). */
  from: string | null;
  /** The command the user runs to install all of it. */
  install: string;
}

export interface SuggestReport {
  marketplace: string;
  /** False when the marketplace read with --from is not one Claude Code has added: the install commands need it. */
  added: boolean;
  folder: string;
  /** When Claude Code last refreshed its copy (a date), if it says. */
  updated: string | null;
  plugins: number;
  /** Plugins of this marketplace the user already has. */
  installed: number;
  /** Plugins about stacks none of the user's projects use. */
  otherStacks: number;
  /** Plugins about stacks the user's projects use, best first. */
  forStacks: Suggestion[];
  /** Plugins about no stack in particular, by category: shown only with --category. */
  general: Record<string, number>;
  /** The general plugins of the category asked for. */
  inCategory: Suggestion[];
  /** Suggestions left out past the limit. */
  omitted: number;
  /** Stacks found in the user's projects. */
  stacks: Stack[];
  warnings: string[];
}

export interface SuggestOptions extends FitOptions {
  /** A marketplace folder; the official marketplace's copy by default. */
  from: string | null;
  category: string | null;
  /** Stacks to suggest for instead of those of the user's projects (a new project's). */
  stacks?: readonly Stack[];
}

const text = (value: unknown, max: number): string => {
  if (typeof value !== 'string') return '';
  const safe = clean(value);
  return safe.length > max ? `${safe.slice(0, max - 1)}…` : safe;
};

/** The repository a plugin outside the marketplace copy comes from, when it is a plain https or GitHub source. */
function sourceUrl(source: Record<string, unknown>): string | null {
  if (typeof source['source'] !== 'string' || !SOURCE_KINDS.has(source['source'])) return null;
  const url = source['url'];
  if (typeof url === 'string' && /^https:\/\/[\w.-]+\/[\w./~-]{1,200}$/.test(url)) return url;
  const repo = source['repo'];
  if (typeof repo === 'string' && /^[A-Za-z0-9][\w.-]*\/[A-Za-z0-9][\w.-]*$/.test(repo)) return `https://github.com/${repo}`;
  return null;
}

/** The marketplace's name as Claude Code registered it, its last refresh, and whether it is registered at all. */
async function registration(plugins: string, folder: string, fallback: string | undefined, isDefault: boolean) {
  let known: z.infer<typeof Known> = {};
  try {
    const parsed = Known.safeParse(await readJson(await createReader(plugins), 'known_marketplaces.json'));
    if (parsed.success) known = parsed.data;
  } catch {
    // No ~/.claude/plugins: nothing is registered.
  }
  // The day on this computer's clock: a refresh late in the evening is not shown as the next day.
  const date = (value: string | undefined): string | null => {
    if (value === undefined || !DATE.test(value)) return null;
    const at = new Date(value);
    if (Number.isNaN(at.getTime())) return value.slice(0, 10);
    const pad = (n: number): string => String(n).padStart(2, '0');
    return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`;
  };
  if (isDefault) return { name: OFFICIAL, added: Object.hasOwn(known, OFFICIAL), updated: date(known[OFFICIAL]?.lastUpdated) };
  for (const [name, entry] of Object.entries(known)) {
    if (!SAFE_NAME.test(name) || entry.installLocation === undefined) continue;
    if (path.resolve(entry.installLocation) === folder) return { name, added: true, updated: date(entry.lastUpdated) };
  }
  if (fallback === undefined || !SAFE_NAME.test(fallback)) throw new Error(`The marketplace in ${folder} has no name that can be used in a command.`);
  return { name: fallback, added: false, updated: null };
}

const rank = (a: Suggestion, b: Suggestion): number =>
  Number(b.named) - Number(a.named) || b.projects.length - a.projects.length || a.stacks.length - b.stacks.length || a.name.localeCompare(b.name);

/**
 * Plugins of a marketplace the user does not have, ranked by the stacks of their projects. Reads only the copy
 * Claude Code keeps on disk: nothing is fetched, so the list is as fresh as that copy.
 */
export async function suggest(opts: SuggestOptions): Promise<SuggestReport> {
  const plugins = path.join(opts.home, '.claude', 'plugins');
  const reader = await createReader(opts.from === null ? path.join(plugins, 'marketplaces', OFFICIAL) : path.resolve(opts.cwd, opts.from));
  const folder = reader.root;
  const parsed = MarketplaceManifest.safeParse(await readJson(reader, MANIFEST));
  if (!parsed.success) throw new Error(`${folder} has no readable ${MANIFEST}.`);
  const { name, added, updated } = await registration(plugins, folder, parsed.data.name, opts.from === null);

  const { setup, claudeJson } = await readUserSetup(opts.home);
  const { projects, warnings } = await gatherProjects(opts, null, claudeJson.projectPaths, claudeJson.projectMcp);
  // Installed, or switched on in a settings file (a plugin whose install folder is gone still counts).
  const have = new Set([...setup.plugins.map((p) => p.key), ...setup.user.enabledPlugins, ...projects.flatMap((p) => p.setup.enabledPlugins)]);
  const stacks = [...new Set(opts.stacks ?? projects.flatMap((p) => p.stacks))].sort();
  const wanted = opts.category?.toLowerCase() ?? null;

  const forStacks: Suggestion[] = [];
  const inCategory: Suggestion[] = [];
  const general = new Map<string, number>();
  let installed = 0;
  let otherStacks = 0;
  let unsafeNames = 0;
  for (const p of parsed.data.plugins) {
    if (!SAFE_NAME.test(p.name)) {
      unsafeNames += 1;
      continue;
    }
    if (have.has(`${p.name}@${name}`)) {
      installed += 1;
      continue;
    }
    const description = text(p.description, MAX_DESCRIPTION_CHARS);
    const tags = Array.isArray(p['tags']) ? p['tags'].slice(0, MAX_TAGS).map((t) => text(t, 40)) : [];
    const category = text(p['category'], 40).toLowerCase() || null;
    const described = { name: p.name, path: '', description: `${description} ${tags.join(' ')}` };
    const mentions = stacksMentioned(described);
    const ours = mentions.filter((s) => stacks.includes(s));
    if (mentions.length > 0 && ours.length === 0) {
      otherStacks += 1;
      continue;
    }
    const bucket = category ?? 'other';
    if (ours.length === 0) general.set(bucket, (general.get(bucket) ?? 0) + 1);
    if (ours.length === 0 && wanted !== bucket) continue;
    let local = typeof p.source === 'string' ? await resolveInside(reader, p.source) : null;
    if (local !== null && (!SAFE_PATH.test(local) || !(await stat(local)).isDirectory())) local = null;
    (ours.length === 0 ? inCategory : forStacks).push({
      name: p.name,
      description,
      category,
      stacks: ours,
      named: /-lsp$/.test(p.name) || stackSources(described).named.some((s) => ours.includes(s)),
      projects: projects.filter((pr) => pr.stacks.some((s) => ours.includes(s))).map((pr) => pr.path),
      folder: local,
      fitCommand: local === null ? null : `bagcheck fit '${local}'`,
      from: typeof p.source === 'string' ? null : sourceUrl(p.source),
      install: `claude plugin install ${p.name}@${name}`,
    });
  }
  forStacks.sort(rank);
  inCategory.sort(rank);
  const extra: string[] = [];
  if (unsafeNames > 0) extra.push(`${unsafeNames} plugins with names that cannot be used in a command were skipped.`);
  if (wanted !== null && !general.has(wanted)) extra.push(`No category named ${text(opts.category, 40)}; the categories are ${[...general.keys()].sort().join(', ')}.`);
  if (!added) extra.push(`Claude Code has not added this marketplace as ${name}: add it before the install commands work.`);
  const all = [...extra, ...reader.warnings.map((w) => `${folder}: ${w}`), ...setup.warnings, ...warnings].map((w) => text(w, 300));
  return {
    marketplace: name,
    added,
    folder,
    updated,
    plugins: parsed.data.plugins.length,
    installed,
    otherStacks,
    forStacks: forStacks.slice(0, MAX_SHOWN),
    general: Object.fromEntries([...general].sort((a, b) => b[1] - a[1])),
    inCategory: inCategory.slice(0, MAX_SHOWN),
    omitted: Math.max(0, forStacks.length - MAX_SHOWN) + Math.max(0, inCategory.length - MAX_SHOWN),
    stacks,
    warnings: all.length > MAX_WARNINGS ? [...all.slice(0, MAX_WARNINGS), `…and ${all.length - MAX_WARNINGS} more warnings.`] : all,
  };
}
