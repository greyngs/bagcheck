import { CONTEXT_WINDOWS, costOf, listingBudgetChars, type PluginCost, type WindowName } from '../inspect/cost.ts';
import type { HookSummary, Inspection, ListedPiece, PluginInspection } from '../inspect/types.ts';

const WINDOW_NAMES: readonly WindowName[] = ['200K', '1M'];
const HEAVIEST = 5;
const MAX_REMOTE = 10;
export const num = (n: number): string => n.toLocaleString('en-US');
const MAX_FIELD_CHARS = 300;
// C0 and C1 control characters (escape sequences, carriage returns, newlines), bidi marks and overrides, line
// separators, zero-width and tag characters (which can hide text).
// What JSON.stringify leaves unescaped but a terminal still acts on.
const RAW_IN_JSON = /[\u007f-\u009f\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff\u{e0000}-\u{e007f}]/gu;
const UNSAFE_CHARS = /[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff\u{e0000}-\u{e007f}]/gu;

/**
 * Every string read from the inspected folder goes through here before it reaches the terminal, so a name or
 * description cannot move the cursor, erase lines or hide a warning.
 */
export function clean(text: string): string {
  const safe = cleanAll(text);
  return safe.length > MAX_FIELD_CHARS ? `${safe.slice(0, MAX_FIELD_CHARS)}…` : safe;
}

const cleanAll = (text: string): string => text.replace(UNSAFE_CHARS, ' ').replace(/ {2,}/g, ' ').trim();

/** Like clean, with a longer limit, and saying how much was left out so nothing hides past the cut. */
export function cleanUpTo(text: string, maxChars: number): string {
  const safe = cleanAll(text);
  return safe.length > maxChars ? `${safe.slice(0, maxChars)}… (${safe.length - maxChars} more characters)` : safe;
}

/** JSON for the terminal: characters that JSON.stringify leaves raw (C1 controls, bidi marks) are escaped too. */
export function safeJson(value: unknown, space = 2): string {
  const escape = (c: string): string => [...Array(c.length).keys()].map((i) => `\\u${c.charCodeAt(i).toString(16).padStart(4, '0')}`).join('');
  return JSON.stringify(value, null, space).replace(RAW_IN_JSON, escape);
}
export const plural = (n: number, one: string, many = `${one}s`): string => `${num(n)} ${n === 1 ? one : many}`;

function row(label: string, count: number, tokens: string, note: string): string {
  return `  ${label.padEnd(12)}${String(count).padStart(5)}  ${tokens.padStart(13)}  ${note}`;
}

function contents(cost: PluginCost, plugin: PluginInspection): string[] {
  const tok = (n: number): string => `~${num(n)} tok`;
  const rows: Array<[string, number, string, string]> = [
    ['Skills', cost.skills.count, tok(cost.skills.tokensPerTurn), 'name and description every turn; the rest when used'],
    ['Commands', cost.commands.count, tok(cost.commands.tokensPerTurn), 'listed with the skills'],
    ['Subagents', cost.agents.count, tok(cost.agents.tokensPerTurn), 'name and description every turn'],
    ['Hooks', cost.hooks.count, '0 tok', `run outside the model; ${cost.hooks.onEveryToolCall} on every tool call`],
    ['MCP servers', cost.mcp, 'not measured', 'tool schemas load at start unless deferred'],
    ['LSP servers', cost.lsp, 'not measured', 'language servers for code diagnostics'],
  ];
  const present = rows.filter(([, count]) => count > 0);
  const lines = [
    `Every turn (estimate): ~${num(cost.tokensPerTurn)} tokens before you type`,
    ...(present.length > 0 ? present.map((r) => row(...r)) : [(plugin.modules ?? []).length > 0 ? '  Nothing in the model\'s context: its code runs in the app (below).' : '  Nothing Claude Code loads: no skills, commands, subagents, hooks or servers.']),
  ];
  if (cost.hooks.useModel > 0) lines.push(`  ${plural(cost.hooks.useModel, 'hook')} ask a model when they run, which spends tokens then.`);
  if (cost.rulesIfCopied.count > 0) {
    lines.push(
      `Not loaded by the plugin: ${plural(cost.rulesIfCopied.count, 'rule file')} (~${num(cost.rulesIfCopied.tokensPerTurn)} tok every turn if all were copied; ${cost.rulesIfCopied.scoped} limited by paths:)`,
    );
  }
  if (plugin.installScripts.length > 0) lines.push(`Install scripts (listed, not run): ${plugin.installScripts.map(clean).join(', ')}`);
  if ((plugin.modules ?? []).length > 0) lines.push(`App code (hooks modules; the desktop app runs them as you, with no further prompt; listed, not run): ${(plugin.modules ?? []).map(clean).join(', ')}`);
  return lines;
}

