import { type LanguageModelMiddleware, wrapLanguageModel } from "ai";

type Wrapped = Parameters<NonNullable<LanguageModelMiddleware["wrapStream"]>>[0];
type Prompt = Wrapped["params"]["prompt"];
type StreamPart = Awaited<ReturnType<Wrapped["doStream"]>>["stream"] extends ReadableStream<infer P> ? P : never;
type Marks = NonNullable<Prompt[number]["providerOptions"]>;
/** What came of one part. Of a call it is only the id and the marks: the loop has its name and its input. */
type Part = { type: "text" | "reasoning" | "tool-call"; id: string; text: string; marks: Marks };
/** A piece of what a model thought, in OpenRouter's form. */
type Detail = { type: string; text?: string; summary?: string; signature?: string | null };

/** One answer as its provider gave it. */
class Answer {
  private readonly parts = new Map<string, Part>();
  private readonly details: Detail[] = [];

  read(part: StreamPart): void {
    const text = "delta" in part ? part.delta : "";
    if (part.type === "text-start" || part.type === "text-delta" || part.type === "text-end") {
      this.add("text", part.id, part.providerMetadata, text);
    } else if (part.type === "reasoning-start" || part.type === "reasoning-delta" || part.type === "reasoning-end") {
      this.add("reasoning", part.id, part.providerMetadata, text);
    } else if (part.type === "tool-input-start") {
      this.add("tool-call", part.id);
    } else if (part.type === "tool-call") {
      this.add("tool-call", part.toolCallId, part.providerMetadata);
    } else if (part.type === "raw") {
      // The SDK does not read these.
      const { choices } = Object(part.rawValue) as { choices?: { delta?: { reasoning_details?: Detail[] | null } }[] };
      choices?.[0]?.delta?.reasoning_details?.forEach((piece) => this.join(piece));
    }
  }

  private add(type: Part["type"], id: string, more: Marks = {}, text = ""): void {
    const before = this.parts.get(id) ?? { type, id, text: "", marks: {} };
    const names = Object.keys({ ...before.marks, ...more });
    const marks = Object.fromEntries(names.map((name) => [name, { ...before.marks[name], ...more[name] }]));
    this.parts.set(id, { ...before, text: before.text + text, marks });
  }

  /** The pieces of one text or summary become one. A signature closes a text. OpenRouter's own SDK does the same. */
  private join(piece: Detail): void {
    const last = this.details.at(-1);
    if (last?.type !== piece.type || piece.type === "reasoning.encrypted" || last.signature) {
      this.details.push({ ...piece });
      return;
    }
    const grown = (name: "text" | "summary") => (piece[name] === undefined ? {} : { [name]: (last[name] ?? "") + piece[name] });
    Object.assign(last, { ...piece, ...grown("text"), ...grown("summary") });
  }

  /** The loop's two messages of this step as the provider gave it, unless the loop has other words or calls. */
  asGiven([said, results]: Prompt): Prompt | undefined {
    if (said?.role !== "assistant" || results?.role !== "tool") {
      return undefined; // The person wrote.
    }
    const own = [...this.parts.values()];
    const textOf = (parts: { type: string; text?: string }[]) =>
      parts.map(({ type, text }) => (type === "text" ? text : "")).join("").trim();
    const calls = said.content.filter((part) => part.type === "tool-call");
    const ids = own.flatMap(({ type, id }) => (type === "tool-call" ? [id] : []));
    if (textOf(said.content) !== textOf(own) || calls.length !== ids.length) {
      return undefined;
    }
    const content = own.flatMap(({ type, id, text, marks: providerOptions }) => {
      if (type === "tool-call") {
        return { ...(calls[ids.indexOf(id)] as (typeof calls)[number]), toolCallId: id, providerOptions };
      }
      // Nobody asks for a thought back that has no mark. A blank text goes back only with one: OpenAI's texts have it and
      // must follow their thought, Anthropic's have none and are refused when blank.
      const isSent = Object.keys(providerOptions).length > 0 || (type === "text" && text.trim() !== "");
      return isSent ? { type, text, providerOptions } : [];
    });
    const idOf = (loopId: string) => ids[calls.findIndex(({ toolCallId }) => toolCallId === loopId)] ?? loopId;
    const providerOptions = this.details.length > 0 ? { openaiCompatible: { reasoning_details: this.details } } : undefined;
    return [
      { ...said, content, providerOptions },
      { ...results, content: results.content.map((part) => ("toolCallId" in part ? { ...part, toolCallId: idOf(part.toolCallId) } : part)) },
    ];
  }
}

/** What the loop has to know of it, because none of it is in the messages: it takes room in the model's window. */
export interface Thinking {
  /** Whether there was any in the last request. */
  sent: boolean;
  /** Leaves all of it out of the next request. */
  drop(): void;
}

/** The loop's own messages have no thought and no options. */
const hasThought = ({ content, providerOptions }: Prompt[number]) =>
  providerOptions !== undefined || (typeof content !== "string" && content.some(({ type }) => type === "reasoning"));

/**
 * `model`, which gets back what it thought in the running turn, because its provider wants that with the results of its calls
 * (decision record 0011): each step as it was given, with the thinking, its signatures and the calls' own ids, none of
 * which the loop puts into its messages. The marks are in memory alone, and all of it goes to no other model. Providers
 * refuse a thought when anything before it has changed since, or when one before it is missing. So all of it is dropped,
 * and begins anew with the next step, when the loop changed anything in the last request, when a step failed in
 * between, and when the person wrote.
 */
export function keepThinking(model: Parameters<typeof wrapLanguageModel>[0]["model"]): { model: typeof model; thinking: Thinking } {
  /** The last request that was answered in full: as the loop made it, and as it was sent. */
  let last: { asked: string; sent: Prompt; answer: Answer } | undefined;
  const thinking: Thinking = {
    sent: false,
    drop() {
      last = undefined;
    },
  };
  const wrapStream = async ({ params, model }: Wrapped) => {
    const { prompt } = params;
    const goesOn = last?.asked === JSON.stringify(prompt.slice(0, -2));
    const step = goesOn ? last?.answer.asGiven(prompt.slice(-2)) : undefined;
    const sent = last && step ? [...last.sent, ...step] : prompt;
    thinking.sent = sent.some(hasThought);
    const { stream, ...rest } = await model.doStream({ ...params, prompt: sent, includeRawChunks: true });
    const answer = new Answer();
    let failed = false;
    const reader = new TransformStream<StreamPart, StreamPart>({
      transform(part, controller) {
        answer.read(part);
        failed ||= part.type === "error";
        if (part.type === "finish" && !failed && ["stop", "tool-calls", "length"].includes(part.finishReason.unified)) {
          last = { asked: JSON.stringify(prompt), sent, answer };
        }
        controller.enqueue(part); // The SDK drops the raw ones, which nobody else asked for.
      },
    });
    return { ...rest, stream: stream.pipeThrough(reader) };
  };
  return { model: wrapLanguageModel({ model, middleware: { specificationVersion: "v4", wrapStream } }), thinking };
}
