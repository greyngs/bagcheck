import type { PlannedPiece, TakePlan } from '../take/types.ts';
import type { UndoPlan } from '../take/undo.ts';
import { clean, cleanUpTo, num, plural, safeJson } from './text.ts';

const MAX_FILES_SHOWN = 200;
// Long enough that a change cannot hide past the cut; anything longer says how much is left out.
const MAX_POWER_CHARS = 2500;
const MAX_LINE_CHARS = 2000;
const MAX_REWRITES_SHOWN = 30;
/** Hook commands are written out whole in the entry below, so the summary and the changes show their start. */
const MAX_HOOK_LINE_CHARS = 300;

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

const heading = (what: string, piece: PlannedPiece): string =>
  `${what} from ${clean(piece.plugin)}${piece.version === null ? '' : ` ${clean(piece.version)}`} ${piece.own === true ? '(from a bundle)' : `(license: "${clean(piece.license ?? 'not stated')}")`}`;

function fileLines(piece: PlannedPiece): string[] {
  const lines = piece.files.slice(0, MAX_FILES_SHOWN).map((f) => `  + ${clean(f.to)} (${kb(f.bytes)}${f.script ? ', script' : ''})`);
  if (piece.files.length > MAX_FILES_SHOWN) lines.push(`  …and ${plural(piece.files.length - MAX_FILES_SHOWN, 'more file')} (see --json)`);
  return lines;
}

/** A plugin's hooks: what each does, the files copied, the commands changed, and the groups exactly as written. */
function hookLines(piece: PlannedPiece): string[] {
  const hooks = piece.hooks;
  if (hooks === undefined) return [];
  const lines = [
    '  ! Once added they run on their own, as you, without asking, in every session they apply to:',
    ...piece.powers.map((p) => `      ${cleanUpTo(p, MAX_HOOK_LINE_CHARS)}`),
    ...fileLines(piece),
    ...(piece.files.some((f) => f.script) ? ['  The scripts above are not shown here: bagcheck refuses ones that download or need the plugin, but read them before saying yes.'] : []),
  ];
  if (hooks.changed.length > 0) {
    lines.push('  Commands changed so they run the copies instead of the plugin:');
    for (const c of hooks.changed) lines.push(`      - ${cleanUpTo(c.before, MAX_HOOK_LINE_CHARS)}`, `      + ${cleanUpTo(c.after, MAX_HOOK_LINE_CHARS)}`);
    if (hooks.changed.some((c) => c.after.length > MAX_HOOK_LINE_CHARS)) lines.push('      (each command is written out whole in the entry below)');
  }
  // Printed as it is: safeJson escapes every control character, and the user approves exactly this.
  const byEvent = new Map<string, unknown[]>();
  for (const g of hooks.groups) byEvent.set(g.event, [...(byEvent.get(g.event) ?? []), g.config]);
  lines.push(`  Added under "hooks" in ${clean(hooks.file)}, after any hooks already there:`, ...safeJson(Object.fromEntries(byEvent)).split('\n').map((l) => `      ${l}`));
  return lines;
}

/** What a reader of the edited file should know about where it applies. */
function configNote(file: string): string {
  if (file.endsWith('.mcp.json')) return 'Claude Code asks before it starts a server from a project .mcp.json, and that file is often committed: others get the server too.';
  if (file.endsWith('settings.local.json')) return 'settings.local.json is meant for you alone in this project; check that git ignores it (bagcheck does not touch .gitignore).';
  return 'This settings file applies to every project you open.';
}

