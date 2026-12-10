import type { HookSummary, ListedPiece } from '../inspect/types.ts';
import { jaccard, shared, tokenize, words } from './tokens.ts';
import type { Origin, Overlap, PieceRef } from './types.ts';

export const NAME_JACCARD_MIN = 0.5;
export const DESC_JACCARD_MIN = 0.35;
export const DESC_SHARED_MIN = 4;
export const MAX_LIKELY = 30;

export interface OwnedPiece {
  piece: ListedPiece;
  origin: Origin;
  plugin?: string;
}

export interface OwnedHook {
  hook: HookSummary;
  origin: Origin;
  plugin?: string;
}

export interface OwnedServer {
  name: string;
  origin: Origin;
  path: string;
  plugin?: string;
}

interface Indexed {
  ref: PieceRef;
  /** Skills and commands share one namespace: both are typed as /name. */
  space: string;
  key: string;
  nameTokens: Set<string>;
  descTokens: Set<string>;
}

const spaceOf = (kind: ListedPiece['kind']): string => (kind === 'skill' || kind === 'command' ? 'listed' : kind);

const withPlugin = <T extends object>(ref: T, plugin: string | undefined): T => (plugin === undefined ? ref : { ...ref, plugin });

/** Words of a name, stopwords included: in `code-reviewer`, `code` is what tells it from `skill-reviewer`. */
const nameWords = (name: string): Set<string> => new Set(words(name.replace(/[-_:]/g, ' ')).filter((w) => w.length > 1));

function index({ piece, origin, plugin }: OwnedPiece): Indexed {
  return {
    ref: withPlugin({ kind: piece.kind, name: piece.name, origin, path: piece.path }, plugin),
    space: spaceOf(piece.kind),
    key: piece.name.toLowerCase(),
    nameTokens: nameWords(piece.name),
    descTokens: tokenize(piece.description),
  };
}

/** How alike two pieces of the same kind look, or null when they do not. */
function likeness(a: Indexed, b: Indexed): Pick<Overlap, 'reason' | 'score'> | null {
  const byName = jaccard(a.nameTokens, b.nameTokens);
  if (byName >= NAME_JACCARD_MIN && shared(a.nameTokens, b.nameTokens) > 0) return { reason: 'similar-name', score: byName };
  const byDesc = jaccard(a.descTokens, b.descTokens);
  if (byDesc >= DESC_JACCARD_MIN && shared(a.descTokens, b.descTokens) >= DESC_SHARED_MIN) return { reason: 'similar-description', score: byDesc };
  return null;
}

/** Candidate pieces with the same name as one the user has (certain) or a similar name or description (likely). */
export function pieceOverlaps(candidate: readonly OwnedPiece[], existing: readonly OwnedPiece[]): Overlap[] {
  const theirs = existing.map(index);
  const certain: Overlap[] = [];
  const likely: Overlap[] = [];
  for (const mine of candidate.map(index)) {
    for (const other of theirs) {
      if (mine.space !== other.space) continue;
      if (mine.key === other.key) {
        certain.push({ certainty: 'certain', reason: 'same-name', candidate: mine.ref, existing: other.ref, score: null });
        continue;
      }
      const like = likeness(mine, other);
      if (like !== null) likely.push({ certainty: 'likely', candidate: mine.ref, existing: other.ref, ...like });
    }
  }
  likely.sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
  return [...certain, ...likely.slice(0, MAX_LIKELY)];
}

const ANY_TOOL = new Set(['', '*', '.*']);
const hookKey = (h: HookSummary): string => `${h.event}|${ANY_TOOL.has((h.matcher ?? '').trim()) ? '*' : (h.matcher ?? '').trim()}`;
const hookRef = ({ hook, origin, plugin }: OwnedHook): PieceRef =>
  withPlugin({ kind: 'hook' as const, name: `${hook.event} ${hook.label}`, origin, path: hook.source }, plugin);

/** Candidate hooks on the same event and tools as one the user already runs: both will run. */
export function hookOverlaps(candidate: readonly OwnedHook[], existing: readonly OwnedHook[]): Overlap[] {
  const byKey = new Map<string, OwnedHook[]>();
  for (const h of existing) byKey.set(hookKey(h.hook), [...(byKey.get(hookKey(h.hook)) ?? []), h]);
  return candidate.flatMap((mine) =>
    (byKey.get(hookKey(mine.hook)) ?? []).map((other): Overlap => ({
      certainty: 'certain',
      reason: 'same-hook',
      candidate: hookRef(mine),
      existing: hookRef(other),
      score: null,
    })),
  );
}

/** Candidate MCP servers with the name of one the user already has: one replaces the other. */
export function serverOverlaps(candidate: readonly OwnedServer[], existing: readonly OwnedServer[]): Overlap[] {
  const ref = (s: OwnedServer): PieceRef => withPlugin({ kind: 'mcp' as const, name: s.name, origin: s.origin, path: s.path }, s.plugin);
  return candidate.flatMap((mine) =>
    existing
      .filter((other) => other.name.toLowerCase() === mine.name.toLowerCase())
      .map((other): Overlap => ({ certainty: 'certain', reason: 'same-mcp-name', candidate: ref(mine), existing: ref(other), score: null })),
  );
}
