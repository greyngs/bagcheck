import { mkdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, test } from 'vitest';
import { parseStartArgs, run } from '../src/cli.ts';
import { buildStartKit } from '../src/start/kit.ts';
import { startProposal } from '../src/start/start.ts';
import { buildKitPlan, parseSpec } from '../src/take/plan.ts';
import { json, makeTree, skill } from './helpers.ts';

const agent = (name: string, description: string) => `---\nname: ${name}\ndescription: ${description}\n---\nBody.\n`;
const lines = (...values: unknown[]): string => `${values.map((v) => JSON.stringify(v)).join('\n')}\n`;
const call = (cwd: string, subagent: string) => ({
  type: 'assistant',
  cwd,
  timestamp: '2026-11-02T10:00:00.000Z',
  message: { content: [{ type: 'tool_use', id: 't', name: 'Agent', input: { subagent_type: subagent } }] },
});

async function setup() {
  const web = await makeTree({
    'package.json': json({ devDependencies: { typescript: '6' } }),
    '.claude/agents/typescript-helper.md': agent('typescript-helper', 'Helps with TypeScript code'),
    '.claude/agents/python-helper.md': agent('python-helper', 'Helps with Python code'),
    '.claude/commands/release.md': '---\ndescription: Cut a release\n---\nRelease.\n',
  });
  const cli = await makeTree({ 'Cargo.toml': '', '.claude/skills/rust-notes/SKILL.md': skill('rust-notes', 'Notes on Rust code') });
  const home = await makeTree({
    '.claude/agents/typescript-reviewer.md': agent('typescript-reviewer', 'Reviews TypeScript code'),
    '.claude/agents/rust-reviewer.md': agent('rust-reviewer', 'Reviews Rust code'),
    '.claude/plugins/marketplaces/claude-plugins-official/.claude-plugin/marketplace.json': json({
      name: 'claude-plugins-official',
      plugins: [
        { name: 'typescript-lsp', description: 'TypeScript language server', source: './plugins/typescript-lsp' },
        { name: 'pyright-lsp', description: 'Python language server', source: './plugins/pyright-lsp' },
      ],
    }),
    '.claude/plugins/known_marketplaces.json': json({ 'claude-plugins-official': {} }),
  });
  await mkdir(path.join(home, '.claude/projects/-web'), { recursive: true });
  await writeFile(path.join(home, '.claude/projects/-web/s.jsonl'), lines(call(web, 'typescript-helper'), call(web, 'typescript-helper'), call(web, 'typescript-reviewer')));
  return { web, cli, home, target: await makeTree({}) };
}

