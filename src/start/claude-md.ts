import path from 'node:path';
import { z } from 'zod';
import type { Stack } from '../fit/keywords.ts';
import { createReader, listEntries, readText, warn, type Reader } from '../inspect/fs-safe.ts';

export type Purpose = 'install' | 'dev' | 'build' | 'test' | 'lint' | 'typecheck' | 'format';

/** A command the project's files show, and the file that shows it. Built only from fixed text, never read text. */
export interface DetectedCommand {
  purpose: Purpose;
  command: string;
  from: string;
}

const PURPOSES: readonly Purpose[] = ['install', 'dev', 'build', 'test', 'lint', 'typecheck', 'format'];
const LABELS: Record<Purpose, string> = { install: 'Install', dev: 'Run locally', build: 'Build', test: 'Test', lint: 'Lint', typecheck: 'Typecheck', format: 'Format' };

/** package.json script names bagcheck knows, in order of preference for each purpose. */
const SCRIPTS: ReadonlyArray<readonly [Purpose, readonly string[]]> = [
  ['dev', ['dev', 'start']],
  ['build', ['build']],
  ['test', ['test']],
  ['lint', ['lint']],
  ['typecheck', ['typecheck', 'type-check', 'check-types', 'tsc']],
  ['format', ['format', 'fmt']],
];

/** Lock file → package manager, and how it runs a script. */
const MANAGERS: ReadonlyArray<readonly [lock: string, install: string, run: (script: string) => string]> = [
  ['pnpm-lock.yaml', 'pnpm install', (s) => `pnpm ${s}`],
  ['yarn.lock', 'yarn install', (s) => `yarn ${s}`],
  ['bun.lock', 'bun install', (s) => `bun run ${s}`],
  ['bun.lockb', 'bun install', (s) => `bun run ${s}`],
];
const NPM = ['package-lock.json', 'npm install', (s: string) => (s === 'test' ? 'npm test' : `npm run ${s}`)] as const;

const PackageScripts = z.object({ scripts: z.record(z.string(), z.unknown()).optional().catch(undefined) }).loose();

async function npmCommands(reader: Reader, files: ReadonlySet<string>): Promise<DetectedCommand[]> {
  const text = await readText(reader, 'package.json');
  if (text === null) return [];
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    warn(reader, 'package.json: not valid JSON; its scripts were not read.');
    return [];
  }
  const parsed = PackageScripts.safeParse(raw);
  const scripts = new Set(parsed.success ? Object.keys(parsed.data.scripts ?? {}) : []);
  const [, install, run] = MANAGERS.find(([lock]) => files.has(lock)) ?? NPM;
  const found: DetectedCommand[] = [{ purpose: 'install', command: install, from: 'package.json' }];
  for (const [purpose, names] of SCRIPTS) {
    // The script name used is one of the fixed names above, never the text read from the file.
    const name = names.find((n) => scripts.has(n));
    if (name !== undefined) found.push({ purpose, command: run(name), from: 'package.json' });
  }
  return found;
}

const fixed = (from: string, pairs: ReadonlyArray<readonly [Purpose, string]>): DetectedCommand[] => pairs.map(([purpose, command]) => ({ purpose, command, from }));

async function pythonCommands(reader: Reader, files: ReadonlySet<string>): Promise<DetectedCommand[]> {
  // Comments are dropped; a tool counts when it has a [tool.<name>] table or is a quoted dependency (not pytest-cov).
  const text = ((await readText(reader, 'pyproject.toml')) ?? '').replace(/#.*$/gm, '');
  const prefix = files.has('uv.lock') ? 'uv run ' : files.has('poetry.lock') ? 'poetry run ' : '';
  const has = (tool: string): boolean => new RegExp(`^\\s*\\[tool\\.${tool}[\\].]`, 'm').test(text) || new RegExp(`["']${tool}(?![\\w-])`).test(text);
  const pairs: Array<readonly [Purpose, string]> = [];
  if (files.has('uv.lock')) pairs.push(['install', 'uv sync']);
  else if (files.has('poetry.lock')) pairs.push(['install', 'poetry install']);
  if (has('pytest')) pairs.push(['test', `${prefix}pytest`]);
  if (has('ruff')) pairs.push(['lint', `${prefix}ruff check .`], ['format', `${prefix}ruff format .`]);
  if (has('mypy')) pairs.push(['typecheck', `${prefix}mypy .`]);
  else if (has('pyright')) pairs.push(['typecheck', `${prefix}pyright`]);
  return fixed('pyproject.toml', pairs);
}

/** Commands a project's root files show: package.json scripts, Cargo, Go, pyproject tools. Reads files only. */
export async function detectCommands(dir: string): Promise<{ commands: DetectedCommand[]; warnings: string[] }> {
  const reader = await createReader(dir);
  const files = new Set((await listEntries(reader, '.')).filter((e) => e.isFile).map((e) => e.name));
  const found: DetectedCommand[] = [];
  if (files.has('package.json')) found.push(...(await npmCommands(reader, files)));
  if (files.has('Cargo.toml')) {
    found.push(...fixed('Cargo.toml', [['build', 'cargo build'], ['test', 'cargo test'], ['lint', 'cargo clippy'], ['format', 'cargo fmt']]));
  }
  if (files.has('go.mod')) {
    found.push(...fixed('go.mod', [['build', 'go build ./...'], ['test', 'go test ./...'], ['lint', 'go vet ./...'], ['format', 'gofmt -w .']]));
  }
  if (files.has('pyproject.toml')) found.push(...(await pythonCommands(reader, files)));
  const ordered = PURPOSES.flatMap((p) => found.filter((c) => c.purpose === p));
  return { commands: ordered, warnings: reader.warnings.map((w) => `${dir}: ${w}`) };
}

/** A title from the folder's name, keeping only plain characters. */
function title(dir: string): string {
  const name = path.basename(dir).replace(/[^\w .-]/g, '').trim().slice(0, 60);
  return /[A-Za-z0-9]/.test(name) ? name : 'Project';
}

/**
 * A first CLAUDE.md for a new project: its stacks and the commands its files show. Built only from fixed text and
 * the folder's cleaned name; lines from other projects are for Claude to add after the user agrees.
 */
export function draftClaudeMd(dir: string, stacks: readonly Stack[], commands: readonly DetectedCommand[]): string {
  const lines = [`# ${title(dir)}`, ''];
  if (stacks.length > 0) lines.push(`Stack: ${stacks.join(', ')}.`, '');
  lines.push('## Commands', '');
  if (commands.length === 0) lines.push('- None yet: add how to build, test and lint once the project has them.');
  for (const c of commands) lines.push(`- ${LABELS[c.purpose]}: \`${c.command}\``);
  lines.push(
    '',
    '## Conventions',
    '',
    '<!-- What Claude should always or never do here. Keep this file short: it is read every turn. -->',
    '',
  );
  return lines.join('\n');
}
