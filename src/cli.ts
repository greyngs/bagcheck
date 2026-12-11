import { mkdtemp, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { fitCandidate } from './fit/fit.ts';
import { errorCode } from './inspect/fs-safe.ts';
import { costOf } from './inspect/cost.ts';
import { inspectPath } from './inspect/inspect.ts';
import { renderFit } from './report/fit-text.ts';
import { renderFitHtml } from './report/html.ts';
import { renderReviewHtml } from './report/review-html.ts';
import { renderStartHtml } from './report/start-html.ts';
import { renderReview } from './report/review-text.ts';
import { renderMovePlan, renderMoveUndoPlan } from './report/move-text.ts';
import { renderPacked, renderUnpackPlan } from './report/pack-text.ts';
import { renderRules } from './report/rules-text.ts';
import { renderSuggest } from './report/suggest-text.ts';
import { findCorrections } from './start/corrections.ts';
import { renderCorrections } from './report/corrections-text.ts';
import { buildStartKit, type InstructionsChoice } from './start/kit.ts';
import { parseStack, startProposal } from './start/start.ts';
import { renderStart } from './report/start-text.ts';
import { suggest } from './suggest/suggest.ts';
import { CHECKS } from './rules/checks.ts';
import { writeDraft } from './rules/draft.ts';
import { findRules } from './rules/find.ts';
import { writePack } from './pack/pack.ts';
import { applyUnpack, buildUnpack } from './pack/unpack.ts';
import { renderTakePlan, renderUndoPlan } from './report/take-text.ts';
import { applyMove, applyMoveUndo } from './move/apply.ts';
import { buildMove, buildMoveUndo, parseMoveSpec, type MoveSpec } from './move/plan.ts';
import { reviewSetup } from './review/review.ts';
import { setupFile } from './review/setup-json.ts';
import { applyPlan } from './take/apply.ts';
import { buildPlan, parseSpec } from './take/plan.ts';
import type { PieceSpec } from './take/types.ts';
import { STACKS, type Stack } from './fit/keywords.ts';
import { applyUndo, buildUndo, type BuiltUndo } from './take/undo.ts';
import { clean, plural, renderInspection, safeJson } from './report/text.ts';

const USAGE = `bagcheck: inspect a Claude Code plugin before you install it

Usage:
  bagcheck inspect <folder> [--json]   Read a plugin, a marketplace or a folder of skills
  bagcheck fit <folder> [--project <dir>]... [--json]
                                       Compare it with your setup (~/.claude) and your projects
  bagcheck view <folder> [--project <dir>]... [--out <file.html>]
                                       Write the comparison as one HTML page (no script, no network)
  bagcheck take <folder> --piece <[plugin/]kind:name>... --to <user|dir> [--json] [--apply <fingerprint>]
                                       (--to user is ~/.claude; for a folder named user, write ./user)
                                       Show what copying these pieces would write; with --apply, write it
  bagcheck take --undo --piece <[plugin/]kind:name>... --to <user|dir> [--json] [--apply <fingerprint>]
                                       Show what undoing taken pieces would remove; with --apply, remove it
  bagcheck review [--project <dir>]... [--json | --html [--out <file.html>]]
                                       Review your own setup: where each piece belongs, unused and repeated pieces;
                                       --html writes it as one page
  bagcheck move --piece <kind:name>... (--to <project>... | --to none) [--json] [--apply <fingerprint>]
                                       Move pieces of ~/.claude into projects, or only set them aside, as review
                                       proposes; with --apply, do it
  bagcheck move --undo --piece <kind:name>... [--json] [--apply <fingerprint>]
                                       Put moved pieces back and remove their copies
  bagcheck plan [--project <dir>]... [--out <file.json>]
                                       Write the review's proposal (a base and one profile per stack) as JSON
  bagcheck pack [--project <dir>]... [--out <new folder>]
                                       Bundle the review's base and profiles, with copies of their files, to
                                       recreate them on another machine
  bagcheck unpack <bundle> [--profile <name>=<project>]... [--json] [--apply <fingerprint>]
                                       Show what recreating a bundle would write; with --apply, write it
  bagcheck rules [--project <dir>]... [--json]
                                       Find rules of yours that a hook could enforce before a tool runs
  bagcheck rules --draft <check>... [--project <dir>]... [--out <new folder>]
                                       Write a hook for those checks as a plugin folder, to take with --piece hooks
  bagcheck suggest [--from <marketplace folder>] [--category <name>] [--project <dir>]... [--json]
                                       Plugins of the official marketplace (Claude Code's copy) for your stacks
  bagcheck start <dir> [--stack <name>]... [--from <marketplace folder>] [--project <dir>]... [--json]
                                       What a new project could start with: pieces of your projects of the same
                                       stacks (with their uses), what you already have, and plugins for its stacks
  bagcheck start <dir> --html [--out <file.html>] [--stack <name>]... [--project <dir>]...
                                       The same proposal as one page: what is global, what the folder holds, what is
                                       proposed, and the scope to install each plugin at
  bagcheck start <dir> [--piece <kind:name>]... [--claude-md | --claude-md-from <file>] [--json] [--apply <fingerprint>]
                                       Show what copying those pieces and a new CLAUDE.md would write; with --apply,
                                       write it as one kit
  bagcheck start <dir> --undo [--json] [--apply <fingerprint>]
                                       Show what removing the last kit would remove; with --apply, remove it
  bagcheck corrections [--project <dir>]... [--json]
                                       Messages in your sessions that may be corrections (after you stopped
                                       Claude or refused a tool, or opening like one), as short cleaned quotes
  bagcheck help

Nothing is installed, started or run. <folder> is read as untrusted data. Only take --apply writes
into your setup (or, with --undo, removes what it took and is still as it wrote it), and move --apply sets pieces
aside and copies them, never deleting; both do only what their plan showed; unpack --apply and start --apply write the same way take does. view,
review --html, plan, pack and rules --draft write new files of their own.
fit, view, review and plan find your projects in Claude Code's history unless --project is given.
review and plan count uses from the sessions Claude Code keeps: names and counts only, never the text.`;

export interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
}

