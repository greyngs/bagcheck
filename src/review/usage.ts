import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { z } from 'zod';
import { createReader, errorCode, listEntries, type Reader } from '../inspect/fs-safe.ts';

export interface UsageLimits {
  /** Transcripts read, newest first; Claude Code keeps about a month of them. */
  files: number;
  /** Bytes read from one transcript; a longer one is counted up to here. */
  bytesPerFile: number;
  /** Bytes read in all. */
  bytes: number;
}

export const USAGE_LIMITS: UsageLimits = { files: 2_000, bytesPerFile: 50_000_000, bytes: 500_000_000 };
/** Longer lines are tool results or pasted files, never a call; they are skipped unparsed. */
const MAX_LINE_CHARS = 1_000_000;
const MAX_FOLDER_CHARS = 4_096;
const MAX_FOLDERS_PER_NAME = 50;
const MAX_NAMES = 5_000;
const MAX_WARNINGS = 50;
// Claude Code writes `2026-11-02T10:00:00.000Z`; anything else (Date.parse accepts much more) is ignored.
const ISO_TIME = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,6})?Z$/;
// A typed command starts its message; the same tag inside pasted text is not a call.
const TYPED_START = /^\s*<command-(?:message|name)>/;
const READ_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
// Only lines holding one of these are parsed; the rest of the conversation is skipped unread.
const MARKERS = ['"tool_use"', '<command-name>'];
const COMMAND = /<command-name>\/?([^<\s]{1,200})<\/command-name>/g;
const MCP_TOOL = /^mcp__(.+?)__/;
const MAX_NAME_CHARS = 200;
/** Subagent runs are kept next to their session, in `<session>/subagents/`. */
const SUBAGENTS = 'subagents';

// Strict shapes: only these fields are copied out of a line, never the text of the conversation.
const Name = z.string().min(1).max(MAX_NAME_CHARS);
const ToolUse = z.object({
  type: z.literal('tool_use'),
  name: Name,
  input: z.object({ skill: Name.optional(), subagent_type: Name.optional() }).loose().optional(),
});
const TextBlock = z.object({ type: z.literal('text'), text: z.string() });
const Line = z.object({
  type: z.string().optional(),
  cwd: z.string().optional(),
  timestamp: z.string().optional(),
  isMeta: z.boolean().optional(),
  message: z.object({ content: z.union([z.string(), z.array(z.unknown())]) }).optional(),
});

/** How a piece is called: skills and commands share `/name`; subagents and MCP servers have their own. */
export type UsageKey = `listed:${string}` | `agent:${string}` | `mcp:${string}`;

/** Calls by session folder; '' for a session with no folder recorded. */
export type Use = Map<string, number>;

export interface Usage {
  uses: Map<UsageKey, Use>;
  /** Transcripts read (sessions and subagent runs). */
  sessions: number;
  /** First and last time seen, as ISO strings, or null when no line had a timestamp. */
  from: string | null;
  to: string | null;
  warnings: string[];
}

/** An MCP server name as it appears in tool names (`mcp__<name>__tool`). */
export const mcpToolName = (server: string): string => server.replace(/[^A-Za-z0-9_-]/g, '_');

function record(usage: Usage, key: UsageKey, folder: string): void {
  const use = usage.uses.get(key) ?? new Map<string, number>();
  if (!usage.uses.has(key) && usage.uses.size >= MAX_NAMES) return;
  // Past the cap, calls from further folders are counted under '' (no folder).
  const where = use.has(folder) || use.size < MAX_FOLDERS_PER_NAME ? folder : '';
  use.set(where, (use.get(where) ?? 0) + 1);
  usage.uses.set(key, use);
}

/** Commands the user typed: a user line's string content or its text blocks. Tool results are not typed. */
function typedCommands(content: string | unknown[]): UsageKey[] {
  const texts = typeof content === 'string' ? [content] : content.flatMap((b) => {
    const block = TextBlock.safeParse(b);
    return block.success ? [block.data.text] : [];
  });
  return texts.filter((t) => TYPED_START.test(t)).flatMap((t) => [...t.matchAll(COMMAND)].map((m): UsageKey => `listed:${m[1] ?? ''}`));
}

function keysOf(line: z.infer<typeof Line>): UsageKey[] {
  const content = line.message?.content;
  if (content === undefined) return [];
  if (line.type === 'user') return line.isMeta === true ? [] : typedCommands(content);
  if (line.type !== 'assistant' || typeof content === 'string') return [];
  return content.flatMap((block): UsageKey[] => {
    const tool = ToolUse.safeParse(block);
    if (!tool.success) return [];
    const { name, input } = tool.data;
    if (name === 'Skill' && input?.skill !== undefined) return [`listed:${input.skill}`];
    if ((name === 'Agent' || name === 'Task') && input?.subagent_type !== undefined) return [`agent:${input.subagent_type}`];
    const server = MCP_TOOL.exec(name)?.[1];
    return server === undefined ? [] : [`mcp:${server}`];
  });
}

function noteTime(usage: Usage, at: string | undefined): void {
  if (at === undefined || !ISO_TIME.test(at)) return;
  const time = Date.parse(at);
  if (Number.isNaN(time)) return;
  const iso = new Date(time).toISOString();
  if (usage.from === null || time < Date.parse(usage.from)) usage.from = iso;
  if (usage.to === null || time > Date.parse(usage.to)) usage.to = iso;
}

