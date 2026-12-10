import path from 'node:path';
import type { HookEvents } from './manifest.ts';
import { programOf } from './servers.ts';
import type { HookReach, HookSummary } from './types.ts';

const TOOL_EVENTS = new Set(['PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'PermissionRequest']);
const MATCH_ALL = new Set(['', '*', '.*']);
const MODEL_TYPES = new Set(['prompt', 'agent']);
/** Commands are cut to this length before any pattern runs on them, so a huge command cannot stall the reader. */
export const MAX_COMMAND_CHARS = 4_096;

// A Map, not an object literal: event names come from untrusted JSON and must not reach Object.prototype.
const EVENT_WHEN = new Map<string, string>([
  ['SessionStart', 'when a session starts or resumes'],
  ['SessionEnd', 'when a session ends'],
  ['UserPromptSubmit', 'when you send a message'],
  ['PreToolUse', 'before a tool runs'],
  ['PostToolUse', 'after a tool runs'],
  ['PostToolUseFailure', 'after a tool fails'],
  ['PermissionRequest', 'when Claude asks for permission'],
  ['Notification', 'when Claude Code sends a notification'],
  ['Stop', 'when Claude finishes a response'],
  ['StopFailure', 'when a response ends in an error'],
  ['SubagentStart', 'when a subagent starts'],
  ['SubagentStop', 'when a subagent finishes'],
  ['PreCompact', 'before the conversation is compacted'],
]);

/** Events Claude Code runs hooks on, and what each means. */
export const HOOK_EVENTS: ReadonlyMap<string, string> = EVENT_WHEN;

// `node -e "…"`, `python -c '…'`: inline code is removed before looking for the script that is run.
const INLINE_CODE = /\s-(?:e|c)\s+("(?:[^"\\]|\\.)*"|'[^']*')/g;
const HAS_INLINE_CODE = /\s-(?:e|c)\s+("(?:[^"\\]|\\.)*"|'[^']*')/;
// Patterns run on one token at a time and are anchored, so their cost stays linear in the command length.
const TOKEN_SEPARATORS = /[\s"'`;|&()<>=,[\]]+/;
const PLUGIN_ROOT = /^\$\{?CLAUDE_PLUGIN_ROOT\}?\//;
const SCRIPT_FILE = /^(?:\.{0,2}\/)?[\w.\-/]*[\w-]\.(?:js|mjs|cjs|ts|py|sh|ps1|rb)$/;
const PLUGIN_FILE = /^[\w.\-/]*[\w-]$/;
const CHAINED = /\||&&|;/;
const DOWNLOADS = /\b(?:curl|wget|Invoke-WebRequest|iwr)\b/i;

export interface CommandShape {
  script: string | null;
  label: string;
  inlineCode: boolean;
  chained: boolean;
  downloads: boolean;
}

/** The last script named in text: a file with a script extension, else any file under the plugin root. */
function lastScript(text: string): string | null {
  let script: string | null = null;
  let pluginFile: string | null = null;
  for (const token of text.split(TOKEN_SEPARATORS)) {
    const underRoot = PLUGIN_ROOT.test(token);
    const rest = token.replace(PLUGIN_ROOT, '');
    if (SCRIPT_FILE.test(rest)) script = rest.replace(/^\.\//, '');
    else if (underRoot && PLUGIN_FILE.test(rest)) pluginFile = rest;
  }
  return script ?? pluginFile;
}

/** Reads which script a hook command runs, without running anything. */
export function describeCommand(fullCommand: string): CommandShape {
  const command = fullCommand.slice(0, MAX_COMMAND_CHARS);
  const inlineCode = HAS_INLINE_CODE.test(command);
  const outside = command.replace(INLINE_CODE, ' ');
  const flags = { inlineCode, chained: CHAINED.test(outside), downloads: DOWNLOADS.test(command) };
  // Prefer a script named outside the inline code; when there is none, the inline code may name it.
  const script = lastScript(outside) ?? (inlineCode ? lastScript(command) : null);
  if (script !== null) return { script, label: path.basename(script), ...flags };
  // No script: show the program only. Arguments may carry tokens or headers.
  const program = programOf(outside) ?? 'command';
  const hasArgs = outside.trim().split(/\s+/).length > 1;
  return { script: null, label: hasArgs ? `${program} …` : program, ...flags };
}

function reachOf(event: string, matcher: string | undefined): HookReach {
  if (!TOOL_EVENTS.has(event)) return 'event';
  return matcher === undefined || MATCH_ALL.has(matcher.trim()) ? 'every-tool-call' : 'some-tools';
}

export function summarizeHooks(events: HookEvents, source: string): HookSummary[] {
  const summaries: HookSummary[] = [];
  for (const [event, matchers] of Object.entries(events)) {
    for (const group of matchers) {
      for (const hook of group.hooks) {
        const shape: CommandShape =
          hook.command === undefined
            ? { script: null, label: hook.type, inlineCode: false, chained: false, downloads: false }
            : describeCommand(hook.command);
        summaries.push({
          event,
          when: EVENT_WHEN.get(event) ?? event,
          matcher: group.matcher ?? null,
          reach: reachOf(event, group.matcher),
          type: hook.type,
          ...shape,
          timeoutSec: hook.timeout ?? null,
          async: hook.async ?? false,
          usesModel: MODEL_TYPES.has(hook.type),
          source,
        });
      }
    }
  }
  return summaries;
}
