import type { MovePlan, MoveUndoPlan } from '../move/plan.ts';
import type { Refusal } from '../take/types.ts';
import { clean, plural } from './text.ts';

const MAX_FILES_SHOWN = 50;

function fileList(files: readonly string[], indent: string): string[] {
  const shown = files.slice(0, MAX_FILES_SHOWN).map((f) => `${indent}${clean(f)}`);
  return files.length > MAX_FILES_SHOWN ? [...shown, `${indent}…and ${plural(files.length - MAX_FILES_SHOWN, 'more file')} (see --json)`] : shown;
}

function refusedLines(refused: readonly Refusal[], heading: string): string[] {
  if (refused.length === 0) return [];
  return [heading, ...refused.map((r) => `  - ${clean(r.spec)}: ${clean(r.reason)}`), ''];
}

/** The move plan in words: what is copied where and what leaves `~/.claude`. Nothing is moved. */
export function renderMovePlan(plan: MovePlan): string {
  const where = plan.projects.length === 0 ? 'set aside: no project gets a copy' : `copied into ${plan.projects.map(clean).join(', ')}`;
  const lines = [`Plan to move pieces out of ${clean(plan.base)}, ${where}`, 'Nothing has been moved.', ''];
  for (const piece of plan.pieces) {
    lines.push(`${piece.kind} ${clean(piece.name)}`);
    for (const copy of piece.copies) lines.push(`  New in ${clean(copy.project)}:`, ...fileList(copy.files.map((f) => f.path), '    + '));
    lines.push('  Leaves ~/.claude:', ...fileList(piece.files.map((f) => f.from), '    - '), '');
  }
  lines.push(...refusedLines(plan.refused, 'Not moved'));
  if (plan.pieces.length === 0) {
    lines.push('Nothing to move.');
    return lines.join('\n').trimEnd();
  }
  lines.push(
    `The pieces are set aside in ${clean(plan.aside)}, where Claude Code does not load them; nothing is deleted.`,
    ...plan.warnings.map((w) => clean(w)),
    `The move is recorded in ${clean(plan.record)}, so move --undo can put it back.`,
    `Fingerprint: ${plan.fingerprint}`,
    'To move exactly this, run the same command with --apply and this fingerprint.',
  );
  return lines.join('\n');
}

/** The undo plan in words: what goes back into `~/.claude` and which copies are removed. */
export function renderMoveUndoPlan(plan: MoveUndoPlan): string {
  const lines = [`Plan to undo moves out of ${clean(plan.base)}`, 'Nothing has been changed. Copies are removed only while they are as bagcheck wrote them.', ''];
  for (const piece of plan.pieces) {
    lines.push(`${piece.kind} ${clean(piece.name)}`, '  Back into ~/.claude:', ...fileList(piece.restore.map((f) => f.path), '    + '));
    if (piece.remove.length > 0) lines.push('  Copies removed:', ...fileList(piece.remove.map((f) => f.path), '    - '));
    for (const gone of piece.gone) lines.push(`  (copy already gone: ${clean(gone)})`);
    lines.push('');
  }
  lines.push(...refusedLines(plan.refused, 'Not undone'));
  if (plan.pieces.length === 0) {
    lines.push('Nothing to undo.');
    return lines.join('\n').trimEnd();
  }
  lines.push(`The record is updated: ${clean(plan.record)}`, `Fingerprint: ${plan.fingerprint}`, 'To do exactly this, run the same command with --apply and this fingerprint.');
  return lines.join('\n');
}
