import { wordStartBefore } from './word-at-cursor';

describe('wordStartBefore', () => {
  const wordIn = (text: string) => text.slice(wordStartBefore(text, text.length));

  it('returns the word after whitespace or at the start of the text', () => {
    expect(wordIn('Olive')).toBe('Olive');
    expect(wordIn('said Oli')).toBe('Oli');
    expect(wordIn('said\u00a0Oli')).toBe('Oli');
  });

  it('leaves out opening quotation marks', () => {
    for (const quote of ['"', '\u201c', "'", '\u2018', '\u2019', '"\'', '\u201c\u2018']) {
      expect(wordIn(`${quote}Oli`)).toBe('Oli');
      expect(wordIn(`He said, ${quote}Oli`)).toBe('Oli');
    }
  });

  it('leaves out opening brackets and dashes', () => {
    expect(wordIn('(Oli')).toBe('Oli');
    expect(wordIn('wait\u2014Oli')).toBe('Oli');
  });

  it('keeps apostrophes and hyphens inside a name', () => {
    expect(wordIn('"O\'Bri')).toBe("O'Bri");
    expect(wordIn('O\u2019Bri')).toBe('O\u2019Bri');
    expect(wordIn('Anne-Ma')).toBe('Anne-Ma');
  });

  it('is empty right after a quotation mark', () => {
    expect(wordIn('"')).toBe('');
    expect(wordIn('"Olive"')).toBe('');
    expect(wordIn("'")).toBe('');
  });

  it('only looks at text before the caret', () => {
    expect(wordStartBefore('"Olive" said', 4)).toBe(1);
  });
});
