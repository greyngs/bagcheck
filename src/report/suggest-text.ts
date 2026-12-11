import path from 'node:path';
import type { Suggestion, SuggestReport } from '../suggest/suggest.ts';
import { clean, plural } from './text.ts';

function item(s: Suggestion): string[] {
  const lines = [`${clean(s.name)}${s.category === null ? '' : ` (${clean(s.category)})`}`, `  ${clean(s.description)}`];
  if (s.stacks.length > 0) {
    const projects = s.projects.map((p) => clean(path.basename(p))).join(', ');
    lines.push(`  For ${s.stacks.join(', ')}: ${projects}`);
  }
  lines.push(s.fitCommand === null ? `  Fetched from ${s.from === null ? 'a source bagcheck cannot show' : clean(s.from)} when installed; bagcheck has not read it` : `  Check it first: ${s.fitCommand}`);
  lines.push(`  Install all of it: ${s.install}`);
  return lines;
}

/** Plugins of a marketplace the user does not have, for the stacks of their projects. */
export function renderSuggest(report: SuggestReport): string {
  const updated = report.updated === null ? 'its copy on this computer' : `its copy on this computer, updated ${clean(report.updated)}`;
  const lines = [
    `From ${clean(report.marketplace)}: ${plural(report.plugins, 'plugin')}, read from ${updated}. Nothing was fetched.`,
    `You already have ${report.installed}; ${report.otherStacks} are about stacks your projects do not use. Your projects use: ${report.stacks.length === 0 ? 'no stack bagcheck knows' : report.stacks.join(', ')}.`,
    '',
    `For your stacks (${report.forStacks.length}), named first. Matched by words: judge them.`,
  ];
  for (const s of report.forStacks) lines.push(...item(s));
  if (report.forStacks.length === 0) lines.push('  None.');
  const general = Object.entries(report.general);
  if (general.length > 0) {
    lines.push('', 'Not about any stack, by category (see one with --category <name>):');
    lines.push(`  ${general.map(([c, n]) => `${clean(c)} ${n}`).join(', ')}`);
  }
  if (report.inCategory.length > 0) {
    lines.push('');
    for (const s of report.inCategory) lines.push(...item(s));
  }
  if (report.omitted > 0) lines.push('', `…and ${plural(report.omitted, 'more plugin')} past the limit.`);
  if (report.warnings.length > 0) lines.push('', 'Check', ...report.warnings.map((w) => `  - ${clean(w)}`));
  return lines.join('\n');
}