async function isDirectory(target: string): Promise<boolean> {
  try {
    return (await stat(target)).isDirectory();
  } catch {
    return false;
  }
}

const fail = (code: number, stderr: string): CliResult => ({ code, stdout: '', stderr });
// Error messages can carry file names from the folder read, so they are cleaned like any other read text.
const message = (err: unknown): string => clean(err instanceof Error ? err.message : 'unknown error');

interface FitArgs {
  target: string;
  projects: string[] | null;
  json: boolean;
}

/** `fit <folder> [--project <dir>]... [--json]`, or the reason it is not that. */
export function parseFitArgs(rest: readonly string[]): FitArgs | { error: string } {
  const targets: string[] = [];
  const projects: string[] = [];
  let json = false;
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i] ?? '';
    if (arg === '--json') json = true;
    else if (arg === '--project') {
      const value = rest[i + 1];
      if (value === undefined || value.startsWith('--')) return { error: '--project needs a folder.' };
      projects.push(value);
      i += 1;
    } else if (arg.startsWith('--')) return { error: `Unknown option: ${arg}` };
    else targets.push(arg);
  }
  if (targets.length !== 1 || targets[0] === undefined) return { error: 'Give one folder to compare.' };
  return { target: targets[0], projects: projects.length > 0 ? projects : null, json };
}

async function runInspect(rest: readonly string[], cwd: string): Promise<CliResult> {
  const json = rest.includes('--json');
  const targets = rest.filter((a) => a !== '--json');
  const unknown = targets.filter((a) => a.startsWith('--'));
  if (unknown.length > 0) return fail(2, `Unknown option: ${unknown.join(', ')}`);
  if (targets.length !== 1 || targets[0] === undefined) return fail(2, 'Give one folder to inspect.');
  const target = path.resolve(cwd, targets[0]);
  if (!(await isDirectory(target))) return fail(1, `Not a folder: ${target}`);
  let inspection;
  try {
    inspection = await inspectPath(target);
  } catch (err) {
    return fail(1, `Could not inspect ${target}: ${message(err)}`);
  }
  if (!json) return { code: 0, stdout: renderInspection(inspection), stderr: '' };
  const costs = inspection.plugins.map((p) => ({ plugin: p.name, root: p.root, ...costOf(p) }));
  return { code: 0, stdout: JSON.stringify({ ...inspection, costs }, null, 2), stderr: '' };
}

async function runFit(rest: readonly string[], cwd: string, home: string): Promise<CliResult> {
  const args = parseFitArgs(rest);
  if ('error' in args) return fail(2, args.error);
  const target = path.resolve(cwd, args.target);
  if (!(await isDirectory(target))) return fail(1, `Not a folder: ${target}`);
  let report;
  try {
    report = await fitCandidate(target, { home, cwd, projects: args.projects });
  } catch (err) {
    return fail(1, `Could not compare ${target}: ${message(err)}`);
  }
  if (!args.json) return { code: 0, stdout: renderFit(report), stderr: '' };
  const costs = report.candidate.plugins.map((p) => ({ plugin: p.name, root: p.root, ...costOf(p) }));
  return { code: 0, stdout: JSON.stringify({ ...report, costs }, null, 2), stderr: '' };
}

/** Splits `--out <file>` from the other view arguments, which are the same as fit's except `--json`. */
export function parseViewArgs(rest: readonly string[]): { fit: FitArgs; out: string | null } | { error: string } {
  const others: string[] = [];
  let out: string | null = null;
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i] ?? '';
    if (arg === '--json') return { error: 'view writes HTML; use fit --json for JSON.' };
    if (arg !== '--out') {
      others.push(arg);
      continue;
    }
    const value = rest[i + 1];
    if (value === undefined || value.startsWith('--')) return { error: '--out needs a file.' };
    if (out !== null) return { error: 'Give --out once.' };
    out = value;
    i += 1;
  }
  const fit = parseFitArgs(others);
  return 'error' in fit ? fit : { fit, out };
}

async function runView(rest: readonly string[], cwd: string, home: string): Promise<CliResult> {
  const args = parseViewArgs(rest);
  if ('error' in args) return fail(2, args.error);
  const target = path.resolve(cwd, args.fit.target);
  if (!(await isDirectory(target))) return fail(1, `Not a folder: ${target}`);
  let report;
  try {
    report = await fitCandidate(target, { home, cwd, projects: args.fit.projects });
  } catch (err) {
    return fail(1, `Could not compare ${target}: ${message(err)}`);
  }
  const written = await writeNew(args.out, cwd, 'leaflet.html', renderFitHtml(report, new Date()));
  return 'error' in written ? fail(1, written.error) : { code: 0, stdout: written.file, stderr: '' };
}