/** The plan in words: every file that would be created and every line that would change. Nothing is written. */
export function renderTakePlan(plan: TakePlan, withFingerprint = true): string {
  const lines = [
    ...(plan.sources === undefined ? [plan.candidate === '' ? 'Plan for a new project' : `Plan to take pieces from ${clean(plan.candidate)}`] : ['Plan to take pieces from these folders, all or none:', ...plan.sources.map((s) => `  - ${clean(s)}`)]),
    `Into: ${clean(plan.base)} (${plan.scope === 'user' ? 'every project' : 'this project only'})`,
    plan.configEdits.length > 0
      ? 'Nothing has been written. Files are only created; a config file only gains entries, after a copy of it is kept.'
      : 'Nothing has been written. Files are only created, never overwritten.',
    ...(plan.pieces.some((p) => p.files.length > 0 && p.kind !== 'instructions') ? ['Files are listed, not their text: read a piece before you agree to take it.'] : []),
    '',
  ];
  for (const piece of plan.pieces) {
    if (piece.server !== undefined) {
      lines.push(heading(`MCP server ${clean(piece.name)}`, piece), ...serverLines(piece), '');
      continue;
    }
    if (piece.hooks !== undefined) {
      lines.push(heading('Hooks', piece), ...hookLines(piece), '');
      continue;
    }
    if (piece.kind === 'instructions') {
      // Checked for control and direction characters when planned, so it is shown exactly as it will be written.
      const text = (piece.text ?? '').replace(/\n$/, '').split('\n');
      lines.push(`A new CLAUDE.md for this project, read every turn`, `  becomes ${clean(piece.target)}`, ...text.map((l) => `  | ${l}`), '');
      continue;
    }
    const scripts = piece.files.filter((f) => f.script).length;
    lines.push(heading(`${piece.kind} ${clean(piece.name)}`, piece), `  becomes ${clean(piece.target)}`);
    if (piece.powers.length > 0) {
      lines.push(`  ! Once copied it can act on its own: Claude Code honours these outside a plugin`, ...piece.powers.map((p) => `      ${cleanUpTo(p, MAX_POWER_CHARS)}`));
    }
    lines.push(...fileLines(piece));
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
      `${e.before === null ? 'New file' : 'Edited file'}: ${clean(e.file)}, adding ${e.changes.map(clean).join(', ')}; nothing already in it is changed or removed.`,
      ...(e.backup === null ? [] : [`  The file as it is now is kept first as ${clean(e.backup)} (readable only by you; do not commit it); --apply stops if the file changes before then.`]),
      ...(e.reformats ? ['  It is written back as bagcheck formats JSON, so its spacing and escapes may change; duplicate keys or very large numbers in it would not survive. The backup keeps the original.'] : []),
      `  ${configNote(e.file)}`,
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
  lines.push(`The record of taken pieces is updated: ${clean(plan.ledger)}`);
  // Part of a larger plan (unpack), the fingerprint to give is that plan's, not this one's.
  if (withFingerprint) lines.push(`Fingerprint: ${plan.fingerprint}`, 'To write exactly this, run the same command with --apply and this fingerprint.');
  return lines.join('\n');
}

/** The undo plan in words: every file that would be removed and every config entry taken out. Nothing is removed. */
export function renderUndoPlan(plan: UndoPlan): string {
  const lines = [
    `Plan to undo pieces taken into ${clean(plan.base)} (${plan.scope === 'user' ? 'every project' : 'this project only'})`,
    'Nothing has been removed. Only files and entries still as bagcheck wrote them are removed.',
    '',
  ];
  for (const piece of plan.pieces) {
    lines.push(`${piece.kind === 'hooks' ? 'Hooks' : `${piece.kind} ${clean(piece.name)}`} from ${clean(piece.plugin)}`);
    for (const f of piece.remove.slice(0, MAX_FILES_SHOWN)) lines.push(`  - ${clean(f.path)}`);
    if (piece.remove.length > MAX_FILES_SHOWN) lines.push(`  …and ${plural(piece.remove.length - MAX_FILES_SHOWN, 'more file')} (see --json)`);
    for (const f of piece.gone) lines.push(`  (already gone: ${clean(f)})`);
    for (const e of piece.entries) lines.push(`  - ${clean(e)}`);
    lines.push('');
  }
  if (plan.refused.length > 0) {
    lines.push('Not undone');
    for (const r of plan.refused) lines.push(`  - ${clean(r.spec)}: ${clean(r.reason)}`);
    lines.push('');
  }
  for (const e of plan.configEdits) {
    lines.push(
      `Edited file: ${clean(e.file)}, to ${e.changes.map(clean).join(', ')}; nothing else in it is changed.`,
      ...(e.backup === null ? [] : [`  The file as it is now is kept first as ${clean(e.backup)} (readable only by you; do not commit it); --apply stops if the file changes before then.`]),
      ...(e.reformats ? ['  It is written back as bagcheck formats JSON, so its spacing and escapes may change. The backup keeps the original.'] : []),
      '',
    );
  }
  if (plan.warnings.length > 0) lines.push('Check', ...plan.warnings.map((w) => `  - ${clean(w)}`), '');
  if (plan.pieces.length === 0) {
    lines.push('Nothing to undo.');
    return lines.join('\n').trimEnd();
  }
  lines.push(
    `The record of taken pieces is updated: ${clean(plan.ledger)}`,
    `Fingerprint: ${plan.fingerprint}`,
    'To remove exactly this, run the same command with --apply and this fingerprint.',
  );
  return lines.join('\n');
}
