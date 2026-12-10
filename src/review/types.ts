import type { Stack } from '../fit/keywords.ts';
import type { Origin, Overlap, PieceRef } from '../fit/types.ts';

export type ReviewKind = 'skill' | 'command' | 'agent' | 'rule' | 'plugin' | 'mcp';

/**
 * Where a piece of the user scope belongs: every project (base), only the projects of some stacks (profile), or
 * none of them. Pieces already in a project are left where they are.
 */
export type Placement =
  | { where: 'base' }
  | { where: 'profile'; projects: string[] }
  | { where: 'none' }
  | { where: 'project' };

export interface ReviewItem {
  kind: ReviewKind;
  name: string;
  origin: Origin;
  /** The file or folder it lives in (absolute), or the settings file that turns it on. */
  path: string;
  /** Estimated tokens it adds to every turn where it is on; null when not measured (MCP servers). */
  tokensPerTurn: number | null;
  /** Stacks it is about, from its name, description and `paths:`. */
  stacks: Stack[];
  place: Placement;
  /** Calls in the sessions Claude Code keeps; null when this kind leaves no trace by name (rules). */
  uses: number | null;
  /** Projects whose sessions called it. */
  usedIn: string[];
}

export interface Profile {
  /** The stacks its pieces are about that its projects use. */
  stacks: Stack[];
  projects: string[];
  items: Array<Pick<ReviewItem, 'kind' | 'name' | 'origin' | 'path'>>;
  /** Tokens per turn its pieces add together; each project outside the profile stops paying them. */
  tokensPerTurn: number;
}

/** Two pieces of the user's own setup that look like the same thing. */
export interface Duplicate {
  certainty: Overlap['certainty'];
  reason: Overlap['reason'];
  a: PieceRef;
  b: PieceRef;
  score: number | null;
}

export interface ReviewWindow {
  sessions: number;
  from: string | null;
  to: string | null;
}

export interface ReviewReport {
  projects: Array<{ path: string; stacks: Stack[] }>;
  window: ReviewWindow;
  items: ReviewItem[];
  profiles: Profile[];
  duplicates: Duplicate[];
  warnings: string[];
}
