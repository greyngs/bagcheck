import { mkdir, symlink } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, test } from 'vitest';
import { projectOf, realFolders, usesByProject } from '../src/review/by-project.ts';
import type { UsageKey } from '../src/review/usage.ts';
import { makeTree } from './helpers.ts';

const usageOf = (entries: Array<[UsageKey, Array<[string, number]>]>) => ({ uses: new Map(entries.map(([k, v]) => [k, new Map(v)])) });

describe('usesByProject', () => {
  test('counts each call for the project its session ran in, subfolders included', () => {
    const usage = usageOf([['agent:reviewer', [['/w/money', 3], ['/w/money/web', 2], ['/w/engage', 1]]]]);

    const byProject = usesByProject(usage, ['/w/money', '/w/engage'], new Map());

    expect(Object.fromEntries(byProject.get('agent:reviewer') ?? [])).toEqual({ '/w/money': 5, '/w/engage': 1 });
  });

  test('counts sessions outside every project, or with no folder, under the empty key', () => {
    const usage = usageOf([['listed:commit', [['/tmp/scratch', 2], ['', 1], ['/w/moneybox', 4]]]]);

    const byProject = usesByProject(usage, ['/w/money'], new Map());

    // /w/moneybox only shares a prefix with /w/money: it is not inside it.
    expect(Object.fromEntries(byProject.get('listed:commit') ?? [])).toEqual({ '': 7 });
  });

  test('credits a project nested in another to the nested one', () => {
    expect(projectOf('/w/mono/apps/site/src', ['/w/mono', '/w/mono/apps/site'])).toBe('/w/mono/apps/site');
    expect(projectOf('/w/mono/lib', ['/w/mono', '/w/mono/apps/site'])).toBe('/w/mono');
    expect(projectOf('', ['/w/mono'])).toBeUndefined();
    expect(projectOf('/anything', ['/'])).toBe('/');
  });

  test('matches a session recorded through a link to the project\'s real path', async () => {
    const root = await makeTree({ 'real/app/package.json': '{}' });
    await mkdir(path.join(root, 'links'));
    await symlink(path.join(root, 'real/app'), path.join(root, 'links/app'));
    const linked = path.join(root, 'links/app');
    const usage = usageOf([['mcp:docs', [[linked, 2]]]]);

    const real = await realFolders(usage);
    const byProject = usesByProject(usage, [real.get(linked) ?? ''], real);

    expect([...(byProject.get('mcp:docs')?.values() ?? [])]).toEqual([2]);
    expect(real.get(linked)).not.toBe(linked);
  });
});
