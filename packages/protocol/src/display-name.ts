import { z } from "zod";
import { readableParts } from "./letters.ts";

/** Characters that turn text around on screen: a name could otherwise show as something it is not. */
const TEXT_DIRECTION = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u;

/**
 * Characters that show as nothing: Unicode's default ignorables (zero width spaces and joiners, the soft
 * hyphen, word joiners, fillers, variation selectors, tags). A name with one looks the same as the name without
 * it, and then `monad device revoke <name>` does not find what `monad device list` shows. It does not keep a
 * phone from taking another one's name: names are not unique, and the digits decide which phone gets in.
 */
const INVISIBLE = /\p{Default_Ignorable_Code_Point}/u;

/**
 * The scripts that are written with zero width joiners and non-joiners between letters: Persian names, half
 * forms of the Indic scripts. There they are spelling.
 */
const JOINING =
  "\\p{sc=Arab}\\p{sc=Syrc}\\p{sc=Deva}\\p{sc=Beng}\\p{sc=Guru}\\p{sc=Gujr}\\p{sc=Orya}\\p{sc=Taml}\\p{sc=Telu}\\p{sc=Knda}\\p{sc=Mlym}\\p{sc=Sinh}\\p{sc=Khmr}\\p{sc=Mymr}";
const SPELLED = new RegExp(`([${JOINING}\\p{M}])[\\u200c\\u200d](?=[${JOINING}])`, "gu");

/**
 * Emoji, which are made of some of them: pictographs, each with one variation selector or skin tone, joined
 * by zero width joiners, keycaps, and the flags of England, Scotland and Wales, which are spelled in tags.
 * They are taken out whole before INVISIBLE looks, so the joiners and
 * selectors inside an emoji pass and the same characters anywhere else do not. Matched forwards only: Bun
 * 1.3.10 finds no pictograph outside the Basic Multilingual Plane in a lookbehind (measured).
 */
const EMOJI =
  /\u{1f3f4}\u{e0067}\u{e0062}(?:\u{e0065}\u{e006e}\u{e0067}|\u{e0073}\u{e0063}\u{e0074}|\u{e0077}\u{e006c}\u{e0073})\u{e007f}|\p{Extended_Pictographic}(?:[\u{fe0e}\u{fe0f}]|\p{Emoji_Modifier})?(?:\u{200d}\p{Extended_Pictographic}(?:[\u{fe0e}\u{fe0f}]|\p{Emoji_Modifier})?)*|[#*0-9]\u{fe0f}\u{20e3}/gu;

/**
 * A name as a person reads it: NFC, white space runs (line breaks included) made one space, trimmed. Undefined
 * when what is left is empty, longer than `max` characters (code points), or holds a control, text-direction or
 * invisible character (other than inside an emoji, or as spelling). Nothing is dropped silently: a name either reads as it came
 * or is refused.
 */
export function cleanDisplayName(raw: string, max: number): string | undefined {
  // \s holds every Unicode space and both line and paragraph separators.
  const name = raw.normalize("NFC").replace(/\s+/g, " ").trim();
  const length = Array.from(name).length;
  if (
    length < 1 ||
    length > max ||
    /\p{Cc}/u.test(name) ||
    TEXT_DIRECTION.test(name) ||
    readableParts(name.replace(EMOJI, "").replace(SPELLED, "$1")).some((part) => INVISIBLE.test(part))
  ) {
    return undefined;
  }
  return name;
}

/** A name in a request, cleaned (cleanDisplayName) or refused. */
export function displayNameSchema(max: number) {
  return z
    .string()
    .max(max * 8)
    .transform((raw, ctx) => {
      const name = cleanDisplayName(raw, max);
      if (name === undefined) {
        ctx.addIssue({
          code: "custom",
          message: `expected 1 to ${max} characters, no control, text-direction or invisible characters`,
        });
        return z.NEVER;
      }
      return name;
    });
}
