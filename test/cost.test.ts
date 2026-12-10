import { describe, expect, test } from 'vitest';
import { costOf, entriesWithDescription, listingBudgetChars } from '../src/inspect/cost.ts';
import type { ListedPiece, PluginInspection } from '../src/inspect/types.ts';

const piece = (kind: ListedPiece['kind'], name: string, listingChars: number, extra: Partial<ListedPiece> = {}): ListedPiece => ({
  kind,
  name,
  description: '',
  listingChars,
  bodyChars: listingChars * 10,
  path: `${name}.md`,
  ...extra,
});

const plugin = (overrides: Partial<PluginInspection>): PluginInspection => ({
  kind: 'plugin',
  name: 'p',
  version: null,
  description: null,
  author: null,
  root: '.',
  skills: [],
  commands: [],
  agents: [],
  rules: [],
  hooks: [],
  mcp: [],
  lsp: [],
  installScripts: [],
  ...overrides,
});

describe('listing budget', () => {
  test('is 1% of the context window at 4 characters per token', () => {
    expect(listingBudgetChars(200_000)).toBe(8_000);
    expect(listingBudgetChars(1_000_000)).toBe(40_000);
  });

  test('counts entries that keep their description until the budget runs out', () => {
    expect(entriesWithDescription([300, 300, 300], 700)).toBe(2);
  });

  test('leaves less room when the user already has skills in the listing', () => {
    expect(entriesWithDescription([300, 300, 300], 1_000, 500)).toBe(1);
  });
});

describe('costOf', () => {
  test('adds skills, commands and subagents to the cost per turn, at about 3 characters per token', () => {
    const cost = costOf(plugin({ skills: [piece('skill', 's', 300)], commands: [piece('command', 'c', 150)], agents: [piece('agent', 'a', 60)] }));

    expect(cost.skills.tokensPerTurn).toBe(100);
    expect(cost.commands.tokensPerTurn).toBe(50);
    expect(cost.agents.tokensPerTurn).toBe(20);
    expect(cost.tokensPerTurn).toBe(170);
    expect(cost.listing).toMatchObject({ entries: 2, chars: 450 });
  });

  test('keeps rules out of the cost per turn and counts only unscoped ones if copied', () => {
    const cost = costOf(plugin({ rules: [piece('rule', 'common', 30), piece('rule', 'py', 30, { scoped: true })] }));

    expect(cost.tokensPerTurn).toBe(0);
    expect(cost.rulesIfCopied).toEqual({ count: 2, scoped: 1, tokensPerTurn: 100 });
  });
});
