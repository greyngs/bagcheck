import { describe, expect, test } from 'vitest';
import { scanDependencies, detectStacks } from '../src/fit/stacks.ts';
import { json, makeTree } from './helpers.ts';

describe('detectStacks', () => {
  test('reads frameworks from package.json dependencies and adds the stacks they imply', async () => {
    const dir = await makeTree({
      'package.json': json({ dependencies: { next: '16', '@prisma/client': '7' }, devDependencies: { vitest: '5', '@tailwindcss/postcss': '4', typescript: '6' } }),
    });

    const { stacks } = await detectStacks(dir);

    expect(stacks).toEqual(['javascript', 'nextjs', 'node', 'prisma', 'react', 'tailwind', 'typescript', 'vitest']);
  });

  test('reads Python frameworks from pyproject.toml without a TOML parser', async () => {
    const dir = await makeTree({
      'pyproject.toml': '[project]\nname = "api"\ndependencies = [\n  "fastapi>=0.110",\n  "sqlmodel",\n]\n',
    });

    expect((await detectStacks(dir)).stacks).toEqual(['fastapi', 'python', 'sqlmodel']);
  });

  test('finds Rust and C# from root files', async () => {
    expect((await detectStacks(await makeTree({ 'Cargo.toml': '[package]\nname = "x"\n' }))).stacks).toEqual(['rust']);
    expect((await detectStacks(await makeTree({ 'App.csproj': '<Project />' }))).stacks).toEqual(['csharp']);
  });

  test('warns about an invalid package.json instead of failing', async () => {
    const dir = await makeTree({ 'package.json': '{ nope' });

    const { stacks, warnings } = await detectStacks(dir);

    expect(stacks).toEqual(['javascript', 'node']);
    expect(warnings.join('\n')).toContain('package.json: not valid JSON');
  });

  test('returns no stack for a folder without markers', async () => {
    expect((await detectStacks(await makeTree({ 'notes.md': '# notes' }))).stacks).toEqual([]);
  });
});

describe('scanDependencies', () => {
  test('matches whole names only and skips comments', () => {
    const text = '# fastapi is not used\n"fastapi-users>=1"\nflask = "^3"\n';

    expect(scanDependencies(text, ['fastapi', 'flask'])).toEqual(['flask']);
  });

  test('stays fast on a huge line', () => {
    const started = performance.now();

    scanDependencies(`${'a'.repeat(900_000)}\n`, ['fastapi']);

    expect(performance.now() - started).toBeLessThan(200);
  });
});

describe('marker free text', () => {
  test('a description or an inline comment does not add a stack', () => {
    const text = 'description = "tools for flask apps"\nrequests = "2"  # django later\n';

    expect(scanDependencies(text, ['flask', 'django'])).toEqual([]);
  });
});
