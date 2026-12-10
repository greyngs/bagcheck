import type { ListedPiece, PluginInspection } from '../inspect/types.ts';
import { NAME_ONLY_KEYWORDS, PATH_EXTENSIONS, STACK_KEYWORDS, type Stack } from './keywords.ts';
import { words } from './tokens.ts';
import type { OwnedPiece } from './overlap.ts';
import type { NotApplying } from './types.ts';

const EXTENSION = /\.([a-z0-9]+)$/;
/** `paths:` patterns are untrusted; longer ones are not looked at. */
const MAX_PATTERN_CHARS = 200;

function fromWords(text: string, table: ReadonlyMap<string, Stack>): Stack[] {
  return words(text.replace(/[-_:/]/g, ' ')).flatMap((w) => {
    const stack = table.get(w);
    return stack === undefined ? [] : [stack];
  });
}

/** Extensions in `paths:` patterns (`**\/*.py`, `src/**\/*.{ts,tsx}`). */
function fromPatterns(patterns: readonly string[]): Stack[] {
  return patterns.flatMap((raw) => {
    const p = raw.trim();
    if (p.length > MAX_PATTERN_CHARS) return [];
    const open = p.lastIndexOf('{');
    const exts = p.endsWith('}') && open >= 0 ? p.slice(open + 1, -1).split(',') : [EXTENSION.exec(p)?.[1] ?? ''];
    return exts.flatMap((e) => PATH_EXTENSIONS.get(e.trim().replace(/^\./, '').toLowerCase()) ?? []);
  });
}

export type Described = Pick<ListedPiece, 'name' | 'path' | 'description' | 'paths'>;

/** Where a piece mentions each stack: its name or path, its description, its `paths:` patterns. Unsorted. */
export interface StackSources {
  named: Stack[];
  said: Stack[];
  inPaths: Stack[];
}

export function stackSources(piece: Readonly<Described>): StackSources {
  const named = `${piece.name} ${piece.path.replace(/\.md$/i, '')}`;
  return {
    named: [...fromWords(named, STACK_KEYWORDS), ...fromWords(named, NAME_ONLY_KEYWORDS)],
    said: fromWords(piece.description, STACK_KEYWORDS),
    inPaths: fromPatterns(piece.paths ?? []),
  };
}

/** Stacks a piece is about, from its name, path, `paths:` and description. Common words count only in names. */
export function stacksMentioned(piece: Readonly<Described>): Stack[] {
  const { named, said, inPaths } = stackSources(piece);
  return [...new Set([...named, ...said, ...inPaths])].sort();
}

/** Pieces about stacks, none of which the user's projects use. Empty when no project stack is known. */
export function findNotApplying(pieces: readonly OwnedPiece[], userStacks: readonly Stack[]): NotApplying[] {
  if (userStacks.length === 0) return [];
  const used = new Set(userStacks);
  return pieces.flatMap(({ piece, origin, plugin }) => {
    const mentions = stacksMentioned(piece);
    if (mentions.length === 0 || mentions.some((s) => used.has(s))) return [];
    const ref = { kind: piece.kind, name: piece.name, origin, path: piece.path, ...(plugin === undefined ? {} : { plugin }) };
    return [{ piece: ref, mentions }];
  });
}

/** Whole plugins of a marketplace about stacks the user does not use (language servers, framework kits). */
export function pluginsNotApplying(plugins: readonly PluginInspection[], userStacks: readonly Stack[]): NotApplying[] {
  if (userStacks.length === 0) return [];
  const used = new Set(userStacks);
  return plugins.flatMap((plugin) => {
    const mentions = stacksMentioned({ name: plugin.name, path: '', description: plugin.description ?? '' });
    if (mentions.length === 0 || mentions.some((s) => used.has(s))) return [];
    return [{ piece: { kind: 'plugin' as const, name: plugin.name, origin: 'candidate' as const, path: plugin.root }, mentions }];
  });
}
