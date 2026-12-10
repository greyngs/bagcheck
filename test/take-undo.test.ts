import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, rename, stat, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, test } from 'vitest';
import { parseTakeArgs, run } from '../src/cli.ts';
import { applyPlan } from '../src/take/apply.ts';
import { buildPlan, parseSpec } from '../src/take/plan.ts';
import type { PieceSpec } from '../src/take/types.ts';
import { applyUndo, buildUndo } from '../src/take/undo.ts';
import { json, makeTree, skill } from './helpers.ts';

const spec = (text: string): PieceSpec => {
  const parsed = parseSpec(text);
  if ('error' in parsed) throw new Error(parsed.error);
  return parsed;
};

const plugin = () =>
  makeTree({
    '.claude-plugin/plugin.json': json({ name: 'kit', version: '1.0.0', license: 'MIT' }),
    'LICENSE': 'MIT\n',
    'skills/notes/SKILL.md': skill('notes', 'Write notes'),
    'hooks/hooks.json': json({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'sh "${CLAUDE_PLUGIN_ROOT}/hooks/done.sh"' }] }] } }),
    'hooks/done.sh': 'echo done\n',
    '.mcp.json': json({ mcpServers: { ctx: { command: 'npx', args: ['-y', '@acme/ctx'] } } }),
  });

const MINE_SERVER = { mcpServers: { mine: { command: 'x' } } };
const MINE_HOOK = { hooks: [{ type: 'command', command: 'say done' }] };

/** A project with its own server and hook, into which the skill, the hooks and the server were taken. */
async function taken(): Promise<string> {
  const project = await makeTree({ '.mcp.json': json(MINE_SERVER), '.claude/settings.local.json': json({ theme: 'dark', hooks: { Stop: [MINE_HOOK] } }) });
  const built = await buildPlan({ candidate: await plugin(), specs: ['skill:notes', 'hooks', 'mcp:ctx'].map(spec), scope: 'project', dir: project });
  expect(built.plan.refused).toEqual([]);
  await applyPlan(built, new Date(0));
  return project;
}

const undo = (project: string, ...specs: string[]) => buildUndo({ specs: specs.map(spec), scope: 'project', dir: project });
const readJson = async (file: string): Promise<unknown> => JSON.parse(await readFile(file, 'utf8'));
const exists = (file: string): Promise<boolean> => stat(file).then(
  () => true,
  () => false,
);

