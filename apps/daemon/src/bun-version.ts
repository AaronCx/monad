/**
 * The oldest Bun that monadd may listen on, and that builds monad (decision record 0014). Up to 1.3.10 a read that ends
 * at the CR of a chunk's size line sends the parser of Bun's own HTTP server round for ever: anybody who reaches a
 * listener stops the whole program with some 70 bytes, without a token or a proof, and no code of monadd's runs any more
 * that could notice. Bun 1.3.11 mended that (oven-sh/bun#27669). 1.3.14 is the one CI runs, and the first that does not
 * take a second request out of the end of a chunked body (oven-sh/bun#29733).
 */
export const OLDEST_BUN = "1.3.14";

/**
 * Whether `version` is older than OLDEST_BUN, by its three numbers. What follows them does not count: a canary says no
 * more than the number of the release it leads to. One that cannot be read counts as too old, because nobody can say
 * that it does not hang.
 */
export function bunIsTooOld(version: string): boolean {
  const numbers = (text: string) => /^(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(text)?.slice(1).map(Number);
  const [found, oldest] = [numbers(version), numbers(OLDEST_BUN) as number[]];
  if (found === undefined) return true;
  const differs = found.findIndex((number, i) => number !== oldest[i]);
  return differs !== -1 && (found[differs] as number) < (oldest[differs] as number);
}
