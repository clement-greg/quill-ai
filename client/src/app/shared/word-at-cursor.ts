/** Characters that end the previous word: whitespace, double quotes, opening brackets and dashes. */
const WORD_BOUNDARY = /[\s"\u201c\u201d\u201e\u00ab\u00bb([{\u2013\u2014]/;

/** Single quotes only open a word; inside one they're apostrophes (O'Brien). */
const LEADING_SINGLE_QUOTE = /['\u2018\u2019]/;

/**
 * Index where the word ending at `caret` starts, for entity autocomplete.
 * Opening punctuation isn't part of the word, so `"Oli` matches "Olive" and
 * accepting the suggestion leaves the quotation mark in place.
 */
export function wordStartBefore(text: string, caret: number): number {
  let start = caret;
  while (start > 0 && !WORD_BOUNDARY.test(text[start - 1])) start--;
  while (start < caret && LEADING_SINGLE_QUOTE.test(text[start])) start++;
  return start;
}
