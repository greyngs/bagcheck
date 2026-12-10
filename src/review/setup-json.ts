import { createHash } from 'node:crypto';
import path from 'node:path';
import { createReader, readRaw } from '../inspect/fs-safe.ts';
import type { ReviewItem, ReviewReport } from './types.ts';

const FILE_KINDS = new Set<ReviewItem['kind']>(['skill', 'command', 'agent', 'rule']);

export interface SetupPiece {
  kind: ReviewItem['kind'];
  name: string;
  /** Where it is now. */
  path: string;
  /** Of the piece's main file (SKILL.md for a skill); null for plugins and MCP servers. */
  sha256: string | null;
}

/** The proposed layout: what stays in ~/.claude, what each profile gets, and what no project needs. */
export interface SetupFile {
  version: 1;
  generatedAt: string;
  sessions: { count: number; from: string | null; to: string | null };
  base: SetupPiece[];
  profiles: Array<{ stacks: string[]; projects: string[]; pieces: SetupPiece[] }>;
  noProject: SetupPiece[];
  /** What each project already has in its own .claude. */
  projects: Array<{ path: string; stacks: string[]; pieces: SetupPiece[] }>;
  warnings: string[];
}

async function hashOf(item: ReviewItem): Promise<string | null> {
  if (!FILE_KINDS.has(item.kind)) return null;
  try {
    const reader = await createReader(path.dirname(item.path));
    const raw = await readRaw(reader, path.basename(item.path));
    return raw === null ? null : createHash('sha256').update(raw.bytes).digest('hex');
  } catch {
    // Gone or unreadable since the review: recorded without a hash.
    return null;
  }
}

const pieceOf = async (item: ReviewItem): Promise<SetupPiece> => ({ kind: item.kind, name: item.name, path: item.path, sha256: await hashOf(item) });

/** One at a time: a setup has a few hundred pieces at most, and parallel opens could run out of file handles. */
async function piecesOf(items: readonly ReviewItem[]): Promise<SetupPiece[]> {
  const out: SetupPiece[] = [];
  for (const item of items) out.push(await pieceOf(item));
  return out;
}

/** setup.json: the review's proposal, by place. */
export async function setupFile(report: ReviewReport, now: Date): Promise<SetupFile> {
  const user = report.items.filter((i) => i.place.where !== 'project');
  const inProfile = (projects: readonly string[]) => (i: ReviewItem): boolean =>
    i.place.where === 'profile' && i.place.projects.join('\n') === projects.join('\n');
  const file: Omit<SetupFile, 'warnings'> = {
    version: 1,
    generatedAt: now.toISOString(),
    sessions: { count: report.window.sessions, from: report.window.from, to: report.window.to },
    base: await piecesOf(user.filter((i) => i.place.where === 'base')),
    profiles: await Promise.all(
      report.profiles.map(async (p) => ({ stacks: p.stacks, projects: p.projects, pieces: await piecesOf(user.filter(inProfile(p.projects))) })),
    ),
    noProject: await piecesOf(user.filter((i) => i.place.where === 'none')),
    projects: await Promise.all(
      report.projects.map(async (p) => ({
        path: p.path,
        stacks: p.stacks,
        pieces: await piecesOf(report.items.filter((i) => i.origin === `project:${p.path}`)),
      })),
    ),
  };
  const all = [...file.base, ...file.profiles.flatMap((p) => p.pieces), ...file.noProject, ...file.projects.flatMap((p) => p.pieces)];
  const unhashed = all.filter((p) => FILE_KINDS.has(p.kind) && p.sha256 === null);
  const warnings = unhashed.length > 0 ? [`${unhashed.length} files could not be read, so they have no sha256.`] : [];
  return { ...file, warnings };
}
