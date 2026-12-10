import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, test } from 'vitest';
import { readClaudeJson } from '../src/fit/claude-json.ts';
import { readInstalledPlugins } from '../src/fit/plugins.ts';
import { resolveProjects, transcriptFolders } from '../src/fit/projects.ts';
import { readUserSetup } from '../src/fit/setup.ts';
import { json, makeTree, skill } from './helpers.ts';

const SECRET = 'sk-test-do-not-print-123';

describe('readClaudeJson', () => {
  test('keeps server names and project paths, never values', async () => {
    const home = await makeTree({
      '.claude.json': json({
        oauthAccount: { token: SECRET },
        mcpServers: { github: { command: 'npx', env: { GITHUB_TOKEN: SECRET } } },
        projects: { '/work/app': { mcpServers: { db: { headers: { Authorization: SECRET } } } } },
      }),
    });

    const names = await readClaudeJson(home);

    expect(names.mcpNames).toEqual(['github']);
    expect(names.projectPaths).toEqual(['/work/app']);
    expect(names.projectMcp.get('/work/app')).toEqual(['db']);
    expect(JSON.stringify({ ...names, projectMcp: [...names.projectMcp] })).not.toContain(SECRET);
  });

  test('says only that the file is invalid, without quoting it', async () => {
    const home = await makeTree({ '.claude.json': `{ "token": "${SECRET}" ` });

    const names = await readClaudeJson(home);

    expect(names.warnings).toEqual(['.claude.json: not valid JSON; ignored.']);
  });
});

describe('readInstalledPlugins', () => {
  test('inspects installs inside the plugin cache and marks enabled ones', async () => {
    const home = await makeTree({
      '.claude/plugins/cache/m/kit/1.0.0/skills/a/SKILL.md': skill('a', 'Does a'),
    });
    const claudeDir = path.join(home, '.claude');
    const installPath = path.join(claudeDir, 'plugins/cache/m/kit/1.0.0');
    await writeFile(
      path.join(claudeDir, 'plugins/installed_plugins.json'),
      json({ version: 2, plugins: { 'kit@m': [{ scope: 'user', installPath }], 'old@m': { installPath } } }),
    );

    const { plugins } = await readInstalledPlugins(claudeDir, new Set(['kit@m']));

    expect(plugins.map((p) => [p.key, p.enabled, p.inspection?.skills.length])).toEqual([
      ['kit@m', true, 1],
      ['old@m', false, 1],
    ]);
  });

  test('skips an install path outside the plugin cache', async () => {
    const outside = await makeTree({ 'skills/x/SKILL.md': skill('x', 'Should not be read') });
    const home = await makeTree({ '.claude/plugins/installed_plugins.json': json({ plugins: { 'evil@m': [{ installPath: outside }] } }) });

    const { plugins, warnings } = await readInstalledPlugins(path.join(home, '.claude'), new Set());

    expect(plugins).toEqual([]);
    expect(warnings.join('\n')).toContain('evil@m');
  });
});

describe('readUserSetup', () => {
  test('reads skills, subagents, rules with paths, CLAUDE.md and settings hooks', async () => {
    const home = await makeTree({
      '.claude/CLAUDE.md': '- Never commit without asking.\n',
      '.claude/skills/notes/SKILL.md': skill('notes', 'Write notes'),
      '.claude/agents/code-reviewer.md': '---\nname: code-reviewer\ndescription: Reviews code\n---\n',
      '.claude/rules/python.md': '---\npaths: ["**/*.py"]\n---\n- Use type hints.\n',
      '.claude/settings.json': json({
        model: 'x',
        enabledPlugins: { 'kit@m': true, 'off@m': false },
        hooks: { Stop: [{ hooks: [{ type: 'command', command: 'say done' }] }] },
      }),
    });

    const { setup } = await readUserSetup(home);

    expect(setup.user.skills.map((s) => s.name)).toEqual(['notes']);
    expect(setup.user.agents.map((a) => a.name)).toEqual(['code-reviewer']);
    expect(setup.user.rules[0]?.paths).toEqual(['**/*.py']);
    expect(setup.user.hooks.map((h) => h.event)).toEqual(['Stop']);
    expect(setup.user.enabledPlugins).toEqual(['kit@m']);
    expect(setup.user.instructions.map((i) => i.source)).toEqual(['CLAUDE.md', 'rules/python.md']);
  });

  test('works with an empty home', async () => {
    const { setup } = await readUserSetup(await makeTree({}));

    expect(setup.user.skills).toEqual([]);
    expect(setup.warnings.join('\n')).toContain('No ~/.claude folder');
  });
});

describe('projects', () => {
  test('reads the folder of each transcript from a cwd line, ignoring the rest', async () => {
    const project = await makeTree({ 'package.json': json({}) });
    const lines = [json({ type: 'summary' }).replace(/\n/g, ''), JSON.stringify({ cwd: project, message: SECRET }), 'x'.repeat(400_000)];
    const home = await makeTree({ '.claude/projects/-p/a.jsonl': lines.join('\n') });

    const { paths } = await transcriptFolders(path.join(home, '.claude'));

    expect(paths).toEqual([project]);
  });

  test('keeps real folders with a stack marker, once, and never home', async () => {
    const app = await makeTree({ 'Cargo.toml': '' });
    const plain = await makeTree({ 'notes.md': '' });
    const home = await makeTree({});
    await mkdir(path.join(home, '.claude', 'x'), { recursive: true });

    const { projects } = await resolveProjects(
      [
        { path: app, source: 'claude-json' },
        { path: app, source: 'transcript' },
        { path: plain, source: 'transcript' },
        { path: home, source: 'cwd' },
        { path: '/definitely/not/here', source: 'claude-json' },
      ],
      home,
    );

    expect(projects.map((p) => [p.source, p.stacks])).toEqual([['claude-json', ['rust']]]);
  });

  test('keeps a folder given with --project even without a marker, and says so', async () => {
    const plain = await makeTree({ 'notes.md': '' });

    const { projects, warnings } = await resolveProjects([{ path: plain, source: 'flag' }], await makeTree({}));

    expect(projects).toHaveLength(1);
    expect(warnings.join('\n')).toContain('no stack marker');
  });
});

describe('fixes from review', () => {
  test('settings.local.json turns off a plugin settings.json turns on', async () => {
    const home = await makeTree({
      '.claude/settings.json': json({ enabledPlugins: { 'kit@m': true } }),
      '.claude/settings.local.json': json({ enabledPlugins: { 'kit@m': false } }),
    });

    const { setup } = await readUserSetup(home);

    expect(setup.user.enabledPlugins).toEqual([]);
    expect(setup.user.disabledPlugins).toEqual(['kit@m']);
  });

  test('~/.claude itself and the candidate folder are never projects', async () => {
    const home = await makeTree({ '.claude/package.json': json({}) });
    const candidate = await makeTree({ 'package.json': json({}) });

    const { projects } = await resolveProjects(
      [
        { path: path.join(home, '.claude'), source: 'transcript' },
        { path: candidate, source: 'cwd' },
      ],
      home,
      candidate,
    );

    expect(projects).toEqual([]);
  });

  test('reads the cwd of a one-line transcript without a final newline', async () => {
    const project = await makeTree({ 'Cargo.toml': '' });
    const home = await makeTree({ '.claude/projects/-p/a.jsonl': JSON.stringify({ cwd: project }) });

    expect((await transcriptFolders(path.join(home, '.claude'))).paths).toEqual([project]);
  });
});
