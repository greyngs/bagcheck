import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { gatherProjects } from '../fit/fit.ts';
import { readUserSetup } from '../fit/setup.ts';
import type { FitOptions } from '../fit/types.ts';
import { createReader, errorCode } from '../inspect/fs-safe.ts';
import { CREDENTIAL_LIKE } from '../move/plan.ts';
import { clean } from '../report/text.ts';
import { projectOf } from '../review/by-project.ts';
import { forEachLine, transcripts, USAGE_LIMITS, type UsageLimits } from '../review/usage.ts';
import { KEY_LIKE } from '../take/source.ts';

/** Why a message is a candidate: it came right after the user stopped Claude, or refused a tool, or it opens like a correction. */
export type Signal = 'after-interrupt' | 'after-rejection' | 'cue';

export interface Correction {
  /** The project the session ran in, or null outside every project. */
  project: string | null;
  at: string | null;
  signal: Signal;
  /** The tool the user stopped or refused (`Bash: git`, `Edit`), when there was one. */
  tool: string | null;
  /** The start of the user's message, cleaned and with anything secret-like taken out. */
  quote: string;
}

export interface CorrectionsReport {
  window: { sessions: number; from: string | null; to: string | null };
  /** In every session read (not only the projects asked for): messages typed, stops, refused tools; and candidates kept. */
  counts: { messages: number; interrupts: number; rejections: number; candidates: number };
  /** Candidates by project, most first; null is outside every project. */
  byProject: Array<{ project: string | null; candidates: number }>;
  /** Strong signals first, then newest; capped. */
  corrections: Correction[];
  omitted: number;
  warnings: string[];
}

export interface CorrectionsOptions extends FitOptions {
  limits?: UsageLimits;
}

