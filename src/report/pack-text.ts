import type { Bundle } from '../pack/bundle.ts';
import type { UnpackPlan } from '../pack/unpack.ts';
import { renderTakePlan } from './take-text.ts';
import { clean, plural } from './text.ts';

const quote = (text: string): string => `'${text.replaceAll("'", "'\\''")}'`;

/** What `pack` wrote, in a few lines. */
export function renderPacked(folder: string, bundle: Bundle): string {
  const lines = [
    `Wrote the bundle to ${clean(folder)}`,
    `Groups: ${bundle.groups.map((g) => clean(g.folder)).join(', ')}; ${plural(bundle.plugins.length, 'plugin')} and ${plural(bundle.mcp.length, 'MCP server')} listed, not copied.`,
  ];
  if (bundle.skipped.length > 0) lines.push('Left out:', ...bundle.skipped.map((s) => `  - ${clean(s.kind)} ${clean(s.name)}: ${clean(s.reason)}`));
  lines.push(
    'It holds copies of your own files: keep it private, and do not commit it to a public repository.',
    'On the other machine: bagcheck unpack <folder> (add --profile <name>=<project> for each profile).',
  );
  return lines.join('\n');
}

/** Commands the user runs to install the bundle's plugins; bagcheck never installs. */
function pluginLines(plan: UnpackPlan): string[] {
  if (plan.plugins.length === 0) return [];
  const projectOf = new Map(plan.targets.filter((t) => t.folder !== 'base').map((t) => [t.folder, t.dir]));
  const sources = [...new Set(plan.plugins.flatMap((p) => (p.source === null ? [] : [p.source])))];
  const lines = [
    'Plugins: bagcheck does not install them. They come from the bundle, and a plugin runs its own code and hooks:',
    'run these only if you trust whoever made the bundle, and check each marketplace is the one you expect.',
  ];
  for (const source of sources) {
    const keys = plan.plugins.filter((p) => p.source === source).map((p) => p.key);
    lines.push(`  claude plugin marketplace add ${quote(source)}   # for ${keys.map(clean).join(', ')}`);
  }
  for (const p of plan.plugins) {
    const project = projectOf.get(p.folder);
    if (p.folder === 'base') lines.push(`  claude plugin install ${quote(p.key)} --scope user`);
    else if (project !== undefined) lines.push(`  (cd ${quote(project)} && claude plugin install ${quote(p.key)} --scope project)`);
    else lines.push(`  # ${clean(p.key)} belongs to ${clean(p.folder)}, which has no project here`);
  }
  if (plan.plugins.some((p) => p.source === null)) lines.push('  Some marketplaces were not a GitHub repo or plain https URL; add them by hand first.');
  return [...lines, ''];
}

/** The unpack plan: each group's take plan, then what is only listed. Nothing is written. */
export function renderUnpackPlan(plan: UnpackPlan): string {
  const lines = [
    `Plan to recreate the bundle ${clean(plan.bundle)}`,
    'Nothing has been written. A bundle is read as untrusted: if you did not make it, read its files first, since rules and skills in ~/.claude reach every project.',
    '',
  ];
  for (const group of plan.groups) {
    const where = group.scope === 'user' ? '~/.claude, for every project' : clean(group.dir);
    lines.push(`== ${clean(group.folder)} → ${where}`, renderTakePlan(group.plan, false), '');
    if (group.unnamed.length > 0) lines.push(`Not recreated (their names cannot be written as a piece): ${group.unnamed.map(clean).join(', ')}`, '');
  }
  if (plan.notes.length > 0) lines.push(...plan.notes.map((n) => `Not recreated: ${clean(n)}`), '');
  for (const u of plan.unmapped) {
    const hint = u.projects.length > 0 ? ` (on the other machine: ${u.projects.map(clean).join(', ')})` : '';
    lines.push(`Not recreated: ${clean(u.folder)}, for ${u.stacks.map(clean).join(', ') || 'no stack'}${hint}. Add --profile ${clean(u.folder)}=<project> to recreate it.`);
  }
  if (plan.unmapped.length > 0) lines.push('');
  lines.push(...pluginLines(plan));
  if (plan.mcp.length > 0) lines.push(`MCP servers, not packed (their settings may hold secrets); add them yourself: ${plan.mcp.map((m) => clean(m.name)).join(', ')}`, '');
  if (plan.skipped.length > 0) lines.push(`Left out when it was packed: ${plan.skipped.map((s) => `${clean(s.kind)} ${clean(s.name)}`).join(', ')}`, '');
  if (plan.groups.every((g) => g.plan.pieces.length === 0)) {
    lines.push('Nothing for bagcheck to write.');
    return lines.join('\n').trimEnd();
  }
  lines.push(`Fingerprint: ${plan.fingerprint}`, 'To write exactly this, run the same command with --apply and this fingerprint.');
  return lines.join('\n');
}
