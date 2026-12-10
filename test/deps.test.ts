import { describe, expect, test } from 'vitest';
import { asText, importCandidates, jsImports, pluginRootRefs, rewriteRootRefs } from '../src/take/deps.ts';

describe('plugin root references', () => {
  test('finds paths in both forms and drops sentence punctuation', () => {
    const text = 'Run ${CLAUDE_PLUGIN_ROOT}/scripts/a.sh. Or $CLAUDE_PLUGIN_ROOT/b.md-style, see ${CLAUDE_PLUGIN_ROOT}/docs/';

    expect(pluginRootRefs(text)).toEqual(['scripts/a.sh', 'b.md-style', 'docs/']);
  });

  test('rewrites only the references it is given a new path for', () => {
    const text = 'a ${CLAUDE_PLUGIN_ROOT}/x.sh. b ${CLAUDE_PLUGIN_ROOT}/y.sh';

    const out = rewriteRootRefs(text, (ref) => (ref === 'x.sh' ? '${CLAUDE_SKILL_DIR}/x.sh' : null));

    expect(out).toBe('a ${CLAUDE_SKILL_DIR}/x.sh. b ${CLAUDE_PLUGIN_ROOT}/y.sh');
  });
});

describe('jsImports', () => {
  test('reads require, import and dynamic import of relative paths only', () => {
    const text = "const a = require('./a');\nimport b from '../lib/b.js';\nawait import('./c.mjs');\nimport fs from 'node:fs';\n";

    expect(jsImports('scripts/main.js', text)).toEqual(['scripts/a', 'lib/b.js', 'scripts/c.mjs']);
  });

  test('tries a TypeScript source for a .js import', () => {
    expect(importCandidates('lib/b.js')).toContain('lib/b.ts');
  });
});

describe('asText', () => {
  test('treats bytes with NUL or invalid UTF-8 as binary', () => {
    expect(asText(Buffer.from('hola ñ'))).toBe('hola ñ');
    expect(asText(Buffer.from([0x68, 0x00]))).toBeNull();
    expect(asText(Buffer.from([0xff, 0xfe]))).toBeNull();
  });
});
