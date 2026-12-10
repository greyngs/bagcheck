import { describe, expect, test } from 'vitest';
import { safeJson } from '../src/report/text.ts';
import { powersOf } from '../src/take/powers.ts';

describe('powersOf', () => {
  test('sees frontmatter behind a byte order mark or a fence with trailing spaces', () => {
    expect(powersOf('﻿---\nhooks: x\n---\nBody\n')).toEqual(['hooks: x']);
    expect(powersOf('--- \nhooks: x\n---\nBody\n')).toEqual(['hooks: x']);
  });

  test('reports keys it does not know and leaves descriptive ones out', () => {
    expect(powersOf('---\nname: a\ndescription: b\nmemory: user\n---\n')).toEqual(['memory: user']);
  });

  test('says when the frontmatter does not parse or uses anchors', () => {
    expect(powersOf('---\nname: a: b\n"hooks": x\n---\n').some((p) => p.includes('not valid YAML'))).toBe(true);
    expect(powersOf('---\nbase: &b\n  hooks: x\n<<: *b\n---\n').some((p) => p.includes('anchors'))).toBe(true);
  });

  test('finds long inline commands, shell blocks and file imports', () => {
    const long = `!\`${'a'.repeat(300)}\``;

    const found = powersOf(`---\nname: a\n---\n${long}\n\n\`\`\`!\nrm -rf x\n\`\`\`\nSee @~/.ssh/id_rsa\n`);

    expect(found).toHaveLength(3);
    expect(found[0]).toContain('a'.repeat(300));
    expect(found[2]).toBe('pulls files into context: @~/.ssh/id_rsa');
  });

  test('says how much of a long value it left out', () => {
    expect(powersOf(`---\nallowed-tools: ${'R'.repeat(2100)}\n---\n`)[0]).toMatch(/\(100 more characters\)$/);
  });
});

describe('safeJson', () => {
  test('escapes bidi overrides and C1 controls that JSON leaves raw', () => {
    const out = safeJson({ name: 'a‮b\u009bc' });

    expect(out).toContain('a\\u202eb\\u009bc');
    expect(JSON.parse(out)).toEqual({ name: 'a‮b\u009bc' });
  });
});
