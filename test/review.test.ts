import { createHash } from 'node:crypto';
import { readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, test } from 'vitest';
import { parseReviewArgs, run } from '../src/cli.ts';
import { LANGUAGES, STACKS } from '../src/fit/keywords.ts';
import { renderReviewHtml } from '../src/report/review-html.ts';
import { placeOf, reviewSetup, stacksOf } from '../src/review/review.ts';
import { readUsage } from '../src/review/usage.ts';
import { json, makeTree, skill, writeTree } from './helpers.ts';

const SECRET = 'my-private-conversation-text';

const lines = (...values: unknown[]): string => `${values.map((v) => JSON.stringify(v)).join('\n')}\n`;
const toolUse = (cwd: string, name: string, input: unknown) => ({
  type: 'assistant',
  cwd,
  timestamp: '2026-11-02T10:00:00.000Z',
  message: { content: [{ type: 'text', text: SECRET }, { type: 'tool_use', id: 't', name, input }] },
});
const typed = (cwd: string, text: string) => ({ type: 'user', cwd, timestamp: '2026-11-01T09:00:00.000Z', message: { content: text } });

describe('readUsage', () => {
  test('counts skills, commands, subagents and MCP servers by name, and nothing else', async () => {
    const home = await makeTree({
      '.claude/projects/-a/s1.jsonl': lines(
        typed('/w/a', `<command-name>/commit</command-name> ${SECRET}`),
        toolUse('/w/a', 'Skill', { skill: 'kit:notes' }),
        toolUse('/w/b', 'Agent', { subagent_type: 'code-reviewer', prompt: SECRET }),
        toolUse('/w/a', 'mcp__github__get_issue', {}),
        // Quoted in a reply or a tool result: not a use.
        { type: 'assistant', cwd: '/w/a', message: { content: [{ type: 'text', text: '<command-name>/quoted</command-name> "tool_use"' }] } },
        { type: 'user', cwd: '/w/a', message: { content: [{ type: 'tool_result', content: '<command-name>/inner</command-name>' }] } },
      ),
      '.claude/projects/-a/broken.jsonl': '{not json "tool_use"\n',
    });

    const usage = await readUsage(path.join(home, '.claude'));

    const total = (use: Map<string, number>): number => [...use.values()].reduce((a, b) => a + b, 0);
    expect(Object.fromEntries([...usage.uses].map(([k, v]) => [k, total(v)]))).toEqual({
      'listed:commit': 1,
      'listed:kit:notes': 1,
      'agent:code-reviewer': 1,
      'mcp:github': 1,
    });
    expect([...(usage.uses.get('agent:code-reviewer')?.keys() ?? [])]).toEqual(['/w/b']);
    expect([usage.sessions, usage.from, usage.to]).toEqual([2, '2026-11-01T09:00:00.000Z', '2026-11-02T10:00:00.000Z']);
    expect(JSON.stringify([...usage.uses])).not.toContain(SECRET);
  });

  test('ignores loose timestamps, pasted command tags and meta lines', async () => {
    const home = await makeTree({
      '.claude/projects/-a/s.jsonl': lines(
        { ...typed('/w/a', `${SECRET} <command-name>/pasted</command-name>`), timestamp: '(\u001b[2J)Jan 1 20' },
        { ...typed('/w/a', '<command-name>/meta</command-name>'), isMeta: true },
        { type: 'user', cwd: '/w/a', message: { content: [{ type: 'text', text: '<command-message>x</command-message>\n<command-name>/x</command-name>' }] } },
      ),
    });

    const usage = await readUsage(path.join(home, '.claude'));

    expect([...usage.uses.keys()]).toEqual(['listed:x']);
    expect([usage.from, usage.to]).toEqual([null, null]);
  });

  test('reads subagent runs, newest first, within the limits', async () => {
    const home = await makeTree({
      '.claude/projects/-a/s.jsonl': lines(toolUse('/w/a', 'Skill', { skill: 'one' })),
      '.claude/projects/-a/s/subagents/agent-1.jsonl': lines(toolUse('/w/a', 'Skill', { skill: 'two' })),
    });

    const all = await readUsage(path.join(home, '.claude'));
    const capped = await readUsage(path.join(home, '.claude'), { files: 1, bytesPerFile: 10, bytes: 1_000 });

    expect([...all.uses.keys()].sort()).toEqual(['listed:one', 'listed:two']);
    expect([capped.sessions, capped.uses.size]).toEqual([1, 0]);
    expect(capped.warnings.join(' ')).toMatch(/newest 1/);
  });

  test('is empty when Claude Code kept no sessions', async () => {
    const usage = await readUsage(path.join(await makeTree({}), '.claude'));

    expect([usage.uses.size, usage.sessions, usage.warnings]).toEqual([0, 0, []]);
  });
});