function readLine(usage: Usage, text: string): void {
  if (text.length > MAX_LINE_CHARS || !MARKERS.some((m) => text.includes(m))) return;
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    // A broken line, or the last one cut by the byte cap.
    return;
  }
  const line = Line.safeParse(raw);
  if (!line.success) return;
  const keys = keysOf(line.data);
  if (keys.length === 0) return;
  const cwd = line.data.cwd;
  const folder = cwd !== undefined && cwd.length <= MAX_FOLDER_CHARS && path.isAbsolute(cwd) ? cwd : '';
  keys.forEach((k) => record(usage, k, folder));
  noteTime(usage, line.data.timestamp);
}

/** Calls `onLine` with each line of a transcript, up to `maxBytes`; returns the bytes it covered. Never follows links. */
export async function forEachLine(file: string, maxBytes: number, onLine: (text: string) => void): Promise<number> {
  const handle = await open(file, READ_FLAGS);
  try {
    const info = await handle.stat();
    if (!info.isFile() || maxBytes <= 0) return 0;
    const stream = handle.createReadStream({ start: 0, end: maxBytes - 1, autoClose: false });
    const lines = createInterface({ input: stream, crlfDelay: Infinity });
    // readline does not pass stream errors to its iterator; closing it ends the loop, and the error is rethrown.
    let failure: unknown = null;
    stream.on('error', (err) => {
      failure = err;
      lines.close();
    });
    try {
      for await (const text of lines) onLine(text);
    } finally {
      stream.destroy();
    }
    if (failure !== null) throw failure;
    return Math.min(info.size, maxBytes);
  } finally {
    await handle.close();
  }
}

export interface Transcript {
  file: string;
  label: string;
  size: number;
  mtime: number;
}

async function transcriptsIn(own: Reader, label: string, rel: string): Promise<Transcript[]> {
  const found: Transcript[] = [];
  for (const entry of await listEntries(own, rel)) {
    if (entry.isLink) continue;
    if (entry.isDir && rel === '.') found.push(...(await transcriptsIn(own, label, path.join(entry.rel, SUBAGENTS))));
    if (!entry.isFile || !entry.name.endsWith('.jsonl')) continue;
    try {
      const info = await lstat(path.join(own.root, entry.rel));
      found.push({ file: path.join(own.root, entry.rel), label: `${label}/${entry.rel}`, size: info.size, mtime: info.mtimeMs });
    } catch {
      // Gone since it was listed.
    }
  }
  return found;
}

/** Every transcript under ~/.claude/projects, newest first. */
export async function transcripts(reader: Reader, warnings: string[]): Promise<Transcript[]> {
  const all: Transcript[] = [];
  for (const dir of (await listEntries(reader, '.')).filter((e) => e.isDir && !e.isLink)) {
    // One reader per folder: a folder with thousands of sessions must not use up the listing budget of the others.
    const own = await createReader(path.join(reader.root, dir.name)).catch(() => null);
    if (own === null) continue;
    all.push(...(await transcriptsIn(own, `~/.claude/projects/${dir.name}`, '.')));
    warnings.push(...own.warnings.map((w) => `~/.claude/projects/${dir.name}: ${w}`));
  }
  warnings.push(...reader.warnings.map((w) => `~/.claude/projects: ${w}`));
  return all.sort((a, b) => b.mtime - a.mtime);
}

/**
 * How often skills, commands, subagents and MCP servers were called in the sessions Claude Code still keeps in
 * ~/.claude/projects. Only names, counts and the session folder are kept; the conversation is never stored.
 */
export async function readUsage(claudeDir: string, limits: UsageLimits = USAGE_LIMITS): Promise<Usage> {
  const usage: Usage = { uses: new Map(), sessions: 0, from: null, to: null, warnings: [] };
  let reader: Reader;
  try {
    reader = await createReader(path.join(claudeDir, 'projects'));
  } catch (err) {
    if (errorCode(err) !== 'ENOENT') usage.warnings.push(`Could not read ~/.claude/projects (${errorCode(err) ?? 'error'}).`);
    return usage;
  }
  const found = await transcripts(reader, usage.warnings);
  if (found.length > limits.files) usage.warnings.push(`${found.length} transcripts; counted the newest ${limits.files}.`);
  let left = limits.bytes;
  let cut = 0;
  let unread = 0;
  for (const t of found.slice(0, limits.files)) {
    if (left <= 0) {
      usage.warnings.push(`Stopped after ${limits.bytes} bytes of transcripts; older ones were not counted.`);
      break;
    }
    if (t.size > limits.bytesPerFile) cut += 1;
    // A file that cannot be read still counts against the limit, so unreadable files cannot make it read more.
    usage.sessions += 1;
    try {
      left -= await forEachLine(t.file, Math.min(limits.bytesPerFile, left), (text) => readLine(usage, text));
    } catch (err) {
      unread += 1;
      usage.warnings.push(`${t.label}: could not be read (${errorCode(err) ?? 'error'}).`);
    }
  }
  usage.sessions -= unread;
  if (cut > 0) usage.warnings.push(`${cut} transcripts are longer than ${limits.bytesPerFile} bytes; each was counted up to there.`);
  if (usage.uses.size >= MAX_NAMES) usage.warnings.push(`More than ${MAX_NAMES} different names were called; later new names were not counted.`);
  if (usage.warnings.length > MAX_WARNINGS) usage.warnings = [...usage.warnings.slice(0, MAX_WARNINGS), `… and ${usage.warnings.length - MAX_WARNINGS} more warnings.`];
  return usage;
}