interface ReviewArgs {
  projects: string[] | null;
  json: boolean;
  html: boolean;
  out: string | null;
}

/** `review [--project <dir>]... [--json | --html [--out <file>]]` and `plan [--project <dir>]... [--out <file>]`. */
export function parseReviewArgs(rest: readonly string[], command: 'review' | 'plan' | 'pack'): ReviewArgs | { error: string } {
  const projects: string[] = [];
  let json = false;
  let html = false;
  let out: string | null = null;
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i] ?? '';
    const value = rest[i + 1];
    if (arg === '--json' && command === 'review') json = true;
    else if (arg === '--html' && command === 'review') html = true;
    else if (arg === '--project' || arg === '--out') {
      if (value === undefined || value.startsWith('--')) return { error: `${arg} needs a ${arg === '--out' && command !== 'pack' ? 'file' : 'folder'}.` };
      if (arg === '--out' && out !== null) return { error: 'Give --out once.' };
      if (arg === '--out') out = value;
      else projects.push(value);
      i += 1;
    } else return { error: arg.startsWith('--') ? `Unknown option for ${command}: ${arg}` : `${command} reads your own setup; it takes no folder (use --project).` };
  }
  if (json && html) return { error: 'Choose --json or --html, not both.' };
  if (command === 'review' && out !== null && !html) return { error: '--out goes with --html; review prints text otherwise.' };
  return { projects: projects.length > 0 ? projects : null, json, html, out };
}

/** Writes a new file, never over an existing one; by default in a new private folder under the system temp folder. */
async function writeNew(out: string | null, cwd: string, name: string, content: string): Promise<{ file: string } | { error: string }> {
  let file = out === null ? null : path.resolve(cwd, out);
  let made: string | null = null;
  try {
    // A private folder by default: the file lists the user's folders, and no other user can plant a file there.
    if (file === null) {
      made = await mkdtemp(path.join(tmpdir(), 'bagcheck-'));
      file = path.join(made, name);
    }
    await writeFile(file, content, { flag: 'wx', mode: 0o600 });
    return { file };
  } catch (err) {
    if (made !== null) await rm(made, { recursive: true, force: true });
    const hint = errorCode(err) === 'EEXIST' ? ' It already exists, and bagcheck never overwrites a file; choose another name.' : '';
    return { error: `Could not write ${clean(file ?? name)}: ${message(err).replace(/\.$/, '')}.${hint}` };
  }
}

async function runReview(rest: readonly string[], cwd: string, home: string, command: 'review' | 'plan'): Promise<CliResult> {
  const args = parseReviewArgs(rest, command);
  if ('error' in args) return fail(2, args.error);
  let report;
  try {
    report = await reviewSetup({ home, cwd, projects: args.projects });
  } catch (err) {
    return fail(1, `Could not review your setup: ${message(err)}`);
  }
  if (command === 'review' && !args.html) return { code: 0, stdout: args.json ? safeJson(report) : renderReview(report), stderr: '' };
  const written = command === 'review'
    ? await writeNew(args.out, cwd, 'review.html', renderReviewHtml(report, new Date(), home))
    : await writeNew(args.out, cwd, 'setup.json', `${safeJson(await setupFile(report, new Date()))}\n`);
  if ('error' in written) return fail(1, written.error);
  return { code: 0, stdout: `${written.file}\nIt lists your folders and projects: check it before you share or commit it.`, stderr: '' };
}

export interface TakeArgs {
  /** The folder to take from; null for --undo. */
  target: string | null;
  undo: boolean;
  specs: PieceSpec[];
  /** 'user', or a project folder. */
  to: string;
  json: boolean;
  apply: string | null;
}

const FINGERPRINT = /^[0-9a-f]{64}$/;

export function parseTakeArgs(rest: readonly string[]): TakeArgs | { error: string } {
  const targets: string[] = [];
  const specs: PieceSpec[] = [];
  let to: string | null = null;
  let apply: string | null = null;
  let json = false;
  let undo = false;
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i] ?? '';
    if (arg === '--json' || arg === '--undo') {
      if (arg === '--json') json = true;
      else undo = true;
      continue;
    }
    if (!['--piece', '--to', '--apply'].includes(arg)) {
      if (arg.startsWith('--')) return { error: `Unknown option: ${arg}` };
      targets.push(arg);
      continue;
    }
    const value = rest[i + 1];
    if (value === undefined || value.startsWith('--')) return { error: `${arg} needs a value.` };
    i += 1;
    if (arg === '--piece') {
      const spec = parseSpec(value);
      if ('error' in spec) return spec;
      specs.push(spec);
    } else if (arg === '--to') {
      if (to !== null) return { error: 'Give --to once.' };
      to = value;
    } else {
      if (apply !== null) return { error: 'Give --apply once.' };
      if (!FINGERPRINT.test(value)) return { error: 'The fingerprint is the 64 characters the plan printed.' };
      apply = value;
    }
  }
  if (undo && targets.length > 0) return { error: 'take --undo reads what was taken from the record; give no folder.' };
  if (!undo && (targets.length !== 1 || targets[0] === undefined)) return { error: 'Give one folder to take pieces from.' };
  if (specs.length === 0) return { error: 'Name at least one --piece, such as --piece skill:notes.' };
  if (to === null) return { error: 'Say where with --to user (every project) or --to <project folder>.' };
  return { target: targets[0] ?? null, undo, specs, to, json, apply };
}