describe('placeOf', () => {
  const projects = [
    { path: '/p/web', stacks: ['typescript' as const] },
    { path: '/p/cli', stacks: ['rust' as const] },
  ];

  test('keeps general pieces and pieces every project uses in the base', () => {
    expect(placeOf([], [], projects)).toEqual({ where: 'base' });
    expect(placeOf(['typescript', 'rust'], [], projects)).toEqual({ where: 'base' });
  });

  test('sends a stack piece to the projects of that stack, and to projects that called it', () => {
    expect(placeOf(['rust'], [], projects)).toEqual({ where: 'profile', projects: ['/p/cli'] });
    expect(placeOf(['python'], ['/p/web'], projects)).toEqual({ where: 'profile', projects: ['/p/web'] });
    expect(placeOf(['python'], [], projects)).toEqual({ where: 'none' });
  });

  test('keeps a piece no project needs where it is when sessions elsewhere call it', () => {
    expect(placeOf(['python'], [], projects, true)).toEqual({ where: 'base' });
    expect(placeOf(['python'], [], [])).toEqual({ where: 'base' });
    expect(placeOf(['javascript'], [], projects)).toEqual({ where: 'profile', projects: ['/p/web'] });
  });

  test('sends a framework piece only to projects of that framework, not to every project of its language', () => {
    const withReact = [
      { path: '/p/app', stacks: ['nextjs' as const, 'typescript' as const] },
      { path: '/p/tool', stacks: ['typescript' as const] },
      { path: '/p/cli', stacks: ['rust' as const] },
    ];
    expect(placeOf(['react', 'typescript'], [], withReact)).toEqual({ where: 'profile', projects: ['/p/app'] });
    expect(placeOf(['react', 'typescript'], ['/p/tool'], withReact)).toEqual({ where: 'profile', projects: ['/p/app', '/p/tool'] });
    expect(placeOf(['typescript'], [], withReact)).toEqual({ where: 'profile', projects: ['/p/app', '/p/tool'] });
  });
});

describe('stacksOf', () => {
  test('takes the stacks a name names over what the description and paths mention', () => {
    expect(stacksOf({ name: 'lang/typescript', path: 'lang/typescript.md', description: '', paths: ['**/*.ts', '**/*.tsx'] })).toEqual(['typescript']);
    expect(stacksOf({ name: 'rust-reviewer', path: 'rust-reviewer.md', description: 'Reviews Rust and Python code' })).toEqual(['rust']);
  });

  test('treats every stack that is not a language or runtime as a framework or tool', () => {
    // A new stack lands here: decide whether it is a language before updating this list.
    expect(STACKS.filter((s) => !LANGUAGES.has(s))).toEqual([
      'react', 'nextjs', 'vue', 'svelte', 'angular', 'prisma', 'tailwind', 'vitest', 'jest', 'playwright', 'fastapi',
      'django', 'flask', 'sqlmodel', 'pytest', 'spring', 'rails', 'laravel', 'flutter',
    ]);
  });

  test('does not read a framework from file extensions alone, only from text that says it', () => {
    expect(stacksOf({ name: 'coding-style', path: 'coding-style.md', description: '', paths: ['**/*.ts', '**/*.tsx'] })).toEqual(['typescript']);
    expect(stacksOf({ name: 'components', path: 'components.md', description: 'React component rules', paths: ['**/*.tsx'] })).toEqual(['react', 'typescript']);
  });
});

