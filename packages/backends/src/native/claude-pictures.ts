import type { FilePart } from "ai";
import { type AskedByClaude, PICTURE } from "./claude-messages.ts";
import { MOST_PICTURES, OLDER_PICTURE, PICTURE_TOKENS, REFUSED_PICTURE } from "./pictures.ts";
import type { Refusal } from "./provider.ts";

/**
 * What the door has learned of the pictures of a chat in Claude Code (decision record 0025), as monad's own loop does (Turn in loop.ts).
 * It knows each by its bytes and its number among the same ones: Claude Code leaves out what is old, so none keeps its place.
 */
export class LearnedPictures {
  /** Those of the last request with pictures that the server began to answer. It has nothing against them, alone or together. */
  taken = new Set<string>();
  /** Those that no request has any more: one with them was refused, and one without them was not. */
  readonly refused = new Set<string>();
  /** The same where the server said only that it failed. The person's next message has them again, and the second time they are refused. */
  readonly doubted = new Set<string>();
  /** Those of them that wait for that message. */
  readonly waiting = new Set<string>();
  private beginning: string | undefined;
  /** By its bytes, how many of a picture the last request had, and how many have left the chat. */
  private had = new Map<string, number>();
  private readonly gone = new Map<string, number>();

  /**
   * The names of the pictures of a request. The oldest leave a chat first, and all of them where it was shortened. One that comes again after
   * that gets another name, so nothing is known against it. A request for a summary can have fewer than the chat, which goes on if that fails.
   */
  namesOf({ pictures, beginning, isSummary }: AskedPictures): string[] {
    const bytes = pictures.map(({ data }) => String(Bun.hash((data as { data: string }).data)));
    const has = new Map<string, number>();
    bytes.forEach((each) => has.set(each, (has.get(each) ?? 0) + 1));
    if (!isSummary) {
      for (const [each, before] of this.had) {
        const stay = beginning === this.beginning ? (has.get(each) ?? 0) : 0;
        this.gone.set(each, (this.gone.get(each) ?? 0) + Math.max(0, before - stay));
      }
      this.beginning = beginning;
      this.had = has;
    }
    const next = new Map(this.gone);
    return bytes.map((each) => {
      const number = next.get(each) ?? 0;
      next.set(each, number + 1);
      return `${each} ${number}`;
    });
  }
}

type AskedPictures = Pick<AskedByClaude, "pictures" | "newest" | "beginning" | "isSummary" | "isNew">;

/** The pictures of one request, and what stands in the place of those that it has not. */
export class ShownPictures {
  /** The line for each that the model does not get. */
  readonly lines = new Map<FilePart, string>();
  private readonly names = new Map<FilePart, string>();
  /** Those that went after the last refusal. */
  private left: { names: string[]; isSure: boolean } | undefined;

  constructor(
    private readonly asked: AskedPictures,
    private readonly learned: LearnedPictures,
    sees: boolean,
  ) {
    const { pictures, isNew } = asked;
    if (isNew) {
      learned.waiting.clear();
    }
    for (const [at, name] of learned.namesOf(asked).entries()) {
      const picture = pictures[at] as FilePart;
      this.names.set(picture, name);
      const isRefused = learned.refused.has(name) || learned.waiting.has(name);
      const line = !sees ? PICTURE : isRefused ? REFUSED_PICTURE : at < pictures.length - MOST_PICTURES ? OLDER_PICTURE : undefined;
      if (line !== undefined) {
        this.lines.set(picture, line);
      }
    }
  }

  private get shown(): [FilePart, string][] {
    return [...this.names].filter(([picture]) => !this.lines.has(picture));
  }

  /**
   * After a request that was refused: takes out those that the server had taken before, and the new ones where none of those is there any
   * more. No server says which one it was, and some take only so many, so the model sees the new ones as long as it can. Where nothing is known
   * of any, as after a restart of monadd, the new ones are the newest. False where none is new: then the reason is another.
   *
   * `over`: monad itself held the request back, because it may have so many tokens too many (TooLongError). It takes each picture that was not
   * counted yet for a large one, so only as many go as have to, the oldest first, and the next request has them again: by then the others are counted.
   */
  leaveOut(refusal: Refusal, over = 0): boolean {
    const { shown, learned, asked } = this;
    const oldest = shown.filter(([picture]) => !asked.newest.includes(picture)).slice(0, Math.ceil(over / PICTURE_TOKENS));
    if (oldest.length > 0) {
      oldest.forEach(([picture]) => this.lines.set(picture, OLDER_PICTURE));
      return true;
    }
    const taken = shown.filter(([, name]) => learned.taken.has(name));
    if (taken.length === shown.length) {
      return false;
    }
    const earlier = taken.length > 0 || this.left ? taken : shown.filter(([picture]) => !asked.newest.includes(picture));
    const out = earlier.length > 0 ? earlier : shown;
    this.left = { names: out.map(([, name]) => name), isSure: refusal === "sure" };
    out.forEach(([picture]) => this.lines.set(picture, REFUSED_PICTURE));
    return true;
  }

  /**
   * The server begins to answer. Where it refused the request before, that was for those that went last, and what went before them is back in
   * the next one. Says what the person has to hear: nothing where these had waited and are refused a second time.
   */
  answered(): "its" | "the earlier" | undefined {
    const { shown, learned, left } = this;
    this.left = undefined; // An answer that breaks off can be asked for once more.
    if (shown.length > 0) {
      learned.taken = new Set(shown.map(([, name]) => name));
      learned.taken.forEach((name) => learned.doubted.delete(name));
    }
    if (!left) {
      return undefined;
    }
    const isNews = left.names.some((name) => !learned.doubted.has(name));
    for (const name of left.names) {
      if (left.isSure || learned.doubted.has(name)) {
        learned.refused.add(name);
      } else {
        learned.doubted.add(name);
        learned.waiting.add(name);
      }
    }
    return !isNews ? undefined : shown.length > 0 ? "the earlier" : "its";
  }
}
