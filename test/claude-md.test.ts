import { describe, expect, test } from 'vitest';
import { detectCommands, draftClaudeMd } from '../src/start/claude-md.ts';
import { json, makeTree } from './helpers.ts';

const commandsOf = async (files: Record<string, string>) => (await detectCommands(await makeTree(files))).commands.map((c) => [c.purpose, c.command]);

describe('detectCommands', () => {
  test('reads known package.json scripts with the package manager its lock file shows', async () => {
    const files = { 'package.json': json({ scripts: { dev: 'next dev', test: 'vitest', 'type-check': 'tsc', deploy: 'x' } }), 'pnpm-lock.yaml': '' };

    expect(await commandsOf(files)).toEqual([['install', 'pnpm install'], ['dev', 'pnpm dev'], ['test', 'pnpm test'], ['typecheck', 'pnpm type-check']]);
  });

  test('uses npm without a lock file, with npm test for the test script', async () => {
    expect(await commandsOf({ 'package.json': json({ scripts: { test: 'x', build: 'y' } }) })).toEqual([
      ['install', 'npm install'],
      ['build', 'npm run build'],
      ['test', 'npm test'],
    ]);
  });

  test('never puts read text in a command: unknown script names are left out', async () => {
    const evil = { 'package.json': json({ scripts: { 'test; rm -rf ~': 'x', '`whoami`': 'y' } }) };

    expect(await commandsOf(evil)).toEqual([['install', 'npm install']]);
  });

  test('gives fixed commands for Cargo and Go, and pyproject tools through uv', async () => {
    expect(await commandsOf({ 'Cargo.toml': '' })).toContainEqual(['test', 'cargo test']);
    expect(await commandsOf({ 'go.mod': 'module x' })).toContainEqual(['test', 'go test ./...']);
    expect(await commandsOf({ 'pyproject.toml': '[tool.pytest.ini_options]\n[tool.ruff]\n', 'uv.lock': '' })).toEqual([
      ['install', 'uv sync'],
      ['test', 'uv run pytest'],
      ['lint', 'uv run ruff check .'],
      ['format', 'uv run ruff format .'],
    ]);
  });

  test('counts a Python tool only by its table or a quoted dependency, not a comment or a plugin', async () => {
    const pyproject = '# we used to run pytest and mypy\n[project]\ndependencies = ["pytest-cov>=5"]\ndescription = "ruff-like"\n';
    expect(await commandsOf({ 'pyproject.toml': pyproject })).toEqual([]);
    expect(await commandsOf({ 'pyproject.toml': '[dependency-groups]\ndev = ["pytest>=8", "pyright"]\n', 'poetry.lock': '' })).toEqual([
      ['install', 'poetry install'],
      ['test', 'poetry run pytest'],
      ['typecheck', 'poetry run pyright'],
    ]);
  });

  test('picks yarn and bun from their lock files', async () => {
    const pkg = json({ scripts: { test: 'x' } });
    expect(await commandsOf({ 'package.json': pkg, 'yarn.lock': '' })).toEqual([['install', 'yarn install'], ['test', 'yarn test']]);
    expect(await commandsOf({ 'package.json': pkg, 'bun.lock': '' })).toEqual([['install', 'bun install'], ['test', 'bun run test']]);
  });

  test('finds nothing in an empty folder and warns on broken package.json', async () => {
    expect(await commandsOf({})).toEqual([]);
    const broken = await detectCommands(await makeTree({ 'package.json': '{oops' }));
    expect(broken.warnings.join('\n')).toMatch(/not valid JSON/);
  });
});

describe('draftClaudeMd', () => {
  test('lists stacks and commands under a title from the folder name, cleaned', () => {
    const text = draftClaudeMd('/w/my-app`$(x)', ['typescript'], [{ purpose: 'test', command: 'npm test', from: 'package.json' }]);

    expect(text.split('\n')[0]).toBe('# my-appx');
    expect(text).toContain('Stack: typescript.');
    expect(text).toContain('- Test: `npm test`');
    expect(text).toContain('## Conventions');
  });

  test('falls back to a plain title when the folder name has no letters or digits', () => {
    for (const dir of ['/w/...', '/w/#', '/w/   ', '/w/---']) expect(draftClaudeMd(dir, [], []).split('\n')[0]).toBe('# Project');
  });

  test('says there are no commands yet for an empty project', () => {
    expect(draftClaudeMd('/w/new', [], [])).toContain('- None yet');
  });
});