describe('take --undo', () => {
  test('removes what was taken and leaves what was there before', async () => {
    const project = await taken();

    const built = await undo(project, 'skill:notes', 'kit/hooks', 'mcp:ctx');
    await applyUndo(built);

    expect(built.plan.refused).toEqual([]);
    expect(await exists(path.join(project, '.claude/skills/notes'))).toBe(false);
    expect(await exists(path.join(project, '.claude/hooks/kit'))).toBe(false);
    expect(await readJson(path.join(project, '.mcp.json'))).toEqual(MINE_SERVER);
    expect(await readJson(path.join(project, '.claude/settings.local.json'))).toEqual({ theme: 'dark', hooks: { Stop: [MINE_HOOK] } });
    expect(await readJson(path.join(project, '.claude/bagcheck/taken.json'))).toEqual({ version: 1, pieces: [] });
    expect((await readdir(path.join(project, '.claude/bagcheck'))).filter((f) => f.startsWith('undo-'))).toEqual([]);
  });

  test('works through the command line with the fingerprint', async () => {
    const project = await taken();
    const args = ['take', '--undo', '--piece', 'skill:notes', '--to', project];
    const fingerprint = JSON.parse((await run([...args, '--json'], project)).stdout).fingerprint;

    const result = await run([...args, '--apply', fingerprint], project);

    expect(result.stdout).toMatch(/^Removed 2 files/);
    expect(await exists(path.join(project, '.claude/skills/notes/SKILL.md'))).toBe(false);
  });

  test('refuses a piece whose files changed since it was taken', async () => {
    const project = await taken();
    await writeFile(path.join(project, '.claude/skills/notes/SKILL.md'), 'my own notes\n');

    const built = await undo(project, 'skill:notes');

    expect(built.plan.refused[0]?.reason).toMatch(/changed since it was taken/);
    expect(built.plan.pieces).toEqual([]);
  });

  test('refuses a server or hooks changed since they were taken', async () => {
    const project = await taken();
    await writeFile(path.join(project, '.mcp.json'), json({ mcpServers: { ...MINE_SERVER.mcpServers, ctx: { command: 'mine-now' } } }));

    expect((await undo(project, 'mcp:ctx')).plan.refused[0]?.reason).toMatch(/server ctx .* changed since it was taken/);
  });

  test('never removes a file outside .claude that a record names, even with the right hash', async () => {
    const project = await makeTree({ 'notes.md': 'keep me\n' });
    const hash = createHash('sha256').update('keep me\n').digest('hex');
    const entry = { kind: 'skill', name: 'notes', plugin: 'kit', version: null, license: null, source: '/x', target: project, takenAt: '', files: [{ path: path.join(project, 'notes.md'), sha256: hash }] };
    await writeFile(path.join(await ensureDir(project, '.claude/bagcheck'), 'taken.json'), json({ version: 1, pieces: [entry] }));

    const built = await undo(project, 'skill:notes');

    expect(built.plan.refused[0]?.reason).toMatch(/not a piece file in .*\.claude; bagcheck removes nothing there/);
    expect(await readFile(path.join(project, 'notes.md'), 'utf8')).toBe('keep me\n');
  });

  test('never removes a file through a link inside .claude, nor one reached with ..', async () => {
    const outside = await makeTree({ 'victim.txt': 'keep me\n' });
    const project = await makeTree({ '.claude/skills/x': '' });
    await symlink(outside, path.join(project, '.claude/skills/l'));
    const hash = createHash('sha256').update('keep me\n').digest('hex');
    const record = (files: string[]) => json({ version: 1, pieces: [{ kind: 'skill', name: 'notes', plugin: 'kit', version: null, license: null, source: '/x', target: '', takenAt: '', files: files.map((f) => ({ path: f, sha256: hash })) }] });

    await writeFile(path.join(await ensureDir(project, '.claude/bagcheck'), 'taken.json'), record([path.join(project, '.claude/skills/l/victim.txt')]));
    expect((await undo(project, 'skill:notes')).plan.refused[0]?.reason).toMatch(/is a link/);
    await writeFile(path.join(project, '.claude/bagcheck/taken.json'), record([`${project}/.claude/skills/l/../../../${path.basename(outside)}/victim.txt`]));
    expect((await undo(project, 'skill:notes')).plan.refused[0]?.reason).toMatch(/not a piece file/);

    expect(await readFile(path.join(outside, 'victim.txt'), 'utf8')).toBe('keep me\n');
  });

  test('refuses files outside the piece folders and files named twice', async () => {
    const project = await taken();
    const ledgerFile = path.join(project, '.claude/bagcheck/taken.json');
    const ledger = (await readJson(ledgerFile)) as { pieces: Array<{ name: string; files: Array<{ path: string; sha256: string }> }> };
    const notes = ledger.pieces.find((p) => p.name === 'notes');
    const settings = path.join(project, '.claude/settings.local.json');
    const firstFile = notes?.files[0];
    if (notes === undefined || firstFile === undefined) throw new Error('no notes in the record');

    notes.files = [{ path: settings, sha256: 'x' }];
    await writeFile(ledgerFile, json(ledger));
    expect((await undo(project, 'skill:notes')).plan.refused[0]?.reason).toMatch(/not a piece file/);
    notes.files = [firstFile, firstFile];
    await writeFile(ledgerFile, json(ledger));
    expect((await undo(project, 'skill:notes')).plan.refused[0]?.reason).toMatch(/twice/);
  });

  test('refuses a project whose .claude is a link', async () => {
    const project = await taken();
    const real = path.join(project, 'real-claude');
    await rename(path.join(project, '.claude'), real);
    await symlink(real, path.join(project, '.claude'));

    await expect(undo(project, 'skill:notes')).rejects.toThrow(/is a link/);
  });

  test('never edits a config file other than the one it would have written', async () => {
    const project = await makeTree({ 'other.json': json({ mcpServers: { ctx: {} } }) });
    const entry = { kind: 'mcp', name: 'ctx', plugin: 'kit', version: null, license: null, source: '/x', target: '', takenAt: '', files: [], server: { file: path.join(project, 'other.json'), name: 'ctx', sha256: 'x', backup: null } };
    await writeFile(path.join(await ensureDir(project, '.claude/bagcheck'), 'taken.json'), json({ version: 1, pieces: [entry] }));

    expect((await undo(project, 'mcp:ctx')).plan.refused[0]?.reason).toMatch(/bagcheck edits nothing there/);
  });

  test('puts the files back when a config file changes during the undo', async () => {
    const project = await taken();
    const built = await undo(project, 'skill:notes', 'mcp:ctx');
    await writeFile(path.join(project, '.mcp.json'), json(MINE_SERVER));

    await expect(applyUndo(built)).rejects.toThrow(/changed since the plan/);

    expect(await exists(path.join(project, '.claude/skills/notes/SKILL.md'))).toBe(true);
    expect((await readJson(path.join(project, '.claude/bagcheck/taken.json')) as { pieces: unknown[] }).pieces).toHaveLength(3);
    expect((await readdir(path.join(project, '.claude/bagcheck'))).filter((f) => f.startsWith('undo-'))).toEqual([]);
  });

  test('stops when the record changed after the plan', async () => {
    const project = await taken();
    const built = await undo(project, 'skill:notes');
    await applyUndo(await undo(project, 'mcp:ctx'));

    await expect(applyUndo(built)).rejects.toThrow(/changed since the plan/);
  });

  test('names a piece that is not in the record', async () => {
    const project = await taken();

    expect((await undo(project, 'skill:other')).plan.refused[0]?.reason).toMatch(/nothing taken by that name/);
  });

  test('takes no folder', () => {
    expect(parseTakeArgs(['--undo', 'somewhere', '--piece', 'skill:notes', '--to', 'user'])).toEqual({ error: expect.stringMatching(/give no folder/) });
    expect(parseTakeArgs(['--undo', '--piece', 'skill:notes', '--to', 'user'])).toMatchObject({ undo: true, target: null });
  });
});

async function ensureDir(root: string, rel: string): Promise<string> {
  const dir = path.join(root, rel);
  await mkdir(dir, { recursive: true });
  return dir;
}
