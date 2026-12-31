import { parseBackendId } from "@aaroncx/protocol";
import { streamText } from "ai";
import { answerToClaude, type AnswerEvent, askedByClaude, type ModelPart } from "./claude-messages.ts";
import { LearnedPictures, ShownPictures } from "./claude-pictures.ts";
import { SIZE_FOR_CLAUDE } from "./claude-size.ts";
import { type ChatCount, TooLongError } from "./lm-studio.ts";
import { NO_ANSWER, PART_SIZE, STEP_SIZE_LIMIT } from "./loop.ts";
import { Secrets } from "./output.ts";
import { buildNativeModel, configuredKeys, isTooLong, isUnreadable, loadProvidersConfig, type NativeModel, providerErrorDetail, providerErrorText, refusalOf, UNREADABLE_TRIES } from "./provider.ts";

/**
 * The door through which Claude Code reaches a local server (decision record 0025). Claude Code never speaks to that server itself:
 * most of them cut a chat that is too long and say nothing of it, and one can pass the chat on to a company. So each request goes to
 * the client of monad's own loop, which asks who answers before it sends anything, sets the size, and has a chat that is too long refused.
 *
 * Claude Code tries again after most failures, up to eleven times over some minutes, but not after a request that it is told was
 * wrong. So that is what every failure is called here, and what goes away by itself was tried again before that by the client.
 */

/** An answer begins at once, and a server that loads a model or reads a long chat can say nothing for minutes. */
const PING_MS = 10_000;
/** The longest silence of a server, as in monad's own loop. */
const SILENCE_MS = 600_000;
const NO_END = "The model wrote more than 4 MiB in one answer and came to no end, so monad stopped it. Ask for a smaller step, or start a new chat with another model.";

/**
 * A sign-in of Claude Code's or a key of Anthropic's, with some of its letters: the beginning alone is in many a program. Only as it is
 * written. What a command made of it goes through, and that command asked the person.
 */
const SIGN_IN = /sk-ant-(?:oat|ort|api)\d*-?[\w-]{4}/;

const refused = (message: string) => Response.json(wrong(message), { status: 400 });
const wrong = (message: string): AnswerEvent => ({ type: "error", error: { type: "invalid_request_error", message } });

/** A chat in Claude Code keeps its model, so what a sentence of monad's own loop advises has to be another one. */
const inThisChat = (sentence: string) =>
  sentence.replace(/\b(c)hoose (another model|a model with more room)\b/gi, (_, first: string, which: string) => `${first === "C" ? "S" : "s"}tart a new chat with ${which}`);

/** Whether a server has begun to answer by this part. An answer without a word is one too. */
const begins = (part: { type: string; finishReason?: string }) =>
  part.type === "finish-step" ? part.finishReason !== "error" && part.finishReason !== "interrupted" : !NO_ANSWER.includes(part.type);

type Options = NativeModel["settings"]["providerOptions"][string];

/**
 * What a server is told so that a model does not think until its answer is full: at the most `half` of the answer, or `none` at all. An
 * Ollama has only the second, and nothing is known of LM Studio's. Four answers of nothing but thoughts end a turn of Claude Code's.
 */
const THINKING: Partial<Record<string, { half?: (tokens: number) => Options; none: Options }>> = {
  ollama: { none: { think: false } },
  "llama-cpp": { half: (tokens) => ({ thinking_budget_tokens: tokens }), none: { chat_template_kwargs: { enable_thinking: false } } },
  vllm: { none: { chat_template_kwargs: { enable_thinking: false } } },
};

/** The options of a request: the person's own stand above the half, and nobody waits for the thoughts about a summary. */
function optionsFor(native: NativeModel, settings: NativeModel["settings"], maxOutputTokens: number, isSummary: boolean): NativeModel["settings"]["providerOptions"] {
  const { half, none } = THINKING[native.server?.() ?? ""] ?? {};
  return Object.fromEntries(
    Object.entries(settings.providerOptions).map(([name, own]) => [name, { ...half?.(Math.floor(maxOutputTokens / 2)), ...own, ...(isSummary ? none : {}) }]),
  );
}