async function runUndo(args: Pick<TakeArgs, 'json' | 'apply'>, plan: () => Promise<BuiltUndo>): Promise<CliResult> {
  let built;
  try {
    built = await plan();
  } catch (err) {
    return fail(1, `Could not plan: ${message(err)}`);
  }
  const shown = args.json ? safeJson(built.plan) : renderUndoPlan(built.plan);
  if (args.apply === null) return { code: 0, stdout: shown, stderr: '' };
  if (args.apply !== built.plan.fingerprint) {
    return fail(1, 'The plan is not the one you saw: the files, the record or the settings changed. Run it again without --apply and check it.');
  }
  if (built.plan.pieces.length === 0) return fail(1, 'Nothing to undo.');
  try {
    const { removed, edited, leftover } = await applyUndo(built);
    const skipped = built.plan.refused.length > 0 ? ` ${built.plan.refused.length} not undone, as the plan said.` : '';
    const entries = edited.length > 0 ? ` Took entries out of ${edited.map(clean).join(', ')}.` : '';
    const left = leftover.length > 0 ? ` The removed files could not be deleted from ${leftover.map(clean).join(', ')}; delete that folder yourself.` : '';
    return { code: 0, stdout: `Removed ${plural(removed.length, 'file')} and updated ${clean(built.plan.ledger)}.${entries}${skipped}${left}`, stderr: '' };
  } catch (err) {
    return fail(1, `Nothing was undone: ${message(err)}`);
  }
}

async function runTake(rest: readonly string[], cwd: string, home: string): Promise<CliResult> {
  const args = parseTakeArgs(rest);
  if ('error' in args) return fail(2, args.error);
  const scope = args.to === 'user' ? 'user' : 'project';
  const dir = scope === 'user' ? home : path.resolve(cwd, args.to);
  const mustExist = scope === 'user' ? path.join(home, '.claude') : dir;
  if (!(await isDirectory(mustExist))) return fail(1, `Not a folder: ${mustExist}`);
  if (args.target === null) return runUndo(args, () => buildUndo({ specs: args.specs, scope, dir }));
  const candidate = path.resolve(cwd, args.target);
  if (!(await isDirectory(candidate))) return fail(1, `Not a folder: ${candidate}`);
  let built;
  try {
    built = await buildPlan({ candidate, specs: args.specs, scope, dir });
  } catch (err) {
    return fail(1, `Could not plan: ${message(err)}`);
  }
  const shown = args.json ? safeJson(built.plan) : renderTakePlan(built.plan);
  if (args.apply === null) return { code: 0, stdout: shown, stderr: '' };
  if (args.apply !== built.plan.fingerprint) {
    return fail(1, 'The plan is not the one you saw: the files or the target changed. Run it again without --apply and check it.');
  }
  if (built.plan.pieces.length === 0) return fail(1, 'Nothing to take.');
  if (built.plan.pieces.every((p) => (p.server?.command ?? null) !== null)) return fail(1, 'Nothing for bagcheck to write: run the commands the plan shows to add these servers.');
  try {
    const { created, edited } = await applyPlan(built, new Date());
    const skipped = built.plan.refused.length > 0 ? ` ${built.plan.refused.length} not taken, as the plan said.` : '';
    const backups = built.plan.configEdits.flatMap((e) => (e.backup === null ? [] : [e.backup]));
    const files = created.filter((f) => !backups.includes(f));
    const added = edited.length > 0 ? ` Added entries to ${edited.map(clean).join(', ')}${backups.length > 0 ? `; the old content is kept in ${backups.map(clean).join(', ')}` : ''}.` : '';
    const commands = built.plan.pieces.flatMap((p) => p.server?.command ?? []);
    const toRun = commands.length > 0 ? `\nbagcheck did not add these; run them yourself to add them for every project:\n${commands.join('\n')}` : '';
    return { code: 0, stdout: `Wrote ${plural(files.length, 'file')} and updated ${built.plan.ledger}.${added}${skipped}${toRun}`, stderr: '' };
  } catch (err) {
    return fail(1, `Nothing was taken: ${message(err)}`);
  }
}

export interface MoveArgs {
  specs: MoveSpec[];
  /** Project folders; empty with `--to none`. */
  to: string[];
  undo: boolean;
  json: boolean;
  apply: string | null;
}

