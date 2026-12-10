import path from 'node:path';
import { gatherProjects } from '../fit/fit.ts';
import { readUserSetup } from '../fit/setup.ts';
import type { FitOptions, Instruction } from '../fit/types.ts';
import { CHECKS, FORBIDS, type Check } from './checks.ts';

const MAX_LINE_CHARS = 300;
const MAX_LINES = 5_000;
const FENCE = /^\s*(`{3,}|~{3,})/;

export interface RuleLine {
  /** The file the rule is in. */
  source: string;
  /** Whose file: the user's own, or a project's (which may come from a cloned repository). */
  scope: 'user' | 'project';
  line: number;
  text: string;
}

export interface RuleMatch {
  check: string;
  does: string;
  decision: Check['decision'];
  on: Check['on'];
  /** The rule lines that ask for it. */
  lines: RuleLine[];
}

export interface RulesReport {
  /** Instruction and rule files read. */
  sources: string[];
  matches: RuleMatch[];
  warnings: string[];
}

/** The rule lines of one instruction file that ask for a check, outside code blocks. */
function linesFor(instruction: Instruction & { scope: RuleLine['scope'] }, check: Check): RuleLine[] {
  const found: RuleLine[] = [];
  // The fence that opened a code block (``` or ~~~, and its length) is the only one that closes it.
  let fence: string | null = null;
  const lines = instruction.text.split(/\r?\n/, MAX_LINES);
  for (const [i, raw] of lines.entries()) {
    const marker = FENCE.exec(raw)?.[1];
    if (marker !== undefined) {
      if (fence === null) fence = marker;
      else if (marker.startsWith(fence[0] ?? '') && marker.length >= fence.length) fence = null;
      continue;
    }
    const lower = raw.toLowerCase();
    if (fence !== null || !FORBIDS.test(lower) || !check.asks.test(lower)) continue;
    found.push({ source: instruction.source, scope: instruction.scope, line: i + 1, text: raw.trim().slice(0, MAX_LINE_CHARS) });
  }
  return found;
}

/**
 * The checks a hook could make for the user's own rules: lines of their CLAUDE.md files and rules that forbid
 * something a hook can see before a tool runs. Word matching finds candidates; Claude, in the skill, judges them.
 */
export async function findRules(opts: FitOptions): Promise<RulesReport> {
  const { setup, claudeJson } = await readUserSetup(opts.home);
  const { projects, warnings } = await gatherProjects(opts, null, claudeJson.projectPaths, claudeJson.projectMcp);
  const seen = new Set<string>();
  // Sources are made absolute, so the user's CLAUDE.md and a project's are told apart: the user's are relative to
  // ~/.claude, a project's start with the project's folder name (readProjectScope).
  const absolute = [
    ...setup.user.instructions.map((i) => ({ ...i, scope: 'user' as const, source: path.join(setup.user.root, i.source) })),
    ...projects.flatMap((p) => p.setup.instructions.map((i) => ({ ...i, scope: 'project' as const, source: path.join(path.dirname(p.path), i.source) }))),
  ];
  const instructions = absolute.filter((i) => {
    if (seen.has(i.source)) return false;
    seen.add(i.source);
    return true;
  });
  const matches = CHECKS.flatMap((check): RuleMatch[] => {
    const lines = instructions.flatMap((i) => linesFor(i, check));
    return lines.length === 0 ? [] : [{ check: check.id, does: check.does, decision: check.decision, on: check.on, lines }];
  });
  return { sources: [...seen], matches, warnings: [...setup.warnings, ...warnings] };
}
