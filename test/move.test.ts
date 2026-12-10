import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, test } from 'vitest';
import { parseMoveArgs, run } from '../src/cli.ts';
import { applyMove, applyMoveUndo } from '../src/move/apply.ts';
import { buildMove, buildMoveUndo, parseMoveSpec, type MoveSpec } from '../src/move/plan.ts';
import { json, link, makeTree, skill } from './helpers.ts';

const spec = (text: string): MoveSpec => {
  const parsed = parseMoveSpec(text);
  if ('error' in parsed) throw new Error(parsed.error);
  return parsed;
};

const exists = (file: string): Promise<boolean> => stat(file).then(
  () => true,
  () => false,
);

const NOTES = skill('notes', 'Write notes');
const RUST = '# Rust\nUse clippy.\n';

async function setup(): Promise<{ home: string; a: string; b: string }> {
  const home = await makeTree({
    '.claude/skills/notes/SKILL.md': NOTES,
    '.claude/skills/notes/ref/extra.md': 'extra\n',
    '.claude/rules/lang/rust.md': RUST,
  });
  return { home, a: await makeTree({ 'README.md': 'a\n' }), b: await makeTree({ 'README.md': 'b\n' }) };
}

const move = (home: string, projects: string[], ...specs: string[]) => buildMove({ home, specs: specs.map(spec), projects });

