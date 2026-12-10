import type { BudgetFinding, ClashEvidence, FitReport, NotApplying, Origin, Overlap, PieceRef } from '../fit/types.ts';
import { clean, num, plural } from './text.ts';

const MAX_PROJECTS_SHOWN = 10;
const MAX_NAMES_PER_STACK = 8;
const MAX_OVERLAPS_SHOWN = 20;
const MAX_NAMES_PER_TOPIC = 6;
const MAX_QUOTE_CHARS = 140;

export function originLabel(origin: Origin): string {
  if (origin === 'user') return 'yours';
  if (origin === 'candidate') return 'candidate';
  if (origin.startsWith('plugin:')) return `plugin ${clean(origin.slice('plugin:'.length))}`;
  const dir = origin.slice('project:'.length);
  return `project ${clean(dir.split(/[\\/]/).pop() ?? dir)}`;
}

export const pieceLabel = (p: PieceRef): string => `${p.kind} ${clean(p.name)}${p.plugin === undefined ? '' : ` (${clean(p.plugin)})`}`;
const quote = (text: string): string => `"${clean(text).slice(0, MAX_QUOTE_CHARS)}"`;

function header(report: FitReport): string[] {
  const { candidate } = report;
  const title =
    candidate.kind === 'marketplace'
      ? `marketplace ${clean(candidate.marketplace ?? '')} (${plural(candidate.plugins.length, 'plugin')} in this folder; counted as if all were installed)`
      : clean(candidate.plugins[0]?.name ?? candidate.path);
  const lines = [`Fit of ${title} with your setup`, 'Read only: nothing was installed, started or run. Counts and matches are estimates.', ''];
  if (report.alreadyInstalled.length > 0) {
    lines.push(`Already installed: ${report.alreadyInstalled.map(clean).join(', ')} (compared without it)`, '');
  }
  if (report.projects.length === 0) {
    lines.push('Projects: none found in Claude Code\'s history. Pass --project <folder> to compare with your stacks.');
    return lines;
  }
  lines.push(`Projects: ${num(report.projects.length)}; stacks: ${report.userStacks.join(', ')}`);
  for (const p of report.projects.slice(0, MAX_PROJECTS_SHOWN)) lines.push(`  - ${clean(p.path)} (${p.stacks.join(', ') || 'no stack marker'})`);
  if (report.projects.length > MAX_PROJECTS_SHOWN) lines.push(`  …and ${num(report.projects.length - MAX_PROJECTS_SHOWN)} more`);
  return lines;
}

function budgetLine(b: BudgetFinding): string {
  const today = b.existingWithoutDescription === 0 ? 'all keep their description' : `${num(b.existingWithoutDescription)} lose it`;
  const after = b.combinedWithoutDescription === 0 ? 'all keep it' : `about ${num(b.combinedWithoutDescription)} lose it`;
  return `  ${b.window} window (budget ${num(b.budgetChars)} chars): today ${plural(b.existingEntries, 'entry', 'entries')}, ${today}; with this ${num(b.existingEntries + b.candidateEntries)}, ${after}`;
}

function budget(report: FitReport): string[] {
  const user = report.budget.filter((b) => b.project === null);
  const projects = report.budget.filter((b) => b.project !== null);
  if (user.length === 0) return [];
  const lines = ['Skill listing (skills and commands; descriptions past the budget are dropped)', ...user.map(budgetLine)];
  for (const dir of new Set(projects.map((b) => b.project))) {
    lines.push(`  In ${clean(dir ?? '')}, with its own skills:`);
    lines.push(...projects.filter((b) => b.project === dir).map((b) => `  ${budgetLine(b)}`));
  }
  return lines;
}

const REASON_TEXT: Record<Overlap['reason'], string> = {
  'same-name': 'same name',
  'similar-name': 'similar name',
  'similar-description': 'similar description',
  'same-hook': 'same event and tools; both would run',
  'same-mcp-name': 'same server name',
};

