import type { APICallError, LanguageModel } from "ai";
import { z } from "zod";
import { type OllamaServer, parsed, question } from "./ollama.ts";
import { PICTURE_TOKENS } from "./pictures.ts";

/**
 * LM Studio leaves messages out of the middle of a chat that is too long, with a status of success, and nothing in a request
 * stops that (decision record 0017, "The size, and a chat that is too long"). It refuses only what it cannot shorten so, such as one
 * long message. So monad has to know before each request that all of it fits.
 */

type Asked = Parameters<Extract<LanguageModel, { specificationVersion: "v4" }>["doStream"]>[0];
type Part = Exclude<Asked["prompt"][number]["content"], string>[number];

/** The model as it is loaded for this request. */
export interface Loaded {
  id: string;
  size: number;
}

/** A chat that would be cut, or was. */
export class TooLongError extends Error {
  /** `over`: so many tokens it may have too many, where monad found that out before it sent anything. */
  constructor(
    message: string,
    readonly over = 0,
  ) {
    super(message);
  }
}
/** The answer is to another chat than the one that monad sent. */
export class CutChatError extends TooLongError {}

/** What a model's chat template may write beside the texts: in front of all, around each message, and for the tools, per character. */
const TEMPLATE = 256;
const AROUND_A_MESSAGE = 16;
const PER_TOOL_CHARACTER = 0.25;
/** The most tokens that a character of the tools can be. Some templates write them far shorter than they came, and then those are missing. */
const TOOL_TOKENS = 0.5;
/** So much room for an answer is enough where to know the true room would cost a second reading of the whole chat. */
const ENOUGH = 2048;
/** A template can leave a little of an earlier message out of a later request. LM Studio leaves out far more. */
const SAME = 0.9;
const COUNT_LIMIT_MS = 10 * 60_000;

/** Each letter behind a space is a token of its own to every model, or more than one. */
const LETTERS = " a b c d e f g h i j k l m n o p";
const REFUSED = /exceeds the available context size|greater than the context length/i;
const NUMBER = /request \((\d+) tokens\) exceeds/;
const Usage = z.object({ usage: z.object({ prompt_tokens: z.int().positive() }) });

const textOf = (part: Part): string => {
  if (part.type === "file") {
    return "[picture]"; // It is no text, and has a size of its own (PICTURE_TOKENS).
  }
  if (part.type === "text" || part.type === "reasoning") {
    return part.text;
  }
  const isWords = part.type === "tool-result" && (part.output.type === "text" || part.output.type === "error-text");
  return isWords ? (part.output as { value: string }).value : JSON.stringify(part);
};
/** The texts of a request: the tools, and then each message. */
const textsOf = ({ prompt, tools = [] }: Asked) => [
  tools.length > 0 ? JSON.stringify(tools) : "",
  ...prompt.map(({ role, content }) => `${role} ${typeof content === "string" ? content : (content as Part[]).map(textOf).join("\n")}`),
];
/** The pictures of a request by their bytes, and the second of the same ones by its number. */
const picturesOf = (prompt: Asked["prompt"]): string[] => {
  const parts = prompt.flatMap(({ content }) => (typeof content === "string" ? [] : (content as Part[])));
  const hashes = parts.flatMap((part) => (part.type === "file" ? [Bun.hash(JSON.stringify(part.data))] : []));
  return hashes.map((hash, at) => `${hash} ${hashes.slice(0, at).filter((before) => before === hash).length}`);
};

/** Keeps for the chat of one model what LM Studio counted. */
export class ChatCount {
  /** The last request that was answered, and its tokens. */
  private last: { texts: string[]; tokens: number } | undefined;
  /** The pictures in it, the most tokens that they took together, and the least that LM Studio counted for the texts beside them. */
  private pictures = { inIt: new Set<string>(), tokens: 0, beside: 0 };
  /** The tokens of so many letters that no chat fits beside them. */
  private letters: { of: string; tokens: number } | undefined;

  constructor(private readonly server: OllamaServer) {}