/** What the door keeps of a chat from one request to the next. */
export interface DoorChat {
  /** Tells the person something, in the log of the session. */
  tell?: (message: string) => void;
  pictures?: LearnedPictures;
  /** For buildNativeModel. */
  counts?: Map<string, ChatCount>;
}

export interface DoorOptions {
  env?: Record<string, string | undefined>;
  /** For tests. */
  pingMs?: number;
  silenceMs?: number;
}

/**
 * Makes what answers one request of Claude Code's. `backend` is what the chat runs on, whatever model the request names. Whoever calls has made
 * sure who asks, and that the chat agreed to this provider as it is now.
 */
export function createClaudeDoor({ env = process.env, pingMs = PING_MS, silenceMs = SILENCE_MS }: DoorOptions = {}) {
  return (backend: string, body: unknown, signal: AbortSignal, chat: DoorChat = {}): Response => {
    const spec = parseBackendId(backend);
    if (spec?.kind !== "native") {
      return refused("This chat does not run on a local model.");
    }
    const { provider, model } = spec;
    if (SIGN_IN.test(JSON.stringify(body))) {
      return refused(`A sign-in of Claude Code or a key of Anthropic's is in the text of this chat, so monad did not send it to ${provider}. Start a new chat.`);
    }
    let native: NativeModel;
    let asked: ReturnType<typeof askedByClaude>;
    const secrets = new Secrets();
    try {
      const config = loadProvidersConfig(env);
      secrets.add(configuredKeys(config, env));
      chat.counts ??= new Map();
      native = buildNativeModel(spec, config, env, { idBaseUrl: "loopback-or-configured", usualSize: SIZE_FOR_CLAUDE, counts: chat.counts });
    } catch (error) {
      console.error(`monad: Claude Code on ${provider}: ${secrets.scrub((error as Error).message)}`);
      return refused(`monad cannot reach ${provider} as it is set up now. On the computer run: monad harness`);
    }
    try {
      asked = askedByClaude(body, native.oneCallEach);
    } catch {
      return refused("monad does not know this kind of request, so no model got it.");
    }
    // The small ones beside a chat, such as the one for a title. A server with one place would forget the chat for it.
    if (Object.keys(asked.tools).length === 0) {
      return refused("monad gives a local model only the requests of the chat itself.");
    }
    const log = (error: unknown) => console.error(`monad: Claude Code on ${provider}: ${secrets.scrub(providerErrorDetail(error, native.baseURL)).slice(0, 1000)}`);
    const wordsOf = (error: unknown) => inThisChat(secrets.scrub(providerErrorText(error, backend)));
    const stop = new AbortController();
    const stops = AbortSignal.any([signal, stop.signal]);
    const givenUp = new AbortController();
    /** The parts of an answer, which end with an error where the server says nothing for too long, or more than a step of monad's own loop may have. */
    const heard = async function* (parts: Parameters<typeof answerToClaude>[0]) {
      const quiet = () => givenUp.abort(new Error(`the model server sent nothing for ${silenceMs / 1000} s`));
      let timer = setTimeout(quiet, silenceMs);
      let size = 0;
      try {
        for await (const part of parts) {
          clearTimeout(timer);
          size += PART_SIZE + ("text" in part ? part.text : "delta" in part ? part.delta : "").length;
          if (size > STEP_SIZE_LIMIT) {
            givenUp.abort(new Error(NO_END));
            break;
          }
          timer = setTimeout(quiet, silenceMs);
          yield part;
        }
      } finally {
        clearTimeout(timer);
      }
      givenUp.signal.throwIfAborted();
    };
    const answer = async function* (): AsyncGenerator<AnswerEvent> {
      const settings = (await native.look?.(stops, { isForFiles: true })) ?? native.settings;
      const { instructions, tools, isSummary } = asked;
      const maxOutputTokens = Math.min(asked.maxOutputTokens, Math.floor(settings.contextWindow / 2));
      chat.pictures ??= new LearnedPictures();
      const shown = new ShownPictures(asked, chat.pictures, settings.seesPictures === true);
      let { messages, tokens } = asked.chat(shown.lines);
      const ask = () =>
        streamText({
          model: native.model,
          instructions,
          messages,
          tools,
          abortSignal: AbortSignal.any([stops, givenUp.signal]),
          maxRetries: 2,
          maxOutputTokens,
          providerOptions: optionsFor(native, settings, maxOutputTokens, isSummary),
          onError: () => {}, // It is also a part of the stream.
          onWarning: () => {}, // One can quote the chat.
        }).stream;
      /**
       * The parts of the answer. Where the server refuses the request before it begins one, that can be for a picture, so the request goes
       * out again without some of them (ShownPictures.leaveOut). `refusal` is what it said then. The same request goes out again where the
       * answer ends in a call that nobody can read, and that was so `unreadable` times before it.
       */
      const parts = async function* (refusal?: unknown, unreadable = 0): ReturnType<typeof heard> {
        let hasBegun = false;
        let isRefused = false;
        let isBroken = false;
        let hasCall = false;
        /** The last words or thoughts. */
        let said: ModelPart | undefined;
        for await (const part of heard(ask())) {
          if (hasBegun && !hasCall && part.type === "error" && unreadable < UNREADABLE_TRIES && isUnreadable(part.error)) {
            isBroken = true;
            log(part.error);
            break;
          }
          if (!hasBegun && part.type === "error") {
            const kind = refusalOf(part.error, false); // No company is behind this door.
            isRefused = kind !== undefined && shown.leaveOut(kind, part.error instanceof TooLongError ? part.error.over : 0);
            if (isRefused) {
              refusal = part.error;
              break;
            }
          }
          if (!hasBegun && begins(part)) {
            hasBegun = true;
            const which = shown.answered();
            if (which !== undefined) {
              log(refusal);
              // The usual sentence for a chat that is too long would be false: without them it fits.
              const why = isTooLong(refusal) ? "it has no room for them." : `a request with them was refused: ${wordsOf(refusal).slice(0, 500)}`;
              chat.tell?.(`The model gets this chat without ${which} pictures, because ${why}`);
            }
          }
          hasCall ||= part.type === "tool-call";
          said = part.type === "text-delta" || part.type === "reasoning-delta" ? part : said;
          yield part;
        }
        if (isRefused) {
          ({ messages, tokens } = asked.chat(shown.lines));
          yield* parts(refusal);
        } else if (isBroken) {
          if (said) {
            yield { ...said, text: "\n\n" } as ModelPart;
          }
          yield* parts(undefined, unreadable + 1);
        }
      };
      yield* answerToClaude(parts(), { model, tokens: () => tokens });
    };
    const encoder = new TextEncoder();
    const events = new ReadableStream<Uint8Array>({
      async start(out) {
        const send = (event: AnswerEvent) => {
          if (!stops.aborted) {
            out.enqueue(encoder.encode(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`));
          }
        };
        const beat = setInterval(() => send({ type: "ping" }), pingMs);
        send({ type: "ping" });
        try {
          for await (const event of answer()) {
            send(event);
          }
        } catch (error) {
          if (!stops.aborted) {
            log(error);
            send(wrong(isTooLong(error) ? "prompt is too long" : wordsOf(error)));
          }
        } finally {
          clearInterval(beat);
          if (!stop.signal.aborted) {
            out.close(); // Whoever stopped reading has closed it.
          }
        }
      },
      cancel: () => stop.abort(),
    });
    return new Response(events, { headers: { "content-type": "text/event-stream", "cache-control": "no-cache" } });
  };
}