export function parseMoveArgs(rest: readonly string[]): MoveArgs | { error: string } {
  const specs: MoveSpec[] = [];
  const to: string[] = [];
  let none = false;
  let undo = false;
  let json = false;
  let apply: string | null = null;
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i] ?? '';
    if (arg === '--json') json = true;
    else if (arg === '--undo') undo = true;
    else if (['--piece', '--to', '--apply'].includes(arg)) {
      const value = rest[i + 1];
      if (value === undefined || value.startsWith('--')) return { error: `${arg} needs a value.` };
      i += 1;
      if (arg === '--piece') {
        const spec = parseMoveSpec(value);
        if ('error' in spec) return spec;
        specs.push(spec);
      } else if (arg === '--to') {
        if (value === 'none') none = true;
        else to.push(value);
      } else {
        if (apply !== null) return { error: 'Give --apply once.' };
        if (!FINGERPRINT.test(value)) return { error: 'The fingerprint is the 64 characters the plan printed.' };
        apply = value;
      }
    } else return { error: arg.startsWith('--') ? `Unknown option: ${arg}` : 'move works on ~/.claude; it takes no folder (use --to).' };
  }
  if (specs.length === 0) return { error: 'Name at least one --piece, such as --piece skill:notes.' };
  if (undo && (to.length > 0 || none)) return { error: 'move --undo reads where the pieces went from the record; give no --to.' };
  if (!undo && none === (to.length > 0)) return { error: 'Say where with --to <project> (repeatable), or --to none to only set them aside.' };
  return { specs, to, undo, json, apply };
}

async function runMove(rest: readonly string[], cwd: string, home: string): Promise<CliResult> {
  const args = parseMoveArgs(rest);
  if ('error' in args) return fail(2, args.error);
  const projects = args.to.map((p) => path.resolve(cwd, p));
  for (const project of projects) if (!(await isDirectory(project))) return fail(1, `Not a folder: ${project}`);
  try {
    if (args.undo) {
      const built = await buildMoveUndo({ home, specs: args.specs });
      if (args.apply === null) return { code: 0, stdout: args.json ? safeJson(built.plan) : renderMoveUndoPlan(built.plan), stderr: '' };
      if (args.apply !== built.plan.fingerprint) return fail(1, 'The plan is not the one you saw: the files or the record changed. Run it again without --apply and check it.');
      if (built.plan.pieces.length === 0) return fail(1, 'Nothing to undo.');
      const { restored, removed, leftover } = await applyMoveUndo(built).catch((err: unknown) => {
        throw new ApplyFailed(err);
      });
      const left = leftover.length > 0 ? ` The removed copies could not be deleted from ${leftover.map(clean).join(', ')}; delete that folder yourself.` : '';
      return { code: 0, stdout: `Put back ${plural(restored.length, 'file')} and removed ${plural(removed.length, 'copy', 'copies')}.${left}`, stderr: '' };
    }
    const built = await buildMove({ home, specs: args.specs, projects });
    if (args.apply === null) return { code: 0, stdout: args.json ? safeJson(built.plan) : renderMovePlan(built.plan), stderr: '' };
    if (args.apply !== built.plan.fingerprint) return fail(1, 'The plan is not the one you saw: the files, the projects or the record changed. Run it again without --apply and check it.');
    if (built.plan.pieces.length === 0) return fail(1, 'Nothing to move.');
    const { copied, setAside } = await applyMove(built, new Date()).catch((err: unknown) => {
      throw new ApplyFailed(err);
    });
    const skipped = built.plan.refused.length > 0 ? ` ${built.plan.refused.length} not moved, as the plan said.` : '';
    return { code: 0, stdout: `Wrote ${plural(copied.length, 'copy', 'copies')} and set ${plural(setAside.length, 'file')} aside in ${clean(built.plan.aside)}.${skipped}`, stderr: '' };
  } catch (err) {
    // A failed apply was rolled back; its message names anything that could not be put back.
    if (err instanceof ApplyFailed) return fail(1, `It did not go through, and what it had done was undone: ${message(err.cause)}`);
    return fail(1, `Nothing was changed: ${message(err)}`);
  }
}

class ApplyFailed extends Error {
  constructor(cause: unknown) {
    super('apply failed', { cause });
  }
}

export function parseUnpackArgs(rest: readonly string[]): { bundle: string; profiles: Array<[string, string]>; json: boolean; apply: string | null } | { error: string } {
  const bundles: string[] = [];
  const profiles: Array<[string, string]> = [];
  let json = false;
  let apply: string | null = null;
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i] ?? '';
    if (arg === '--json') json = true;
    else if (arg === '--profile' || arg === '--apply') {
      const value = rest[i + 1];
      if (value === undefined || value.startsWith('--')) return { error: `${arg} needs a value.` };
      i += 1;
      if (arg === '--apply') {
        if (apply !== null) return { error: 'Give --apply once.' };
        if (!FINGERPRINT.test(value)) return { error: 'The fingerprint is the 64 characters the plan printed.' };
        apply = value;
        continue;
      }
      const at = value.indexOf('=');
      const name = value.slice(0, at);
      if (at <= 0 || at === value.length - 1) return { error: `Write --profile <name>=<project>, as the plan names the profile: ${value}` };
      if (profiles.some(([n]) => n === name)) return { error: `Give --profile ${name} once.` };
      profiles.push([name, value.slice(at + 1)]);
    } else if (arg.startsWith('--')) return { error: `Unknown option: ${arg}` };
    else bundles.push(arg);
  }
  if (bundles.length !== 1 || bundles[0] === undefined) return { error: 'Give the one bundle folder pack wrote.' };
  return { bundle: bundles[0], profiles, json, apply };
}

