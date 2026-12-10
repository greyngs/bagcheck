import { parseFrontmatter } from '../inspect/frontmatter.ts';

/**
 * Frontmatter keys that only describe a piece or narrow when it loads. Every other key is reported: a key
 * bagcheck does not know may be a capability Claude Code added, so it fails visible rather than silent.
 */
const HARMLESS_KEYS = new Set([
  'name',
  'description',
  'argument-hint',
  'color',
  'version',
  'license',
  'author',
  'keywords',
  'tags',
  'when_to_use',
  'when-to-use',
  'user-invocable',
  'disable-model-invocation',
  'paths',
  'globs',
]);
const BOM = '\ufeff';
// An opening fence followed by spaces still opens a frontmatter block for lenient readers.
const LOOSE_FENCE = /^---[ \t]+(\r?\n)/;
const BLOCK = /^---\r?\n([\s\S]*?)\r?\n---/;
// YAML anchors, aliases and merge keys can carry keys the strict parser does not expand.
const YAML_INDIRECTION = /(?:^|:|-|\[|,)[ \t]*[&*][\w-]+|<<\s*:/m;
// `!`cmd`` and a fenced block opened with ```! run as the piece loads, before the model reads anything.
const SHELL_INLINE = /!`[^`\n]+`/g;
const SHELL_BLOCK = /^```!/m;
// `@~/x`, `@/x`, `@../x`: file contents Claude Code pulls into context when the piece loads.
const FILE_IMPORT = /(?:^|\s)(@(?:~|\/|\.\.\/)[^\s`'"<>]+)/g;
const MAX_VALUE_CHARS = 2000;
const MAX_LISTED = 10;

function show(value: unknown): string {
  const text = typeof value === 'string' ? value : (JSON.stringify(value) ?? String(value));
  return text.length > MAX_VALUE_CHARS ? `${text.slice(0, MAX_VALUE_CHARS)}… (${text.length - MAX_VALUE_CHARS} more characters)` : text;
}

function listOf(label: string, found: string[]): string {
  const more = found.length > MAX_LISTED ? `, and ${found.length - MAX_LISTED} more` : '';
  return `${label}: ${found.slice(0, MAX_LISTED).map(show).join(', ')}${more}`;
}

/**
 * What a piece's own file asks for, in its words: plugin subagents cannot use hooks, MCP servers or permission
 * modes, but a copy in `~/.claude` or `.claude` can, so the plan names them before anything is written.
 */
export function powersOf(raw: string): string[] {
  const text = (raw.startsWith(BOM) ? raw.slice(BOM.length) : raw).replace(LOOSE_FENCE, '---$1');
  const { data, body, error } = parseFrontmatter(text);
  const found = Object.keys(data)
    .filter((key) => !HARMLESS_KEYS.has(key))
    .map((key) => `${key}: ${show(data[key])}`);
  if (error !== null) found.push(`its frontmatter is not valid YAML (${error}); read the file, Claude Code may read it differently`);
  if (YAML_INDIRECTION.test(BLOCK.exec(text)?.[1] ?? '')) found.push('its frontmatter uses YAML anchors or merge keys; read the file');
  const shell = [...body.matchAll(SHELL_INLINE)].map((m) => m[0]);
  if (shell.length > 0) found.push(listOf('runs shell commands as it loads', shell));
  if (SHELL_BLOCK.test(body)) found.push('runs a shell block (```!) as it loads; read the file');
  const imports = [...body.matchAll(FILE_IMPORT)].map((m) => m[1] ?? '');
  if (imports.length > 0) found.push(listOf('pulls files into context', imports));
  return found;
}
