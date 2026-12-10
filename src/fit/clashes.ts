import { readText, type Reader } from '../inspect/fs-safe.ts';
import { TOPICS, type Topic } from './keywords.ts';
import type { OwnedPiece } from './overlap.ts';
import type { ClashEvidence, Instruction } from './types.ts';

export const MAX_LINE_CHARS = 300;
export const MAX_LINES_PER_SIDE = 3;
export const MAX_CLASHES = 300;
/** Rule lines kept: enough for any real set of instructions, bounded for a crafted one. */
export const MAX_RULE_LINES = 2_000;
const MAX_LINES_READ = 2_000;
const WORD_CHAR = /[a-z0-9áéíóúüñ]/;
const FENCE = /^\s*(```|~~~)/;

const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');

/** One pattern per topic, from fixed phrases: a phrase counts only as a whole word or phrase. */
const PATTERNS: ReadonlyArray<{ topic: Topic; pattern: RegExp }> = TOPICS.map((topic) => {
  const alternatives = topic.phrases.map((p) => {
    const before = WORD_CHAR.test(p[0] ?? '') ? '(?:^|[^a-z0-9áéíóúüñ])' : '';
    const after = WORD_CHAR.test(p[p.length - 1] ?? '') ? '(?:[^a-z0-9áéíóúüñ]|$)' : '';
    return `${before}${escape(p)}${after}`;
  });
  return { topic, pattern: new RegExp(alternatives.join('|')) };
});

export function topicsIn(line: string): Topic[] {
  const lower = line.toLowerCase();
  return PATTERNS.filter(({ pattern }) => pattern.test(lower)).map(({ topic }) => topic);
}

/** Non-empty lines, cut to a safe length; lines inside code blocks are left out when skipCode is set. */
function linesOf(text: string, skipCode: boolean): string[] {
  const lines: string[] = [];
  let inCode = false;
  for (const raw of text.split(/\r?\n/, MAX_LINES_READ)) {
    if (FENCE.test(raw)) {
      inCode = !inCode;
      continue;
    }
    const line = raw.trim().slice(0, MAX_LINE_CHARS);
    if (line !== '' && !(skipCode && inCode)) lines.push(line);
  }
  return lines;
}

export interface RuleLine {
  source: string;
  line: string;
  topics: Topic[];
}

/** Lines of the user's instructions that speak about a known topic. */
export function ruleLines(instructions: readonly Instruction[]): RuleLine[] {
  const found = instructions.flatMap(({ source, text }) =>
    linesOf(text, true).flatMap((line) => {
      const topics = topicsIn(line);
      return topics.length === 0 ? [] : [{ source, line, topics }];
    }),
  );
  return found.slice(0, MAX_RULE_LINES);
}

/** Up to MAX_LINES_PER_SIDE lines per topic; the map is local to one call, so pushing into it mutates nothing shared. */
function linesByTopic(lines: Iterable<{ line: string; topics: readonly Topic[] }>): Map<string, string[]> {
  const byTopic = new Map<string, string[]>();
  for (const { line, topics } of lines) {
    for (const topic of topics) {
      const list = byTopic.get(topic.id) ?? [];
      if (list.length < MAX_LINES_PER_SIDE) list.push(line);
      byTopic.set(topic.id, list);
    }
  }
  return byTopic;
}

function evidenceFor({ piece, origin, plugin }: OwnedPiece, text: string, rulesByTopic: ReadonlyMap<string, RuleLine[]>): ClashEvidence[] {
  const byTopic = linesByTopic(linesOf(text, false).map((line) => ({ line, topics: topicsIn(line) })));
  return TOPICS.flatMap((topic) => {
    const pieceLines = byTopic.get(topic.id);
    const matching = rulesByTopic.get(topic.id) ?? [];
    if (pieceLines === undefined || matching.length === 0) return [];
    return [{
      topic: topic.id,
      label: topic.label,
      piece: { kind: piece.kind, name: piece.name, origin, path: piece.path, ...(plugin === undefined ? {} : { plugin }) },
      pieceLines: pieceLines.slice(0, MAX_LINES_PER_SIDE),
      ruleLines: matching.slice(0, MAX_LINES_PER_SIDE).map(({ source, line }) => ({ source, line })),
    }];
  });
}

/**
 * Pairs of lines, a candidate piece's and the user's, that speak about the same topic. Claude judges whether
 * they clash; this only gathers the evidence.
 */
export async function findClashEvidence(reader: Reader, pieces: readonly OwnedPiece[], rules: readonly RuleLine[]): Promise<ClashEvidence[]> {
  if (rules.length === 0) return [];
  const rulesByTopic = new Map<string, RuleLine[]>();
  for (const rule of rules) for (const t of rule.topics) rulesByTopic.set(t.id, [...(rulesByTopic.get(t.id) ?? []), rule].slice(0, MAX_LINES_PER_SIDE));
  const found: ClashEvidence[] = [];
  for (const owned of pieces) {
    if (found.length >= MAX_CLASHES) break;
    const text = await readText(reader, owned.piece.path);
    if (text !== null) found.push(...evidenceFor(owned, text, rulesByTopic));
  }
  return found.slice(0, MAX_CLASHES);
}
