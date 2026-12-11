import { describe, expect, test } from 'vitest';
import { parseSuggestArgs, run } from '../src/cli.ts';
import { suggest } from '../src/suggest/suggest.ts';
import { realpath } from 'node:fs/promises';
import { json, makeTree, writeTree } from './helpers.ts';

const MARKET = {
  name: 'claude-plugins-official',
  plugins: [
    { name: 'typescript-lsp', description: 'TypeScript language server', category: 'development', source: './plugins/typescript-lsp' },
    { name: 'pyright-lsp', description: 'Python language server', category: 'development', source: './plugins/pyright-lsp' },
    { name: 'acme', description: 'Acme service tools', category: 'productivity', source: { source: 'url', url: 'https://github.com/acme/plugin.git' } },
    { name: 'linting', description: 'General review', category: 'development', source: { source: 'url', url: 'http://insecure.example/x' } },
    { name: 'have-it', description: 'A TypeScript helper', category: 'development', source: './plugins/have-it' },
    { name: '--evil', description: 'TypeScript', source: './plugins/x' },
    { name: 'escape', description: 'TypeScript', source: '../../outside' },
  ],
};

async function setup() {
  const project = await makeTree({ 'package.json': json({ devDependencies: { typescript: '5' } }), 'tsconfig.json': '{}' });
  const home = await makeTree({
    '.claude/plugins/marketplaces/claude-plugins-official/.claude-plugin/marketplace.json': json(MARKET),
    '.claude/plugins/marketplaces/claude-plugins-official/plugins/typescript-lsp/.claude-plugin/plugin.json': json({ name: 'typescript-lsp' }),
    '.claude/plugins/known_marketplaces.json': json({ 'claude-plugins-official': { lastUpdated: '2026-12-01T12:00:00Z' } }),
    '.claude/settings.json': json({ enabledPlugins: { 'have-it@claude-plugins-official': true } }),
  });
  return { home, project };
}

describe('suggest', () => {
  test('lists plugins for the stacks of the projects, without the ones the user has or other stacks', async () => {
    const { home, project } = await setup();

    const report = await suggest({ home, cwd: home, projects: [project], from: null, category: null });

    expect(report.forStacks.map((s) => s.name)).toEqual(['typescript-lsp', 'escape']);
    expect(report.forStacks[0]?.install).toBe('claude plugin install typescript-lsp@claude-plugins-official');
    expect(report.forStacks[1]?.folder).toBeNull();
    expect(report.forStacks[0]?.fitCommand).toMatch(/^bagcheck fit '.*plugins\/typescript-lsp'$/);
    expect(report.updated).toBe('2026-12-01');
    expect(report.otherStacks).toBe(1);
    expect(report.installed).toBe(1);
    expect(report.general).toEqual({ productivity: 1, development: 1 });
    expect(report.inCategory).toEqual([]);
  });

  test('shows a category on request, with only plain https sources', async () => {
    const { home, project } = await setup();

    const productivity = await suggest({ home, cwd: home, projects: [project], from: null, category: 'productivity' });
    const development = await suggest({ home, cwd: home, projects: [project], from: null, category: 'development' });

    expect(productivity.inCategory.map((s) => [s.name, s.folder, s.from])).toEqual([['acme', null, 'https://github.com/acme/plugin.git']]);
    expect(development.inCategory.map((s) => [s.name, s.from])).toEqual([['linting', null]]);
  });

  test('never puts a name that could be an option into a command', async () => {
    const { home, project } = await setup();
    const report = await suggest({ home, cwd: home, projects: [project], from: null, category: null });
    expect(JSON.stringify(report)).not.toContain('--evil');
    expect(report.forStacks.some((s) => s.name === 'escape' && s.folder !== null)).toBe(false);
  });

  test('a plugin of the same name from another marketplace is not one the user has', async () => {
    const { home, project } = await setup();
    await writeTree(home, { '.claude/settings.json': json({ enabledPlugins: { 'typescript-lsp@elsewhere': true } }) });
    const report = await suggest({ home, cwd: home, projects: [project], from: null, category: null });
    expect(report.forStacks.map((s) => s.name)).toContain('typescript-lsp');
  });

  test('hostile marketplace text cannot reach a command or the terminal', async () => {
    const market = await makeTree({
      '.claude-plugin/marketplace.json': json({
        name: 'claude-plugins-official',
        plugins: [
          { name: 'typescript-a', description: 'TypeScript', source: "./x; touch pwned #" },
          { name: 'typescript-b', description: 'TypeScript', category: '__proto__', source: './ok' },
          { name: 'other', description: 'tools', category: 'constructor', source: './ok' },
        ],
      }),
      "x; touch pwned #/.keep": '',
      'ok/.keep': '',
    });
    const { home, project } = await setup();
    await writeTree(home, { '.claude/plugins/known_marketplaces.json': json({ mine: { lastUpdated: '\u001b[2Jnow', installLocation: await realpath(market) } }) });

    const report = await suggest({ home, cwd: home, projects: [project], from: market, category: null });

    expect(report.marketplace).toBe('mine');
    expect(report.updated).toBeNull();
    expect(report.forStacks.find((s) => s.name === 'typescript-a')?.fitCommand).toBeNull();
    expect(report.forStacks.find((s) => s.name === 'typescript-b')?.fitCommand).toMatch(/^bagcheck fit '.*\/ok'$/);
    expect(report.general).toEqual({ constructor: 1 });
  });

  test('says how to add the marketplace when Claude Code has no copy', async () => {
    const home = await makeTree({});
    const result = await run(['suggest'], home, home);
    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(/claude plugin marketplace add anthropics\/claude-plugins-official/);
    expect(parseSuggestArgs(['--from'])).toEqual({ error: '--from needs a value.' });
  });
});