async function setup() {
  const web = await makeTree({ 'package.json': json({ devDependencies: { typescript: '6' } }), '.claude/skills/notes/SKILL.md': skill('notes', 'Project notes') });
  const cli = await makeTree({ 'Cargo.toml': '' });
  const home = await makeTree({
    '.claude/skills/notes/SKILL.md': skill('notes', 'Write meeting notes'),
    '.claude/agents/rust-reviewer.md': '---\nname: rust-reviewer\ndescription: Reviews Rust code\n---\n',
    '.claude/agents/python-reviewer.md': '---\nname: python-reviewer\ndescription: Reviews Python code\n---\n',
    '.claude/rules/lang/rust.md': '---\npaths: ["**/*.rs"]\n---\n- Use cargo test.\n',
    '.claude/projects/-web/s.jsonl': lines(toolUse(web, 'Skill', { skill: 'notes' })),
  });
  return { web, cli, home };
}

describe('reviewSetup', () => {
  test('places each piece, counts its uses and finds the same piece twice', async () => {
    const { web, cli, home } = await setup();

    const report = await reviewSetup({ home, cwd: home, projects: [web, cli] });

    const user = Object.fromEntries(report.items.filter((i) => i.origin === 'user').map((i) => [i.name, [i.place.where, i.uses]]));
    expect(user).toEqual({
      // The session ran in web, which has its own notes: that call was not the user's skill.
      notes: ['base', 0],
      'rust-reviewer': ['profile', 0],
      'python-reviewer': ['none', 0],
      'lang/rust': ['profile', null],
    });
    expect(report.profiles).toHaveLength(1);
    expect(report.profiles[0]).toMatchObject({ stacks: ['rust'], items: [{ name: 'rust-reviewer' }, { name: 'lang/rust' }] });
    expect(report.duplicates.map((d) => [d.reason, d.a.name, d.b.name])).toEqual([['same-name', 'notes', 'notes']]);
    expect(report.window.sessions).toBe(1);
  });

  test('places rules by the stack their name names, so TypeScript rules for .tsx files still fit a project without React', async () => {
    const tool = await makeTree({ 'package.json': json({ devDependencies: { typescript: '6' } }) });
    const app = await makeTree({ 'package.json': json({ dependencies: { next: '16', react: '19' }, devDependencies: { typescript: '6' } }) });
    const cli = await makeTree({ 'Cargo.toml': '' });
    const home = await makeTree({
      '.claude/rules/lang/typescript.md': '---\npaths: ["**/*.ts", "**/*.tsx"]\n---\n- No any.\n',
      '.claude/rules/lang/react-next.md': '---\npaths: ["**/*.tsx", "**/app/**/*.ts"]\n---\n- Server components first.\n',
    });

    const report = await reviewSetup({ home, cwd: home, projects: [tool, app, cli] });

    const place = Object.fromEntries(report.items.map((i) => [i.name, i.place]));
    const [realTool, realApp] = await Promise.all([realpath(tool), realpath(app)]);
    expect(place['lang/typescript']).toEqual({ where: 'profile', projects: [realApp, realTool].sort() });
    expect(place['lang/react-next']).toEqual({ where: 'profile', projects: [realApp] });
  });
});

