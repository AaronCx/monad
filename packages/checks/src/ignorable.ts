const IGNORABLE = /^\p{Default_Ignorable_Code_Point}$/u;

/**
 * A text without the code points that show nothing (Unicode's default
 * ignorable ones), which some filesystems leave out of a name. One at a time:
 * the compiled regular expressions of Bun 1.3.14 take a letter from U+F800 to
 * U+FBFF, as the ligature fi is, and one from U+FC00 on behind it for a
 * surrogate pair, so a replace over the whole text leaves the second one in.
 */
export function withoutIgnorable(text: string): string {
  return Array.from(text, (char) => (IGNORABLE.test(char) ? "" : char)).join("");
}
