import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, test } from 'vitest';
import { parseFitArgs, run } from '../src/cli.ts';
import { fitCandidate } from '../src/fit/fit.ts';
import { json, makeTree, skill, writeTree } from './helpers.ts';

async function fixture() {
  const candidate = await makeTree({
    '.claude-plugin/plugin.json': json({ name: 'kit' }),
    'skills/notes/SKILL.md': skill('notes', 'Write meeting notes', 'Commit the notes with git commit when done.'),
    'agents/python-reviewer.md': '---\nname: python-reviewer\ndescription: Reviews Python code\n---\n',
    'hooks/hooks.json': json({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'node done.js' }] }] } }),
  });
  const project = await makeTree({ 'package.json': json({ devDependencies: { typescript: '6' } }) });
  const home = await makeTree({
    '.claude/CLAUDE.md': '- No hagas commit sin que te lo pida.\n',
    '.claude/skills/notes/SKILL.md': skill('notes', 'My own notes'),
    '.claude/settings.json': json({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'say done' }] }] } }),
    '.claude.json': json({ projects: { [project]: {} } }),
  });
  return { candidate, project, home };
}

describe('fitCandidate', () => {
  test('compares a plugin with the user setup and the projects Claude Code knows', async () => {
    const { candidate, home } = await fixture();

    const report = await fitCandidate(candidate, { home, cwd: home, projects: null });

    expect(report.projects.map((p) => p.source)).toEqual(['claude-json']);
    expect(report.userStacks).toContain('typescript');
    expect(report.overlaps.map((o) => o.reason).sort()).toEqual(['same-hook', 'same-name']);
    expect(report.notApplying.map((n) => n.piece.name)).toEqual(['python-reviewer']);
    expect(report.clashes.map((c) => c.topic)).toEqual(['git-commit']);
    expect(report.budget.map((b) => b.window)).toEqual(['200K', '1M']);
  });

  test('leaves an installed copy of the candidate out of the comparison', async () => {
    const { candidate, home } = await fixture();
    const installPath = path.join(home, '.claude/plugins/cache/m/kit/1.0.0');
    await writeTree(installPath, { 'skills/notes/SKILL.md': skill('notes', 'Write meeting notes') });
    await writeFile(path.join(home, '.claude/plugins/installed_plugins.json'), json({ plugins: { 'kit@m': [{ installPath }] } }));

    const report = await fitCandidate(candidate, { home, cwd: home, projects: null });

    expect(report.alreadyInstalled).toEqual(['kit@m']);
    expect(report.overlaps.filter((o) => o.existing.origin.startsWith('plugin:'))).toEqual([]);
  });

  test('leaves rule files of installed plugins out of what is loaded every session', async () => {
    const { candidate, home } = await fixture();
    const installPath = path.join(home, '.claude/plugins/cache/m/other/1.0.0');
    await writeTree(installPath, { '.claude-plugin/plugin.json': json({ name: 'other' }), 'rules/style.md': '- Be brief.\n' });
    await writeTree(home, { '.claude/rules/mine.md': '- Mine.\n' });
    await writeFile(path.join(home, '.claude/plugins/installed_plugins.json'), json({ plugins: { 'other@m': [{ scope: 'user', installPath }] } }));
    await writeFile(path.join(home, '.claude/settings.json'), json({ enabledPlugins: { 'other@m': true } }));

    const report = await fitCandidate(candidate, { home, cwd: home, projects: [] });

    expect(report.yours.plugins).toEqual(['other@m']);
    expect(report.yours.rules.map((r) => r.name)).toEqual(['mine']);
    expect(report.yours.memoryFiles).toEqual(['CLAUDE.md']);
  });

  test('uses only the folders given with --project', async () => {
    const { candidate, home } = await fixture();
    const rust = await makeTree({ 'Cargo.toml': '' });

    const report = await fitCandidate(candidate, { home, cwd: home, projects: [rust] });

    expect(report.projects.map((p) => [p.source, p.stacks])).toEqual([['flag', ['rust']]]);
  });
});

