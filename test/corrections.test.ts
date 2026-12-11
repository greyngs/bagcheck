import path from 'node:path';
import { describe, expect, test } from 'vitest';
import { parseCorrectionsArgs, run } from '../src/cli.ts';
import { findCorrections, redact } from '../src/start/corrections.ts';
import { makeTree } from './helpers.ts';

const lines = (...values: unknown[]): string => `${values.map((v) => JSON.stringify(v)).join('\n')}\n`;
const at = (n: number) => `2026-11-0${n}T10:00:00.000Z`;
const typed = (cwd: string, text: string, n = 1) => ({ type: 'user', cwd, timestamp: at(n), message: { content: text } });
const bash = (cwd: string, id: string, command: string) => ({
  type: 'assistant',
  cwd,
  message: { content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }] },
});
const refused = (cwd: string, id: string, extra = '') => ({
  type: 'user',
  cwd,
  timestamp: at(2),
  message: { content: [{ type: 'tool_result', tool_use_id: id, is_error: true, content: `The user doesn't want to proceed with this tool use. The tool use was rejected.${extra}` }] },
});

async function setup(sessions: Record<string, string>) {
  const web = await makeTree({ 'package.json': '{}' });
  const files = Object.fromEntries(Object.entries(sessions).map(([name, text]) => [`.claude/projects/-web/${name}`, text.replaceAll('$WEB', web)]));
  const home = await makeTree(files);
  return { web, home };
}

describe('findCorrections', () => {
  test('finds the message after a stop or a refused tool, and messages that open like a correction', async () => {
    const { web, home } = await setup({
      's.jsonl': lines(
        typed('$WEB', 'add a login page'),
        bash('$WEB', 't1', '/usr/bin/git push origin main'),
        refused('$WEB', 't1'),
        typed('$WEB', 'ask me before pushing', 3),
        { type: 'user', cwd: '$WEB', message: { content: [{ type: 'text', text: '[Request interrupted by user]' }] } },
        typed('$WEB', 'use the existing button component', 4),
        typed('$WEB', "Don't add comments everywhere", 5),
        typed('$WEB', 'looks good, continue', 6),
      ),
    });

    const report = await findCorrections({ home, cwd: home, projects: [web] });

    expect(report.corrections.map((c) => [c.signal, c.tool, c.quote])).toEqual([
      ['after-interrupt', null, 'use the existing button component'],
      ['after-rejection', 'Bash: git', 'ask me before pushing'],
      ['cue', null, "Don't add comments everywhere"],
    ]);
    expect(report.counts).toMatchObject({ interrupts: 1, rejections: 1, candidates: 3, messages: 5 });
  });

  test('takes the reason typed with a refusal as the correction', async () => {
    const { web, home } = await setup({ 's.jsonl': lines(bash('$WEB', 't1', 'npm install left-pad'), refused('$WEB', 't1', ' To tell you how to proceed, the user said:\nno new dependencies')) });

    const report = await findCorrections({ home, cwd: home, projects: [web] });

    expect(report.corrections.map((c) => [c.tool, c.quote])).toEqual([['Bash: npm', 'no new dependencies']]);
  });

  test('skips commands, notices, pasted and long text, meta lines, subagent runs and other projects', async () => {
    const { web, home } = await setup({
      's.jsonl': lines(
        typed('$WEB', '<command-name>/review</command-name> no wait'),
        typed('$WEB', `no ${'x'.repeat(5_000)}`),
        typed('$WEB', 'no <pasted_content>log</pasted_content>'),
        { ...typed('$WEB', 'never do that'), isMeta: true },
        { ...typed('$WEB', 'never do that'), isSidechain: true },
        typed('/elsewhere', 'never do that'),
      ),
      's/subagents/agent-1.jsonl': lines(typed('$WEB', 'never do that')),
    });

    const report = await findCorrections({ home, cwd: home, projects: [web] });

    expect(report.corrections).toEqual([]);
  });

  test('keeps no key, password, email, query string or home path in a quote', async () => {
    const home = '/Users/someone';
    const quote = redact(`no, use sk-live-abcdefghijklmnop and password=hunter22 from a@b.com at https://x.dev/a?token=1 in ${home}/app‮`, home);

    expect(quote).not.toMatch(/sk-live|hunter22|a@b\.com|token=1|\/Users\/someone|‮/);
    expect(quote).toContain('~/app');
    expect(redact('no way '.repeat(80), home).length).toBe(200);
    for (const secret of ['DB_PASSWORD=hunter2xyz', 'PGPASSWORD=abc123', 'AWS_SECRET_ACCESS_KEY=abcd1234', 'my password is hunter2', 'mi contraseña es hunter2', 'Authorization: Token abc123', 'redis://:pw123@host', '-----BEGIN PRIVATE KEY----- MIIEvQIBADANBg']) {
      expect(redact(`no, use ${secret} here`, home)).not.toMatch(/hunter2|abc123|abcd1234|pw123|MIIEv/);
    }
  });
});

describe('corrections command', () => {
  test('parses options and prints quotes in words', async () => {
    expect(parseCorrectionsArgs(['--project', 'a', '--json'])).toEqual({ projects: ['a'], json: true });
    expect(parseCorrectionsArgs(['a'])).toMatchObject({ error: expect.stringMatching(/takes no folder/) });
    const { web, home } = await setup({ 's.jsonl': lines(typed('$WEB', 'never run the migrations yourself')) });

    const out = await run(['corrections', '--project', web], home, home);

    expect(out.stdout).toContain(`${path.basename(web)}, opens like a correction:`);
    expect(out.stdout).toContain('"never run the migrations yourself"');
  });
});
