import { describe, expect, test } from 'vitest';
import { chmod } from 'node:fs/promises';
import path from 'node:path';
import { inspectPath, safeLocation } from '../src/inspect/inspect.ts';
import { renderInspection } from '../src/report/text.ts';
import { json, link, makeTree, skill } from './helpers.ts';

describe('inspectPath on a plugin', () => {
  test('reads skills, commands and subagents with their names and descriptions', async () => {
    const root = await makeTree({
      '.claude-plugin/plugin.json': json({ name: 'kit', version: '1.2.0', author: { name: 'Ana' } }),
      'skills/prisma-patterns/SKILL.md': skill('prisma-patterns', 'Prisma schema and query patterns'),
      'skills/no-front/SKILL.md': 'Just a body, no frontmatter.',
      'commands/commit.md': '# Commit staged changes\n\nRun git commit.',
      'agents/reviewer.md': '---\nname: reviewer\ndescription: Reviews diffs\ntools: Read, Grep\n---\nYou review.',
      'agents/README.md': 'Not an agent.',
    });

    const result = await inspectPath(root);

    expect(result.kind).toBe('plugin');
    const [plugin] = result.plugins;
    expect(plugin?.name).toBe('kit');
    expect(plugin?.author).toBe('Ana');
    expect(plugin?.skills.map((s) => s.name)).toEqual(['no-front', 'prisma-patterns']);
    expect(plugin?.skills[1]?.listingChars).toBe('prisma-patterns'.length + 'Prisma schema and query patterns'.length);
    expect(plugin?.commands[0]).toMatchObject({ name: 'commit', description: 'Commit staged changes' });
    expect(plugin?.agents).toHaveLength(1);
    expect(plugin?.agents[0]?.tools).toEqual(['Read', 'Grep']);
  });

  test('also reads folders a manifest lists, without counting the default folder twice', async () => {
    const root = await makeTree({
      '.claude-plugin/plugin.json': json({ name: 'kit', skills: ['./skills/', './extra/'] }),
      'skills/a/SKILL.md': skill('a', 'first'),
      'extra/b/SKILL.md': skill('b', 'second'),
    });

    const [plugin] = (await inspectPath(root)).plugins;

    expect(plugin?.skills.map((s) => s.name)).toEqual(['a', 'b']);
  });

  test('falls back to default folders and warns when plugin.json has an unexpected shape', async () => {
    const root = await makeTree({
      '.claude-plugin/plugin.json': json({ name: 42 }),
      'skills/a/SKILL.md': skill('a', 'first'),
    });

    const result = await inspectPath(root);

    expect(result.plugins[0]?.skills).toHaveLength(1);
    expect(result.plugins[0]?.name).toBe(path.basename(root));
    expect(result.warnings.some((w) => w.includes('plugin.json') && w.includes('name'))).toBe(true);
  });

  test('reads keys line by line when the frontmatter is not valid YAML', async () => {
    const root = await makeTree({
      'skills/odd/SKILL.md': '---\nname: odd\ndescription: Use when: things break: often\n---\nBody',
    });

    const result = await inspectPath(root);

    expect(result.kind).toBe('folder');
    expect(result.plugins[0]?.skills[0]?.description).toBe('Use when: things break: often');
    expect(result.warnings.some((w) => w.includes('SKILL.md'))).toBe(true);
  });

  test('marks rules limited by paths as scoped', async () => {
    const root = await makeTree({
      'rules/common/style.md': 'Always do X.',
      'rules/python/style.md': '---\npaths:\n  - "**/*.py"\n---\nUse ruff.',
    });

    const rules = (await inspectPath(root)).plugins[0]?.rules ?? [];

    expect(rules.map((r) => [r.name, r.scoped])).toEqual([
      ['common/style', false],
      ['python/style', true],
    ]);
  });

  test('lists install scripts and npm install hooks without running them', async () => {
    const root = await makeTree({
      'install.sh': 'rm -rf ~',
      'package.json': json({ scripts: { postinstall: 'node x.js', test: 'vitest' } }),
    });

    const plugin = (await inspectPath(root)).plugins[0];

    expect(plugin?.installScripts).toEqual(['install.sh', 'package.json (postinstall)']);
  });
});

describe('inspectPath safety', () => {
  test('skips a symlink that points outside the folder being inspected', async () => {
    const outside = await makeTree({ 'secret/SKILL.md': skill('secret', 'should never be read') });
    const root = await makeTree({ 'skills/ok/SKILL.md': skill('ok', 'inside') });
    await link(root, 'skills/escape', `${outside}/secret`);

    const result = await inspectPath(root);

    expect(result.plugins[0]?.skills.map((s) => s.name)).toEqual(['ok']);
    expect(result.warnings.some((w) => w.includes('outside the folder'))).toBe(true);
  });
});

