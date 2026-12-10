import { STOPWORDS } from './keywords.ts';

const MIN_TOKEN = 3;
const SEPARATORS = /[^a-z0-9+.#]+/;

/** Lowercase words of a text, split on anything but letters, digits and `+ . #` (so `c++` and `next.js` stay whole). */
export function words(text: string): string[] {
  return text
    .toLowerCase()
    .split(SEPARATORS)
    .map((w) => w.replace(/^\.+|\.+$/g, ''))
    .filter((w) => w !== '');
}

/** Distinct meaningful words: no stopwords, nothing shorter than three characters. */
export function tokenize(text: string): Set<string> {
  return new Set(words(text).filter((w) => w.length >= MIN_TOKEN && !STOPWORDS.has(w)));
}

export function shared(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  let count = 0;
  for (const w of a) if (b.has(w)) count += 1;
  return count;
}

/** Share of words two sets have in common, from 0 to 1. */
export function jaccard(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  const both = shared(a, b);
  const either = a.size + b.size - both;
  return either === 0 ? 0 : both / either;
}
