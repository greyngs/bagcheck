import type { TakePlan } from '../take/types.ts';
import { clean, cleanUpTo, num, plural } from './text.ts';

const MAX_FILES_SHOWN = 200;
// Long enough that a change cannot hide past the cut; anything longer says how much is left out.
const MAX_POWER_CHARS = 2500;
const MAX_LINE_CHARS = 2000;
const MAX_REWRITES_SHOWN = 30;

const kb = (bytes: number): string => (bytes < 1024 ? `${num(bytes)} B` : `${num(Math.round(bytes / 1024))} KB`);

/** The plan in words: every file that would be created and every line that would change. Nothing is written. */
export function renderTakePlan(plan: TakePlan): string {
  const lines = [
    `Plan to take pieces from ${clean(plan.candidate)}`,
    `Into: ${clean(plan.base)} (${plan.scope === 'user' ? 'every project' : 'this project only'})`,
    'Nothing has been written. Files are only created, never overwritten.',
    '',
  ];
  for (const piece of plan.pieces) {
    const scripts = piece.files.filter((f) => f.script).length;
    lines.push(
      `${piece.kind} ${clean(piece.name)} from ${clean(piece.plugin)}${piece.version === null ? '' : ` ${clean(piece.version)}`} (license: "${clean(piece.license ?? 'not stated')}")`,
      `  becomes ${clean(piece.target)}`,
    );
    if (piece.powers.length > 0) {
      lines.push(`  ! Once copied it can act on its own: Claude Code honours these outside a plugin`, ...piece.powers.map((p) => `      ${cleanUpTo(p, MAX_POWER_CHARS)}`));
    }
    for (const f of piece.files.slice(0, MAX_FILES_SHOWN)) {
      lines.push(`  + ${clean(f.to)} (${kb(f.bytes)}${f.script ? ', script' : ''})`);
    }
    if (piece.files.length > MAX_FILES_SHOWN) lines.push(`  …and ${plural(piece.files.length - MAX_FILES_SHOWN, 'more file')} (see --json)`);
    if (scripts > 0) lines.push(`  ${plural(scripts, 'script')} copied: ${scripts === 1 ? 'it does' : 'they do'} not run now, but the ${piece.kind} may run ${scripts === 1 ? 'it' : 'them'} later.`);
    if (piece.rewrites.length > 0) {
      lines.push(`  Lines changed so the paths work outside the plugin:`);
      for (const r of piece.rewrites.slice(0, MAX_REWRITES_SHOWN)) {
        lines.push(`    ${clean(r.file)}:${r.line}`, `      - ${cleanUpTo(r.before, MAX_LINE_CHARS)}`, `      + ${cleanUpTo(r.after, MAX_LINE_CHARS)}`);
      }
      if (piece.rewrites.length > MAX_REWRITES_SHOWN) lines.push(`    …and ${num(piece.rewrites.length - MAX_REWRITES_SHOWN)} more (see --json)`);
    }
    lines.push('');
  }
  if (plan.refused.length > 0) {
    lines.push('Not taken');
    for (const r of plan.refused) lines.push(`  - ${clean(r.spec)}: ${clean(r.reason)}`);
    lines.push('');
  }
  if (plan.warnings.length > 0) lines.push('Check', ...plan.warnings.map((w) => `  - ${clean(w)}`), '');
  if (plan.pieces.length === 0) {
    lines.push('Nothing to take.');
    return lines.join('\n').trimEnd();
  }
  lines.push(
    `The record of taken pieces is updated: ${clean(plan.ledger)}`,
    `Fingerprint: ${plan.fingerprint}`,
    'To write exactly this, run the same command with --apply and this fingerprint.',
  );
  return lines.join('\n');
}
