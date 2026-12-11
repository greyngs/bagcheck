import path from 'node:path';
import { z } from 'zod';
import { createReader, errorCode, resolveInside } from '../inspect/fs-safe.ts';
import { inspectPath, readJson } from '../inspect/inspect.ts';
import type { InstalledPlugin } from './types.ts';

export const MAX_INSTALLED_PLUGINS = 200;
const optionalString = z.string().optional().catch(undefined);
const Install = z.object({ scope: optionalString, projectPath: optionalString, installPath: z.string() }).loose();
const Installed = z.object({ plugins: z.record(z.string(), z.unknown()) }).loose();

interface Entry {
  key: string;
  scope: string;
  projectPath: string | null;
  installPath: string;
}

/** Installs listed in installed_plugins.json: v2 keeps a list per plugin, v1 a single object. */
function entriesOf(plugins: Record<string, unknown>, warnings: string[]): Entry[] {
  const entries: Entry[] = [];
  for (const [key, value] of Object.entries(plugins)) {
    for (const item of Array.isArray(value) ? value : [value]) {
      const install = Install.safeParse(item);
      if (!install.success) {
        warnings.push(`installed_plugins.json: ${key} has no install path; skipped.`);
        continue;
      }
      const { scope, projectPath, installPath } = install.data;
      entries.push({ key, scope: scope ?? 'user', projectPath: projectPath ?? null, installPath });
    }
  }
  return entries;
}

export interface InstallScope {
  /** `name@marketplace`. */
  key: string;
  /** `user`, `project` or `local`. */
  scope: string;
  /** The project a `project` or `local` install belongs to. */
  projectPath: string | null;
}

/** Where each plugin is installed, from installed_plugins.json alone: no plugin folder is opened. */
export async function readInstallScopes(claudeDir: string): Promise<{ installs: InstallScope[]; warnings: string[] }> {
  let pluginsReader;
  try {
    pluginsReader = await createReader(path.join(claudeDir, 'plugins'));
  } catch (err) {
    if (errorCode(err) === 'ENOENT') return { installs: [], warnings: [] };
    return { installs: [], warnings: [`Could not read ~/.claude/plugins (${errorCode(err) ?? 'error'}).`] };
  }
  const parsed = Installed.safeParse(await readJson(pluginsReader, 'installed_plugins.json'));
  const warnings = [...pluginsReader.warnings];
  if (!parsed.success) return { installs: [], warnings };
  const installs = entriesOf(parsed.data.plugins, warnings)
    .slice(0, MAX_INSTALLED_PLUGINS)
    .map(({ key, scope, projectPath }) => ({ key, scope, projectPath }));
  return { installs, warnings };
}

/**
 * Installed plugins, each inspected from its install folder. A folder outside ~/.claude/plugins/cache is
 * skipped: the list is data, and it must not send the reader anywhere else on the disk.
 */
export async function readInstalledPlugins(
  claudeDir: string,
  enabled: ReadonlySet<string>,
): Promise<{ plugins: InstalledPlugin[]; warnings: string[] }> {
  const warnings: string[] = [];
  let pluginsReader;
  try {
    pluginsReader = await createReader(path.join(claudeDir, 'plugins'));
  } catch (err) {
    if (errorCode(err) === 'ENOENT') return { plugins: [], warnings };
    return { plugins: [], warnings: [`Could not read ~/.claude/plugins (${errorCode(err) ?? 'error'}).`] };
  }
  const parsed = Installed.safeParse(await readJson(pluginsReader, 'installed_plugins.json'));
  if (!parsed.success) return { plugins: [], warnings: [...pluginsReader.warnings, ...warnings] };
  const entries = entriesOf(parsed.data.plugins, warnings);
  if (entries.length > MAX_INSTALLED_PLUGINS) warnings.push(`${entries.length} installed plugins; read the first ${MAX_INSTALLED_PLUGINS}.`);
  const plugins: InstalledPlugin[] = [];
  for (const entry of entries.slice(0, MAX_INSTALLED_PLUGINS)) {
    const real = await resolveInside(pluginsReader, path.relative(pluginsReader.root, path.resolve(pluginsReader.root, entry.installPath)));
    const inCache = real !== null && real.startsWith(path.join(pluginsReader.root, 'cache') + path.sep);
    if (!inCache) {
      warnings.push(`Plugin ${entry.key}: install folder not found inside ~/.claude/plugins/cache; skipped.`);
      continue;
    }
    const inspection = await inspectPath(real).catch(() => null);
    if (inspection === null) warnings.push(`Plugin ${entry.key}: could not be read.`);
    plugins.push({ ...entry, installPath: real, enabled: enabled.has(entry.key), inspection: inspection?.plugins[0] ?? null });
  }
  return { plugins, warnings: [...pluginsReader.warnings, ...warnings] };
}
