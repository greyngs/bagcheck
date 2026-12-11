import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, test } from 'vitest';
import { parseStartArgs, run } from '../src/cli.ts';
import { renderStartHtml } from '../src/report/start-html.ts';
import { startProposal } from '../src/start/start.ts';
import { json, makeTree } from './helpers.ts';

const ts = { 'package.json': json({ devDependencies: { typescript: '6' } }) };
const marketplace = (description: string) => ({
  '.claude/plugins/marketplaces/claude-plugins-official/.claude-plugin/marketplace.json': json({
    name: 'claude-plugins-official',
    plugins: [{ name: 'typescript-lsp', description, source: './plugins/typescript-lsp' }],
  }),
  '.claude/plugins/known_marketplaces.json': json({ 'claude-plugins-official': {} }),
});

describe('where a plugin would be installed', () => {
  test('suggests the user scope only when every one of the user\'s projects is about its stacks', async () => {
    const [a, b, c, rust, target] = await Promise.all([makeTree(ts), makeTree(ts), makeTree(ts), makeTree({ 'Cargo.toml': '' }), makeTree({})]);
    const home = await makeTree(marketplace('TypeScript language server'));

    const all = await startProposal({ home, cwd: home, target, stacks: ['typescript'], projects: [a, b, c], from: null });
    const some = await startProposal({ home, cwd: home, target, stacks: ['typescript'], projects: [a, b, c, rust], from: null });

    expect(all.plugins?.[0]).toMatchObject({ scope: 'user', installAt: 'claude plugin install typescript-lsp@claude-plugins-official --scope user' });
    expect(some.plugins?.[0]).toMatchObject({ scope: 'project', installAt: 'claude plugin install typescript-lsp@claude-plugins-official --scope project' });
    expect(some.plugins?.[0]?.scopeWhy).toContain('4 of your 5 projects');
  });

  test('does not suggest the user scope from one or two projects', async () => {
    const [a, target] = await Promise.all([makeTree(ts), makeTree({})]);
    const home = await makeTree(marketplace('TypeScript language server'));

    const report = await startProposal({ home, cwd: home, target, stacks: ['typescript'], projects: [a], from: null });

    expect(report.plugins?.[0]?.scope).toBe('project');
  });
});

describe('plugins installed for the new folder alone', () => {
  test('lists project and local installs of this folder, not user installs or those of other folders', async () => {
    const target = await makeTree({});
    const other = await makeTree({});
    const real = await realpath(target);
    const install = (scope: string, projectPath: string | null) => ({ scope, projectPath, installPath: '/x', version: '1' });
    const home = await makeTree({
      '.claude/plugins/installed_plugins.json': json({
        version: 2,
        plugins: {
          'shared@m': [install('project', real)],
          'mine@m': [install('local', real)],
          'everywhere@m': [install('user', null)],
          'elsewhere@m': [install('project', other)],
        },
      }),
    });

    const report = await startProposal({ home, cwd: home, target, stacks: [], projects: [], from: null });

    expect(report.target.plugins).toEqual([{ key: 'mine@m', scope: 'local' }, { key: 'shared@m', scope: 'project' }]);
  });
});

describe('the start page', () => {
  test('carries no script, pins its style, escapes what it read, and separates global from project', async () => {
    const [a, target] = await Promise.all([makeTree(ts), makeTree({})]);
    const home = await makeTree({
      '.claude/agents/typescript-reviewer.md': '---\nname: typescript-reviewer\ndescription: Reviews TypeScript code\n---\nBody.\n',
      ...marketplace('<script>alert(1)</script> TypeScript language server'),
    });
    const report = await startProposal({ home, cwd: home, target, stacks: ['typescript'], projects: [a], from: null });

    const page = renderStartHtml(report, new Date('2026-12-11T10:00:00Z'), home);

    expect(page).not.toContain('<script');
    expect(page).toContain('&#60;script&#62;alert(1)');
    expect(page).toContain("default-src 'none'");
    expect(page).toContain('Global');
    expect(page).toContain('This project');
    expect(page).toContain('typescript-reviewer');
    expect(page).toContain('+ .claude/CLAUDE.md');
    expect(page).toContain('--scope project');
  });
});

describe('start --html', () => {
  test('is for the page alone', () => {
    expect(parseStartArgs(['dir', '--html'])).toMatchObject({ html: true, out: null });
    expect(parseStartArgs(['dir', '--html', '--json'])).toHaveProperty('error');
    expect(parseStartArgs(['dir', '--html', '--piece', 'skill:x'])).toHaveProperty('error');
    expect(parseStartArgs(['dir', '--out', 'x.html'])).toHaveProperty('error');
  });

  test('writes a new file and never overwrites one', async () => {
    const [target, home] = await Promise.all([makeTree({}), makeTree({})]);
    const out = path.join(await makeTree({}), 'start.html');

    const first = await run(['start', target, '--html', '--out', out], target, home);
    const second = await run(['start', target, '--html', '--out', out], target, home);

    expect(first.code).toBe(0);
    expect(first.stdout).toContain(out);
    expect(second.code).toBe(1);
    expect(second.stderr).toContain('never overwrites');
  });
});
