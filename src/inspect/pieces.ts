import path from 'node:path';
import { listField, parseFrontmatter, stringField } from './frontmatter.ts';
import { listEntries, readText, walkMarkdown, warn, type Reader } from './fs-safe.ts';
import type { ListedPiece } from './types.ts';

const SKILL_FILE = 'SKILL.md';
const COMMAND_DEPTH = 3;
const FALLBACK_DESCRIPTION_CHARS = 120;

function firstLine(body: string): string {
  const line = body.split(/\r?\n/).map((l) => l.replace(/^#+\s*/, '').trim()).find((l) => l !== '') ?? '';
  return line.slice(0, FALLBACK_DESCRIPTION_CHARS);
}

/** `paths:` limits a rule only when it names at least one pattern. */
function hasPaths(value: unknown): boolean {
  if (typeof value === 'string') return value.trim() !== '';
  return Array.isArray(value) && value.some((v) => typeof v === 'string' && v.trim() !== '');
}

/** A command's name as Claude Code shows it: `commands/git/commit.md` is `git:commit`. */
function nameIn(dir: string, file: string): string {
  const rel = path.relative(dir, file);
  const withoutExt = rel.slice(0, rel.length - path.extname(rel).length);
  return withoutExt.split(path.sep).join(':') || path.basename(file, path.extname(file));
}

async function readPiece(reader: Reader, rel: string, kind: ListedPiece['kind'], fallbackName: string): Promise<ListedPiece | null> {
  const text = await readText(reader, rel);
  if (text === null) return null;
  const { data, body, error } = parseFrontmatter(text);
  if (error !== null) warn(reader, `${rel}: ${error}; read the keys line by line.`);
  const name = stringField(data, 'name') ?? fallbackName;
  const description = stringField(data, 'description') ?? (kind === 'command' ? firstLine(body) : '');
  const piece: ListedPiece = { kind, name, description, listingChars: name.length + description.length, bodyChars: text.length, path: rel };
  if (kind === 'agent') return { ...piece, tools: listField(data, 'tools') ?? 'all' };
  if (kind === 'rule') {
    const scoped = hasPaths(Object.hasOwn(data, 'paths') ? data['paths'] : undefined);
    return { ...piece, scoped, ...(scoped ? { paths: listField(data, 'paths') ?? [] } : {}) };
  }
  return piece;
}

/** Skills in each folder: the folder itself when it holds SKILL.md, else each subfolder that does. */
export async function readSkills(reader: Reader, dirs: readonly string[]): Promise<ListedPiece[]> {
  const skills: ListedPiece[] = [];
  for (const dir of dirs) {
    const own = await readPiece(reader, path.join(dir, SKILL_FILE), 'skill', path.basename(dir));
    if (own !== null) {
      skills.push(own);
      continue;
    }
    for (const entry of await listEntries(reader, dir)) {
      if (!entry.isDir) continue;
      const skill = await readPiece(reader, path.join(entry.rel, SKILL_FILE), 'skill', entry.name);
      if (skill !== null) skills.push(skill);
    }
  }
  return skills;
}

/** Markdown files in each folder (or the file itself), for commands and subagents. */
export async function readMarkdownPieces(
  reader: Reader,
  dirsOrFiles: readonly string[],
  kind: 'command' | 'agent',
): Promise<ListedPiece[]> {
  const pieces: ListedPiece[] = [];
  for (const target of dirsOrFiles) {
    const isFile = target.toLowerCase().endsWith('.md');
    const files = isFile ? [target] : await walkMarkdown(reader, target, COMMAND_DEPTH);
    for (const file of files) {
      if (path.basename(file).toLowerCase() === 'readme.md') continue;
      const fallback = isFile || kind === 'agent' ? path.basename(file, path.extname(file)) : nameIn(target, file);
      const piece = await readPiece(reader, file, kind, fallback);
      if (piece !== null) pieces.push(piece);
    }
  }
  return pieces;
}

export async function readRules(reader: Reader, dir: string): Promise<ListedPiece[]> {
  const rules: ListedPiece[] = [];
  for (const file of await walkMarkdown(reader, dir)) {
    if (path.basename(file).toLowerCase() === 'readme.md') continue;
    const rule = await readPiece(reader, file, 'rule', path.relative(dir, file).replace(/\.md$/i, ''));
    if (rule !== null) rules.push(rule);
  }
  return rules;
}
