import { describe, expect, test } from 'vitest';
import { findNotApplying, stacksMentioned } from '../src/fit/applies.ts';
import { budgetFindings } from '../src/fit/budget.ts';
import { findClashEvidence, ruleLines, topicsIn } from '../src/fit/clashes.ts';
import { hookOverlaps, MAX_LIKELY, pieceOverlaps, serverOverlaps, type OwnedPiece } from '../src/fit/overlap.ts';
import { createReader } from '../src/inspect/fs-safe.ts';
import type { HookSummary, ListedPiece } from '../src/inspect/types.ts';
import { makeTree, skill } from './helpers.ts';

function piece(kind: ListedPiece['kind'], name: string, description = '', extra: Partial<ListedPiece> = {}): ListedPiece {
  return { kind, name, description, listingChars: name.length + description.length, bodyChars: 0, path: `${kind}s/${name}.md`, ...extra };
}
const candidate = (p: ListedPiece): OwnedPiece => ({ piece: p, origin: 'candidate' });
const mine = (p: ListedPiece): OwnedPiece => ({ piece: p, origin: 'user' });

function hook(event: string, matcher: string | null): HookSummary {
  return {
    event, when: '', matcher, reach: 'event', type: 'command', script: null, label: 'x', inlineCode: false,
    chained: false, downloads: false, timeoutSec: null, async: false, usesModel: false, source: 'hooks.json',
  };
}

describe('pieceOverlaps', () => {
  test('a skill and a command with the same name are a certain overlap', () => {
    const found = pieceOverlaps([candidate(piece('skill', 'commit'))], [mine(piece('command', 'Commit'))]);

    expect(found).toMatchObject([{ certainty: 'certain', reason: 'same-name' }]);
  });

  test('a similar description is a likely overlap with its score', () => {
    const found = pieceOverlaps(
      [candidate(piece('agent', 'reviewer', 'Reviews pull requests for security bugs and leaked secrets'))],
      [mine(piece('agent', 'auditor', 'Finds security bugs and leaked secrets in pull requests'))],
    );

    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ certainty: 'likely', reason: 'similar-description' });
    expect(found[0]?.score).toBeGreaterThan(0.35);
  });

  test('names that share only a generic suffix are not reported', () => {
    expect(pieceOverlaps([candidate(piece('agent', 'skill-reviewer'))], [mine(piece('agent', 'code-reviewer'))])).toEqual([]);
  });

  test('pieces of different kinds or unrelated pieces are not reported', () => {
    expect(pieceOverlaps([candidate(piece('agent', 'commit'))], [mine(piece('skill', 'commit'))])).toEqual([]);
    expect(pieceOverlaps([candidate(piece('skill', 'pdf', 'Fill PDF forms'))], [mine(piece('skill', 'deploy', 'Ship to staging'))])).toEqual([]);
  });

  test('keeps at most the cap of likely overlaps', () => {
    const many = Array.from({ length: MAX_LIKELY + 10 }, (_, i) => mine(piece('skill', `review-pr-${i}`)));

    expect(pieceOverlaps([candidate(piece('skill', 'review-pr'))], many).length).toBe(MAX_LIKELY);
  });
});

describe('hook and server overlaps', () => {
  test('hooks on the same event with any-tool matchers overlap', () => {
    const found = hookOverlaps([{ hook: hook('PreToolUse', '*'), origin: 'candidate' }], [{ hook: hook('PreToolUse', '.*'), origin: 'user' }]);

    expect(found).toMatchObject([{ certainty: 'certain', reason: 'same-hook' }]);
  });

  test('hooks on other tools do not overlap', () => {
    expect(hookOverlaps([{ hook: hook('PreToolUse', 'Bash'), origin: 'candidate' }], [{ hook: hook('PreToolUse', 'Edit'), origin: 'user' }])).toEqual([]);
  });

  test('an MCP server with the same name overlaps', () => {
    const found = serverOverlaps([{ name: 'GitHub', origin: 'candidate', path: '.mcp.json' }], [{ name: 'github', origin: 'user', path: '~/.claude.json' }]);

    expect(found).toMatchObject([{ reason: 'same-mcp-name' }]);
  });
});