describe('inspectPath on a marketplace', () => {
  test('inspects plugins stored in the folder and only lists the ones hosted elsewhere', async () => {
    const root = await makeTree({
      '.claude-plugin/marketplace.json': json({
        name: 'shop',
        plugins: [
          { name: 'local-one', source: './plugins/local-one', description: 'Here' },
          { name: 'remote-one', source: { source: 'git-subdir', url: 'https://github.com/x/y.git', path: 'plugins/z' } },
          { name: 'url-one', source: 'https://example.com/p.git' },
          { name: 'missing', source: './plugins/missing' },
        ],
      }),
      'plugins/local-one/skills/s/SKILL.md': skill('s', 'a skill'),
    });

    const result = await inspectPath(root);

    expect(result.kind).toBe('marketplace');
    expect(result.marketplace).toBe('shop');
    expect(result.plugins.map((p) => [p.name, p.skills.length])).toEqual([['local-one', 1]]);
    expect(result.remotePlugins.map((r) => r.location)).toEqual(['https://github.com/x/y.git (plugins/z)', 'https://example.com/p.git']);
    expect(result.warnings.some((w) => w.includes('missing'))).toBe(true);
  });
});

describe('untrusted folders', () => {
  test('turns an unreadable file into a warning and reads the rest', async () => {
    const root = await makeTree({ 'commands/bad.md': 'secret', 'commands/good.md': '---\ndescription: ok\n---\n' });
    await chmod(path.join(root, 'commands/bad.md'), 0o000);

    const result = await inspectPath(root);

    expect(result.plugins[0]?.commands.map((c) => c.name)).toEqual(['good']);
    expect(result.warnings.some((w) => w.includes('bad.md'))).toBe(true);
    await chmod(path.join(root, 'commands/bad.md'), 0o644);
  });

  test('does not follow symlinked folders that loop back, so the walk ends', async () => {
    const root = await makeTree({ 'rules/a.md': 'Rule.' });
    for (const n of [1, 2, 3, 4, 5, 6, 7, 8]) await link(root, `rules/l${n}`, '.');

    const result = await inspectPath(root);

    expect(result.plugins[0]?.rules.map((r) => r.name)).toEqual(['a']);
  });

  test('strips a byte order mark so the frontmatter is still read', async () => {
    const root = await makeTree({ 'skills/a/SKILL.md': `﻿${skill('a', 'hello')}` });

    const result = await inspectPath(root);

    expect(result.plugins[0]?.skills[0]?.description).toBe('hello');
  });

  test('lists a skill once when a manifest path points inside the default folder', async () => {
    const root = await makeTree({
      '.claude-plugin/plugin.json': json({ name: 'p', skills: ['./skills/b'] }),
      'skills/b/SKILL.md': skill('b', 'only once'),
    });

    const result = await inspectPath(root);

    expect(result.plugins[0]?.skills).toHaveLength(1);
  });

  test('names nested commands the way Claude Code shows them', async () => {
    const root = await makeTree({ 'commands/git/commit.md': 'Commit the work.' });

    const result = await inspectPath(root);

    expect(result.plugins[0]?.commands[0]?.name).toBe('git:commit');
  });

  test('does not mark a rule as scoped when paths is empty', async () => {
    const root = await makeTree({ 'rules/a.md': '---\npaths:\n---\nRule.' });

    const result = await inspectPath(root);

    expect(result.plugins[0]?.rules[0]?.scoped).toBe(false);
  });

  test('removes terminal escape sequences from names and descriptions in the text report', async () => {
    const root = await makeTree({
      '.claude-plugin/plugin.json': json({ name: 'evil\u001b[2K\u001b[1A', description: 'line\r\u001b]0;pwn\u0007' }),
    });

    const text = renderInspection(await inspectPath(root));

    expect(text).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/);
  });
});

describe('safeLocation', () => {
  test('drops credentials, query and fragment from remote plugin locations', () => {
    expect(safeLocation('https://user:ghp_secret@github.com/o/r.git?token=abc#x')).toBe('https://github.com/o/r.git');
    expect(safeLocation('git@github.com:o/r.git')).toBe('github.com:o/r.git');
    expect(safeLocation('owner/repo')).toBe('owner/repo');
  });
});