async function runPack(rest: readonly string[], cwd: string, home: string): Promise<CliResult> {
  const args = parseReviewArgs(rest, 'pack');
  if ('error' in args) return fail(2, args.error);
  try {
    const { folder, bundle } = await writePack({ home, cwd, projects: args.projects, out: args.out });
    return { code: 0, stdout: renderPacked(folder, bundle), stderr: '' };
  } catch (err) {
    const hint = errorCode(err) === 'EEXIST' ? ' --out must name a new folder; bagcheck never writes into an existing one.' : '';
    return fail(1, `Could not pack your setup: ${message(err)}${hint}`);
  }
}

async function runUnpack(rest: readonly string[], cwd: string, home: string): Promise<CliResult> {
  const args = parseUnpackArgs(rest);
  if ('error' in args) return fail(2, args.error);
  const bundle = path.resolve(cwd, args.bundle);
  if (!(await isDirectory(bundle))) return fail(1, `Not a folder: ${bundle}`);
  if (!(await isDirectory(path.join(home, '.claude')))) return fail(1, `Not a folder: ${path.join(home, '.claude')} (start Claude Code once first)`);
  const profiles = new Map(args.profiles.map(([name, dir]) => [name, path.resolve(cwd, dir)]));
  for (const dir of profiles.values()) if (!(await isDirectory(dir))) return fail(1, `Not a folder: ${dir}`);
  let built;
  try {
    built = await buildUnpack({ bundle, home, profiles });
  } catch (err) {
    return fail(1, `Could not plan: ${message(err)}`);
  }
  if (args.apply === null) return { code: 0, stdout: args.json ? safeJson(built.plan) : renderUnpackPlan(built.plan), stderr: '' };
  if (args.apply !== built.plan.fingerprint) return fail(1, 'The plan is not the one you saw: the bundle or your setup changed. Run it again without --apply and check it.');
  if (built.plan.groups.every((g) => g.plan.pieces.length === 0)) return fail(1, 'Nothing to recreate.');
  try {
    const { written, done } = await applyUnpack(built, new Date());
    return { code: 0, stdout: `Wrote ${plural(written, 'file')} for ${done.join(', ')}. To remove a piece again: take --undo --piece <group>/<kind>:<name> --to <user, or the project>.`, stderr: '' };
  } catch (err) {
    return fail(1, message(err));
  }
}

export function parseRulesArgs(rest: readonly string[]): { projects: string[] | null; json: boolean; draft: string[]; out: string | null } | { error: string } {
  const projects: string[] = [];
  const draft: string[] = [];
  let json = false;
  let out: string | null = null;
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i] ?? '';
    if (arg === '--json') {
      json = true;
      continue;
    }
    if (!['--project', '--draft', '--out'].includes(arg)) return { error: arg.startsWith('--') ? `Unknown option for rules: ${arg}` : 'rules reads your own setup; it takes no folder (use --project).' };
    const value = rest[i + 1];
    if (value === undefined || value.startsWith('--')) return { error: `${arg} needs a value.` };
    i += 1;
    if (arg === '--project') projects.push(value);
    else if (arg === '--draft') draft.push(value);
    else if (out !== null) return { error: 'Give --out once.' };
    else out = value;
  }
  const unknown = draft.find((id) => !CHECKS.some((c) => c.id === id));
  if (unknown !== undefined) return { error: `No check named ${unknown}; the checks are ${CHECKS.map((c) => c.id).join(', ')}.` };
  if (out !== null && draft.length === 0) return { error: '--out goes with --draft.' };
  if (json && draft.length > 0) return { error: '--json goes without --draft.' };
  return { projects: projects.length > 0 ? projects : null, json, draft, out };
}

async function runRules(rest: readonly string[], cwd: string, home: string): Promise<CliResult> {
  const args = parseRulesArgs(rest);
  if ('error' in args) return fail(2, args.error);
  try {
    const report = await findRules({ home, cwd, projects: args.projects });
    if (args.draft.length === 0) return { code: 0, stdout: args.json ? safeJson(report) : renderRules(report), stderr: '' };
    const folder = await writeDraft(args.draft, report.matches, args.out === null ? null : path.resolve(cwd, args.out));
    return {
      code: 0,
      stdout: `${folder}\nNothing is on yet. To see the plan, then add it after a yes:\n  bagcheck take ${folder} --piece hooks --to <user, or a project>`,
      stderr: '',
    };
  } catch (err) {
    const hint = errorCode(err) === 'EEXIST' ? ' --out must name a new folder.' : '';
    return fail(1, `Could not read your rules: ${message(err)}${hint}`);
  }
}

export function parseSuggestArgs(rest: readonly string[]): { projects: string[] | null; json: boolean; from: string | null; category: string | null } | { error: string } {
  const projects: string[] = [];
  let json = false;
  let from: string | null = null;
  let category: string | null = null;
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i] ?? '';
    if (arg === '--json') {
      json = true;
      continue;
    }
    if (!['--project', '--from', '--category'].includes(arg)) return { error: arg.startsWith('--') ? `Unknown option for suggest: ${arg}` : 'suggest takes no folder; use --from for another marketplace.' };
    const value = rest[i + 1];
    if (value === undefined || value.startsWith('--')) return { error: `${arg} needs a value.` };
    i += 1;
    if (arg === '--project') projects.push(value);
    else if ((arg === '--from' ? from : category) !== null) return { error: `Give ${arg} once.` };
    else if (arg === '--from') from = value;
    else category = value;
  }
  return { projects: projects.length > 0 ? projects : null, json, from, category };
}

