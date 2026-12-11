import { realpath } from 'node:fs/promises';
import path from 'node:path';
import type { Usage, UsageKey } from './usage.ts';

/** Calls of one name, by project path; '' for sessions outside every project (or with no folder recorded). */
export type ProjectUses = Map<string, number>;

export const within = (dir: string, parent: string): boolean =>
  dir === parent || dir.startsWith(parent.endsWith(path.sep) ? parent : parent + path.sep);

/** The real path of each session folder; a folder that is gone keeps its recorded path. */
export async function realFolders(usage: Pick<Usage, 'uses'>): Promise<Map<string, string>> {
  const folders = new Set([...usage.uses.values()].flatMap((use) => [...use.keys()]).filter((f) => f !== ''));
  const real = new Map<string, string>();
  for (const folder of folders) real.set(folder, await realpath(folder).catch(() => folder));
  return real;
}

/** The project a session folder belongs to: the deepest one holding it, so a project nested in another wins. */
export function projectOf(folder: string, projects: readonly string[]): string | undefined {
  if (folder === '') return undefined;
  return projects.reduce<string | undefined>((best, p) => (within(folder, p) && p.length > (best?.length ?? -1) ? p : best), undefined);
}

/**
 * Calls of every name, counted per project: a session run in a project's folder or below counts for that project.
 * `projects` are real paths (as `gatherProjects` keeps them); session folders are matched through `real`.
 */
export function usesByProject(usage: Pick<Usage, 'uses'>, projects: readonly string[], real: ReadonlyMap<string, string>): Map<UsageKey, ProjectUses> {
  const result = new Map<UsageKey, ProjectUses>();
  for (const [key, use] of usage.uses) {
    const counts: ProjectUses = new Map();
    for (const [folder, count] of use) {
      const project = projectOf(real.get(folder) ?? folder, projects) ?? '';
      counts.set(project, (counts.get(project) ?? 0) + count);
    }
    result.set(key, counts);
  }
  return result;
}
