import { mkdtemp, stat, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { fitCandidate } from './fit/fit.ts';
import { errorCode } from './inspect/fs-safe.ts';
import { costOf } from './inspect/cost.ts';
import { inspectPath } from './inspect/inspect.ts';
import { renderFit } from './report/fit-text.ts';
import { renderFitHtml } from './report/html.ts';
import { renderReview } from './report/review-text.ts';
import { renderTakePlan } from './report/take-text.ts';
import { reviewSetup } from './review/review.ts';
import { setupFile } from './review/setup-json.ts';
import { applyPlan } from './take/apply.ts';
import { buildPlan, parseSpec } from './take/plan.ts';
import type { PieceSpec } from './take/types.ts';
import { clean, renderInspection, safeJson } from './report/text.ts';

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
  bagcheck review [--project <dir>]... [--json]
                                       Review your own setup: where each piece belongs, unused and repeated pieces
  bagcheck plan [--project <dir>]... [--out <file.json>]
                                       Write the review's proposal (a base and one profile per stack) as JSON
  bagcheck help

Nothing is installed, started or run. <folder> is read as untrusted data. Only take --apply writes
into your setup, and only the files its plan showed; view and plan write one new file of their own.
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
  const html = renderFitHtml(report, new Date());
  let file = args.out === null ? null : path.resolve(cwd, args.out);
  try {
    // A new private folder under the system temp folder, so no other user can plant a file where the page goes.
    file ??= path.join(await mkdtemp(path.join(tmpdir(), 'bagcheck-')), 'leaflet.html');
    await writeFile(file, html, { flag: 'wx', mode: 0o600 });
  } catch (err) {
    const hint = errorCode(err) === 'EEXIST' ? ' It already exists, and bagcheck never overwrites a file; choose another name.' : '';
    return fail(1, `Could not write the page${file === null ? '' : ` to ${file}`}: ${message(err)}.${hint}`);
  }
  return { code: 0, stdout: file, stderr: '' };
}

interface ReviewArgs {
  projects: string[] | null;
  json: boolean;
  out: string | null;
}

/** `review [--project <dir>]... [--json]` and `plan [--project <dir>]... [--out <file>]`. */
export function parseReviewArgs(rest: readonly string[], command: 'review' | 'plan'): ReviewArgs | { error: string } {
  const projects: string[] = [];
  let json = false;
  let out: string | null = null;
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i] ?? '';
    const value = rest[i + 1];
    if (arg === '--json' && command === 'review') json = true;
    else if (arg === '--project' || (arg === '--out' && command === 'plan')) {
      if (value === undefined || value.startsWith('--')) return { error: `${arg} needs a ${arg === '--out' ? 'file' : 'folder'}.` };
      if (arg === '--out' && out !== null) return { error: 'Give --out once.' };
      if (arg === '--out') out = value;
      else projects.push(value);
      i += 1;
    } else return { error: arg.startsWith('--') ? `Unknown option for ${command}: ${arg}` : `${command} reads your own setup; it takes no folder (use --project).` };
  }
  return { projects: projects.length > 0 ? projects : null, json, out };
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
  if (command === 'review') return { code: 0, stdout: args.json ? safeJson(report) : renderReview(report), stderr: '' };
  let file = args.out === null ? null : path.resolve(cwd, args.out);
  try {
    // By default a new private folder under the system temp folder: the file lists your folders, and a project
    // folder is easy to commit by mistake.
    file ??= path.join(await mkdtemp(path.join(tmpdir(), 'bagcheck-')), 'setup.json');
    await writeFile(file, `${safeJson(await setupFile(report, new Date()))}\n`, { flag: 'wx', mode: 0o600 });
  } catch (err) {
    const hint = errorCode(err) === 'EEXIST' ? ' It already exists, and bagcheck never overwrites a file; choose another name.' : '';
    return fail(1, `Could not write ${file ?? 'setup.json'}: ${message(err)}.${hint}`);
  }
  return { code: 0, stdout: `${file}\nIt lists your folders and projects: check it before you share or commit it.`, stderr: '' };
}

export interface TakeArgs {
  target: string;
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
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i] ?? '';
    if (arg === '--json') {
      json = true;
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
  if (targets.length !== 1 || targets[0] === undefined) return { error: 'Give one folder to take pieces from.' };
  if (specs.length === 0) return { error: 'Name at least one --piece, such as --piece skill:notes.' };
  if (to === null) return { error: 'Say where with --to user (every project) or --to <project folder>.' };
  return { target: targets[0], specs, to, json, apply };
}

async function runTake(rest: readonly string[], cwd: string, home: string): Promise<CliResult> {
  const args = parseTakeArgs(rest);
  if ('error' in args) return fail(2, args.error);
  const candidate = path.resolve(cwd, args.target);
  if (!(await isDirectory(candidate))) return fail(1, `Not a folder: ${candidate}`);
  const scope = args.to === 'user' ? 'user' : 'project';
  const dir = scope === 'user' ? home : path.resolve(cwd, args.to);
  const mustExist = scope === 'user' ? path.join(home, '.claude') : dir;
  if (!(await isDirectory(mustExist))) return fail(1, `Not a folder: ${mustExist}`);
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
  try {
    const written = await applyPlan(built, new Date());
    const skipped = built.plan.refused.length > 0 ? ` ${built.plan.refused.length} not taken, as the plan said.` : '';
    return { code: 0, stdout: `Wrote ${written.length} files and updated ${built.plan.ledger}.${skipped}`, stderr: '' };
  } catch (err) {
    return fail(1, `Nothing was taken: ${message(err)}`);
  }
}

export async function run(args: readonly string[], cwd: string, home = homedir()): Promise<CliResult> {
  const [command, ...rest] = args;
  if (command === undefined || command === 'help' || command === '--help') return { code: 0, stdout: USAGE, stderr: '' };
  if (command === 'inspect') return runInspect(rest, cwd);
  if (command === 'fit') return runFit(rest, cwd, home);
  if (command === 'view') return runView(rest, cwd, home);
  if (command === 'take') return runTake(rest, cwd, home);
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
