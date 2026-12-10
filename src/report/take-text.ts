import type { PlannedPiece, TakePlan } from '../take/types.ts';
import { clean, cleanUpTo, num, plural, safeJson } from './text.ts';

const MAX_FILES_SHOWN = 200;
// Long enough that a change cannot hide past the cut; anything longer says how much is left out.
const MAX_POWER_CHARS = 2500;
const MAX_LINE_CHARS = 2000;
const MAX_REWRITES_SHOWN = 30;

const kb = (bytes: number): string => (bytes < 1024 ? `${num(bytes)} B` : `${num(Math.round(bytes / 1024))} KB`);

/** An MCP server: the entry exactly as it would be written, or the command the user runs. */
function serverLines(piece: PlannedPiece): string[] {
  const server = piece.server;
  if (server === undefined) return [];
  const lines = [`  ! Once added it acts on its own:`, ...piece.powers.map((p) => `      ${cleanUpTo(p, MAX_POWER_CHARS)}`)];
  // Printed as they are, never shortened: both are built by safeJson, which escapes every control character, and
  // the name is limited by the spec. The user must see exactly what is written or run.
  if (server.command !== null) {
    return [...lines, '  bagcheck does not write ~/.claude.json. To add it for every project, run this yourself:', `      ${server.command}`];
  }
  const entry = safeJson({ [server.name]: server.config }).split('\n');
  return [...lines, `  Entry added under "mcpServers" in ${clean(server.file ?? '')}:`, ...entry.map((l) => `      ${l}`)];
}

/** The plan in words: every file that would be created and every line that would change. Nothing is written. */
export function renderTakePlan(plan: TakePlan): string {
  const lines = [
    `Plan to take pieces from ${clean(plan.candidate)}`,
    `Into: ${clean(plan.base)} (${plan.scope === 'user' ? 'every project' : 'this project only'})`,
    plan.configEdits.length > 0
      ? 'Nothing has been written. Files are only created; a config file only gains entries, after a copy of it is kept.'
      : 'Nothing has been written. Files are only created, never overwritten.',
    '',
  ];
  for (const piece of plan.pieces) {
    if (piece.server !== undefined) {
      lines.push(`MCP server ${clean(piece.name)} from ${clean(piece.plugin)}${piece.version === null ? '' : ` ${clean(piece.version)}`} (license: "${clean(piece.license ?? 'not stated')}")`, ...serverLines(piece), '');
      continue;
    }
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
  for (const e of plan.configEdits) {
    lines.push(
      `${e.before === null ? 'New file' : 'Edited file'}: ${clean(e.file)}, adding ${e.adds.map(clean).join(', ')}; nothing already in it is changed or removed.`,
      ...(e.backup === null ? [] : [`  The file as it is now is kept first as ${clean(e.backup)} (readable only by you; do not commit it); --apply stops if the file changes before then.`]),
      ...(e.reformats ? ['  It is written back as bagcheck formats JSON, so its spacing and escapes may change; duplicate keys or very large numbers in it would not survive. The backup keeps the original.'] : []),
      '  Claude Code asks before it starts a server from a project .mcp.json, and that file is often committed: others get the server too.',
      '',
    );
  }
  if (plan.warnings.length > 0) lines.push('Check', ...plan.warnings.map((w) => `  - ${clean(w)}`), '');
  if (plan.pieces.length === 0) {
    lines.push('Nothing to take.');
    return lines.join('\n').trimEnd();
  }
  if (plan.pieces.every((p) => (p.server?.command ?? null) !== null)) {
    lines.push('Nothing for bagcheck to write: the commands above are the whole change, and only you run them.');
    return lines.join('\n').trimEnd();
  }
  lines.push(
    `The record of taken pieces is updated: ${clean(plan.ledger)}`,
    `Fingerprint: ${plan.fingerprint}`,
    'To write exactly this, run the same command with --apply and this fingerprint.',
  );
  return lines.join('\n');
}
