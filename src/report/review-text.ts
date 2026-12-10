import os from 'node:os';
import type { Duplicate, Profile, ReviewItem, ReviewReport } from '../review/types.ts';
import { originLabel, pieceLabel } from './fit-text.ts';
import { clean, num, plural } from './text.ts';

const MAX_LISTED = 40;
const HOME = os.homedir();

/** A folder with the home folder shortened, cleaned for the terminal. */
const where = (dir: string): string => clean(dir.startsWith(HOME) ? `~${dir.slice(HOME.length)}` : dir);
const day = (iso: string | null): string => (iso === null ? '?' : clean(iso.slice(0, 10)));

function itemLine(i: ReviewItem): string {
  const tokens = i.tokensPerTurn === null ? 'not measured' : `~${num(i.tokensPerTurn)} tok`;
  const uses = i.uses === null ? 'uses not measured' : plural(i.uses, 'use');
  const about = i.stacks.length > 0 ? `, about ${i.stacks.join(', ')}` : '';
  return `  - ${i.kind} ${clean(i.name)}: ${tokens}, ${uses}${about}`;
}

function capped<T>(list: readonly T[], line: (x: T) => string): string[] {
  const more = list.length > MAX_LISTED ? [`  … and ${list.length - MAX_LISTED} more (use --json for all)`] : [];
  return [...list.slice(0, MAX_LISTED).map(line), ...more];
}

function profileSection(p: Profile, projectCount: number): string[] {
  const others = projectCount - p.projects.length;
  const saving = p.tokensPerTurn > 0 && others > 0 ? ` Moving them saves ~${num(p.tokensPerTurn)} tokens per turn in ${others === 1 ? 'the other project' : `the other ${num(others)} projects`}.` : '';
  return [
    `Profile ${p.stacks.length > 0 ? p.stacks.join(' + ') : '(no shared stack)'}: ${p.projects.map(where).join(', ')}`,
    `  These are in ~/.claude, so every project loads them.${saving}`,
    ...capped(p.items, (i) => `  - ${i.kind} ${clean(i.name)}`),
  ];
}

function placementLines(report: ReviewReport): string[] {
  const user = report.items.filter((i) => i.place.where !== 'project');
  const base = user.filter((i) => i.place.where === 'base');
  const none = user.filter((i) => i.place.where === 'none');
  const lines = [`Where your pieces belong (${plural(report.projects.length, 'project')} read)`, ''];
  lines.push('Base: every project uses them, so ~/.claude is the right place', ...capped(base, itemLine), '');
  for (const p of report.profiles) lines.push(...profileSection(p, report.projects.length), '');
  if (none.length > 0) {
    lines.push('None of your projects: about stacks no project uses, and no session called them', ...capped(none, itemLine), '');
  }
  return lines;
}

function unusedLines(report: ReviewReport): string[] {
  const unused = report.items.filter((i) => i.uses === 0);
  if (unused.length === 0) return [];
  return [
    `Not called in these ${plural(report.window.sessions, 'transcript')}`,
    ...capped(unused, (i) => `${itemLine(i)} (${originLabel(i.origin)})`),
    '  A skill may still be used without being called by name; judge before removing anything.',
    '',
  ];
}

const duplicateLine = (d: Duplicate): string => {
  const why = d.reason === 'same-name' || d.reason === 'same-mcp-name' ? 'same name' : d.reason === 'similar-name' ? 'similar name' : 'similar description';
  return `  - ${pieceLabel(d.a)} (${originLabel(d.a.origin)}) and ${pieceLabel(d.b)} (${originLabel(d.b.origin)}): ${why}`;
};

/** The review as plain text. Every value read from files is cleaned. */
export function renderReview(report: ReviewReport): string {
  const { window } = report;
  const lines = [
    'Review of your setup (~/.claude and your projects)',
    'Read only: nothing was moved, removed or run. Token counts are estimates.',
    `Uses come from ${plural(window.sessions, 'transcript')} (sessions and subagent runs) Claude Code still keeps (${day(window.from)} to ${day(window.to)}); older ones are gone.`,
    'Rules and hooks leave no trace by name, so their uses are not measured.',
    '',
    'Projects',
    ...report.projects.map((p) => `  - ${where(p.path)}: ${p.stacks.length > 0 ? p.stacks.join(', ') : 'no stack found'}`),
    '',
    ...placementLines(report),
    ...unusedLines(report),
  ];
  const certain = report.duplicates.filter((d) => d.certainty === 'certain');
  const likely = report.duplicates.filter((d) => d.certainty === 'likely');
  if (certain.length > 0) lines.push('The same piece twice', ...capped(certain, duplicateLine), '');
  if (likely.length > 0) lines.push('Pieces that look alike (check whether both are needed)', ...capped(likely, duplicateLine), '');
  if (report.warnings.length > 0) lines.push('Warnings', ...capped(report.warnings, (w) => `  - ${clean(w)}`), '');
  return lines.join('\n').trimEnd();
}
