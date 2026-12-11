import path from 'node:path';
import { readRaw, type Reader } from '../inspect/fs-safe.ts';
import { readJson } from '../inspect/inspect.ts';
import type { ListedPiece, PluginInspection } from '../inspect/types.ts';
import {
  asText,
  changedLines,
  importCandidates,
  isJs,
  isScript,
  jsImports,
  PLUGIN_FILES,
  pluginRootRefs,
  readsOwnFolder,
  rewriteRootRefs,
  SKILL_DIR_VAR,
  usesPluginData,
  usesPluginRoot,
} from './deps.ts';
import { powersOf } from './powers.ts';
import { filesUnder, FORBIDDEN_REF, LICENSE_FILES, lookup, MAX_PIECE_BYTES, MAX_PIECE_FILES, Refused, refuseSecrets, type License } from './source.ts';
import { isInside } from './target.ts';
import type { FileKind, Rewrite } from './types.ts';

/* How a piece's files are copied: which files it needs, the lines changed so paths work outside the plugin, and
   the license added. Split from plan.ts, which decides what is taken and where. */

export const KIND_DIR: Record<FileKind, string> = { skill: 'skills', command: 'commands', agent: 'agents', rule: 'rules' };
export const DEFAULT_MODE = 0o644;
export const NO_PLUGIN_FILES =
  'it needs files from its plugin (${CLAUDE_PLUGIN_ROOT}), and outside a plugin a command, subagent or rule has no way to point at them. Install the plugin instead.';

export interface Draft {
  /** Source path in the candidate → absolute target path. */
  files: Map<string, string>;
  out: Map<string, { bytes: Buffer; mode: number; script: boolean }>;
  rewrites: Rewrite[];
  powers: string[];
  warnings: Set<string>;
}

interface SkillContext {
  reader: Reader;
  plugin: PluginInspection;
  skillDir: string;
  target: string;
  base: string;
  draft: Draft;
  queue: string[];
}

const zoneOf = (ctx: SkillContext, from: string): 'skill' | 'plugin' => (isInside(ctx.skillDir, from) ? 'skill' : 'plugin');

function enqueue(ctx: SkillContext, from: string): void {
  if (ctx.draft.files.has(from)) return;
  if (ctx.draft.files.size >= MAX_PIECE_FILES) throw new Refused(`it needs more than ${MAX_PIECE_FILES} files`);
  const to =
    zoneOf(ctx, from) === 'skill'
      ? path.join(ctx.target, path.relative(ctx.skillDir, from))
      : path.join(ctx.target, PLUGIN_FILES, path.relative(ctx.plugin.root, from));
  if ([...ctx.draft.files.values()].includes(to)) throw new Refused(`two of its files would be written to ${to}`);
  ctx.draft.files.set(from, to);
  ctx.queue.push(from);
}

/** The new text for a `${CLAUDE_PLUGIN_ROOT}/<ref>`, copying what it names, or null to leave it (often an example). */
async function resolveRef(ctx: SkillContext, from: string, ref: string): Promise<string | null> {
  const rel = path.normalize(path.join(ctx.plugin.root, ref));
  if (!isInside(ctx.plugin.root, rel)) throw new Refused(`${from} points at ${ref}, outside its plugin`);
  if (FORBIDDEN_REF.test(ref)) throw new Refused(`${from} points at ${ref}, which bagcheck does not copy`);
  const kind = await lookup(ctx.reader, rel, ctx.plugin.root);
  if (kind === null) {
    ctx.draft.warnings.add(`${from} mentions \${CLAUDE_PLUGIN_ROOT}/${ref}, which is not in the plugin; left as it is (it may be an example).`);
    return null;
  }
  if (kind === 'dir') for (const file of await filesUnder(ctx.reader, rel)) enqueue(ctx, file);
  else enqueue(ctx, rel);
  const inSkill = zoneOf(ctx, rel) === 'skill' ? path.relative(ctx.skillDir, rel) : path.join(PLUGIN_FILES, path.relative(ctx.plugin.root, rel));
  const slash = ref.endsWith('/') && inSkill !== '' ? '/' : '';
  return `${SKILL_DIR_VAR}/${inSkill.split(path.sep).join('/')}${slash}`;
}

