import { realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { createReader, errorCode, listEntries, readHead, type Reader } from '../inspect/fs-safe.ts';
import type { Stack } from './keywords.ts';
import { detectStacks } from './stacks.ts';
import type { ProjectSource } from './types.ts';

export const MAX_PROJECTS = 50;
/** Folders looked at before stopping; a crafted ~/.claude.json could list thousands. */
export const MAX_PROJECT_CANDIDATES = 500;
const MAX_TRANSCRIPT_DIRS = 500;
const MAX_TRANSCRIPTS_PER_DIR = 3;
/** Only the start of a transcript is read, and only its `cwd` is kept: the conversation itself is never used. */
export const TRANSCRIPT_HEAD_BYTES = 262_144;
const MAX_TRANSCRIPT_LINES = 20;
// Strict object: only cwd is copied out of a line, never the conversation.
const Line = z.object({ cwd: z.string() });

export interface FoundProject {
  path: string;
  source: ProjectSource;
  stacks: Stack[];
}

/** The folder a transcript was recorded in, from the `cwd` of one of its first lines. */
async function cwdOf(reader: Reader, file: string): Promise<string | null> {
  const head = await readHead(reader, file, TRANSCRIPT_HEAD_BYTES);
  if (head === null) return null;
  // When the cap cut the file, its last line is partial and is dropped.
  const all = head.split('\n');
  const lines = (Buffer.byteLength(head) >= TRANSCRIPT_HEAD_BYTES ? all.slice(0, -1) : all).slice(0, MAX_TRANSCRIPT_LINES);
  for (const line of lines) {
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      continue;
    }
    const parsed = Line.safeParse(raw);
    if (parsed.success && path.isAbsolute(parsed.data.cwd)) return parsed.data.cwd;
  }
  return null;
}

/** Folders that have Claude Code sessions, read from ~/.claude/projects/<folder>/*.jsonl. */
export async function transcriptFolders(claudeDir: string): Promise<{ paths: string[]; warnings: string[] }> {
  let reader: Reader;
  try {
    reader = await createReader(path.join(claudeDir, 'projects'));
  } catch (err) {
    const code = errorCode(err);
    return { paths: [], warnings: code === 'ENOENT' ? [] : [`Could not read ~/.claude/projects (${code ?? 'error'}).`] };
  }
  const paths: string[] = [];
  const warnings: string[] = [];
  const dirs = (await listEntries(reader, '.')).filter((e) => e.isDir && !e.isLink);
  if (dirs.length > MAX_TRANSCRIPT_DIRS) warnings.push(`${dirs.length} session folders; read the first ${MAX_TRANSCRIPT_DIRS}.`);
  for (const dir of dirs.slice(0, MAX_TRANSCRIPT_DIRS)) {
    // One reader per folder: a folder with thousands of sessions must not use up the listing budget of the others.
    const own = await createReader(path.join(reader.root, dir.name)).catch(() => null);
    if (own === null) continue;
    const files = (await listEntries(own, '.')).filter((e) => e.isFile && e.name.endsWith('.jsonl'));
    for (const file of files.slice(0, MAX_TRANSCRIPTS_PER_DIR)) {
      const cwd = await cwdOf(own, file.rel);
      if (cwd === null) continue;
      paths.push(cwd);
      break;
    }
    warnings.push(...own.warnings.map((w) => `~/.claude/projects/${dir.name}: ${w}`));
  }
  return { paths, warnings: [...reader.warnings, ...warnings] };
}

async function realDir(dir: string): Promise<string | null> {
  try {
    const real = await realpath(dir);
    return (await stat(real)).isDirectory() ? real : null;
  } catch {
    return null;
  }
}

const within = (dir: string, parent: string): boolean => dir === parent || dir.startsWith(parent + path.sep);

/**
 * Real, distinct project folders with their stacks. Home, the disk root and ~/.claude are never projects, and
 * neither is the candidate or a folder around it: its own text must never read as the user's rules.
 */
export async function resolveProjects(
  candidates: ReadonlyArray<{ path: string; source: ProjectSource }>,
  home: string,
  candidateDir: string | null = null,
): Promise<{ projects: FoundProject[]; warnings: string[] }> {
  const warnings: string[] = [];
  const realHome = (await realDir(home)) ?? home;
  const claudeDir = path.join(realHome, '.claude');
  const realCandidate = candidateDir === null ? null : await realDir(candidateDir);
  const excluded = (dir: string): boolean =>
    dir === realHome ||
    dir === path.parse(dir).root ||
    within(dir, claudeDir) ||
    (realCandidate !== null && (within(dir, realCandidate) || within(realCandidate, dir)));
  const seen = new Set<string>();
  const projects: FoundProject[] = [];
  if (candidates.length > MAX_PROJECT_CANDIDATES) warnings.push(`${candidates.length} folders in Claude Code's history; looked at the first ${MAX_PROJECT_CANDIDATES}.`);
  for (const { path: dir, source } of candidates.slice(0, MAX_PROJECT_CANDIDATES)) {
    const real = await realDir(dir);
    if (real === null) {
      if (source === 'flag') warnings.push(`Not a folder: ${dir}`);
      continue;
    }
    if (seen.has(real) || excluded(real)) continue;
    seen.add(real);
    const { stacks, warnings: stackWarnings } = await detectStacks(real);
    warnings.push(...stackWarnings);
    if (stacks.length === 0 && source !== 'flag') continue;
    if (stacks.length === 0) warnings.push(`${real}: no stack marker found (package.json, pyproject.toml, Cargo.toml…).`);
    if (projects.length >= MAX_PROJECTS) {
      warnings.push(`More than ${MAX_PROJECTS} projects; read the first ${MAX_PROJECTS}.`);
      break;
    }
    projects.push({ path: real, source, stacks });
  }
  return { projects, warnings };
}