function listing(cost: PluginCost): string[] {
  if (cost.listing.entries === 0) return [];
  const lines = [`Skill listing: ${plural(cost.listing.entries, 'entry', 'entries')}, ${num(cost.listing.chars)} characters`];
  for (const name of WINDOW_NAMES) {
    const budget = listingBudgetChars(CONTEXT_WINDOWS[name]);
    lines.push(`  ${name} window (budget ${num(budget)} chars): about ${num(cost.listing.withDescription[name])} keep their description`);
  }
  return lines;
}

function hookLines(hooks: readonly HookSummary[]): string[] {
  if (hooks.length === 0) return [];
  const byEvent = new Map<string, HookSummary[]>();
  for (const hook of hooks) byEvent.set(hook.event, [...(byEvent.get(hook.event) ?? []), hook]);
  const lines = ['Hooks (commands that run on their own; none were run here)'];
  for (const [event, group] of byEvent) {
    lines.push(`  ${clean(group[0]?.when ?? event)} (${clean(event)}) ×${group.length}`);
    for (const h of group) {
      const flags = [
        h.reach === 'every-tool-call' ? 'every tool call' : h.reach === 'some-tools' ? `tools: ${clean(h.matcher ?? '')}` : null,
        h.timeoutSec === null ? null : `timeout ${h.timeoutSec}s`,
        h.async ? 'async' : null,
        h.inlineCode ? 'inline code' : null,
        h.chained ? 'chains commands' : null,
        h.downloads ? 'downloads' : null,
        h.usesModel ? 'asks a model' : null,
      ].filter((f) => f !== null);
      lines.push(`    - ${clean(h.label)}${flags.length > 0 ? ` (${flags.join(', ')})` : ''}`);
    }
  }
  return lines;
}

function heaviest(pieces: readonly ListedPiece[]): string[] {
  const top = [...pieces].sort((a, b) => b.listingChars - a.listingChars).slice(0, HEAVIEST);
  if (top.length === 0) return [];
  return ['Longest descriptions', ...top.map((p) => `  - ${p.kind} ${clean(p.name)}: ${num(p.listingChars)} chars`)];
}

function serverLines(plugin: PluginInspection): string[] {
  return [...plugin.mcp, ...plugin.lsp].map((s) => {
    const where = clean(s.host ?? s.command ?? 'unknown');
    const env = s.envVars.length > 0 ? `; reads ${s.envVars.map(clean).join(', ')}` : '';
    return `  - ${s.kind.toUpperCase()} ${clean(s.name)}: ${s.transport}, ${where}${env}`;
  });
}

export function renderPlugin(plugin: PluginInspection): string {
  const cost = costOf(plugin);
  const title = [plugin.name, plugin.version].filter((v) => v !== null).map(clean).join(' ');
  const servers = serverLines(plugin);
  return [
    `${title}${plugin.author === null ? '' : ` by ${clean(plugin.author)}`} [${plugin.kind}, ${clean(plugin.root)}]`,
    ...(plugin.description === null ? [] : [clean(plugin.description)]),
    '',
    ...contents(cost, plugin),
    ...(servers.length > 0 ? ['Servers', ...servers] : []),
    '',
    ...listing(cost),
    '',
    ...hookLines(plugin.hooks),
    '',
    ...heaviest([...plugin.skills, ...plugin.commands, ...plugin.agents]),
  ]
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trimEnd();
}

export function renderInspection(inspection: Inspection): string {
  const head =
    inspection.kind === 'marketplace'
      ? `Marketplace ${clean(inspection.marketplace ?? '')}: ${plural(inspection.plugins.length, 'plugin')} in this folder, ${num(inspection.remotePlugins.length)} elsewhere`
      : `Read ${clean(inspection.path)}`;
  const parts = [head, 'Read only: nothing was installed, started or run. Token counts are estimates.', ''];
  for (const plugin of inspection.plugins) parts.push(renderPlugin(plugin), '');
  if (inspection.remotePlugins.length > 0) {
    parts.push('Plugins hosted elsewhere (not downloaded):');
    for (const r of inspection.remotePlugins.slice(0, MAX_REMOTE)) parts.push(`  - ${clean(r.name)}: ${clean(r.location)}`);
    if (inspection.remotePlugins.length > MAX_REMOTE) parts.push(`  …and ${num(inspection.remotePlugins.length - MAX_REMOTE)} more`);
    parts.push('');
  }
  if (inspection.warnings.length > 0) parts.push('Warnings', ...inspection.warnings.map((w) => `  - ${clean(w)}`));
  return parts.join('\n').trimEnd();
}