/** Rewrites plugin paths in a text file of the skill; returns the bytes to write. */
async function rewriteText(ctx: SkillContext, from: string, text: string): Promise<Buffer> {
  const replacements = new Map<string, string | null>();
  for (const ref of pluginRootRefs(text)) replacements.set(ref, await resolveRef(ctx, from, ref));
  const rewritten = rewriteRootRefs(text, (ref) => replacements.get(ref) ?? null);
  if (usesPluginRoot(rewritten)) ctx.draft.warnings.add(`${from} still mentions \${CLAUDE_PLUGIN_ROOT} where bagcheck could not tell what it points at; check it.`);
  const file = path.relative(ctx.base, ctx.draft.files.get(from) ?? from);
  ctx.draft.rewrites.push(...changedLines(text, rewritten).map((c) => ({ file, ...c })));
  return Buffer.from(rewritten, 'utf8');
}

/** Copies the files a JavaScript file imports, as long as they keep the same place relative to it. */
async function followImports(ctx: SkillContext, from: string, text: string): Promise<void> {
  if (readsOwnFolder(text)) ctx.draft.warnings.add(`${from} reads files next to it (__dirname or import.meta); check that they are copied.`);
  for (const target of jsImports(from, text)) {
    let found: string | null = null;
    for (const candidate of importCandidates(target)) {
      if ((await lookup(ctx.reader, candidate, ctx.plugin.root)) === 'file') {
        found = path.normalize(candidate);
        break;
      }
    }
    if (found === null) {
      ctx.draft.warnings.add(`${from} imports ${path.relative(path.dirname(from), target)}, which bagcheck could not find in the plugin; check it.`);
      continue;
    }
    if (zoneOf(ctx, found) !== zoneOf(ctx, from)) {
      throw new Refused(`${from} imports ${found}; one is inside the skill folder and the other is not, so the import would break once copied`);
    }
    enqueue(ctx, found);
  }
}

export async function draftSkill(reader: Reader, plugin: PluginInspection, piece: ListedPiece, target: string, base: string): Promise<Draft> {
  const skillDir = path.dirname(piece.path);
  if (path.normalize(skillDir) === path.normalize(plugin.root)) throw new Refused('the skill is the whole plugin folder; install the plugin instead');
  const draft: Draft = { files: new Map(), out: new Map(), rewrites: [], powers: [], warnings: new Set() };
  const ctx: SkillContext = { reader, plugin, skillDir, target, base, draft, queue: [] };
  for (const file of await filesUnder(reader, skillDir)) enqueue(ctx, file);
  let total = 0;
  for (let from = ctx.queue.shift(); from !== undefined; from = ctx.queue.shift()) {
    await refuseSecrets(reader, plugin, from);
    const raw = await readRaw(reader, from, MAX_PIECE_BYTES);
    if (raw === null) throw new Refused(`${from} could not be read`);
    const text = asText(raw.bytes);
    const script = isScript(from, text) || (raw.mode & 0o111) !== 0;
    let bytes = raw.bytes;
    if (text === null && script) draft.warnings.add(`${from} is an executable file that is not text; bagcheck cannot show what it does.`);
    if (text !== null) {
      if (script && (usesPluginData(text) || usesPluginRoot(text))) {
        throw new Refused(`the script ${from} mentions CLAUDE_PLUGIN_ROOT or CLAUDE_PLUGIN_DATA, which are not set outside a plugin`);
      }
      if (usesPluginData(text)) draft.warnings.add(`${from} mentions \${CLAUDE_PLUGIN_DATA}, which exists only for an installed plugin; check what it is used for.`);
      if (from.endsWith('.md')) draft.powers.push(...powersOf(text).map((p) => (from === piece.path ? p : `${path.relative(skillDir, from)}: ${p}`)));
      if (usesPluginRoot(text)) bytes = await rewriteText(ctx, from, text);
      if (isJs(from)) await followImports(ctx, from, text);
      else if (script) draft.warnings.add(`bagcheck follows only JavaScript imports; check that ${from} needs no other files of its plugin.`);
    }
    total += bytes.length;
    if (total > MAX_PIECE_BYTES) throw new Refused(`it is larger than ${MAX_PIECE_BYTES} bytes`);
    draft.out.set(draft.files.get(from) ?? from, { bytes, mode: raw.mode, script });
  }
  return draft;
}