describe('startProposal', () => {
  test('offers pieces of projects of the same stacks, with their uses, and what the user scope already brings', async () => {
    const { web, cli, home, target } = await setup();

    const report = await startProposal({ home, cwd: home, target, stacks: ['typescript'], projects: [web, cli], from: null });

    const realWeb = await realpath(web);
    expect(report.siblings.map((s) => s.path)).toEqual([realWeb]);
    expect(report.pieces.map((p) => [p.spec, p.uses])).toEqual([['agent:typescript-helper', 2], ['command:release', 0]]);
    expect(report.pieces[0]?.source).toBe(path.join(realWeb, '.claude'));
    expect(report.have.map((h) => [h.name, h.uses, h.usedInSiblings])).toEqual([['typescript-reviewer', 1, [realWeb]]]);
    expect(report.plugins?.map((p) => p.name)).toEqual(['typescript-lsp']);
    expect(report.target).toMatchObject({ stacks: ['javascript', 'typescript'], declared: ['typescript'], hasInstructions: false, own: [] });
    expect(report.warnings.join('\n')).not.toContain('no stack marker');
    expect(report.target.claudeMdDraft).toContain('## Commands');
    expect(report.siblings[0]?.instructions).toEqual([]);
  });

  test('leaves out pieces the new project already has, and reads stacks from its files', async () => {
    const { web, cli, home } = await setup();
    const target = await makeTree({ 'tsconfig.json': '{}', 'CLAUDE.md': '# App\n', '.claude/commands/release.md': '---\ndescription: Mine\n---\nMine.\n' });

    const report = await startProposal({ home, cwd: home, target, stacks: [], projects: [web, cli], from: null });

    expect(report.pieces.map((p) => p.spec)).toEqual(['agent:typescript-helper']);
    expect(report.target.hasInstructions).toBe(true);
    expect(report.target.own).toEqual(['command:release']);
    expect(report.target.claudeMdDraft).toBeNull();
  });

  test('takes a linked CLAUDE.md as present, and lists the CLAUDE.md files of siblings', async () => {
    const { web, cli, home, target } = await setup();
    await writeFile(path.join(web, 'CLAUDE.md'), '# Web\n');
    await symlink(path.join(web, 'CLAUDE.md'), path.join(target, 'CLAUDE.md'));

    const report = await startProposal({ home, cwd: home, target, stacks: ['typescript'], projects: [web, cli], from: null });

    expect(report.target.claudeMdDraft).toBeNull();
    expect(report.siblings[0]?.instructions).toEqual([path.join(await realpath(web), 'CLAUDE.md')]);
  });

  test('says when it has no stack to match, and offers nothing stack-bound', async () => {
    const { web, cli, home, target } = await setup();

    const report = await startProposal({ home, cwd: home, target, stacks: [], projects: [web, cli], from: null });

    expect(report.siblings).toEqual([]);
    expect(report.pieces).toEqual([]);
    expect(report.plugins).toBeNull();
    expect(report.warnings.join('\n')).toMatch(/--stack/);
  });

  test('is not its own sibling when named through a link', async () => {
    const { web, cli, home } = await setup();
    const links = await makeTree({});
    await symlink(web, path.join(links, 'web'));

    const report = await startProposal({ home, cwd: home, target: path.join(links, 'web'), stacks: [], projects: [web, cli], from: null });

    expect(report.target.path).toBe(await realpath(web));
    expect(report.siblings).toEqual([]);
    expect(report.pieces).toEqual([]);
  });

  test('offers nothing from a project that holds the new folder, since its pieces already apply there', async () => {
    const { web, cli, home } = await setup();
    const inner = path.join(web, 'packages/site');
    await mkdir(inner, { recursive: true });

    const report = await startProposal({ home, cwd: home, target: inner, stacks: ['typescript'], projects: [web, cli], from: null });

    expect(report.siblings).toEqual([]);
    expect(report.warnings.join('\n')).toMatch(/holds this folder/);
  });

  test('lists a piece found in two projects once, from the one that used it most', async () => {
    const { web, cli, home, target } = await setup();
    const other = await makeTree({ 'tsconfig.json': '{}', '.claude/agents/typescript-helper.md': agent('typescript-helper', 'Helps with TypeScript code') });

    const report = await startProposal({ home, cwd: home, target, stacks: ['typescript'], projects: [web, cli, other], from: null });

    const helper = report.pieces.filter((p) => p.name === 'typescript-helper');
    expect(helper).toHaveLength(1);
    expect([helper[0]?.project, helper[0]?.alsoIn]).toEqual([await realpath(web), [await realpath(other)]]);
  });

  test('still proposes pieces when the marketplace cannot be read', async () => {
    const { web, cli, home, target } = await setup();
    await rm(path.join(home, '.claude/plugins/marketplaces'), { recursive: true });

    const report = await startProposal({ home, cwd: home, target, stacks: ['typescript'], projects: [web, cli], from: null });

    expect(report.plugins).toBeNull();
    expect(report.pieces.length).toBeGreaterThan(0);
    expect(report.warnings.join('\n')).toMatch(/official plugin marketplace is not on this computer/);
  });

  test('gives each piece a folder and spec that take can plan as one kit', async () => {
    const { web, cli, home, target } = await setup();
    const report = await startProposal({ home, cwd: home, target, stacks: ['typescript'], projects: [web, cli], from: null });

    const sources = report.pieces.map((p) => {
      const spec = parseSpec(p.spec);
      if ('error' in spec) throw new Error(spec.error);
      return { candidate: p.source, specs: [spec], own: true };
    });
    // Both pieces come from one folder here: take names a folder once.
    const merged = [{ ...sources[0]!, specs: sources.flatMap((s) => s.specs) }];
    const { plan } = await buildKitPlan({ sources: merged, scope: 'project', dir: target });

    expect(plan.refused).toEqual([]);
    expect(plan.pieces.map((p) => p.name)).toEqual(['typescript-helper', 'release']);
  });
});

