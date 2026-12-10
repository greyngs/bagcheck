import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { createReader, errorCode } from '../inspect/fs-safe.ts';
import { readJson } from '../inspect/inspect.ts';
import { readPieceFiles } from '../move/plan.ts';
import { reviewSetup } from '../review/review.ts';
import type { ReviewItem } from '../review/types.ts';
import { Refused } from '../take/source.ts';
import { isInside } from '../take/target.ts';
import { BUNDLE_FILE, GIT_URL, GITHUB_REPO, PLUGIN_KEY, type Bundle } from './bundle.ts';

const KnownMarketplaces = z.record(
  z.string(),
  z.object({ source: z.object({ source: z.string(), repo: z.string().optional(), url: z.string().optional() }).passthrough() }).passthrough(),
);

/** Where each marketplace comes from, when it is a GitHub repo or a plain https git URL (no password, no query). */
async function marketplaceSources(claudeDir: string): Promise<Map<string, string>> {
  const sources = new Map<string, string>();
  try {
    const reader = await createReader(path.join(claudeDir, 'plugins'));
    const parsed = KnownMarketplaces.safeParse(await readJson(reader, 'known_marketplaces.json'));
    if (!parsed.success) return sources;
    for (const [name, { source }] of Object.entries(parsed.data)) {
      if (source.source === 'github' && source.repo !== undefined && GITHUB_REPO.test(source.repo)) sources.set(name, source.repo);
      else if (source.source === 'git' && source.url !== undefined && GIT_URL.test(source.url)) sources.set(name, source.url);
    }
  } catch (err) {
    if (errorCode(err) !== 'ENOENT') throw err;
  }
  return sources;
}

const slug = (stacks: readonly string[], i: number): string => {
  const words = stacks.join('-').toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
  return `profile-${i + 1}${words === '' ? '' : `-${words}`}`;
};

export interface PackOptions {
  home: string;
  cwd: string;
  projects: string[] | null;
  /** A new folder to write; null for a new private folder under the system temp folder. */
  out: string | null;
}

/**
 * Writes the review's proposal as a bundle another machine can recreate: a new folder with `pack.json` and one
 * folder per group (the base, each profile) holding copies of its skills, commands, subagents and rules, laid out
 * as in `.claude`. Plugins and MCP servers are listed, not copied. Never writes into an existing folder.
 */
export async function writePack(opts: PackOptions): Promise<{ folder: string; bundle: Bundle }> {
  const report = await reviewSetup({ home: opts.home, cwd: opts.cwd, projects: opts.projects });
  // The review keeps real paths (a linked ~/.claude, /var as /private/var): pieces are found from the real folder.
  const claudeDir = await realpath(path.join(opts.home, '.claude')).catch(() => path.join(opts.home, '.claude'));
  const folderOf = (item: ReviewItem): string | null => {
    if (item.origin !== 'user' || item.place.where === 'none' || item.place.where === 'project') return null;
    if (item.place.where === 'base') return 'base';
    const projects = item.place.projects.join('\n');
    const i = report.profiles.findIndex((p) => p.projects.join('\n') === projects);
    const profile = report.profiles[i];
    return profile === undefined ? null : slug(profile.stacks, i);
  };
  const folder = opts.out === null ? await mkdtemp(path.join(tmpdir(), 'bagcheck-pack-')) : path.resolve(opts.cwd, opts.out);
  // A folder of its own: an existing one is refused, so nothing of the user's is ever written over.
  if (opts.out !== null) await mkdir(folder, { mode: 0o700 });
  try {
    const skipped: Bundle['skipped'] = [];
    for (const item of report.items) {
      const group = folderOf(item);
      if (group === null || (item.kind !== 'skill' && item.kind !== 'command' && item.kind !== 'agent' && item.kind !== 'rule')) continue;
      const rel = path.relative(claudeDir, item.kind === 'skill' ? path.dirname(item.path) : item.path);
      try {
        for (const file of await readPieceFiles(claudeDir, rel, item.kind, true)) {
          const to = path.join(folder, group, path.relative(claudeDir, file.from));
          if (!isInside(path.join(folder, group), to)) throw new Refused(`${file.from} is not inside ${claudeDir}`);
          await mkdir(path.dirname(to), { recursive: true, mode: 0o700 });
          // Readable only by the user; a script keeps its execute bit.
          await writeFile(to, file.bytes, { flag: 'wx', mode: 0o600 | (file.mode & 0o100) });
        }
      } catch (err) {
        // One piece that cannot be read is left out and named, as take does; it does not stop the rest.
        if (err instanceof Refused) skipped.push({ kind: item.kind, name: item.name, reason: err.message.replaceAll(claudeDir, '~/.claude') });
        else if (errorCode(err) !== null) skipped.push({ kind: item.kind, name: item.name, reason: `a file could not be read (${errorCode(err)})` });
        else throw err;
      }
    }
    const sources = await marketplaceSources(claudeDir);
    const listed = (kind: ReviewItem['kind']) => report.items.flatMap((item) => {
      const group = item.kind === kind ? folderOf(item) : null;
      return group === null ? [] : [{ item, group }];
    });
    const bundle: Bundle = {
      version: 1,
      createdAt: new Date().toISOString(),
      groups: [
        // Folder names only: the bundle may be shared, and full paths name the user and their clients' folders.
        { folder: 'base', stacks: [], projects: [] },
        ...report.profiles.map((p, i) => ({ folder: slug(p.stacks, i), stacks: p.stacks, projects: p.projects.map((dir) => path.basename(dir)) })),
      ],
      plugins: listed('plugin').flatMap(({ item, group }) => {
        if (!PLUGIN_KEY.test(item.name)) {
          skipped.push({ kind: 'plugin', name: item.name, reason: 'its name is not one bagcheck can put in a command' });
          return [];
        }
        return [{ key: item.name, source: sources.get(item.name.split('@')[1] ?? '') ?? null, folder: group }];
      }),
      mcp: listed('mcp').map(({ item, group }) => ({ name: item.name, folder: group })),
      skipped,
    };
    await writeFile(path.join(folder, BUNDLE_FILE), `${JSON.stringify(bundle, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    return { folder, bundle };
  } catch (err) {
    // The folder is this call's own: a failure leaves nothing half written behind.
    await rm(folder, { recursive: true, force: true }).catch(() => undefined);
    throw err;
  }
}