describe('reviewSetup attribution', () => {
  test('does not credit a user piece with calls a project piece of the same name answered', async () => {
    const { web, cli, home } = await setup();
    await writeTree(home, { '.claude/projects/-cli/s.jsonl': lines(toolUse(cli, 'Skill', { skill: 'kit:notes' })) });

    const report = await reviewSetup({ home, cwd: home, projects: [web, cli] });

    const notes = report.items.filter((i) => i.name === 'notes').map((i) => [i.origin === 'user' ? 'user' : 'web', i.uses]);
    expect(notes).toEqual([['user', 0], ['web', 1]]);
  });

  test('credits a call in a project nested in another to the nested project', async () => {
    const mono = await makeTree({ 'package.json': json({ devDependencies: { typescript: '6' } }), 'site/Cargo.toml': '', 'site/src/main.rs': '' });
    const site = path.join(mono, 'site');
    const home = await makeTree({
      '.claude/agents/rust-reviewer.md': '---\nname: rust-reviewer\ndescription: Reviews Rust code\n---\n',
      '.claude/projects/-site/s.jsonl': lines(toolUse(path.join(site, 'src'), 'Agent', { subagent_type: 'rust-reviewer' })),
    });

    const report = await reviewSetup({ home, cwd: home, projects: [mono, site] });

    const reviewer = report.items.find((i) => i.name === 'rust-reviewer');
    expect(reviewer?.usedIn).toEqual([await realpath(site)]);
  });

  test('counts a plugin by its namespaced and bare names', async () => {
    const { web, cli, home } = await setup();
    const installPath = path.join(home, '.claude/plugins/cache/m/kit/1.0.0');
    await writeTree(installPath, {
      '.claude-plugin/plugin.json': json({ name: 'kit' }),
      'commands/ship.md': '---\ndescription: Ship\n---\nShip.\n',
    });
    await writeTree(home, {
      '.claude/plugins/installed_plugins.json': json({ plugins: { 'kit@m': [{ scope: 'user', installPath }] } }),
      '.claude/settings.json': json({ enabledPlugins: { 'kit@m': true } }),
      '.claude/projects/-cli/s.jsonl': lines(typed(cli, '<command-name>/kit:ship</command-name>'), typed(cli, '<command-name>/ship</command-name>')),
    });

    const report = await reviewSetup({ home, cwd: home, projects: [web, cli] });

    const plugins = Object.fromEntries(report.items.filter((i) => i.kind === 'plugin').map((i) => [i.name, i.uses]));
    expect(plugins).toEqual({ 'kit@m': 2 });
  });

  test('credits /kit:ship to the kit plugin, not to a user command in a kit/ subfolder', async () => {
    const { web, cli, home } = await setup();
    const installPath = path.join(home, '.claude/plugins/cache/m/kit/1.0.0');
    await writeTree(installPath, {
      '.claude-plugin/plugin.json': json({ name: 'kit' }),
      'commands/ship.md': '---\ndescription: Ship\n---\nShip.\n',
    });
    await writeTree(home, {
      '.claude/commands/kit/ship.md': '---\ndescription: My ship\n---\nShip mine.\n',
      '.claude/plugins/installed_plugins.json': json({ plugins: { 'kit@m': [{ scope: 'user', installPath }] } }),
      '.claude/settings.json': json({ enabledPlugins: { 'kit@m': true } }),
      '.claude/projects/-cli/s.jsonl': lines(typed(cli, '<command-name>/kit:ship</command-name>')),
    });

    const report = await reviewSetup({ home, cwd: home, projects: [web, cli] });

    const uses = report.items.filter((i) => i.kind === 'plugin' || i.kind === 'command').map((i) => [i.kind, i.uses]);
    expect(uses).toEqual([['command', 0], ['plugin', 1]]);
  });
});