const MAX_SHOWN = 40;
const MAX_QUOTE_CHARS = 200;
/** Longer messages are pasted text (logs, files), not something the user typed to correct Claude. */
const MAX_MESSAGE_CHARS = 4_000;
const MAX_LINE_CHARS = 1_000_000;
const MAX_TOOL_IDS = 2_000;
const ISO_TIME = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,6})?Z$/;
// Messages that start with one of these, in English or Spanish, may be a correction; Claude judges which are.
const CUE =
  /^(?:no\b|nope\b|nunca\b|siempre\b|deja de\b|te dije\b|ya te dije\b|otra vez\b|de nuevo\b|eso no\b|est[aá] mal\b|mal\b|para\b|recuerda\b|don'?t\b|do not\b|never\b|always\b|stop\b|i told you\b|again\b|that'?s (?:wrong|not)\b|wrong\b|please don'?t\b|remember\b)/i;
const REJECTED = "The user doesn't want to proceed with this tool use";
const INTERRUPTED = /^\[Request interrupted by user/;
// A reason the user typed when refusing a tool, as Claude Code appends it.
const REASON = /(?:the user said|reason for the rejection)[^:\n]*:\s*([\s\S]+)$/i;
// Messages Claude Code or the app writes on the user's turn: commands, notices, pasted blocks.
const NOT_TYPED = /^\s*<|<pasted_content/;
const MAX_FOLDER_CHARS = 4_096;
// Secret-looking text a user may type or paste in a short message; wider than the shared patterns on purpose.
const SECRET_TEXT = [
  /authorization:\s*\S+(?:\s+\S+)?/gi,
  /[\w-]*(?:password|passwd|pwd|secret|token|api[_-]?key|auth|credential)[\w-]*\s*[:=]\s*\S+/gi,
  /\b(?:password|passwd|contraseña|clave|token|secret)\s+(?:is|was|es|era)\s+\S+/gi,
  /:\/\/[^/\s@]*:[^/\s@]+@/g,
  /-----BEGIN[\s\S]*/g,
];

const Line = z.object({
  type: z.string().optional(),
  cwd: z.string().optional(),
  timestamp: z.string().optional(),
  isMeta: z.boolean().optional(),
  isSidechain: z.boolean().optional(),
  message: z.object({ content: z.union([z.string(), z.array(z.unknown())]) }).optional(),
});
const ToolUse = z.object({ type: z.literal('tool_use'), id: z.string().max(200), name: z.string().max(200), input: z.object({ command: z.string().optional() }).loose().optional() });
const ToolResult = z.object({ type: z.literal('tool_result'), tool_use_id: z.string().max(200).optional(), is_error: z.boolean().optional(), content: z.unknown() });
const TextBlock = z.object({ type: z.literal('text'), text: z.string() });

/** Text that is not sent on: secrets, emails, long tokens, query strings and the home folder are taken out. */
export function redact(text: string, home: string): string {
  let out = clean(text.slice(0, MAX_MESSAGE_CHARS));
  // The wider patterns first: a key's own marker (`-----BEGIN`) must not be cut off before its body is.
  for (const pattern of SECRET_TEXT) out = out.replace(pattern, '[redacted]');
  out = out.replace(new RegExp(KEY_LIKE.source, 'g'), '[redacted]');
  out = out.replace(new RegExp(CREDENTIAL_LIKE.source, 'gi'), '[redacted]');
  out = out.replace(/\b[\w.+-]+@[\w-]+(?:\.[\w-]+)+\b/g, '[email]');
  out = out.replace(/(https?:\/\/[^\s?#]+)[?#]\S*/g, '$1');
  out = out.replace(/[A-Za-z0-9+/_=-]{32,}/g, '[redacted]');
  if (home.length > 1) out = out.split(home).join('~');
  return out.length > MAX_QUOTE_CHARS ? `${out.slice(0, MAX_QUOTE_CHARS - 1)}…` : out;
}

/** The tool a call used, as `Bash: <program>` for shell commands; only a plain program name is kept. */
function toolLabel(name: string, command: string | undefined): string {
  const safeName = name.replace(/[^\w:.-]/g, '').slice(0, 60);
  if (safeName !== 'Bash' || command === undefined) return safeName;
  const program = path.basename(command.trim().split(/\s+/)[0] ?? '');
  return /^[\w.+-]{1,40}$/.test(program) ? `Bash: ${program}` : 'Bash';
}

interface SessionState {
  /** The last tool calls by id, to name the one a refusal answered. */
  tools: Map<string, string>;
  pending: { signal: Exclude<Signal, 'cue'>; tool: string | null } | null;
}

interface Collected {
  found: Array<Correction & { folder: string }>;
  counts: CorrectionsReport['counts'];
  from: string | null;
  to: string | null;
}

function typedTexts(content: string | unknown[]): string[] {
  if (typeof content === 'string') return [content];
  return content.flatMap((b) => {
    const text = TextBlock.safeParse(b);
    return text.success ? [text.data.text] : [];
  });
}

function noteTime(out: Collected, at: string | undefined): string | null {
  if (at === undefined || !ISO_TIME.test(at) || Number.isNaN(Date.parse(at))) return null;
  if (out.from === null || at < out.from) out.from = at;
  if (out.to === null || at > out.to) out.to = at;
  return at;
}

function readLine(text: string, state: SessionState, out: Collected, home: string): void {
  if (text.length > MAX_LINE_CHARS || !(text.includes('"user"') || text.includes('"tool_use"'))) return;
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return;
  }
  const line = Line.safeParse(raw);
  if (!line.success || line.data.isSidechain === true) return;
  const content = line.data.message?.content;
  if (content === undefined) return;
  if (line.data.type === 'assistant' && Array.isArray(content)) {
    for (const block of content) {
      const use = ToolUse.safeParse(block);
      if (!use.success) continue;
      if (state.tools.size >= MAX_TOOL_IDS) state.tools.clear();
      state.tools.set(use.data.id, toolLabel(use.data.name, use.data.input?.command));
    }
    return;
  }
  if (line.data.type !== 'user' || line.data.isMeta === true) return;
  const cwd = line.data.cwd;
  const folder = cwd !== undefined && cwd.length <= MAX_FOLDER_CHARS && path.isAbsolute(cwd) ? cwd : '';
  const at = noteTime(out, line.data.timestamp);
  const add = (signal: Signal, tool: string | null, message: string): void => {
    out.counts.candidates += 1;
    out.found.push({ folder, project: null, at, signal, tool, quote: redact(message, home) });
  };
  if (Array.isArray(content)) {
    for (const block of content) {
      const result = ToolResult.safeParse(block);
      if (!result.success || result.data.is_error !== true) continue;
      const body = typeof result.data.content === 'string' ? result.data.content : typedTexts(Array.isArray(result.data.content) ? result.data.content : []).join('\n');
      if (!body.startsWith(REJECTED)) continue;
      out.counts.rejections += 1;
      const tool = state.tools.get(result.data.tool_use_id ?? '') ?? null;
      const reason = REASON.exec(body.slice(0, MAX_MESSAGE_CHARS * 2))?.[1]?.trim();
      if (reason !== undefined && reason !== '') add('after-rejection', tool, reason);
      else state.pending = { signal: 'after-rejection', tool };
    }
  }
  for (const message of typedTexts(content)) {
    if (INTERRUPTED.test(message)) {
      out.counts.interrupts += 1;
      state.pending = { signal: 'after-interrupt', tool: null };
      continue;
    }
    if (NOT_TYPED.test(message) || message.length > MAX_MESSAGE_CHARS || message.trim() === '') continue;
    out.counts.messages += 1;
    const pending = state.pending;
    state.pending = null;
    if (pending !== null) add(pending.signal, pending.tool, message);
    else if (CUE.test(message.trim())) add('cue', null, message);
  }
}

/**
 * Messages where the user may have corrected Claude, from the sessions Claude Code keeps: the one typed right after
 * stopping Claude or refusing a tool, and ones that open like a correction. Only short quotes are kept, cleaned and
 * with secret-like text removed; Claude judges which are real corrections. Reads files only.
 */
export async function findCorrections(opts: CorrectionsOptions): Promise<CorrectionsReport> {
  const limits = opts.limits ?? USAGE_LIMITS;
  const warnings: string[] = [];
  const { claudeJson, setup } = await readUserSetup(opts.home);
  const { projects, warnings: projectWarnings } = await gatherProjects(opts, null, claudeJson.projectPaths, claudeJson.projectMcp);
  warnings.push(...setup.warnings, ...projectWarnings);
  const out: Collected = { found: [], counts: { messages: 0, interrupts: 0, rejections: 0, candidates: 0 }, from: null, to: null };
  let sessions = 0;
  try {
    const reader = await createReader(path.join(opts.home, '.claude', 'projects'));
    const found = (await transcripts(reader, warnings)).filter((t) => !t.label.includes(`/subagents/`));
    let left = limits.bytes;
    for (const t of found.slice(0, limits.files)) {
      if (left <= 0) {
        warnings.push(`Stopped after ${limits.bytes} bytes of transcripts; older ones were not read.`);
        break;
      }
      const state: SessionState = { tools: new Map(), pending: null };
      try {
        left -= await forEachLine(t.file, Math.min(limits.bytesPerFile, left), (text) => readLine(text, state, out, opts.home));
        sessions += 1;
      } catch (err) {
        warnings.push(`${t.label}: could not be read (${errorCode(err) ?? 'error'}).`);
      }
    }
  } catch (err) {
    if (errorCode(err) !== 'ENOENT') warnings.push(`Could not read ~/.claude/projects (${errorCode(err) ?? 'error'}).`);
  }

  const paths = projects.map((p) => p.path);
  const real = new Map<string, string>();
  for (const folder of new Set(out.found.map((f) => f.folder))) real.set(folder, folder === '' ? '' : await realpath(folder).catch(() => folder));
  const wanted = opts.projects === null ? null : new Set(paths);
  const placed = out.found
    .map(({ folder, ...c }) => ({ ...c, project: projectOf(real.get(folder) ?? folder, paths) ?? null }))
    .filter((c) => wanted === null || (c.project !== null && wanted.has(c.project)));
  const counts = new Map<string | null, number>();
  for (const c of placed) counts.set(c.project, (counts.get(c.project) ?? 0) + 1);
  const strength = (s: Signal): number => (s === 'cue' ? 0 : 1);
  const ordered = placed.sort((a, b) => strength(b.signal) - strength(a.signal) || (b.at ?? '').localeCompare(a.at ?? ''));
  return {
    window: { sessions, from: out.from, to: out.to },
    counts: { ...out.counts, candidates: placed.length },
    byProject: [...counts].map(([project, candidates]) => ({ project, candidates })).sort((a, b) => b.candidates - a.candidates),
    corrections: ordered.slice(0, MAX_SHOWN),
    omitted: Math.max(0, ordered.length - MAX_SHOWN),
    warnings: [...new Set(warnings)],
  };
}
