import path from 'node:path';
import type { CorrectionsReport } from '../start/corrections.ts';
import { clean, plural } from './text.ts';

const SIGNALS = { 'after-interrupt': 'after you stopped Claude', 'after-rejection': 'after you refused a tool', cue: 'opens like a correction' } as const;
const where = (project: string | null): string => (project === null ? 'outside your projects' : clean(path.basename(project)));

/** Messages that may be corrections, in words. Nothing is written. */
export function renderCorrections(report: CorrectionsReport): string {
  const { counts, window } = report;
  const lines = [
    `Read ${plural(window.sessions, 'session')} Claude Code keeps${window.from === null ? '' : ` (${window.from.slice(0, 10)} to ${(window.to ?? window.from).slice(0, 10)})`}: ${plural(counts.messages, 'message')} you typed, ${plural(counts.interrupts, 'stop')}, ${plural(counts.rejections, 'refused tool')}.`,
    `${plural(counts.candidates, 'message')} may be corrections. Matched by position and opening words: judge them. Quotes are cut and secret-like text removed.`,
    '',
    ...report.byProject.map((p) => `  ${where(p.project)}: ${p.candidates}`),
    '',
  ];
  for (const c of report.corrections) {
    lines.push(`${c.at === null ? '' : `${c.at.slice(0, 10)} `}${where(c.project)}, ${SIGNALS[c.signal]}${c.tool === null ? '' : ` (${clean(c.tool)})`}:`, `  "${clean(c.quote)}"`);
  }
  if (report.omitted > 0) lines.push('', `…and ${plural(report.omitted, 'more message')} past the limit.`);
  if (report.warnings.length > 0) lines.push('', 'Check', ...report.warnings.map((w) => `  - ${clean(w)}`));
  return lines.join('\n');
}