/** Commands, subagents and rules are one file each, copied as they are. */
export async function draftFile(reader: Reader, plugin: PluginInspection, piece: ListedPiece, target: string): Promise<Draft> {
  const raw = await readRaw(reader, piece.path, MAX_PIECE_BYTES);
  if (raw === null) throw new Refused(`${piece.path} could not be read`);
  const text = asText(raw.bytes) ?? '';
  for (const ref of pluginRootRefs(text)) {
    if ((await lookup(reader, path.normalize(path.join(plugin.root, ref)), plugin.root)) !== null) throw new Refused(NO_PLUGIN_FILES);
  }
  const warnings = new Set<string>();
  if (usesPluginRoot(text) || usesPluginData(text)) {
    warnings.add(`${piece.path} mentions \${CLAUDE_PLUGIN_ROOT} or \${CLAUDE_PLUGIN_DATA}, which are not set outside a plugin; check it.`);
  }
  return {
    files: new Map([[piece.path, target]]),
    out: new Map([[target, { bytes: raw.bytes, mode: DEFAULT_MODE, script: false }]]),
    rewrites: [],
    powers: powersOf(text),
    warnings,
  };
}

/** Where a piece goes; commands, subagents and rules keep their subfolder, which is part of their name. */
export function targetOf(base: string, plugin: PluginInspection, piece: ListedPiece, kind: FileKind): string {
  const dir = path.join(base, KIND_DIR[kind]);
  if (kind === 'skill') return path.join(dir, path.basename(path.dirname(piece.path)));
  const own = path.join(plugin.root, KIND_DIR[kind]);
  return path.join(dir, isInside(own, piece.path) ? path.relative(own, piece.path) : path.basename(piece.path));
}

export async function addLicense(reader: Reader, kind: FileKind, target: string, draft: Draft, license: License): Promise<void> {
  if (license.file === null) {
    draft.warnings.add(`No license file was found${license.name === null ? '' : ` (it declares ${license.name})`}; check whether you may copy this piece.`);
    return;
  }
  if (kind !== 'skill') {
    draft.warnings.add(`${kind === 'agent' ? 'An agent' : `A ${kind}`} is one file, so it is copied without the license text in ${license.file}; keep it if the license asks for it.`);
    return;
  }
  if ([...draft.out.keys()].some((to) => LICENSE_FILES.includes(path.basename(to)))) return;
  const raw = await readRaw(reader, license.file);
  if (raw === null) {
    draft.warnings.add(`The license file ${license.file} could not be copied.`);
    return;
  }
  const to = path.join(target, path.basename(license.file));
  draft.files.set(license.file, to);
  draft.out.set(to, { bytes: raw.bytes, mode: DEFAULT_MODE, script: false });
}

export async function packageWarning(reader: Reader, plugin: PluginInspection, draft: Draft): Promise<void> {
  if (![...draft.files.keys()].some(isJs)) return;
  const pkg = await readJson(reader, path.join(plugin.root, 'package.json'));
  const deps = typeof pkg === 'object' && pkg !== null && 'dependencies' in pkg ? pkg.dependencies : null;
  if (typeof deps === 'object' && deps !== null && Object.keys(deps).length > 0) {
    draft.warnings.add(`${plugin.name} lists npm dependencies; copied scripts that use them fail until they are installed.`);
  }
}