describe('fit command', () => {
  test('prints the fit report with the read-only note', async () => {
    const { candidate, home } = await fixture();

    const result = await run(['fit', candidate], home, home);

    expect(result.code).toBe(0);
    expect(result.stdout).toContain('Fit of kit with your setup');
    expect(result.stdout).toContain('Read only: nothing was installed, started or run.');
    expect(result.stdout).toContain('[certain] skill notes ↔ skill notes (yours): same name');
    expect(result.stdout).toContain('python (1): python-reviewer');
  });

  test('prints JSON with every finding', async () => {
    const { candidate, home } = await fixture();

    const parsed: unknown = JSON.parse((await run(['fit', candidate, '--json'], home, home)).stdout);

    expect(Object.keys(parsed ?? {})).toEqual(
      expect.arrayContaining(['budget', 'overlaps', 'notApplying', 'clashes', 'projects', 'warnings', 'costs']),
    );
  });

  test('strips terminal escapes from names read from the candidate', async () => {
    const { home } = await fixture();
    const candidate = await makeTree({ 'skills/x/SKILL.md': skill('notes\u001b[2J', 'Write notes') });

    const result = await run(['fit', candidate], home, home);

    expect(result.stdout).not.toContain('\u001b');
  });

  test('parses repeated --project and refuses bad arguments', async () => {
    expect(parseFitArgs(['kit', '--project', 'a', '--project', 'b'])).toEqual({ target: 'kit', projects: ['a', 'b'], json: false });
    expect(parseFitArgs(['kit', '--project'])).toEqual({ error: '--project needs a folder.' });
    expect((await run(['fit'], '/', '/')).code).toBe(2);
    expect((await run(['fit', '/definitely/not/here'], '/', '/')).code).toBe(1);
  });
});

describe('fit fixes from review', () => {
  test('a plugin installed in two scopes is counted once', async () => {
    const { candidate, home } = await fixture();
    const installPath = path.join(home, '.claude/plugins/cache/m/other/1.0.0');
    await writeTree(installPath, { 'skills/deploy/SKILL.md': skill('deploy', 'Ship to staging') });
    await writeTree(home, {
      '.claude/plugins/installed_plugins.json': json({
        plugins: { 'other@m': [{ scope: 'user', installPath }, { scope: 'project', projectPath: '/x', installPath }] },
      }),
      '.claude/settings.json': json({ enabledPlugins: { 'other@m': true } }),
    });

    const report = await fitCandidate(candidate, { home, cwd: home, projects: [] });

    // The user's own skill plus the plugin's one skill, not two.
    expect(report.budget[0]?.existingEntries).toBe(2);
  });

  test('a marketplace whose plugin is installed leaves that plugin out', async () => {
    const market = await makeTree({
      '.claude-plugin/marketplace.json': json({ name: 'm', plugins: [{ name: 'kit', source: './kit' }] }),
      'kit/skills/deploy/SKILL.md': skill('deploy', 'Ship to staging'),
    });
    const home = await makeTree({});
    const installPath = path.join(home, '.claude/plugins/cache/m/kit/1.0.0');
    await writeTree(installPath, { 'skills/deploy/SKILL.md': skill('deploy', 'Ship to staging') });
    await writeTree(home, {
      '.claude/plugins/installed_plugins.json': json({ plugins: { 'kit@m': [{ scope: 'user', installPath }] } }),
      '.claude/settings.json': json({ enabledPlugins: { 'kit@m': true } }),
    });

    const report = await fitCandidate(market, { home, cwd: home, projects: [] });

    expect(report.alreadyInstalled).toEqual(['kit@m']);
    expect(report.overlaps).toEqual([]);
  });

  test('project rules are labelled with the project name', async () => {
    const { candidate, home } = await fixture();
    const project = await makeTree({ 'package.json': json({}), 'CLAUDE.md': '- Never commit to main.\n' });

    const report = await fitCandidate(candidate, { home, cwd: home, projects: [project] });

    const sources = report.clashes.flatMap((c) => c.ruleLines.map((r) => r.source));
    expect(sources).toEqual(['CLAUDE.md', `${path.basename(project)}/CLAUDE.md`]);
  });
});
