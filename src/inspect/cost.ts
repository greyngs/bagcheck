import type { ListedPiece, PluginInspection } from './types.ts';

/** Estimate for context tokens: about 3 characters per token, calibrated in agent-rpg against `claude plugin details`. */
export const CHARS_PER_TOKEN = 3;
/** Claude Code sizes the skill listing in its own unit of 4 characters per token. */
export const LISTING_CHARS_PER_TOKEN = 4;
/** The skill listing gets about 1% of the context window. */
export const LISTING_SHARE = 0.01;
export const CONTEXT_WINDOWS = { '200K': 200_000, '1M': 1_000_000 } as const;
export type WindowName = keyof typeof CONTEXT_WINDOWS;

export const tokensFor = (chars: number): number => Math.round(chars / CHARS_PER_TOKEN);

export function listingBudgetChars(windowTokens: number): number {
  return windowTokens * LISTING_SHARE * LISTING_CHARS_PER_TOKEN;
}

/**
 * How many entries keep their description when the listing has room for budgetChars, after alreadyUsed
 * characters taken by skills the user already has. Claude Code drops descriptions from the end of the listing.
 */
export function entriesWithDescription(entryChars: readonly number[], budgetChars: number, alreadyUsed = 0): number {
  let room = budgetChars - alreadyUsed;
  let kept = 0;
  for (const chars of entryChars) {
    if (chars > room) break;
    room -= chars;
    kept += 1;
  }
  return kept;
}

export interface KindCost {
  count: number;
  tokensPerTurn: number;
}

export interface PluginCost {
  tokensPerTurn: number;
  skills: KindCost;
  commands: KindCost;
  agents: KindCost;
  hooks: { count: number; onEveryToolCall: number; useModel: number };
  mcp: number;
  lsp: number;
  /** Rules are not loaded by the plugin system; this is their cost if all were copied into a rules folder. */
  rulesIfCopied: { count: number; scoped: number; tokensPerTurn: number };
  listing: { entries: number; chars: number; withDescription: Record<WindowName, number> };
}

const listingCost = (pieces: readonly ListedPiece[]): KindCost => ({
  count: pieces.length,
  tokensPerTurn: tokensFor(pieces.reduce((sum, p) => sum + p.listingChars, 0)),
});

export function costOf(plugin: PluginInspection, alreadyUsedListingChars = 0): PluginCost {
  const skills = listingCost(plugin.skills);
  const commands = listingCost(plugin.commands);
  const agents = listingCost(plugin.agents);
  const listed = [...plugin.skills, ...plugin.commands].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const entryChars = listed.map((p) => p.listingChars);
  const unscoped = plugin.rules.filter((r) => r.scoped !== true);
  const fitFor = (name: WindowName): number =>
    entriesWithDescription(entryChars, listingBudgetChars(CONTEXT_WINDOWS[name]), alreadyUsedListingChars);
  const withDescription: Record<WindowName, number> = { '200K': fitFor('200K'), '1M': fitFor('1M') };
  return {
    tokensPerTurn: skills.tokensPerTurn + commands.tokensPerTurn + agents.tokensPerTurn,
    skills,
    commands,
    agents,
    hooks: {
      count: plugin.hooks.length,
      onEveryToolCall: plugin.hooks.filter((h) => h.reach === 'every-tool-call').length,
      useModel: plugin.hooks.filter((h) => h.usesModel).length,
    },
    mcp: plugin.mcp.length,
    lsp: plugin.lsp.length,
    rulesIfCopied: {
      count: plugin.rules.length,
      scoped: plugin.rules.length - unscoped.length,
      tokensPerTurn: tokensFor(unscoped.reduce((sum, r) => sum + r.bodyChars, 0)),
    },
    listing: { entries: listed.length, chars: entryChars.reduce((a, b) => a + b, 0), withDescription },
  };
}