describe('cli', () => {
  test('review takes no folder and plan takes --out', () => {
    expect(parseReviewArgs(['some/folder'], 'review')).toHaveProperty('error');
    expect(parseReviewArgs(['--out', 'x.json'], 'review')).toHaveProperty('error');
    expect(parseReviewArgs(['--out', 'x.json', '--project', 'p'], 'plan')).toEqual({ projects: ['p'], json: false, html: false, out: 'x.json' });
  });

  test('review writes HTML only when asked, and --out only goes with --html', () => {
    expect(parseReviewArgs(['--html', '--out', 'r.html'], 'review')).toEqual({ projects: null, json: false, html: true, out: 'r.html' });
    expect(parseReviewArgs(['--html', '--json'], 'review')).toHaveProperty('error');
    expect(parseReviewArgs(['--html'], 'plan')).toHaveProperty('error');
  });

  test('review --html writes one page once, with no script, no session text and no markup from piece names', async () => {
    const { web, cli, home } = await setup();
    await writeTree(home, { '.claude/agents/evil.md': '---\nname: <img src=x onerror=alert(1)>\ndescription: Reviews <script>alert(1)</script> Rust code\n---\n' });
    const out = path.join(await makeTree({}), 'review.html');
    const args = ['review', '--html', '--out', out, '--project', web, '--project', cli];

    const first = await run(args, home, home);
    const second = await run(args, home, home);

    const html = await readFile(out, 'utf8');
    expect([first.code, second.code]).toEqual([0, 1]);
    expect(second.stderr).toMatch(/never overwrites/);
    expect(html).not.toMatch(/<script|<img/i);
    expect(html).toContain('&#60;img src=x onerror=alert(1)&#62;');
    expect(html).not.toContain(SECRET);
    expect(html).toContain("default-src 'none'");
    expect(html).toContain('<b>rust-reviewer</b>');
  });

  test('review --html pins the one style block it carries by hash', async () => {
    const report = await reviewSetup({ home: await makeTree({}), cwd: '/', projects: [] });

    const html = renderReviewHtml(report, new Date(0), '/home/someone');

    const styles = [...html.matchAll(/<style>([\s\S]*?)<\/style>/g)].map((m) => m[1] ?? '');
    expect(styles).toHaveLength(1);
    const hash = createHash('sha256').update(styles[0] ?? '').digest('base64');
    expect(html).toContain(`style-src 'sha256-${hash}'`);
  });

  test('review --html groups each piece under its own profile, MCP servers included', async () => {
    const { web, cli, home } = await setup();
    await writeTree(home, { '.claude.json': json({ mcpServers: { 'rust-docs': { command: 'rd' }, 'typescript-docs': { command: 'td' } } }) });

    const html = renderReviewHtml(await reviewSetup({ home, cwd: home, projects: [web, cli] }), new Date(0), home);

    const groups = html.split('<tr class="group">').slice(1);
    const rust = groups.find((g) => g.startsWith('<td colspan="5">Profile rust,')) ?? '';
    const ts = groups.find((g) => g.startsWith('<td colspan="5">Profile typescript,')) ?? '';
    expect(rust).toContain('<b>rust-docs</b>');
    expect(rust).not.toContain('typescript-docs');
    expect(ts).toContain('<b>typescript-docs</b>');
    expect(ts).not.toContain('rust-docs');
  });

  test('plan writes setup.json once and never overwrites it', async () => {
    const { web, cli, home } = await setup();
    const out = path.join(await makeTree({}), 'setup.json');
    const args = ['plan', '--project', web, '--project', cli, '--out', out];

    const first = await run(args, home, home);
    const second = await run(args, home, home);

    const file = JSON.parse(await readFile(out, 'utf8'));
    expect([first.code, second.code]).toEqual([0, 1]);
    expect(second.stderr).toMatch(/never overwrites/);
    expect(file.profiles[0].pieces.map((p: { name: string }) => p.name)).toEqual(['rust-reviewer', 'lang/rust']);
    expect(file.noProject[0]).toMatchObject({ name: 'python-reviewer', sha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
  });

  test('review output never carries the text of a session', async () => {
    const { web, cli, home } = await setup();

    const result = await run(['review', '--json', '--project', web, '--project', cli], home, home);

    expect(result.code).toBe(0);
    expect(result.stdout).not.toContain(SECRET);
  });
});