function hookLines(hooks: readonly Overlap[]): string[] {
  if (hooks.length === 0) return [];
  const byEvent = new Map<string, number>();
  for (const o of hooks) {
    const event = o.candidate.name.split(' ')[0] ?? '';
    byEvent.set(event, (byEvent.get(event) ?? 0) + 1);
  }
  const events = [...byEvent].map(([event, n]) => `${clean(event)} ×${n}`).join(', ');
  return [`  - Hooks on events and tools where you already run hooks (both would run): ${events}`];
}

function overlaps(report: FitReport): string[] {
  if (report.overlaps.length === 0) return ['Overlaps: none found.'];
  const hooks = report.overlaps.filter((o) => o.reason === 'same-hook');
  const pieces = report.overlaps.filter((o) => o.reason !== 'same-hook');
  const lines = [`Overlaps with what you have (${num(report.overlaps.length)})`];
  for (const o of pieces.slice(0, MAX_OVERLAPS_SHOWN)) {
    const score = o.score === null ? '' : `, ${Math.round(o.score * 100)}% alike`;
    lines.push(`  - [${o.certainty}] ${pieceLabel(o.candidate)} ↔ ${pieceLabel(o.existing)} (${originLabel(o.existing.origin)}): ${REASON_TEXT[o.reason]}${score}`);
  }
  if (pieces.length > MAX_OVERLAPS_SHOWN) lines.push(`  …and ${num(pieces.length - MAX_OVERLAPS_SHOWN)} more (see --json)`);
  return [...lines, ...hookLines(hooks)];
}

function notApplying(report: FitReport): string[] {
  if (report.projects.length === 0) return [];
  if (report.notApplying.length === 0) return ['Pieces for stacks you do not use: none.'];
  const byStacks = new Map<string, NotApplying[]>();
  for (const n of report.notApplying) {
    const key = n.mentions.join(', ');
    byStacks.set(key, [...(byStacks.get(key) ?? []), n]);
  }
  const lines = [`Pieces for stacks none of your projects use (${num(report.notApplying.length)})`];
  for (const [stacks, group] of [...byStacks].sort((a, b) => b[1].length - a[1].length)) {
    const names = group.slice(0, MAX_NAMES_PER_STACK).map((n) => `${n.piece.kind === 'plugin' ? 'plugin ' : ''}${clean(n.piece.name)}`).join(', ');
    const more = group.length > MAX_NAMES_PER_STACK ? `, …${num(group.length - MAX_NAMES_PER_STACK)} more` : '';
    lines.push(`  - ${stacks} (${num(group.length)}): ${names}${more}`);
  }
  return lines;
}

function topicLines(group: readonly ClashEvidence[]): string[] {
  const first = group[0];
  if (first === undefined) return [];
  const names = group.slice(0, MAX_NAMES_PER_TOPIC).map((c) => pieceLabel(c.piece)).join(', ');
  const more = group.length > MAX_NAMES_PER_TOPIC ? `, …${num(group.length - MAX_NAMES_PER_TOPIC)} more` : '';
  return [
    `  - ${clean(first.label)}: ${plural(group.length, 'piece')} mention it: ${names}${more}`,
    ...first.ruleLines.map((r) => `      you say: ${quote(r.line)} (${clean(r.source)})`),
  ];
}

function clashes(report: FitReport): string[] {
  if (report.clashes.length === 0) return [];
  const byTopic = new Map<string, ClashEvidence[]>();
  for (const c of report.clashes) byTopic.set(c.topic, [...(byTopic.get(c.topic) ?? []), c]);
  return [
    'Topics your instructions also speak about (for Claude to judge with the lines in --json; bagcheck does not decide)',
    ...[...byTopic.values()].flatMap(topicLines),
  ];
}

export function renderFit(report: FitReport): string {
  const sections = [header(report), budget(report), overlaps(report), notApplying(report), clashes(report)];
  const warnings = report.warnings.length > 0 ? ['Warnings', ...report.warnings.map((w) => `  - ${clean(w)}`)] : [];
  return [...sections, warnings]
    .filter((s) => s.length > 0)
    .map((s) => s.join('\n'))
    .join('\n\n')
    .trimEnd();
}