async function runSuggest(rest: readonly string[], cwd: string, home: string): Promise<CliResult> {
  const args = parseSuggestArgs(rest);
  if ('error' in args) return fail(2, args.error);
  try {
    const report = await suggest({ home, cwd, projects: args.projects, from: args.from, category: args.category });
    return { code: 0, stdout: args.json ? safeJson(report) : renderSuggest(report), stderr: '' };
  } catch (err) {
    const hint = args.from === null && errorCode(err) === 'ENOENT' ? '\nClaude Code has no copy of the official marketplace; add it with: claude plugin marketplace add anthropics/claude-plugins-official' : '';
    return fail(1, `Could not read the marketplace: ${message(err)}${hint}`);
  }
}

export interface StartArgs {
  target: string;
  stacks: Stack[];
  projects: string[] | null;
  json: boolean;
  from: string | null;
  /** Pieces of the proposal to take, as `kind:name`. */
  pieces: string[];
  instructions: InstructionsChoice;
  undo: boolean;
  apply: string | null;
  /** Write the proposal as one page. */
  html: boolean;
  out: string | null;
}

export function parseStartArgs(rest: readonly string[]): StartArgs | { error: string } {
  const projects: string[] = [];
  const stacks: Stack[] = [];
  const pieces: string[] = [];
  let target: string | null = null;
  let json = false;
  let undo = false;
  let from: string | null = null;
  let apply: string | null = null;
  let html = false;
  let out: string | null = null;
  let instructions: InstructionsChoice = null;
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i] ?? '';
    if (arg === '--json' || arg === '--undo' || arg === '--claude-md' || arg === '--html') {
      if (arg === '--html') html = true;
      else if (arg === '--json') json = true;
      else if (arg === '--undo') undo = true;
      else if (instructions !== null) return { error: 'Give --claude-md or --claude-md-from once.' };
      else instructions = { kind: 'draft' };
      continue;
    }
    if (!arg.startsWith('--')) {
      if (target !== null) return { error: 'start takes one folder.' };
      target = arg;
      continue;
    }
    if (!['--project', '--from', '--stack', '--piece', '--claude-md-from', '--apply', '--out'].includes(arg)) return { error: `Unknown option for start: ${arg}` };
    const value = rest[i + 1];
    if (value === undefined || value.startsWith('--')) return { error: `${arg} needs a value.` };
    i += 1;
    if (arg === '--project') projects.push(value);
    else if (arg === '--stack') {
      const stack = parseStack(value);
      if (stack === null) return { error: `Not a stack bagcheck knows: ${value.slice(0, 40)}. Known: ${STACKS.join(', ')}.` };
      stacks.push(stack);
    } else if (arg === '--piece') {
      const spec = parseSpec(value);
      if ('error' in spec || spec.plugin !== null || spec.kind === 'mcp' || spec.kind === 'hooks') return { error: `start takes skill, command, agent or rule pieces as kind:name: ${value.slice(0, 80)}` };
      pieces.push(spec.text);
    } else if (arg === '--claude-md-from') {
      if (instructions !== null) return { error: 'Give --claude-md or --claude-md-from once.' };
      instructions = { kind: 'file', path: value };
    } else if (arg === '--out') {
      if (out !== null) return { error: 'Give --out once.' };
      out = value;
    } else if (arg === '--apply') {
      if (apply !== null) return { error: 'Give --apply once.' };
      if (!FINGERPRINT.test(value)) return { error: 'The fingerprint is the 64 characters the plan printed.' };
      apply = value;
    } else if (from !== null) return { error: 'Give --from once.' };
    else from = value;
  }
  if (target === null) return { error: 'Name the new project\'s folder: bagcheck start <dir>.' };
  if (undo && (pieces.length > 0 || instructions !== null || stacks.length > 0 || projects.length > 0 || from !== null)) {
    return { error: 'start --undo removes the last kit; it takes only --json and --apply.' };
  }
  if (apply !== null && !undo && pieces.length === 0 && instructions === null) return { error: '--apply needs the --piece and --claude-md choices of the plan it applies.' };
  if (html && (json || undo || apply !== null || pieces.length > 0 || instructions !== null)) return { error: 'start --html writes the proposal as a page; it takes no --json, --piece, --claude-md, --undo or --apply.' };
  if (out !== null && !html) return { error: '--out goes with --html; start prints text otherwise.' };
  return { target, stacks, projects: projects.length > 0 ? projects : null, json, from, pieces, instructions, undo, apply, html, out };
}