describe('move', () => {
  test('copies pieces into each project and sets the originals aside, then undo puts all back', async () => {
    const { home, a, b } = await setup();

    const built = await move(home, [a, b], 'skill:notes', 'rule:lang/rust');
    await applyMove(built, new Date(0));

    expect(built.plan.refused).toEqual([]);
    for (const project of [a, b]) {
      expect(await readFile(path.join(project, '.claude/skills/notes/SKILL.md'), 'utf8')).toBe(NOTES);
      expect(await readFile(path.join(project, '.claude/rules/lang/rust.md'), 'utf8')).toBe(RUST);
    }
    expect(await exists(path.join(home, '.claude/skills/notes'))).toBe(false);
    expect(await exists(path.join(home, '.claude/rules/lang/rust.md'))).toBe(false);
    expect(await readFile(path.join(built.plan.aside, 'skills/notes/ref/extra.md'), 'utf8')).toBe('extra\n');

    const undo = await buildMoveUndo({ home, specs: [spec('skill:notes'), spec('rule:lang/rust')] });
    await applyMoveUndo(undo);

    expect(undo.plan.refused).toEqual([]);
    expect(await readFile(path.join(home, '.claude/skills/notes/SKILL.md'), 'utf8')).toBe(NOTES);
    expect(await readFile(path.join(home, '.claude/rules/lang/rust.md'), 'utf8')).toBe(RUST);
    expect(await exists(path.join(a, '.claude/skills/notes'))).toBe(false);
    expect(await exists(path.join(b, '.claude/rules/lang/rust.md'))).toBe(false);
    expect(await exists(built.plan.aside)).toBe(false);
    expect(JSON.parse(await readFile(path.join(home, '.claude/bagcheck/moved.json'), 'utf8'))).toEqual({ version: 1, serial: 1, moves: [] });
  });

  test('only sets a piece aside with --to none', async () => {
    const { home } = await setup();
    const args = ['move', '--piece', 'skill:notes', '--to', 'none'];
    const fingerprint = JSON.parse((await run([...args, '--json'], home, home)).stdout).fingerprint;

    const result = await run([...args, '--apply', fingerprint], home, home);

    expect(result.stdout).toMatch(/^Wrote 0 copies and set 2 files aside/);
    expect(await exists(path.join(home, '.claude/skills/notes'))).toBe(false);
  });

  test('never overwrites a piece a project already has', async () => {
    const { home, a } = await setup();
    await mkdir(path.join(a, '.claude/skills/notes'), { recursive: true });
    await writeFile(path.join(a, '.claude/skills/notes/SKILL.md'), 'mine\n');

    const built = await move(home, [a], 'skill:notes');

    expect(built.plan.refused[0]?.reason).toMatch(/already exists; bagcheck never overwrites/);
    expect(built.plan.pieces).toEqual([]);
  });

  test('refuses a piece with a link inside, and a project whose .claude is a link', async () => {
    const { home, a } = await setup();
    const elsewhere = await makeTree({ 'x.md': 'x\n' });
    await link(home, '.claude/skills/notes/linked.md', path.join(elsewhere, 'x.md'));
    expect((await move(home, [a], 'skill:notes')).plan.refused[0]?.reason).toMatch(/is a link; move this piece by hand/);

    const b = await makeTree({});
    await link(b, '.claude', elsewhere);
    expect((await move(home, [b], 'rule:lang/rust')).plan.refused[0]?.reason).toMatch(/is a link/);
  });

  test('keeps a piece that looks like it holds a key out of projects', async () => {
    const { home, a } = await setup();
    await writeFile(path.join(home, '.claude/rules/lang/rust.md'), 'token ghp_abcdefghijklmnopqrstuvwxyz123456\n');

    expect((await move(home, [a], 'rule:lang/rust')).plan.refused[0]?.reason).toMatch(/looks like it holds a key/);
    expect((await move(home, [], 'rule:lang/rust')).plan.refused).toEqual([]);
  });

  test('stops when a piece changed after the plan, and leaves everything as it was', async () => {
    const { home, a } = await setup();
    const built = await move(home, [a], 'skill:notes', 'rule:lang/rust');
    await writeFile(path.join(home, '.claude/rules/lang/rust.md'), 'changed\n');

    await expect(applyMove(built, new Date(0))).rejects.toThrow(/changed since the plan/);

    expect(await readFile(path.join(home, '.claude/skills/notes/SKILL.md'), 'utf8')).toBe(NOTES);
    expect(await exists(path.join(a, '.claude'))).toBe(false);
    expect(await exists(path.join(home, '.claude/bagcheck'))).toBe(false);
  });

  test('undo refuses a copy changed in a project, and a record that points outside', async () => {
    const { home, a } = await setup();
    await applyMove(await move(home, [a], 'rule:lang/rust'), new Date(0));
    await writeFile(path.join(a, '.claude/rules/lang/rust.md'), 'my edits\n');
    expect((await buildMoveUndo({ home, specs: [spec('rule:lang/rust')] })).plan.refused[0]?.reason).toMatch(/changed since it was copied/);

    const record = path.join(home, '.claude/bagcheck/moved.json');
    const forged = JSON.parse(await readFile(record, 'utf8'));
    forged.moves[0].copies[0].files[0].path = path.join(a, 'README.md');
    await writeFile(record, json(forged));
    expect((await buildMoveUndo({ home, specs: [spec('rule:lang/rust')] })).plan.refused[0]?.reason).toMatch(/not a piece file|not a copy of this piece/);
    expect(await readFile(path.join(a, 'README.md'), 'utf8')).toBe('a\n');
  });

  test('undoes a skill by its folder name, and a later move of it gets a new aside folder', async () => {
    const home = await makeTree({ '.claude/skills/notes/SKILL.md': skill('note-taker', 'Write notes'), '.claude/skills/notes/a/first.md': 'a\n' });
    const first = await buildMove({ home, specs: [spec('skill:notes')], projects: [] });
    await applyMove(first, new Date(0));
    await applyMoveUndo(await buildMoveUndo({ home, specs: [spec('skill:notes')] }));
    expect(await exists(path.join(home, '.claude/skills/notes/SKILL.md'))).toBe(true);

    const again = await buildMove({ home, specs: [spec('skill:note-taker')], projects: [] });

    expect(again.plan.aside).not.toBe(first.plan.aside);
    await applyMove(again, new Date(0));
    expect(await exists(path.join(again.plan.aside, 'skills/notes/SKILL.md'))).toBe(true);
  });

  test('refuses a name two pieces answer to', async () => {
    const home = await makeTree({ '.claude/rules/rust.md': RUST, '.claude/rules/lang/rust.md': RUST });

    expect((await buildMove({ home, specs: [spec('rule:rust')], projects: [] })).plan.refused[0]?.reason).toMatch(/several pieces match/);
    expect((await buildMove({ home, specs: [spec('rule:lang/rust')], projects: [] })).plan.refused).toEqual([]);
  });

  test('keeps files named like secrets out of projects', async () => {
    const { home, a } = await setup();
    await writeFile(path.join(home, '.claude/skills/notes/.env'), 'DB_PASSWORD=x\n');

    expect((await move(home, [a], 'skill:notes')).plan.refused[0]?.reason).toMatch(/named like a file that holds secrets/);
  });

  test('undo never touches another .claude, nor reads a set-aside file through a link', async () => {
    const { home, a } = await setup();
    await writeFile(path.join(home, '.claude/rules/mine.md'), RUST);
    await applyMove(await move(home, [a], 'rule:lang/rust'), new Date(0));
    const record = path.join(home, '.claude/bagcheck/moved.json');
    const original = await readFile(record, 'utf8');

    const toHome = JSON.parse(original);
    toHome.moves[0].copies[0] = { project: home, files: [{ path: path.join(home, '.claude/rules/mine.md'), sha256: toHome.moves[0].files[0].sha256 }] };
    await writeFile(record, json(toHome));
    expect((await buildMoveUndo({ home, specs: [spec('rule:lang/rust')] })).plan.refused[0]?.reason).toMatch(/not a project folder/);

    const elsewhere = JSON.parse(original);
    elsewhere.moves[0].copies[0].files[0].path = path.join(a, '.claude/rules/other.md');
    await writeFile(record, json(elsewhere));
    expect((await buildMoveUndo({ home, specs: [spec('rule:lang/rust')] })).plan.refused[0]?.reason).toMatch(/not a copy of this piece/);

    const outside = await makeTree({ 'rules/lang/rust.md': RUST });
    const linked = JSON.parse(original);
    linked.moves[0].files[0].aside = path.join(home, '.claude/bagcheck/aside/l/rules/lang/rust.md');
    await link(home, '.claude/bagcheck/aside/l', outside);
    await writeFile(record, json(linked));
    expect((await buildMoveUndo({ home, specs: [spec('rule:lang/rust')] })).plan.refused[0]?.reason).toMatch(/is a link/);
    expect(await readFile(path.join(home, '.claude/rules/mine.md'), 'utf8')).toBe(RUST);
    expect(await readFile(path.join(outside, 'rules/lang/rust.md'), 'utf8')).toBe(RUST);
  });

  test('names a missing piece and parses its options', async () => {
    const { home, a } = await setup();
    expect((await move(home, [a], 'agent:nope')).plan.refused[0]?.reason).toMatch(/no agent named nope/);
    expect(parseMoveSpec('rule:../x')).toEqual({ error: expect.stringMatching(/Not a piece/) });
    expect(parseMoveArgs(['--piece', 'skill:notes'])).toEqual({ error: expect.stringMatching(/--to none/) });
    expect(parseMoveArgs(['--undo', '--piece', 'skill:notes', '--to', 'x'])).toEqual({ error: expect.stringMatching(/give no --to/) });
    expect(await readdir(a)).toEqual(['README.md']);
  });
});