describe('findNotApplying', () => {
  test('flags a piece about a stack no project uses', () => {
    const found = findNotApplying([candidate(piece('agent', 'python-reviewer'))], ['typescript', 'javascript']);

    expect(found).toMatchObject([{ piece: { name: 'python-reviewer' }, mentions: ['python'] }]);
  });

  test('keeps a piece that also covers a stack in use', () => {
    expect(findNotApplying([candidate(piece('skill', 'review', 'Review Python and TypeScript code'))], ['typescript'])).toEqual([]);
  });

  test('counts common words like go only in names', () => {
    expect(stacksMentioned(piece('skill', 'deploy', 'Ready to go live'))).toEqual([]);
    expect(stacksMentioned(piece('skill', 'go-testing'))).toEqual(['go']);
  });

  test('reads stacks from the paths of a rule', () => {
    expect(stacksMentioned(piece('rule', 'style', '', { paths: ['src/**/*.{rs,toml}'] }))).toEqual(['rust']);
  });

  test('says nothing when no project stack is known', () => {
    expect(findNotApplying([candidate(piece('agent', 'python-reviewer'))], [])).toEqual([]);
  });
});

describe('clash evidence', () => {
  test('recognises topics in English and Spanish rules, as whole words', () => {
    expect(topicsIn('No hagas commit ni push sin que te lo pida.').map((t) => t.id)).toEqual(['git-commit', 'git-push']);
    expect(topicsIn('Respóndeme en español.').map((t) => t.id)).toEqual(['reply-language']);
    expect(topicsIn('Pushover notifications for any event')).toEqual([]);
  });

  test('leaves rule lines inside code blocks out', () => {
    const lines = ruleLines([{ source: 'CLAUDE.md', text: '```\ngit commit -m x\n```\n- Never push.\n' }]);

    expect(lines.map((l) => l.line)).toEqual(['- Never push.']);
  });

  test('pairs a candidate piece and a rule that speak about the same topic, without a verdict', async () => {
    const root = await makeTree({ 'skills/ship/SKILL.md': skill('ship', 'Ship it', 'Run git push origin main when done.') });
    const reader = await createReader(root);
    const owned = candidate(piece('skill', 'ship', 'Ship it', { path: 'skills/ship/SKILL.md' }));

    const found = await findClashEvidence(reader, [owned], ruleLines([{ source: 'CLAUDE.md', text: '- No hagas commit ni push sin que te lo pida.' }]));

    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ topic: 'git-push', pieceLines: ['Run git push origin main when done.'] });
    expect(Object.keys(found[0] ?? {}).sort()).toEqual(['label', 'piece', 'pieceLines', 'ruleLines', 'topic']);
  });
});

describe('budgetFindings', () => {
  test('counts entries that would lose their description once the candidate is added', () => {
    const existing = [piece('skill', 'a', 'x'.repeat(7_000))];
    const added = [piece('skill', 'b', 'y'.repeat(500)), piece('skill', 'c', 'z'.repeat(900))];

    const [small, large] = budgetFindings(existing, added, null);

    expect(small).toMatchObject({ window: '200K', existingWithoutDescription: 0, combinedWithoutDescription: 1 });
    expect(large).toMatchObject({ window: '1M', combinedWithoutDescription: 0 });
  });
});

describe('untrusted input stays cheap', () => {
  test('a huge paths: pattern is ignored quickly', () => {
    const started = performance.now();

    const stacks = stacksMentioned(piece('rule', 'x', '', { paths: ['{'.repeat(900_000)] }));

    expect(stacks).toEqual([]);
    expect(performance.now() - started).toBeLessThan(200);
  });

  test('a piece with thousands of topic lines is read in linear time', async () => {
    const body = Array.from({ length: 2_000 }, () => 'commit and push').join('\n');
    const root = await makeTree({ 'skills/x/SKILL.md': skill('x', 'x', body) });
    const reader = await createReader(root);
    const rules = ruleLines([{ source: 'CLAUDE.md', text: Array.from({ length: 2_000 }, () => '- never commit or push').join('\n') }]);
    const started = performance.now();

    const found = await findClashEvidence(reader, [candidate(piece('skill', 'x', 'x', { path: 'skills/x/SKILL.md' }))], rules);

    expect(found.every((c) => c.pieceLines.length <= 3 && c.ruleLines.length <= 3)).toBe(true);
    expect(performance.now() - started).toBeLessThan(500);
  });
});
