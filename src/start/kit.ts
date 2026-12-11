import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { errorCode } from '../inspect/fs-safe.ts';
import { MAX_INSTRUCTIONS_BYTES } from '../take/instructions.ts';
import { buildKitPlan, parseSpec, type KitSource } from '../take/plan.ts';
import type { BuiltPlan, PieceSpec } from '../take/types.ts';
import type { StartReport } from './start.ts';

/** Where the kit's CLAUDE.md comes from: bagcheck's draft, or a file (the draft as Claude and the user edited it). */
export type InstructionsChoice = { kind: 'draft' } | { kind: 'file'; path: string } | null;

/** Reads a CLAUDE.md the user approved from a file: a regular file, not a link, and short. */
export async function readInstructionsFile(file: string): Promise<string> {
  let handle;
  try {
    handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (err) {
    if (errorCode(err) === 'ELOOP') throw new Error(`${file} is a link; give the file itself.`);
    throw new Error(`${file} could not be read (${errorCode(err) ?? 'error'}).`);
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new Error(`${file} is not a regular file.`);
    if (info.size > MAX_INSTRUCTIONS_BYTES) throw new Error(`${file} is larger than ${MAX_INSTRUCTIONS_BYTES} bytes; a CLAUDE.md is read every turn, keep it short.`);
    return await handle.readFile({ encoding: 'utf8' });
  } finally {
    await handle.close();
  }
}

/**
 * The plan for the pieces of the proposal the user chose, grouped by the folder each comes from, plus the CLAUDE.md.
 * Only pieces the proposal lists can be named, so a kit never takes from a folder the proposal did not show.
 */
export async function buildStartKit(report: StartReport, chosen: readonly string[], instructions: InstructionsChoice): Promise<BuiltPlan> {
  const unknown = chosen.filter((spec) => !report.pieces.some((p) => p.spec === spec));
  if (unknown.length > 0) {
    const listed = report.pieces.map((p) => p.spec).join(', ') || 'none';
    throw new Error(`Not among the pieces start proposes: ${unknown.join(', ')}. It proposes: ${listed}.`);
  }
  // Sorted, so the plan (and its fingerprint) does not change when use counts reorder the proposal before --apply.
  const bySource = new Map<string, PieceSpec[]>();
  const picked = report.pieces.filter((p) => chosen.includes(p.spec)).sort((a, b) => a.source.localeCompare(b.source) || a.spec.localeCompare(b.spec));
  for (const piece of picked) {
    const spec = parseSpec(piece.spec);
    if ('error' in spec) throw new Error(spec.error);
    bySource.set(piece.source, [...(bySource.get(piece.source) ?? []), spec]);
  }
  // The user's own projects: their files carry no license to check.
  const sources: KitSource[] = [...bySource].map(([candidate, specs]) => ({ candidate, specs, own: true }));
  let text: string | undefined;
  if (instructions?.kind === 'draft') {
    if (report.target.claudeMdDraft === null) throw new Error('The project already has a CLAUDE.md; start drafts none.');
    text = report.target.claudeMdDraft;
  } else if (instructions?.kind === 'file') {
    text = await readInstructionsFile(instructions.path);
  }
  if (sources.length === 0 && text === undefined) throw new Error('Choose pieces with --piece, or a CLAUDE.md with --claude-md or --claude-md-from.');
  return buildKitPlan({ sources, scope: 'project', dir: report.target.path, ...(text === undefined ? {} : { instructions: text }), kit: true });
}
