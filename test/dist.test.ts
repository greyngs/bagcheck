import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, test } from 'vitest';
import { STAMP_PREFIX, sourceHash } from '../scripts/source-hash.ts';

const root = path.resolve(import.meta.dirname, '..');

describe('plugin/dist/bagcheck.mjs', () => {
  test('was built from the current sources, so a git install runs the code in src/', async () => {
    const bundle = await readFile(path.join(root, 'plugin/dist/bagcheck.mjs'), 'utf8');
    const firstLine = bundle.slice(0, bundle.indexOf('\n'));

    expect(firstLine, 'run `npm run build` and commit plugin/dist/').toBe(`${STAMP_PREFIX}${await sourceHash(root)}`);
  });
});
