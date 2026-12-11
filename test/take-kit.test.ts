import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, test } from 'vitest';
import { renderTakePlan } from '../src/report/take-text.ts';
import { applyPlan } from '../src/take/apply.ts';
import { buildKitPlan, parseSpec } from '../src/take/plan.ts';
import { removalProblem } from '../src/take/undo.ts';
import type { PieceSpec } from '../src/take/types.ts';
import { json, makeTree, skill } from './helpers.ts';

const spec = (text: string): PieceSpec => {
  const parsed = parseSpec(text);
  if ('error' in parsed) throw new Error(parsed.error);
  return parsed;
};

const plugin = (name: string, files: Record<string, string>) =>
  makeTree({ '.claude-plugin/plugin.json': json({ name, version: '1.0.0', license: 'MIT' }), LICENSE: 'MIT\n', ...files });

async function twoPlugins() {
  const a = await plugin('a', {
    'skills/notes/SKILL.md': skill('notes', 'Take notes.'),
    '.mcp.json': json({ mcpServers: { docs: { type: 'http', url: 'https://docs.example.dev/mcp' } } }),
  });
  const b = await plugin('b', {
    'agents/reviewer.md': '---\nname: reviewer\ndescription: Reviews code.\n---\nReview.\n',
    '.mcp.json': json({ mcpServers: { issues: { type: 'http', url: 'https://issues.example.dev/mcp' } } }),
  });
  return { a, b };
}

describe('take: a kit from several folders', () => {
  test('plans pieces from two folders as one plan, editing .mcp.json once', async () => {
    const { a, b } = await twoPlugins();
    const project = await makeTree({});

    const { plan } = await buildKitPlan({
      sources: [{ candidate: a, specs: [spec('skill:notes'), spec('mcp:docs')] }, { candidate: b, specs: [spec('agent:reviewer'), spec('mcp:issues')] }],
      scope: 'project',
      dir: project,
    });

    expect(plan.refused).toEqual([]);
    expect(plan.pieces.map((p) => [p.kind, p.name, p.plugin])).toEqual([['skill', 'notes', 'a'], ['mcp', 'docs', 'a'], ['agent', 'reviewer', 'b'], ['mcp', 'issues', 'b']]);
    expect(plan.sources).toHaveLength(2);
    expect(plan.configEdits).toHaveLength(1);
    expect(plan.configEdits[0]?.changes).toEqual(['server docs', 'server issues']);
    expect(renderTakePlan(plan)).toMatch(/^Plan to take pieces from these folders, all or none:\n {2}- /);
  });

  test('refuses a piece that would land where another folder\'s piece goes, naming its folder', async () => {
    const a = await plugin('a', { 'skills/notes/SKILL.md': skill('notes', 'Take notes.') });
    const b = await plugin('b', { 'skills/notes/SKILL.md': skill('notes', 'Other notes.') });

    const { plan } = await buildKitPlan({ sources: [{ candidate: a, specs: [spec('skill:notes')] }, { candidate: b, specs: [spec('skill:notes')] }], scope: 'project', dir: await makeTree({}) });

    expect(plan.pieces).toHaveLength(1);
    expect(plan.refused[0]?.spec).toContain(': skill:notes');
    expect(plan.refused[0]?.reason).toMatch(/same place as .*: skill:notes/);
  });

  test('applies all of it, recording each piece with its own folder, or none of it', async () => {
    const { a, b } = await twoPlugins();
    const project = await makeTree({});
    const built = await buildKitPlan({ sources: [{ candidate: a, specs: [spec('skill:notes')] }, { candidate: b, specs: [spec('agent:reviewer')] }], scope: 'project', dir: project });

    await applyPlan(built, new Date(0));

    const record = JSON.parse(await readFile(path.join(project, '.claude/bagcheck/taken.json'), 'utf8'));
    expect(record.pieces.map((p: { name: string; source: string }) => [p.name, path.basename(p.source)])).toEqual([['notes', path.basename(a)], ['reviewer', path.basename(b)]]);

    // A second project where the second piece's file appears after planning: nothing of the kit stays.
    const other = await makeTree({});
    const again = await buildKitPlan({ sources: [{ candidate: a, specs: [spec('skill:notes')] }, { candidate: b, specs: [spec('agent:reviewer')] }], scope: 'project', dir: other });
    await mkdir(path.join(other, '.claude/agents'), { recursive: true });
    await writeFile(path.join(other, '.claude/agents/reviewer.md'), 'mine\n');
    await expect(applyPlan(again, new Date(0))).rejects.toThrow();
    expect(await readdir(path.join(other, '.claude'))).toEqual(['agents']);
  });

  test('a refused piece leaves no entry behind in a shared settings file', async () => {
    const hooks = (command: string) => json({ hooks: { Stop: [{ hooks: [{ type: 'command', command }] }] } });
    const first = await plugin('kit', { 'hooks/hooks.json': hooks('echo first') });
    const second = await plugin('kit', { 'hooks/hooks.json': hooks('echo second') });
    const third = await plugin('other', { 'hooks/hooks.json': hooks('echo third') });
    const project = await makeTree({});

    const built = await buildKitPlan({ sources: [first, second, third].map((candidate) => ({ candidate, specs: [spec('hooks')] })), scope: 'project', dir: project });
    await applyPlan(built, new Date(0));

    expect(built.plan.refused.map((r) => r.reason)).toEqual([expect.stringMatching(/same place as/)]);
    const settings = await readFile(path.join(project, '.claude/settings.local.json'), 'utf8');
    expect(settings).toContain('echo first');
    expect(settings).toContain('echo third');
    expect(settings).not.toContain('echo second');
  });

  test('refuses the same folder twice and an empty kit', async () => {
    const { a } = await twoPlugins();
    const dir = await makeTree({});
    await expect(buildKitPlan({ sources: [{ candidate: a, specs: [spec('skill:notes')] }, { candidate: a, specs: [spec('mcp:docs')] }], scope: 'project', dir })).rejects.toThrow(/named twice/);
    await expect(buildKitPlan({ sources: [], scope: 'project', dir })).rejects.toThrow(/at least one folder/);
  });
});

