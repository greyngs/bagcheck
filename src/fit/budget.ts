import { CONTEXT_WINDOWS, entriesWithDescription, listingBudgetChars, type WindowName } from '../inspect/cost.ts';
import type { ListedPiece } from '../inspect/types.ts';
import type { BudgetFinding } from './types.ts';

export const WINDOW_NAMES: readonly WindowName[] = ['200K', '1M'];

const charsOf = (pieces: readonly ListedPiece[]): number[] => pieces.map((p) => p.listingChars);
const sum = (values: readonly number[]): number => values.reduce((a, b) => a + b, 0);

/**
 * The skill listing today and with the candidate added: how many entries would not keep their description.
 * An estimate: Claude Code's real order is not modelled, so which entries lose it is not said.
 */
export function budgetFindings(
  existing: readonly ListedPiece[],
  candidate: readonly ListedPiece[],
  project: string | null,
): BudgetFinding[] {
  const existingChars = charsOf(existing);
  const candidateChars = charsOf(candidate);
  const used = sum(existingChars);
  return WINDOW_NAMES.map((window) => {
    const budgetChars = listingBudgetChars(CONTEXT_WINDOWS[window]);
    const existingKept = entriesWithDescription(existingChars, budgetChars);
    const combinedKept = entriesWithDescription([...existingChars, ...candidateChars], budgetChars);
    return {
      window,
      budgetChars,
      project,
      existingEntries: existing.length,
      existingChars: used,
      existingWithoutDescription: existing.length - existingKept,
      candidateEntries: candidate.length,
      candidateChars: sum(candidateChars),
      combinedWithoutDescription: existing.length + candidate.length - combinedKept,
    };
  });
}