describe('start command', () => {
  test('parses a folder, stacks and options, and refuses unknown stacks', () => {
    expect(parseStartArgs(['app', '--stack', 'TypeScript', '--stack', 'nextjs', '--json'])).toEqual({ target: 'app', stacks: ['typescript', 'nextjs'], projects: null, json: true, from: null, pieces: [], instructions: null, undo: false, apply: null, html: false, out: null });
    expect(parseStartArgs(['app', '--stack', 'cobol'])).toMatchObject({ error: expect.stringMatching(/Not a stack/) });
    expect(parseStartArgs([])).toMatchObject({ error: expect.stringMatching(/Name the new project/) });
    expect(parseStartArgs(['a', 'b'])).toMatchObject({ error: 'start takes one folder.' });
    expect(parseStartArgs(['a', '--piece', 'mcp:docs'])).toMatchObject({ error: expect.stringMatching(/skill, command, agent or rule/) });
    expect(parseStartArgs(['a', '--undo', '--claude-md'])).toMatchObject({ error: expect.stringMatching(/takes only --json/) });
    expect(parseStartArgs(['a', '--undo', '--stack', 'rust'])).toMatchObject({ error: expect.stringMatching(/takes only --json/) });
    expect(parseStartArgs(['a', '--apply', 'f'.repeat(64)])).toMatchObject({ error: expect.stringMatching(/needs the --piece/) });
  });

  test('prints the kit in words and fails on a missing folder', async () => {
    const { web, cli, home, target } = await setup();

    const ok = await run(['start', target, '--stack', 'typescript', '--project', web, '--project', cli], home, home);
    const missing = await run(['start', path.join(target, 'nope')], home, home);

    expect(ok.code).toBe(0);
    expect(ok.stdout).toContain('agent typescript-helper from');
    expect(ok.stdout).toContain('claude plugin install typescript-lsp@claude-plugins-official');
    expect(missing.code).toBe(1);
  });
});