async function runStart(rest: readonly string[], cwd: string, home: string): Promise<CliResult> {
  const args = parseStartArgs(rest);
  if ('error' in args) return fail(2, args.error);
  if (args.undo) {
    const given = path.resolve(cwd, args.target);
    if (!(await isDirectory(given))) return fail(1, `Not a folder: ${given}`);
    // start records the kit under the folder's real path, so the undo must look there.
    const dir = await realpath(given);
    return runUndo(args, () => buildUndo({ specs: [], scope: 'project', dir, lastKit: true }));
  }
  let report;
  try {
    report = await startProposal({ home, cwd, target: args.target, stacks: args.stacks, projects: args.projects, from: args.from });
  } catch (err) {
    return fail(1, message(err));
  }
  if (args.html) {
    const written = await writeNew(args.out, cwd, 'start.html', renderStartHtml(report, new Date(), home));
    if ('error' in written) return fail(1, written.error);
    return { code: 0, stdout: `${written.file}\nIt lists your folders and projects: check it before you share or commit it.`, stderr: '' };
  }
  if (args.pieces.length === 0 && args.instructions === null) return { code: 0, stdout: args.json ? safeJson(report) : renderStart(report), stderr: '' };
  let built;
  try {
    const instructions = args.instructions?.kind === 'file' ? { kind: 'file' as const, path: path.resolve(cwd, args.instructions.path) } : args.instructions;
    built = await buildStartKit(report, args.pieces, instructions);
  } catch (err) {
    return fail(1, `Could not plan: ${message(err)}`);
  }
  const shown = args.json ? safeJson(built.plan) : renderTakePlan(built.plan);
  if (args.apply === null) {
    // Plugins whose name says the stack (and language servers); the rest matched only by words, see start without --piece.
    const named = (report.plugins ?? []).filter((p) => p.named);
    const plugins = named.length === 0 || args.json ? '' : `\n\nPlugins are not part of the kit; install the ones you want yourself:\n${named.map((p) => `  ${clean(p.installAt)}`).join('\n')}`;
    return { code: 0, stdout: `${shown}${plugins}`, stderr: '' };
  }
  if (args.apply !== built.plan.fingerprint) return fail(1, 'The plan is not the one you saw: the files, the projects or the record changed. Run it again without --apply and check it.');
  if (built.plan.pieces.length === 0) return fail(1, 'Nothing to write: every piece was refused.');
  try {
    const { created } = await applyPlan(built, new Date());
    const skipped = built.plan.refused.length > 0 ? ` ${built.plan.refused.length} not taken, as the plan said.` : '';
    return { code: 0, stdout: `Wrote ${plural(created.length, 'file')} and updated ${clean(built.plan.ledger)}.${skipped} bagcheck start ${args.target} --undo removes them.`, stderr: '' };
  } catch (err) {
    return fail(1, `Nothing was written: ${message(err)}`);
  }
}

export function parseCorrectionsArgs(rest: readonly string[]): { projects: string[] | null; json: boolean } | { error: string } {
  const projects: string[] = [];
  let json = false;
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i] ?? '';
    if (arg === '--json') {
      json = true;
      continue;
    }
    if (arg !== '--project') return { error: arg.startsWith('--') ? `Unknown option for corrections: ${arg}` : 'corrections takes no folder; use --project.' };
    const value = rest[i + 1];
    if (value === undefined || value.startsWith('--')) return { error: '--project needs a value.' };
    projects.push(value);
    i += 1;
  }
  return { projects: projects.length > 0 ? projects : null, json };
}

async function runCorrections(rest: readonly string[], cwd: string, home: string): Promise<CliResult> {
  const args = parseCorrectionsArgs(rest);
  if ('error' in args) return fail(2, args.error);
  try {
    const report = await findCorrections({ home, cwd, projects: args.projects });
    return { code: 0, stdout: args.json ? safeJson(report) : renderCorrections(report), stderr: '' };
  } catch (err) {
    return fail(1, message(err));
  }
}

export async function run(args: readonly string[], cwd: string, home = homedir()): Promise<CliResult> {
  const [command, ...rest] = args;
  if (command === undefined || command === 'help' || command === '--help') return { code: 0, stdout: USAGE, stderr: '' };
  if (command === 'inspect') return runInspect(rest, cwd);
  if (command === 'fit') return runFit(rest, cwd, home);
  if (command === 'view') return runView(rest, cwd, home);
  if (command === 'take') return runTake(rest, cwd, home);
  if (command === 'move') return runMove(rest, cwd, home);
  if (command === 'pack') return runPack(rest, cwd, home);
  if (command === 'unpack') return runUnpack(rest, cwd, home);
  if (command === 'rules') return runRules(rest, cwd, home);
  if (command === 'suggest') return runSuggest(rest, cwd, home);
  if (command === 'start') return runStart(rest, cwd, home);
  if (command === 'corrections') return runCorrections(rest, cwd, home);
  if (command === 'review' || command === 'plan') return runReview(rest, cwd, home, command);
  return fail(2, `Unknown command: ${command}\n\n${USAGE}`);
}

const isMain = process.argv[1] !== undefined && path.resolve(process.argv[1]) === path.resolve(import.meta.filename);
if (isMain) {
  try {
    const result = await run(process.argv.slice(2), process.cwd());
    if (result.stdout !== '') process.stdout.write(`${result.stdout}\n`);
    if (result.stderr !== '') process.stderr.write(`${result.stderr}\n`);
    process.exitCode = result.code;
  } catch (err) {
    process.stderr.write(`bagcheck failed: ${message(err)}\n`);
    process.exitCode = 1;
  }
}
