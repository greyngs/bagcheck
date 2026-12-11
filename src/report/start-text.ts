import path from 'node:path';
import type { HavePiece, KitPiece, StartReport } from '../start/start.ts';
import { clean, plural } from './text.ts';

const name = (p: string): string => clean(path.basename(p));
const tokens = (n: number | null): string => (n === null ? '' : `, ~${n} tokens/turn`);
const stacks = (s: readonly string[]): string => (s.length === 0 ? 'no stack' : s.join(', '));

function kitLine(p: KitPiece): string {
  const uses = p.uses === null ? 'not counted' : plural(p.uses, 'use');
  const also = p.alsoIn.length === 0 ? '' : `; also in ${p.alsoIn.map(name).join(', ')}`;
  return `  ${p.kind} ${clean(p.name)} from ${name(p.project)} (${stacks(p.stacks)}): ${uses} there${tokens(p.tokensPerTurn)}${also}`;
}

function haveLine(p: HavePiece): string {
  const uses = p.uses === null ? 'not counted' : plural(p.uses, 'use');
  const where = p.usedInSiblings.length === 0 ? '' : ` (in ${p.usedInSiblings.map(name).join(', ')})`;
  return `  ${p.kind} ${clean(p.name)} (${stacks(p.stacks)}): ${uses}${where}${tokens(p.tokensPerTurn)}`;
}

/** What a new project could start with, in words. Nothing is written. */
export function renderStart(report: StartReport): string {
  const { target } = report;
  const lines = [
    `Starting kit for ${clean(target.path)}`,
    `Stacks: ${stacks(target.stacks)}${target.declared.length > 0 ? ` (given: ${target.declared.join(', ')})` : ''}. CLAUDE.md: ${target.hasInstructions ? 'yes' : 'none yet'}.`,
    `Read from ${plural(report.window.sessions, 'session')} Claude Code keeps. Nothing was written. Token counts are estimates.`,
    ...(report.hasHistory
      ? []
      : ['', 'No earlier sessions or projects of the same stacks were found, so there is nothing to compare with yet.', 'This is a first CLAUDE.md and plugins for its stacks; pieces of your other projects come once you have some.']),
    '',
    `Your projects of the same stacks (${report.siblings.length}):`,
    ...(report.siblings.length === 0
      ? ['  None.']
      : report.siblings.map((s) => `  ${name(s.path)}: shares ${s.shared.join(', ')}${s.instructions.length === 0 ? '' : `; has ${s.instructions.map((f) => clean(path.relative(s.path, f))).join(', ')}`}`)),
    '',
    `Commands its files show (${target.commands.length}):`,
    ...(target.commands.length === 0 ? ['  None yet.'] : target.commands.map((c) => `  ${c.purpose}: ${clean(c.command)} (from ${clean(c.from)})`)),
    '',
    `Pieces of those projects that fit (${report.pieces.length}), about its stacks first:`,
    ...(report.pieces.length === 0 ? ['  None.'] : report.pieces.map(kitLine)),
    '',
    `Plugins installed for this folder alone (${target.plugins.length}):`,
    ...(target.plugins.length === 0 ? ['  None.'] : target.plugins.map((p) => `  ${clean(p.key)} (${p.scope} scope)`)),
    '',
    `Already on in every project, so nothing to take (${report.have.length}):`,
    ...(report.have.length === 0 ? ['  None.'] : report.have.map(haveLine)),
    '',
  ];
  if (report.plugins === null) lines.push('Plugins: not read (see Check).');
  else {
    lines.push(`Plugins for its stacks you do not have (${report.plugins.length}). Matched by words: judge them.`);
    lines.push(...(report.plugins.length === 0 ? ['  None.'] : report.plugins.map((p) => `  ${clean(p.name)}: ${clean(p.description)}\n    ${clean(p.installAt)}   (${p.scope} scope: ${clean(p.scopeWhy)})`)));
  }
  if (target.claudeMdDraft !== null) {
    lines.push('', 'A first CLAUDE.md (a draft; nothing was written):', ...target.claudeMdDraft.trimEnd().split('\n').map((l) => `  | ${clean(l)}`));
  }
  if (report.warnings.length > 0) lines.push('', 'Check', ...report.warnings.map((w) => `  - ${clean(w)}`));
  return lines.join('\n');
}
