import { build } from 'esbuild';
import path from 'node:path';
import { STAMP_PREFIX, sourceHash } from './source-hash.ts';

const root = path.resolve(import.meta.dirname, '..');
const stamp = `${STAMP_PREFIX}${await sourceHash(root)}`;

await build({
  entryPoints: [path.join(root, 'src/cli.ts')],
  outfile: path.join(root, 'plugin/dist/bagcheck.mjs'),
  bundle: true,
  minify: true,
  platform: 'node',
  format: 'esm',
  target: 'node24',
  legalComments: 'none',
  banner: { js: `${stamp}\nimport { createRequire } from 'node:module'; const require = createRequire(import.meta.url);` },
  logLevel: 'info',
});
