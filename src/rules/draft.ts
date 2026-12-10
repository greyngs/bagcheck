import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { CHECKS, type Check } from './checks.ts';
import type { RuleMatch } from './find.ts';

/** The plugin name the hooks are taken from: `take --undo --piece rule-guards/hooks` removes them. */
export const GUARDS_PLUGIN = 'rule-guards';
const MAX_REASON_CHARS = 200;
const HOOK_TIMEOUT_SECONDS = 10;

/**
 * The hook script. It reads the tool call Claude Code passes on stdin and, when a check matches, answers with the
 * check's decision and the user's own rule as the reason. Anything it cannot read lets the call go on: a broken
 * guard must not block work. It runs no command, reads no file and uses no network.
 */
const GUARD = `// Written by bagcheck from your own rules. It only reads the tool call it is given.
import { readFileSync } from 'node:fs';

const CHECKS = __CHECKS__;

function textOf(on, input) {
  if (on === 'command') return typeof input.command === 'string' ? input.command : '';
  if (on === 'path') return typeof input.file_path === 'string' ? input.file_path : '';
  const parts = [input.content, input.new_string, ...(Array.isArray(input.edits) ? input.edits.map((e) => e && e.new_string) : [])];
  return parts.filter((p) => typeof p === 'string').join('\\n');
}

// Longer text is not scanned (no check may run long enough to time out, which would let the call through):
// the guard asks instead.
const MAX_TEXT = 65536;

function answer(decision, reason) {
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: decision, permissionDecisionReason: reason } }));
}

let call;
try {
  call = JSON.parse(readFileSync(0, 'utf8'));
} catch {
  // A tool call it cannot read is let through: a broken guard must not block work.
  process.exit(0);
}
const tool = call && typeof call.tool_name === 'string' ? call.tool_name : '';
const input = call && typeof call.tool_input === 'object' && call.tool_input !== null ? call.tool_input : {};
const path = typeof input.file_path === 'string' ? input.file_path : '';
const hits = [];
for (const check of CHECKS) {
  if (!check.tools.includes(tool)) continue;
  if (check.files && !new RegExp(check.files, 'i').test(path)) continue;
  // A backslash-newline joins shell lines, so \`git \\<newline>commit\` is read as one command.
  const text = textOf(check.on, input).replace(/\\\\\\r?\\n/g, ' ');
  if (text.length > MAX_TEXT) {
    hits.push({ decision: 'ask', reason: 'bagcheck guard: this is too long to check; look at it before you approve' });
    continue;
  }
  if (new RegExp(check.pattern, check.flags).test(text)) hits.push(check);
}
// The strictest answer wins: one check that stops the call is never turned into a question by another.
const hit = hits.find((h) => h.decision === 'deny') ?? hits[0];
if (hit) answer(hit.decision, hit.reason);
`;

const COMMAND_TOOLS = ['Bash'];
const FILE_TOOLS = ['Edit', 'Write', 'MultiEdit'];

/** Control characters, line and paragraph separators, and bidi marks: never put into a prompt. */
const UNSAFE_CHARS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

/**
 * The reason shown when the hook acts: the user's own rule when one of their own files asked for it. A project's
 * files may come from a cloned repository, so their text is never quoted: the check says what it does instead.
 */
function reasonOf(check: Check, match: RuleMatch | undefined): string {
  const rule = match?.lines.find((l) => l.scope === 'user')?.text.replace(UNSAFE_CHARS, ' ').replace(/^[-*\s]+/, '');
  const text = rule === undefined ? `bagcheck guard: ${check.does}` : `Your rule: ${rule}`;
  return text.length > MAX_REASON_CHARS ? `${text.slice(0, MAX_REASON_CHARS - 1)}…` : text;
}

/**
 * Writes a small plugin folder with one PreToolUse hook for the chosen checks, to be taken with
 * `bagcheck take <folder> --piece hooks`, which shows the plan and writes it only after a yes.
 */
export async function writeDraft(ids: readonly string[], matches: readonly RuleMatch[], out: string | null): Promise<string> {
  const unknown = ids.filter((id) => !CHECKS.some((c) => c.id === id));
  if (unknown.length > 0) throw new Error(`No check named ${unknown.join(', ')}; the checks are ${CHECKS.map((c) => c.id).join(', ')}`);
  const chosen = CHECKS.filter((c) => ids.includes(c.id));
  if (chosen.length === 0) throw new Error('Name at least one check.');
  const checks = chosen.map((c) => ({
    id: c.id,
    tools: c.on === 'command' ? COMMAND_TOOLS : FILE_TOOLS,
    on: c.on,
    ...(c.files === undefined ? {} : { files: c.files }),
    pattern: c.pattern,
    flags: c.flags,
    decision: c.decision,
    reason: reasonOf(c, matches.find((m) => m.check === c.id)),
  }));
  const command = 'node "${CLAUDE_PLUGIN_ROOT}/hooks/guard.mjs"';
  const group = (matcher: string) => ({ matcher, hooks: [{ type: 'command', command, timeout: HOOK_TIMEOUT_SECONDS }] });
  const groups = [
    ...(chosen.some((c) => c.on === 'command') ? [group(COMMAND_TOOLS.join('|'))] : []),
    ...(chosen.some((c) => c.on !== 'command') ? [group(FILE_TOOLS.join('|'))] : []),
  ];
  const folder = out === null ? await mkdtemp(path.join(tmpdir(), 'bagcheck-guards-')) : path.resolve(out);
  // An existing folder is refused before anything else, so the cleanup below only ever removes this call's own.
  if (out !== null) await mkdir(folder, { mode: 0o700 });
  try {
    await mkdir(path.join(folder, '.claude-plugin'), { mode: 0o700 });
    await mkdir(path.join(folder, 'hooks'), { mode: 0o700 });
    const write = (rel: string, text: string) => writeFile(path.join(folder, rel), text, { flag: 'wx', mode: 0o600 });
    await write('.claude-plugin/plugin.json', `${JSON.stringify({ name: GUARDS_PLUGIN, version: '1.0.0', description: 'Hooks bagcheck wrote from your own rules.' }, null, 2)}\n`);
    await write('LICENSE', 'Written by bagcheck for you, from your own rules. Yours to use and change.\n');
    await write('hooks/hooks.json', `${JSON.stringify({ hooks: { PreToolUse: groups } }, null, 2)}\n`);
    // A function, so `$` in the patterns is never read as a replacement pattern.
    await write('hooks/guard.mjs', GUARD.replace('__CHECKS__', () => JSON.stringify(checks, null, 2)));
    return folder;
  } catch (err) {
    await rm(folder, { recursive: true, force: true }).catch(() => undefined);
    throw err;
  }
}
