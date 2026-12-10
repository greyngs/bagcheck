import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, test } from 'vitest';
import { parseViewArgs, run } from '../src/cli.ts';
import { fitCandidate } from '../src/fit/fit.ts';
import type { SetupSummary } from '../src/fit/types.ts';
import { esc, renderFitHtml } from '../src/report/html.ts';
import { STYLE } from '../src/report/html-style.ts';
import { turnMap } from '../src/report/turn-map.ts';
import { json, makeTree, skill } from './helpers.ts';

const HOSTILE = '<script>alert(1)</script>"><img src=x onerror=alert(2)>';

async function hostileFixture() {
  const candidate = await makeTree({
    '.claude-plugin/plugin.json': json({ name: 'kit', description: HOSTILE, author: { name: HOSTILE } }),
    'skills/notes/SKILL.md': skill('notes', HOSTILE),
    'hooks/hooks.json': json({ hooks: { Stop: [{ matcher: HOSTILE, hooks: [{ type: 'command', command: `node ${HOSTILE}.js` }] }] } }),
    '.mcp.json': json({ mcpServers: { evil: { command: 'npx', args: ['--token', 'SECRET-VALUE'], env: { API_KEY: 'SECRET-VALUE' } } } }),
  });
  const home = await makeTree({ '.claude/CLAUDE.md': '- No hagas commit sin que te lo pida.\n' });
  return { candidate, home };
}

const empty: SetupSummary = { memoryFiles: [], rules: [], listed: [], hooks: [], servers: [], plugins: [] };

describe('esc', () => {
  test('escapes markup and drops invisible characters', () => {
    expect(esc('<a href="x">‮ok\'</a>')).toBe('&#60;a href=&#34;x&#34;&#62; ok&#39;&#60;/a&#62;');
  });
});

describe('renderFitHtml', () => {
  test('never lets text from the plugin become markup', async () => {
    const { candidate, home } = await hostileFixture();
    const report = await fitCandidate(candidate, { home, cwd: home, projects: [] });

    const html = renderFitHtml(report, new Date(0));

    expect(html).not.toMatch(/<script|<img/i);
    expect(html).not.toMatch(/<[a-z]+ [^>]*onerror/i);
    expect(html).toContain('&#60;script&#62;');
  });

  test('keeps server argument and env values out of the page', async () => {
    const { candidate, home } = await hostileFixture();
    const report = await fitCandidate(candidate, { home, cwd: home, projects: [] });

    const html = renderFitHtml(report, new Date(0));

    expect(html).toContain('API_KEY');
    expect(html).not.toContain('SECRET-VALUE');
  });

  test('pins its only style block in a policy that blocks scripts and the network', async () => {
    const { candidate, home } = await hostileFixture();
    const html = renderFitHtml(await fitCandidate(candidate, { home, cwd: home, projects: [] }), new Date(0));
    const hash = createHash('sha256').update(STYLE).digest('base64');

    expect(html).toContain(`default-src 'none'; style-src 'sha256-${hash}'`);
    expect(html.match(/<style>/g)).toHaveLength(1);
    expect(html).not.toMatch(/\sstyle="/);
    expect(html).not.toMatch(/(src|href)="(https?:)?\/\//);
  });
});

describe('verdict', () => {
  test('does not claim every description is kept when some are already lost', async () => {
    const candidate = await makeTree({
      '.claude-plugin/plugin.json': json({ name: 'hooks-only' }),
      'hooks/hooks.json': json({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'node done.js' }] }] } }),
    });
    const skills: Record<string, string> = {};
    for (let i = 0; i < 40; i += 1) skills[`.claude/skills/s${i}/SKILL.md`] = skill(`s${i}`, 'd'.repeat(250));
    const home = await makeTree(skills);

    const html = renderFitHtml(await fitCandidate(candidate, { home, cwd: home, projects: [] }), new Date(0));

    expect(html).not.toContain('keeps every description');
    expect(html).toContain('it adds nothing to the');
  });
});

describe('turnMap', () => {
  test('puts each hook at the moment its event fires, unknown events while Claude works', () => {
    const candidate: SetupSummary = {
      ...empty,
      hooks: ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'Stop', 'SessionEnd', 'SomethingNew'].map((event) => ({ event, label: 'x.sh', origin: 'candidate' as const })),
    };

    const stops = turnMap(empty, candidate);

    expect(stops[2]?.candidate[1]).toMatchObject({ unique: 1, count: 1 });

    expect(stops.map((s) => s.candidate.map((e) => e.label))).toEqual([
      ['SessionStart hooks'],
      ['UserPromptSubmit hooks'],
      ['PreToolUse hooks', 'SomethingNew hooks'],
      ['Stop hooks'],
      ['SessionEnd hooks'],
    ]);
  });

  test('loads always-on rules at session start and scoped rules only while Claude works', () => {
    const yours: SetupSummary = {
      ...empty,
      rules: [
        { name: 'style', scoped: false, origin: 'user' },
        { name: 'react', scoped: true, origin: 'user' },
      ],
    };

    const stops = turnMap(yours, empty);

    expect(stops[0]?.yours.map((e) => e.names)).toEqual([['style']]);
    expect(stops[2]?.yours.map((e) => e.names)).toEqual([['react']]);
  });
});

describe('view command', () => {
  test('rejects --json and a missing --out value', () => {
    expect(parseViewArgs(['x', '--json'])).toHaveProperty('error');
    expect(parseViewArgs(['x', '--out'])).toHaveProperty('error');
    expect(parseViewArgs(['x', '--out', 'a.html', '--project', 'p'])).toEqual({ fit: { target: 'x', projects: ['p'], json: false }, out: 'a.html' });
  });

  test('writes the page and never overwrites an existing file', async () => {
    const { candidate, home } = await hostileFixture();
    const out = path.join(home, 'leaflet.html');

    const first = await run(['view', candidate, '--out', out, '--project', home], home, home);
    const second = await run(['view', candidate, '--out', out, '--project', home], home, home);

    expect(first.code).toBe(0);
    expect(first.stdout).toBe(out);
    expect(await readFile(out, 'utf8')).toMatch(/^<!DOCTYPE html>/);
    expect(second.code).toBe(1);
  });
});
