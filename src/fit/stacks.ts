import { z } from 'zod';
import { createReader, listEntries, readText, warn, type Reader } from '../inspect/fs-safe.ts';
import { FILE_MARKERS, IMPLIED, LINE_MARKERS, NPM_MARKERS, ROOT_EXTENSIONS, type Stack } from './keywords.ts';

const MAX_MARKER_LINES = 2_000;
const MAX_LINE_CHARS = 300;
const DESCRIPTION_LINE = /^\s*"?(description|summary|keywords)"?\s*[=:]/;
const Deps = z.record(z.string(), z.unknown()).optional().catch(undefined);
const PackageJson = z.object({ dependencies: Deps, devDependencies: Deps, peerDependencies: Deps }).loose();

const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');

/** True when a line of a marker file names the dependency as a whole word (`fastapi`, not `fastapi-users`). */
function namesDependency(line: string, dependency: string): boolean {
  return new RegExp(`(?:^|[^a-z0-9_./-])${escape(dependency)}(?:[^a-z0-9_.-]|$)`).test(line);
}

/** Dependencies, from a fixed list, that the text of a marker file names. Exported for tests. */
export function scanDependencies(text: string, dependencies: readonly string[]): string[] {
  const lines = text
    .split(/\r?\n/, MAX_MARKER_LINES)
    .map((l) => l.slice(0, MAX_LINE_CHARS).toLowerCase())
    // Comments and free-text fields (`description = "tools for flask apps"`) do not name dependencies.
    .map((l) => l.replace(/\s#.*$/, ''))
    .filter((l) => !l.trimStart().startsWith('#') && !DESCRIPTION_LINE.test(l));
  return dependencies.filter((dep) => lines.some((line) => namesDependency(line, dep)));
}

function npmStacks(names: readonly string[]): Stack[] {
  const found: Stack[] = [];
  for (const [marker, stacks] of NPM_MARKERS) {
    const hit = marker.endsWith('*') ? names.some((n) => n.startsWith(marker.slice(0, -1))) : names.includes(marker);
    if (hit) found.push(...stacks);
  }
  return found;
}

async function packageStacks(reader: Reader): Promise<Stack[]> {
  const text = await readText(reader, 'package.json');
  if (text === null) return [];
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    warn(reader, 'package.json: not valid JSON; dependencies not read.');
    return [];
  }
  const parsed = PackageJson.safeParse(raw);
  if (!parsed.success) return [];
  const { dependencies, devDependencies, peerDependencies } = parsed.data;
  return npmStacks([dependencies, devDependencies, peerDependencies].flatMap((d) => Object.keys(d ?? {})));
}

async function lineStacks(reader: Reader, present: ReadonlySet<string>): Promise<Stack[]> {
  const found: Stack[] = [];
  for (const file of new Set(LINE_MARKERS.map(([f]) => f))) {
    if (!present.has(file)) continue;
    const text = await readText(reader, file);
    if (text === null) continue;
    const markers = LINE_MARKERS.filter(([f]) => f === file);
    const named = new Set(scanDependencies(text, markers.map(([, dep]) => dep)));
    found.push(...markers.filter(([, dep]) => named.has(dep)).map(([, , stack]) => stack));
  }
  return found;
}

/** Adds the stacks each stack implies (Next.js is also React), sorted. */
export function withImplied(stacks: Iterable<Stack>): Stack[] {
  const all = new Set<Stack>();
  const add = (s: Stack): void => {
    if (all.has(s)) return;
    all.add(s);
    for (const implied of IMPLIED.get(s) ?? []) add(implied);
  };
  for (const s of stacks) add(s);
  return [...all].sort();
}

/** Stacks of a project, from the marker files in its root. Reads files only. */
export async function detectStacks(dir: string): Promise<{ stacks: Stack[]; warnings: string[] }> {
  const reader = await createReader(dir);
  const files = (await listEntries(reader, '.')).filter((e) => e.isFile).map((e) => e.name);
  const present = new Set(files);
  const found: Stack[] = FILE_MARKERS.filter(([file]) => present.has(file)).flatMap(([, stacks]) => stacks);
  for (const [ext, stack] of ROOT_EXTENSIONS) if (files.some((f) => f.endsWith(ext))) found.push(stack);
  if (present.has('package.json')) found.push(...(await packageStacks(reader)));
  found.push(...(await lineStacks(reader, present)));
  return { stacks: withImplied(found), warnings: reader.warnings.map((w) => `${dir}: ${w}`) };
}
