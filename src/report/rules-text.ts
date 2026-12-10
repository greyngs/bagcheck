import type { RulesReport } from '../rules/find.ts';
import { clean, plural } from './text.ts';

const MAX_LINES_SHOWN = 5;

/** The checks a hook could make for the user's rules, each with the rule lines that ask for it. */
export function renderRules(report: RulesReport): string {
  const lines = [`Rules a hook could enforce (from ${plural(report.sources.length, 'instruction file')}). Word matching finds these: judge each one.`, ''];
  if (report.matches.length === 0) lines.push('None of your rules forbids something a hook can check before a tool runs.');
  for (const m of report.matches) {
    lines.push(`${m.check}: ${clean(m.does)}${m.decision === 'deny' ? ' (stops the call)' : ' (you approve each time)'}`);
    for (const l of m.lines.slice(0, MAX_LINES_SHOWN)) lines.push(`  ${clean(l.source)}:${l.line}  ${clean(l.text)}`);
    if (m.lines.length > MAX_LINES_SHOWN) lines.push(`  …and ${plural(m.lines.length - MAX_LINES_SHOWN, 'more line')} (see --json)`);
    lines.push('');
  }
  if (report.warnings.length > 0) lines.push('Check', ...report.warnings.map((w) => `  - ${clean(w)}`), '');
  if (report.matches.length > 0) lines.push('These hooks catch slips; they are not a security boundary, since a command can be written so no pattern sees it.');
  if (report.matches.length > 0) lines.push('To make a hook for some of them: bagcheck rules --draft <check>... , then take the folder it prints with --piece hooks.');
  return lines.join('\n').trimEnd();
}
