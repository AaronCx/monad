/**
 * What a regular expression with the flag `u` gets wrong. The compiled ones of Bun 1.3.14 look at too few bits of a letter: one
 * from U+F800 to U+FBFF, as the ligature fi is, or the first half of a pair, and one from U+FC00 on behind it, as an
 * invisible U+FEFF is, count as one letter that they then do not know. With the compiler turned off Bun gets it right, and so
 * does Node.
 */
const TAKEN_FOR_A_PAIR = /(?<=[\uf800-\ufbff])(?=[\udc00-\udfff\ufc00-\uffff])|(?<=[\ud800-\udbff])(?=[\ufc00-\uffff])/;

/**
 * A text in parts, which joined are the text again. In each of them such an expression finds every letter. Only for one that
 * looks for single letters: what it looks for could lie over two parts.
 */
export const readableParts = (text: string): string[] => text.split(TAKEN_FOR_A_PAIR);

/** Whether no half of a letter stands alone in a text. ES2024 has the method; the library types of this build do not name it yet. */
export const isWellFormed = (text: string): boolean => (text as unknown as { isWellFormed(): boolean }).isWellFormed();