  /**
   * The longest answer that there is room for, `asked.maxOutputTokens` at most, and what to do with LM Studio's own count of the
   * request. Throws where the chat does not fit. A text has no more tokens than bytes. Where that alone is not enough to know,
   * LM Studio is asked for the number. Of a picture that it has not counted yet nobody knows it.
   */
  async roomFor(asked: Asked, model: Loaded, signal: AbortSignal): Promise<{ longest: number; read: (tokens: number) => void }> {
    const { last } = this;
    const texts = textsOf(asked);
    const goesOn = last?.texts.every((text, index) => text === texts[index]) ?? false;
    const before = goesOn && last ? last.tokens : 0;
    const added = goesOn && last ? texts.slice(last.texts.length) : texts;
    const toolSize = goesOn ? 0 : (texts[0] as string).length;
    const template = AROUND_A_MESSAGE * added.length + (goesOn ? 0 : TEMPLATE + PER_TOOL_CHARACTER * toolSize);
    const newOnes = picturesOf(asked.prompt.slice(goesOn && last ? last.texts.length - 1 : 0));
    const counted = PICTURE_TOKENS * newOnes.filter((picture) => this.pictures.inIt.has(picture)).length;
    const pictures = PICTURE_TOKENS * newOnes.length - counted + Math.min(counted, this.pictures.tokens);
    const wanted = asked.maxOutputTokens ?? ENOUGH;
    const left = (tokens: number) => Math.floor(model.size - before - template - pictures - tokens);
    const text = added.join("\n");
    let room = left(Buffer.byteLength(text));
    let least = 0;
    if (room < wanted) {
      const counted = await this.count(text, model, signal, room >= Math.min(wanted, ENOUGH));
      room = counted ? left(counted.most) : room;
      least = Math.max(0, (counted?.least ?? 0) - TOOL_TOKENS * toolSize);
    }
    if (room < 1) {
      throw new TooLongError(`the chat exceeds the context of the model as LM Studio loaded it, ${model.size} tokens`, 1 - room);
    }
    return {
      longest: Math.min(wanted, room),
      read: (tokens) => {
        const known = before + least;
        if (tokens < SAME * known) {
          throw new CutChatError(`LM Studio read ${tokens} tokens of a chat that has about ${known}: it exceeds the context of the model as it is loaded now`);
        }
        const old = goesOn ? this.pictures : { tokens: 0, beside: 0 };
        const beside = old.beside + least;
        const taken = Math.min(pictures, Math.max(0, tokens - SAME * known));
        // What a template may leave out is in `taken` each time, and all together have no more than is left beside all texts.
        this.pictures = { inIt: new Set(picturesOf(asked.prompt)), tokens: Math.min(old.tokens + taken, Math.max(0, tokens - SAME * beside)), beside };
        this.last = { texts, tokens };
      },
    };
  }

  /**
   * How many tokens a text has. It goes as one message, which LM Studio cannot shorten, with letters behind it, so that it is refused
   * with the number and before the model reads it. The program for MLX gives no number. So there the text goes alone, unless that `isEnough`
   * without it: undefined then.
   */
  private async count(text: string, { id, size }: Loaded, signal: AbortSignal, isEnough: boolean): Promise<{ most: number; least: number } | undefined> {
    const letters = LETTERS.repeat(Math.ceil(size / 16) + 1);
    const all = await this.ask(id, text + letters, signal);
    if (all.fits) {
      return { most: all.tokens ?? size, least: 0 }; // With the letters, which this model reads as fewer tokens.
    }
    if (all.tokens !== undefined) {
      const of = `${id} ${size}`;
      if (this.letters?.of !== of) {
        this.letters = { of, tokens: (await this.ask(id, letters, signal)).tokens ?? 0 };
      }
      const tokens = all.tokens - this.letters.tokens;
      return { most: tokens, least: tokens };
    }
    if (isEnough) {
      return undefined;
    }
    const alone = await this.ask(id, text, signal);
    const tokens = (alone.fits ? alone.tokens : undefined) ?? Number.POSITIVE_INFINITY;
    return { most: tokens, least: tokens };
  }

  private async ask(model: string, content: string, signal: AbortSignal): Promise<{ fits: boolean; tokens?: number }> {
    try {
      const body = { model, messages: [{ role: "user", content }], max_tokens: 1 };
      const { data } = Usage.safeParse(parsed(await question(this.server, "/v1/chat/completions", body, signal, COUNT_LIMIT_MS)));
      return { fits: true, tokens: data?.usage.prompt_tokens };
    } catch (error) {
      const { message } = error as APICallError;
      if (signal.aborted || !REFUSED.test(message)) {
        throw error;
      }
      const number = NUMBER.exec(message)?.[1];
      return { fits: false, ...(number === undefined ? {} : { tokens: Number(number) }) };
    }
  }
}
