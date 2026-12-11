import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';

/** First line of `plugin/dist/bagcheck.mjs`, naming the sources it was built from. */
export const STAMP_PREFIX = '// bagcheck built from sources ';

/**
 * sha256 of every file under `src/` plus `package-lock.json`, in a fixed order. `plugin/dist/` is committed so a git install
 * needs no build; this hash lets a test refuse a bundle older than its sources.
 */
export async function sourceHash(root: string): Promise<string> {
  const entries = await readdir(path.join(root, 'src'), { recursive: true, withFileTypes: true });
  const files = entries
    .filter((e) => e.isFile())
    .map((e) => path.relative(root, path.join(e.parentPath, e.name)).split(path.sep).join('/'))
    .sort();
  const hash = createHash('sha256');
  for (const file of [...files, 'package-lock.json']) {
    hash.update(`${file}\0`);
    hash.update(await readFile(path.join(root, file)));
    hash.update('\0');
  }
  return hash.digest('hex');
}
