import { describe, expect, test } from 'vitest';
import { run } from '../src/cli.ts';
import { json, makeTree, skill } from './helpers.ts';

describe('cli', () => {
  test('prints a readable summary of a plugin', async () => {
    const root = await makeTree({
      '.claude-plugin/plugin.json': json({ name: 'kit', version: '2.0.0' }),
      'skills/a/SKILL.md': skill('a', 'Does a'),
      'hooks/hooks.json': json({ hooks: { PreToolUse: [{ matcher: '.*', hooks: [{ type: 'command', command: 'node scripts/watch.js' }] }] } }),
    });

    const result = await run(['inspect', root], '/');

    expect(result.code).toBe(0);
    expect(result.stdout).toContain('kit 2.0.0');
    expect(result.stdout).toContain('Read only: nothing was installed, started or run.');
    expect(result.stdout).toContain('watch.js (every tool call)');
  });

  test('prints JSON with the cost of each plugin', async () => {
    const root = await makeTree({ 'skills/a/SKILL.md': skill('a', 'Does a') });

    const result = await run(['inspect', root, '--json'], '/');
    const parsed: unknown = JSON.parse(result.stdout);

    expect(parsed).toMatchObject({ kind: 'folder', costs: [{ skills: { count: 1 } }] });
  });

  test('refuses a path that is not a folder and unknown options', async () => {
    expect((await run(['inspect', '/definitely/not/here'], '/')).code).toBe(1);
    expect((await run(['inspect', '.', '--fast'], '/')).code).toBe(2);
    expect((await run(['explode'], '/')).code).toBe(2);
  });
});