describe('start kit', () => {
  const fingerprintOf = (stdout: string): string => /"fingerprint": "([0-9a-f]{64})"/.exec(stdout)?.[1] ?? '';

  test('plans chosen pieces and a CLAUDE.md as one kit, applies it, and undoes it', async () => {
    const { web, cli, home, target } = await setup();
    const base = ['start', target, '--stack', 'typescript', '--project', web, '--project', cli, '--piece', 'agent:typescript-helper', '--claude-md'];

    const shown = await run(base, home, home);
    const json = await run([...base, '--json'], home, home);
    const applied = await run([...base, '--apply', fingerprintOf(json.stdout)], home, home);

    expect(shown.stdout).toContain('A new CLAUDE.md for this project');
    expect(shown.stdout).toContain('  | ## Commands');
    expect(shown.stdout).toContain('claude plugin install typescript-lsp@claude-plugins-official');
    expect([applied.code, applied.stderr]).toEqual([0, '']);
    const written = [path.join(target, '.claude/agents/typescript-helper.md'), path.join(target, '.claude/CLAUDE.md')];
    await Promise.all(written.map((f) => expect(readFile(f, 'utf8')).resolves.toBeTruthy()));
    const record = JSON.parse(await readFile(path.join(target, '.claude/bagcheck/taken.json'), 'utf8'));
    expect(new Set(record.pieces.map((p: { kit?: string }) => p.kit)).size).toBe(1);

    const undoJson = await run(['start', target, '--undo', '--json'], home, home);
    const undone = await run(['start', target, '--undo', '--apply', fingerprintOf(undoJson.stdout)], home, home);

    expect([undone.code, undone.stderr]).toEqual([0, '']);
    await Promise.all(written.map((f) => expect(readFile(f)).rejects.toThrow()));
  });

  test('takes only pieces the proposal lists', async () => {
    const { web, cli, home, target } = await setup();

    const result = await run(['start', target, '--stack', 'typescript', '--project', web, '--project', cli, '--piece', 'agent:python-helper'], home, home);

    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(/Not among the pieces start proposes: agent:python-helper/);
  });

  test('never overwrites a CLAUDE.md, and refuses hidden characters in a given one', async () => {
    const { web, cli, home, target } = await setup();
    const opts = ['--stack', 'typescript', '--project', web, '--project', cli];
    const hidden = path.join(await makeTree({}), 'draft.md');
    await writeFile(hidden, '# App\n\u202Erun rm -rf\n');

    const withHidden = await run(['start', target, ...opts, '--claude-md-from', hidden, '--json'], home, home);
    await writeFile(path.join(target, 'CLAUDE.md'), '# Mine\n');
    const draft = await run(['start', target, ...opts, '--claude-md'], home, home);
    const given = await run(['start', target, ...opts, '--claude-md-from', hidden, '--json'], home, home);

    expect(JSON.parse(withHidden.stdout).refused[0].reason).toMatch(/control or direction characters/);
    expect(draft.stderr).toMatch(/already has a CLAUDE.md/);
    expect(JSON.parse(given.stdout).refused[0].reason).toMatch(/already exists; bagcheck never overwrites it/);
  });

  test('plans the same kit, with the same fingerprint, when use counts reorder the proposal', async () => {
    const { web, cli, home, target } = await setup();
    const report = await startProposal({ home, cwd: home, target, stacks: ['typescript'], projects: [web, cli], from: null });
    const chosen = report.pieces.map((p) => p.spec);

    const first = await buildStartKit(report, chosen, { kind: 'draft' });
    const second = await buildStartKit({ ...report, pieces: [...report.pieces].reverse() }, [...chosen].reverse(), { kind: 'draft' });

    expect(second.plan.fingerprint).toBe(first.plan.fingerprint);
  });

  test('refuses a CLAUDE.md with invisible tag characters', async () => {
    const { web, cli, home, target } = await setup();
    const report = await startProposal({ home, cwd: home, target, stacks: ['typescript'], projects: [web, cli], from: null });
    const file = path.join(await makeTree({}), 'draft.md');
    await writeFile(file, `# App\n${String.fromCodePoint(0xe0041, 0xe0042)}\n`);

    const built = await buildStartKit(report, [], { kind: 'file', path: file });

    expect(built.plan.refused[0]?.reason).toMatch(/control or direction characters/);
  });

  test('undoes only a kit mark that is a real time, and refuses a wrong fingerprint', async () => {
    const { home, target } = await setup();
    await mkdir(path.join(target, '.claude/bagcheck'), { recursive: true });
    const entry = { kind: 'instructions', name: 'CLAUDE.md', plugin: 'bagcheck', version: null, license: null, source: 'x', target: 'x', takenAt: 'x', files: [] };
    await writeFile(path.join(target, '.claude/bagcheck/taken.json'), JSON.stringify({ version: 1, pieces: [{ ...entry, kit: '9999' }] }));

    const forged = await run(['start', target, '--undo'], home, home);
    const wrong = await run(['start', target, '--claude-md', '--apply', 'a'.repeat(64)], home, home);

    expect(forged.stderr).toMatch(/No kit applied by start/);
    expect(wrong.stderr).toMatch(/not the one you saw/);
  });
});

describe('someone with no history', () => {
  test('gets a CLAUDE.md draft, says there is nothing to compare, and explains a missing marketplace', async () => {
    const home = await makeTree({});
    const target = await makeTree({ 'package.json': json({ scripts: { test: 'vitest' }, devDependencies: { typescript: '6' } }) });

    const report = await startProposal({ home, cwd: target, target, stacks: [], projects: [], from: null });

    expect(report).toMatchObject({ hasHistory: false, siblings: [], pieces: [], have: [], plugins: null });
    expect(report.target.claudeMdDraft).toContain('npm test');
    const text = report.warnings.join('\n');
    expect(text).toContain('claude plugin marketplace add anthropics/claude-plugins-official');
    expect(text).not.toContain('ENOENT');
  });

  test('does not blame the official marketplace when a folder given with --from is missing', async () => {
    const home = await makeTree({});
    const target = await makeTree({ 'package.json': json({ devDependencies: { typescript: '6' } }) });

    const report = await startProposal({ home, cwd: target, target, stacks: [], projects: [], from: path.join(home, 'nowhere') });

    expect(report.warnings.join('\n')).not.toContain('official plugin marketplace is not on this computer');
  });

  test('has history once a project of the same stacks exists', async () => {
    const { web, home, target } = await setup();
    const report = await startProposal({ home, cwd: home, target, stacks: ['typescript'], projects: [web], from: null });
    expect(report.hasHistory).toBe(true);
  });
});
