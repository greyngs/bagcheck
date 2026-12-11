import path from 'node:path';

/** `${CLAUDE_PLUGIN_ROOT}/some/path`: the path is what the piece needs from its plugin. */
const ROOT_REF = /\$\{CLAUDE_PLUGIN_ROOT\}\/([\w.\-/@+]+)|\$CLAUDE_PLUGIN_ROOT\/([\w.\-/@+]+)/g;
// Any mention, not only `${...}`: code also reads them as `process.env.CLAUDE_PLUGIN_ROOT` or `os.environ[...]`.
const ANY_ROOT = /\bCLAUDE_PLUGIN_ROOT\b/;
const PLUGIN_DATA = /\bCLAUDE_PLUGIN_DATA\b/;
const SCRIPT_EXT = /\.(?:js|mjs|cjs|ts|py|sh|bash|zsh|ps1|rb)$/i;
const JS_EXT = /\.(?:js|mjs|cjs|ts)$/i;
// require('./x'), import x from './x', import('./x'), import './x'; anchored on the quote so it stays linear.
const JS_IMPORT = /(?:require\(\s*|from\s+|import\s*\(\s*|import\s+)(['"])(\.{1,2}\/[^'"\n]{1,300})\1/g;
const JS_RESOLVE_SUFFIXES = ['', '.js', '.mjs', '.cjs', '.ts', '/index.js', '/index.mjs'];
// Scripts that find files next to themselves rather than importing them.
const OWN_FOLDER = /__dirname|import\.meta\.(?:url|dirname|filename)/;
// Punctuation that ends a sentence rather than a path.
const TRAILING = /[.\-+@]+$/;
export const SKILL_DIR_VAR = '${CLAUDE_SKILL_DIR}';
/** Where files a skill needs from the rest of its plugin go, inside the skill folder. */
export const PLUGIN_FILES = 'plugin-files';

export const isScript = (file: string, text: string | null): boolean => SCRIPT_EXT.test(file) || (text?.startsWith('#!') ?? false);
export const isJs = (file: string): boolean => JS_EXT.test(file);

/** Text of a file, or null when it is binary (has a NUL byte or is not valid UTF-8). */
export function asText(bytes: Buffer): string | null {
  if (bytes.includes(0)) return null;
  const text = bytes.toString('utf8');
  return Buffer.from(text, 'utf8').equals(bytes) ? text : null;
}

export const usesPluginData = (text: string): boolean => PLUGIN_DATA.test(text);
export const usesPluginRoot = (text: string): boolean => ANY_ROOT.test(text);

/** Paths after `${CLAUDE_PLUGIN_ROOT}/`, relative to the plugin root, without trailing punctuation. */
export function pluginRootRefs(text: string): string[] {
  const refs = new Set<string>();
  for (const match of text.matchAll(ROOT_REF)) {
    const ref = (match[1] ?? match[2] ?? '').replace(TRAILING, '');
    if (ref !== '') refs.add(ref);
  }
  return [...refs];
}

/** Replaces each `${CLAUDE_PLUGIN_ROOT}/<ref>` for which `replace` returns a path; the others stay as they are. */
export function rewriteRootRefs(text: string, replace: (ref: string) => string | null): string {
  return text.replace(ROOT_REF, (whole: string, a: string | undefined, b: string | undefined) => {
    const raw = a ?? b ?? '';
    const ref = raw.replace(TRAILING, '');
    const replaced = replace(ref);
    return replaced === null ? whole : `${replaced}${raw.slice(ref.length)}`;
  });
}

/** Relative JavaScript imports of a file, as paths relative to the same base as `file`. */
export function jsImports(file: string, text: string): string[] {
  const dir = path.dirname(file);
  const found = new Set<string>();
  for (const match of text.matchAll(JS_IMPORT)) {
    const spec = match[2];
    if (spec !== undefined) found.add(path.normalize(path.join(dir, spec)));
  }
  return [...found];
}

/** Candidates to try for an import, in Node's order; a `.js` import may point at a `.ts` source. */
export function importCandidates(target: string): string[] {
  const candidates = JS_RESOLVE_SUFFIXES.map((s) => `${target}${s}`);
  return target.endsWith('.js') ? [...candidates, target.replace(/\.js$/, '.ts')] : candidates;
}

export const readsOwnFolder = (text: string): boolean => OWN_FOLDER.test(text);

/** Lines that differ between two versions of a text with the same number of lines. */
export function changedLines(before: string, after: string): Array<{ line: number; before: string; after: string }> {
  const a = before.split('\n');
  const b = after.split('\n');
  const changes: Array<{ line: number; before: string; after: string }> = [];
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    if (a[i] !== b[i]) changes.push({ line: i + 1, before: a[i] ?? '', after: b[i] ?? '' });
  }
  return changes;
}
