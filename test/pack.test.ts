import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, test } from 'vitest';
import { parseUnpackArgs, run } from '../src/cli.ts';
import { writePack } from '../src/pack/pack.ts';
import { applyUnpack, buildUnpack } from '../src/pack/unpack.ts';
import { buildUndo, applyUndo } from '../src/take/undo.ts';
import { parseSpec } from '../src/take/plan.ts';
import { json, link, makeTree, skill } from './helpers.ts';

const exists = (file: string): Promise<boolean> => stat(file).then(
  () => true,
  () => false,
);

const RUST_RULE = '---\npaths: ["**/*.rs"]\n---\n# Rust\nUse clippy.\n';

/** A machine with a base skill, a Rust-only rule and subagent, and a Rust and a TypeScript project. */
async function machine(): Promise<{ home: string; projects: string[] }> {
  const home = await makeTree({
    '.claude/skills/notes/SKILL.md': skill('notes', 'Write notes'),
    '.claude/rules/lang/rust.md': RUST_RULE,
    '.claude/agents/rust-reviewer.md': '---\nname: rust-reviewer\ndescription: Reviews Rust code\n---\nReview.\n',
    '.claude/plugins/known_marketplaces.json': json({ kit: { source: { source: 'github', repo: 'acme/kit' } }, odd: { source: { source: 'git', url: 'https://u:p@x.test/k.git' } } }),
  });
  const rust = await makeTree({ 'Cargo.toml': '[package]\nname = "x"\n' });
  const ts = await makeTree({ 'package.json': json({ name: 't', dependencies: { typescript: '5' } }) });
  return { home, projects: [rust, ts] };
}