describe('take: a kit CLAUDE.md', () => {
  test('lets a record remove only <project>/.claude/CLAUDE.md as a kit\'s CLAUDE.md, and only in a project', async () => {
    const project = await makeTree({ '.claude/CLAUDE.md': '# x\n', '.claude/settings.json': '{}' });
    const base = path.join(project, '.claude');

    expect(await removalProblem(base, path.join(base, 'CLAUDE.md'), 'project', 'instructions')).toBeNull();
    expect(await removalProblem(base, path.join(base, 'CLAUDE.md'), 'user', 'instructions')).toMatch(/not a piece file/);
    expect(await removalProblem(base, path.join(base, 'settings.json'), 'project', 'instructions')).toMatch(/not a piece file/);
    expect(await removalProblem(base, path.join(base, 'CLAUDE.md'), 'project', 'skill')).toMatch(/not a piece file/);
    expect(await removalProblem(base, path.join(project, 'CLAUDE.md'), 'project', 'instructions')).toMatch(/not a piece file/);
  });

  test('plans a CLAUDE.md only for a project, never a key or an empty one', async () => {
    const dir = await makeTree({});
    await expect(buildKitPlan({ sources: [], scope: 'user', dir, instructions: '# x\n' })).rejects.toThrow(/only planned for a project/);
    const keyed = await buildKitPlan({ sources: [], scope: 'project', dir, instructions: '# x\nAPI_KEY=sk-live-abcdefghijklmnopqrstuvwx\n' });
    const empty = await buildKitPlan({ sources: [], scope: 'project', dir, instructions: '' });
    expect(keyed.plan.refused[0]?.reason).toMatch(/key or token/);
    expect(empty.plan.refused[0]?.reason).toMatch(/empty/);
  });
});
