import type { SetupSummary } from '../fit/types.ts';
import type { Inspection } from '../inspect/types.ts';

/** A group of pieces of one kind at one stop, for one side (the user's or the candidate's). */
export interface MapEntry {
  label: string;
  /** Distinct piece names, at most MAX_NAMES. */
  names: string[];
  /** Distinct names in all. */
  unique: number;
  /** Pieces in all; several hooks can share a name. */
  count: number;
  /** Where pieces of this kind live. */
  where: string;
}

export interface Stop {
  title: string;
  text: string;
  yours: MapEntry[];
  candidate: MapEntry[];
}

const MAX_NAMES = 6;

interface StopDef {
  title: string;
  text: string;
  events: readonly string[];
}

/** The five moments of a turn and the hook events that fire in each. Unknown events go to "Claude works". */
const STOPS: readonly StopDef[] = [
  { title: 'You open a session', text: 'Claude Code builds the context. What goes in here is paid for on every turn.', events: ['SessionStart', 'Setup', 'InstructionsLoaded'] },
  { title: 'You type', text: 'A hook can add context to your message or block it.', events: ['UserPromptSubmit'] },
  {
    title: 'Claude works',
    text: 'A skill body is read when it fits the task. Claude may hand off to a subagent or call tools, and hooks run around each call.',
    events: ['PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'PermissionRequest', 'SubagentStart', 'SubagentStop', 'Notification'],
  },
  { title: 'It answers', text: 'Before the response closes, the end hooks run.', events: ['Stop', 'StopFailure'] },
  { title: 'You compact or leave', text: 'When the conversation is summarized or the session ends.', events: ['PreCompact', 'PostCompact', 'SessionEnd'] },
];
const WORK_STOP = 2;

function entry(label: string, names: readonly string[], where: string): MapEntry[] {
  if (names.length === 0) return [];
  const unique = [...new Set(names)];
  return [{ label, names: unique.slice(0, MAX_NAMES), unique: unique.length, count: names.length, where }];
}

/** The candidate, in the same shape as the user's setup, so both sides of the map are built the same way. */
export function summaryOfInspection(inspection: Inspection): SetupSummary {
  const origin = 'candidate' as const;
  const plugins = inspection.plugins;
  return {
    memoryFiles: [],
    // Rules are not loaded by the plugin system; they only matter if an install script copies them.
    rules: [],
    listed: plugins.flatMap((p) => [...p.skills, ...p.commands, ...p.agents]).flatMap((p) =>
      p.kind === 'rule' ? [] : [{ kind: p.kind, name: p.name, origin }],
    ),
    hooks: plugins.flatMap((p) => p.hooks.map((h) => ({ event: h.event, label: h.label, origin }))),
    servers: plugins.flatMap((p) => [...p.mcp, ...p.lsp].map((s) => ({ name: s.name, origin }))),
    plugins: plugins.map((p) => p.name),
  };
}

function hookStop(event: string): number {
  const at = STOPS.findIndex((s) => s.events.includes(event));
  return at === -1 ? WORK_STOP : at;
}

function sideEntries(side: SetupSummary, isUser: boolean): MapEntry[][] {
  const stops: MapEntry[][] = STOPS.map(() => []);
  const named = (kind: 'skill' | 'command' | 'agent'): string[] => side.listed.filter((p) => p.kind === kind).map((p) => p.name);
  const skillsAndCommands = [...named('skill'), ...named('command')];
  const pluginsToo = side.plugins.length > 0 ? ', installed plugins' : '';
  const where = (user: string, plugin: string): string => (isUser ? `${user}${pluginsToo}` : plugin);
  stops[0]?.push(
    ...entry('CLAUDE.md', side.memoryFiles.map((f) => `~/.claude/${f}`), '~/.claude/CLAUDE.md'),
    ...entry('Rules, always loaded', side.rules.filter((r) => !r.scoped).map((r) => r.name), '~/.claude/rules/'),
    ...entry('Skill listing', skillsAndCommands, where('~/.claude/skills/, ~/.claude/commands/', 'skills/, commands/ in the plugin')),
    ...entry('Subagent listing', named('agent'), where('~/.claude/agents/', 'agents/ in the plugin')),
    ...entry('MCP and LSP servers', side.servers.map((s) => s.name), where('~/.claude.json, .mcp.json', '.mcp.json, .lsp.json in the plugin')),
  );
  stops[WORK_STOP]?.push(
    ...entry('Skill bodies, when used', named('skill'), where('~/.claude/skills/', 'skills/ in the plugin')),
    ...entry('Subagents, when called', named('agent'), where('~/.claude/agents/', 'agents/ in the plugin')),
    ...entry('Rules, when matching files are touched', side.rules.filter((r) => r.scoped).map((r) => r.name), '~/.claude/rules/ (paths:)'),
  );
  const byEvent = new Map<string, string[]>();
  for (const h of side.hooks) {
    const labels = byEvent.get(h.event) ?? [];
    labels.push(h.label);
    byEvent.set(h.event, labels);
  }
  for (const [event, labels] of byEvent) {
    stops[hookStop(event)]?.push(...entry(`${event} hooks`, labels, where('settings.json → "hooks"', 'hooks/hooks.json in the plugin')));
  }
  return stops;
}

/** Where each piece acts during a turn: the user's pieces and the candidate's, stop by stop. */
export function turnMap(yours: SetupSummary, candidate: SetupSummary): Stop[] {
  const mine = sideEntries(yours, true);
  const theirs = sideEntries(candidate, false);
  return STOPS.map((s, i) => ({ title: s.title, text: s.text, yours: mine[i] ?? [], candidate: theirs[i] ?? [] }));
}