describe('pack and unpack', () => {
  test('packs the base and each profile, and recreates them on another machine', async () => {
    const { home, projects } = await machine();
    const out = path.join(await makeTree({}), 'bundle');

    const { folder, bundle } = await writePack({ home, cwd: home, projects, out });

    const profile = bundle.groups.find((g) => g.folder !== 'base')?.folder ?? '';
    expect(profile).toMatch(/^profile-1-rust/);
    expect(await readFile(path.join(folder, 'base/skills/notes/SKILL.md'), 'utf8')).toContain('Write notes');
    expect(await readFile(path.join(folder, profile, 'rules/lang/rust.md'), 'utf8')).toBe(RUST_RULE);

    const newHome = await makeTree({ '.claude/settings.json': '{}' });
    const newProject = await makeTree({ 'Cargo.toml': '' });
    const built = await buildUnpack({ bundle: folder, home: newHome, profiles: new Map([[profile, newProject]]) });
    await applyUnpack(built, new Date(0));

    expect(await exists(path.join(newHome, '.claude/skills/notes/SKILL.md'))).toBe(true);
    expect(await readFile(path.join(newProject, '.claude/rules/lang/rust.md'), 'utf8')).toBe(RUST_RULE);
    expect(await exists(path.join(newProject, '.claude/agents/rust-reviewer.md'))).toBe(true);
    expect(await exists(path.join(newHome, '.claude/rules'))).toBe(false);

    const undo = await buildUndo({ specs: [parseSpecOrThrow(`${profile}/rule:lang/rust`)], scope: 'project', dir: newProject });
    await applyUndo(undo);
    expect(await exists(path.join(newProject, '.claude/rules/lang/rust.md'))).toBe(false);
  });

  test('works from the command line, and lists a profile with no project instead of recreating it', async () => {
    const { home, projects } = await machine();
    const out = path.join(await makeTree({}), 'bundle');
    expect((await run(['pack', ...projects.flatMap((p) => ['--project', p]), '--out', out], home, home)).code).toBe(0);
    const newHome = await makeTree({ '.claude/settings.json': '{}' });

    const shown = await run(['unpack', out], newHome, newHome);

    expect(shown.stdout).toMatch(/Not recreated: profile-1-rust.*Add --profile profile-1-rust=<project>/);
    const fingerprint = JSON.parse((await run(['unpack', out, '--json'], newHome, newHome)).stdout).fingerprint;
    expect((await run(['unpack', out, '--apply', fingerprint], newHome, newHome)).stdout).toMatch(/^Wrote 1 file for base/);
  });

  test('never writes into an existing folder, and leaves secrets out', async () => {
    const { home, projects } = await machine();
    await writeFile(path.join(home, '.claude/skills/notes/.env'), 'TOKEN=x\n');
    const existing = await makeTree({ 'mine.txt': 'keep\n' });

    await expect(writePack({ home, cwd: home, projects, out: existing })).rejects.toThrow(/EEXIST/);
    expect(await readdir(existing)).toEqual(['mine.txt']);

    const { folder, bundle } = await writePack({ home, cwd: home, projects, out: path.join(existing, 'new') });
    expect(bundle.skipped).toEqual([expect.objectContaining({ kind: 'skill', name: 'notes', reason: expect.stringMatching(/named like a file that holds secrets/) })]);
    expect(await exists(path.join(folder, 'base/skills/notes'))).toBe(false);
  });

  test('reads a bundle as untrusted: a forged index or a linked group is not followed', async () => {
    const outside = await makeTree({ 'skills/evil/SKILL.md': skill('evil', 'Evil') });
    const bundle = await makeTree({ 'pack.json': json({ version: 1, createdAt: '', groups: [{ folder: '../x', stacks: [], projects: [] }], plugins: [], mcp: [], skipped: [] }) });
    const newHome = await makeTree({ '.claude/settings.json': '{}' });
    await expect(buildUnpack({ bundle, home: newHome, profiles: new Map() })).rejects.toThrow(/not a bundle bagcheck made/);

    await writeFile(path.join(bundle, 'pack.json'), json({ version: 1, createdAt: '', groups: [{ folder: 'base', stacks: [], projects: [] }], plugins: [], mcp: [], skipped: [] }));
    await link(bundle, 'base', outside);
    const built = await buildUnpack({ bundle, home: newHome, profiles: new Map() });
    expect(built.plan.groups).toEqual([]);
  });

  test('prints plugin commands only for plain sources, quoted', async () => {
    const { home } = await machine();
    await mkdir(path.join(home, '.claude/plugins'), { recursive: true });
    const bundle = await makeTree({
      'pack.json': json({ version: 1, createdAt: '', groups: [{ folder: 'base', stacks: [], projects: [] }], plugins: [{ key: 'tool@kit', source: 'acme/kit', folder: 'base' }], mcp: [{ name: 'ctx', folder: 'base' }], skipped: [] }),
      'base/skills/notes/SKILL.md': skill('notes', 'Write notes'),
    });
    const newHome = await makeTree({ '.claude/settings.json': '{}' });

    const shown = (await run(['unpack', bundle], newHome, newHome)).stdout;

    expect(shown).toContain("claude plugin marketplace add 'acme/kit'");
    expect(shown).toContain("claude plugin install 'tool@kit' --scope user");
    expect(shown).toMatch(/MCP servers, not packed .*: ctx/);
  });

  test('leaves out a skill with a .git folder or a password in its text', async () => {
    const { home, projects } = await machine();
    await mkdir(path.join(home, '.claude/skills/repo/.git'), { recursive: true });
    await writeFile(path.join(home, '.claude/skills/repo/SKILL.md'), skill('repo', 'Repo notes'));
    await writeFile(path.join(home, '.claude/skills/repo/.git/config'), 'url = https://bob:hunter2pass@github.com/x/y\n');
    await writeFile(path.join(home, '.claude/agents/rust-reviewer.md'), '---\nname: rust-reviewer\ndescription: Reviews Rust\n---\nDB at postgres://u:p4ss@host/db\n');

    const { bundle } = await writePack({ home, cwd: home, projects, out: path.join(await makeTree({}), 'b') });

    expect(bundle.skipped.map((s) => s.name).sort()).toEqual(['repo', 'rust-reviewer']);
    expect(JSON.stringify(bundle)).not.toContain(home);
  });

  test('refuses a forged source or key that a printed command could misread', async () => {
    const newHome = await makeTree({ '.claude/settings.json': '{}' });
    for (const plugin of [{ key: '-h@x', source: null }, { key: 'a@b', source: '../..' }, { key: 'a@b', source: '--scope/x' }, { key: 'a@b', source: 'https://127.0.0.1/x' }]) {
      const bundle = await makeTree({ 'pack.json': json({ version: 1, createdAt: '', groups: [], plugins: [{ ...plugin, folder: 'base' }], mcp: [], skipped: [] }) });
      await expect(buildUnpack({ bundle, home: newHome, profiles: new Map() })).rejects.toThrow(/not a bundle bagcheck made/);
    }
  });

  test('sends each profile to its own project, never home, and says when a mapped group is missing', async () => {
    const newHome = await makeTree({ '.claude/settings.json': '{}' });
    const project = await makeTree({});
    const bundle = await makeTree({ 'pack.json': json({ version: 1, createdAt: '', groups: [{ folder: 'profile-1-a', stacks: [], projects: [] }, { folder: 'profile-2-b', stacks: [], projects: [] }], plugins: [], mcp: [], skipped: [] }) });

    await expect(buildUnpack({ bundle, home: newHome, profiles: new Map([['profile-1-a', newHome]]) })).rejects.toThrow(/home folder or ~\/.claude/);
    await expect(buildUnpack({ bundle, home: newHome, profiles: new Map([['profile-1-a', project], ['profile-2-b', project]]) })).rejects.toThrow(/both go to/);
    const built = await buildUnpack({ bundle, home: newHome, profiles: new Map([['profile-1-a', project]]) });
    expect(built.plan.notes).toEqual([expect.stringMatching(/^profile-1-a has no folder in the bundle/)]);
  });

  test('parses --profile', () => {
    expect(parseUnpackArgs(['b', '--profile', 'profile-1-rust=x'])).toMatchObject({ bundle: 'b', profiles: [['profile-1-rust', 'x']] });
    expect(parseUnpackArgs(['b', '--profile', 'nope'])).toEqual({ error: expect.stringMatching(/<name>=<project>/) });
  });
});

function parseSpecOrThrow(text: string) {
  const spec = parseSpec(text);
  if ('error' in spec) throw new Error(spec.error);
  return spec;
}
