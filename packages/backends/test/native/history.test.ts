import { describe, expect, test } from "bun:test";
import type { ContentBlock, SessionUpdate } from "@agentclientprotocol/sdk";
import { attachmentLink } from "@aaroncx/engine";
import type { EventRecord } from "@aaroncx/protocol";
import type { ModelMessage } from "ai";
import { callsApart, cutSaid, messagesFromLog, requestId, SAID_LIMIT } from "../../src/native/history.ts";
import { Secrets } from "../../src/native/output.ts";
import { SECRET } from "./helpers.ts";

const event = (kind: EventRecord["kind"], payload: unknown): EventRecord => ({
  seq: 1,
  sessionId: "s",
  ts: new Date(0).toISOString(),
  kind,
  payload,
});
const prompt = (...blocks: (string | ContentBlock)[]) =>
  event("prompt", {
    sessionId: "s",
    prompt: blocks.map((block) => (typeof block === "string" ? { type: "text", text: block } : block)),
  });
const update = (sent: SessionUpdate | Record<string, unknown>) => event("update", { sessionId: "s", update: sent });
const text = (said: string, messageId = "m1") =>
  update({ sessionUpdate: "agent_message_chunk", messageId, content: { type: "text", text: said } });
const started = (toolCallId: string, name = "shell") =>
  update({ sessionUpdate: "tool_call", toolCallId, title: name, name, status: "pending", rawInput: {}, content: [] });
const refined = (toolCallId: string, rawInput: unknown) =>
  update({ sessionUpdate: "tool_call_update", toolCallId, title: "t", rawInput });
const ended = (toolCallId: string, said: string, status = "completed", rest = {}) =>
  update({
    sessionUpdate: "tool_call_update",
    toolCallId,
    status,
    content: [{ type: "content", content: { type: "text", text: said } }],
    ...rest,
  });

const rebuild = (...events: EventRecord[]) => messagesFromLog(events, new Set()).messages;
const user = (content: string) => ({ role: "user" as const, content });
const asked = (...calls: [id: string, name: string, input: object][]) =>
  calls.map(([id, toolName, input]) => ({ type: "tool-call", toolCallId: requestId(id), toolName, input }));
const answered = (...outputs: [id: string, name: string, value: string, type?: string][]) => ({
  role: "tool",
  content: outputs.map(([id, toolName, value, type = "text"]) => ({
    type: "tool-result",
    toolCallId: requestId(id),
    toolName,
    output: { type, value },
  })),
});
/** What stands where a turn ended after a call without an answer. */
const unanswered = { role: "assistant", content: [{ type: "text", text: "(The turn ended here.)" }] };

describe("requestId", () => {
  test("nine letters and digits, always the same for a call", () => {
    expect(requestId("call_0123456789abcdef0123456789abcdef")).toBe("ik19u4bjd");
  });

  test("none comes twice in 100,000 calls", () => {
    const ids = Array.from({ length: 100_000 }, (_, at) => requestId(`call_${at.toString(16).padStart(32, "0")}`));
    expect(new Set(ids).size).toBe(100_000);
    expect(ids.every((id) => /^[a-z0-9]{9}$/.test(id))).toBe(true);
  });
});

describe("cutSaid", () => {
  const message = (said: string, input: object) =>
    rebuild(text(said), started("c1", "edit_file"), refined("c1", input))[0] as ModelMessage;

  test("shortens the text and every long argument, and says by how much", () => {
    const input = { path: "a", old: "o".repeat(30), edits: [1, 2, { x: "y".repeat(30) }], all: true };
    expect(cutSaid(message("t".repeat(25), input), 20)).toEqual({
      role: "assistant",
      content: [
        { type: "text", text: `${"t".repeat(20)}\n[... 5 characters cut]` },
        ...asked(["c1", "edit_file", { ...input, old: `${"o".repeat(20)}\n[... 10 characters cut]`, edits: '[1,2,{"x":"yyyyyyyyy\n[... 24 characters cut]' }]),
      ],
    } as never);
  });

  test("twice is the same as once to the lower limit", () => {
    const whole = message("0123456789".repeat(20), { content: "abcdefghij".repeat(20) });
    for (const [first, second] of [[100, 50], [50, 50], [199, 7], [200, 100]] as const) {
      expect(cutSaid(cutSaid(whole, first), second)).toEqual(cutSaid(whole, second));
    }
    expect(cutSaid(whole, 200)).toEqual(whole);
  });

  test("leaves what others wrote alone", () => {
    const [prompted, , result] = rebuild(prompt("p".repeat(50)), started("c1"), ended("c1", "r".repeat(50)));
    for (const other of [prompted, result] as ModelMessage[]) {
      expect(cutSaid(other, 10)).toEqual(other);
    }
  });
});

test("callsApart: each call in a message of its own with its result behind it, the words before the first", () => {
  const rounds = [
    ...[prompt("go"), text("Both."), started("c1", "read_file"), started("c2"), started("c3"), refined("c1", { path: "a" })],
    ...[ended("c1", "one"), ended("c2", "two", "failed"), ended("c3", "three"), started("c4"), started("c5"), ended("c4", "four"), ended("c5", "five")],
    ...[text("Now one.", "m2"), started("c6"), ended("c6", "six"), text("Done.", "m3")],
  ];
  const messages = rebuild(...rounds);
  expect(callsApart(messages)).toEqual([
    user("go"),
    { role: "assistant", content: [{ type: "text", text: "Both." }, ...asked(["c1", "read_file", { path: "a" }])] },
    answered(["c1", "read_file", "one"]),
    { role: "assistant", content: asked(["c2", "shell", {}]) },
    answered(["c2", "shell", "two", "error-text"]),
    { role: "assistant", content: asked(["c3", "shell", {}]) },
    answered(["c3", "shell", "three"]),
    { role: "assistant", content: asked(["c4", "shell", {}]) },
    answered(["c4", "shell", "four"]),
    { role: "assistant", content: asked(["c5", "shell", {}]) },
    answered(["c5", "shell", "five"]),
    ...messages.slice(-3),
  ] as never);
});

describe("messagesFromLog", () => {
  test("text only, thoughts left out", () => {
    const thought = { sessionUpdate: "agent_thought_chunk", messageId: "m1", content: { type: "text", text: "hm" } };
    expect(rebuild(prompt("hello"), update(thought), text("Hi "), text("there"), prompt("bye"))).toEqual([
      user("hello"),
      { role: "assistant", content: [{ type: "text", text: "Hi there" }] },
      user("bye"),
    ] as never);
  });

  test("a tool round: the input is the one that ran, text after the call is still this step's", () => {
    expect(
      rebuild(
        prompt("go"),
        text("Let me"),
        started("c1"),
        text(" see."),
        refined("c1", { command: "ls" }),
        ended("c1", "a\n[exit code 0]"),
        text("Done.", "m2"),
      ),
    ).toEqual([
      user("go"),
      { role: "assistant", content: [{ type: "text", text: "Let me see." }, ...asked(["c1", "shell", { command: "ls" }])] },
      answered(["c1", "shell", "a\n[exit code 0]"]),
      { role: "assistant", content: [{ type: "text", text: "Done." }] },
    ] as never);
  });

  test("two calls in one step are one message; a call after a finished one starts the next step", () => {
    expect(
      rebuild(
        started("c1", "read_file"),
        started("c2", "mcp__monad-checks__run_checks"),
        refined("c1", { path: "a" }),
        ended("c1", "no such file: a", "failed"),
        refined("c2", {}),
        ended("c2", "pass"),
        started("c3"),
        ended("c3", "x"),
      ),
    ).toEqual([
      { role: "assistant", content: asked(["c1", "read_file", { path: "a" }], ["c2", "run_checks", {}]) },
      answered(["c1", "read_file", "no such file: a", "error-text"], ["c2", "run_checks", "pass"]),
      { role: "assistant", content: asked(["c3", "shell", {}]) },
      answered(["c3", "shell", "x"]),
    ] as never);
  });

  test("steps of text alone are told apart by their message id", () => {
    expect(rebuild(text("one", "m1"), text("two", "m2"))).toEqual([
      { role: "assistant", content: [{ type: "text", text: "one" }] },
      { role: "assistant", content: [{ type: "text", text: "two" }] },
    ] as never);
  });

  test("an invalid call keeps what can be sent back, under a name a provider takes", () => {
    const messages = rebuild(
      started("c1", 'ba"sh'),
      started("c2"),
      started("c3"),
      ended("c1", "There is no tool", "failed", { rawInput: { command: "ls" } }),
      ended("c2", "Invalid arguments", "failed", { rawInput: '{"comm' }),
      ended("c3", "Invalid arguments", "failed", { rawInput: ["ls"] }),
    );
    expect(messages[0]).toEqual({
      role: "assistant",
      content: asked(["c1", "unknown_tool", { command: "ls" }], ["c2", "shell", {}], ["c3", "shell", {}]),
    } as never);
  });

  test("a call with no end, then a new prompt", () => {
    expect(rebuild(prompt("go"), started("c1"), refined("c1", { command: "ls" }), prompt("again"))).toEqual([
      user("go"),
      { role: "assistant", content: asked(["c1", "shell", { command: "ls" }]) },
      answered(["c1", "shell", "The call did not complete.", "error-text"]),
      unanswered,
      user("again"),
    ] as never);
  });

  test("whitespace before a call is dropped, and an empty step leaves nothing", () => {
    expect(rebuild(text("\n\n"), started("c1"), ended("c1", "x"), text("  ", "m2"), prompt("go"))).toEqual([
      { role: "assistant", content: asked(["c1", "shell", {}]) },
      answered(["c1", "shell", "x"]),
      unanswered,
      user("go"),
    ] as never);
  });

  test("messages with no answer between them are one", () => {
    expect(rebuild(prompt("one"), prompt("two"), text(" ", "m1"), prompt("three"), text("ok", "m2"), prompt("four"))).toEqual([
      user("one\n\ntwo\n\nthree"),
      { role: "assistant", content: [{ type: "text", text: "ok" }] },
      user("four"),
    ] as never);
  });

  test("every kind of prompt block becomes text", () => {
    const blocks: ContentBlock[] = [
      { type: "resource", resource: { uri: "file:///a.ts", text: "let a;" } },
      { type: "resource", resource: { uri: "file:///b.bin", blob: "AAAA" } },
      { type: "resource_link", uri: "file:///c.ts", name: "c.ts" },
      { type: "image", data: "AAAA", mimeType: "image/png" },
    ];
    expect(rebuild(prompt("look:", ...blocks), text("ok"), prompt(" "))).toEqual([
      user("look:\nfile:///a.ts\nlet a;\n[resource omitted]\n[resource link: file:///c.ts]\n[image omitted]"),
      { role: "assistant", content: [{ type: "text", text: "ok" }] },
      user("(empty message)"),
    ] as never);
  });

  const picture = (at: number) => attachmentLink({ sha256: at.toString(16).padStart(64, "0"), name: `Photo ${at}.jpg`, kind: "image/jpeg", size: 1_000 });
  const unseen = "[A picture was here. This model cannot see pictures.]";
  const ok = { role: "assistant", content: [{ type: "text", text: "ok" }] };

  test("a picture from a phone becomes a sentence, and a link that only looks like one stays a link", () => {
    const link: ContentBlock = { type: "resource_link", uri: "monad-attachment:../key", name: "Photo 2.jpg" };
    expect(rebuild(prompt(picture(1), picture(2), "What is this?"), text("ok"), prompt(picture(3)), text("ok"), prompt(link))).toEqual([
      user(`${unseen}\n${unseen}\nWhat is this?`),
      ok,
      user(unseen),
      ok,
      user("[resource link: monad-attachment:../key]"),
    ] as never);
  });

  describe("for a model that sees", () => {
    const part = (at: number) => ({ type: "file" as const, mediaType: "image/jpeg", data: `/9j/${at}` });
    const words = (said: string) => ({ type: "text" as const, text: said });
    /** Each picture as its number, but for the ones that are `gone`. */
    const seen = (events: EventRecord[], gone: number[] = [], leftOut = 0, refused: number[] = []) =>
      messagesFromLog(events, new Set(), SAID_LIMIT, new Secrets(), {
        leftOut,
        refused: (at) => refused.includes(at),
        read: ({ sha256, name }) => (gone.includes(Number.parseInt(sha256, 16)) ? `gone: ${name}` : part(Number.parseInt(sha256, 16))),
      }).messages;

    test("its pictures are parts before the words, and a message without one is a plain text as ever", () => {
      expect(seen([prompt(picture(1), picture(2), "What is this?"), text("ok"), prompt("And", "now?"), text("ok"), prompt(picture(3))])).toEqual([
        { role: "user", content: [part(1), part(2), words("What is this?")] },
        ok,
        user("And\nnow?"),
        ok,
        { role: "user", content: [part(3)] },
      ] as never);
    });

    test("only the newest ten of a chat, whichever messages they are in, and those before them are not read", () => {
      const events = [1, 4, 7, 10].flatMap((at) => [prompt(picture(at), picture(at + 1), picture(at + 2), `from ${at}`), text("ok")]);
      const older = "[An older picture was here. It is not sent again.]";
      const read: string[] = [];
      const { messages, pictures, newPictures } = messagesFromLog(events, new Set(), SAID_LIMIT, new Secrets(), {
        leftOut: 0,
        refused: () => false,
        read: ({ name }) => {
          read.push(name);
          return part(0);
        },
      });
      expect(read).toEqual(Array.from({ length: 10 }, (_, at) => `Photo ${at + 3}.jpg`));
      expect(messages[0]).toEqual({ role: "user", content: [words(`${older}\n${older}`), part(0), words("from 1")] });
      expect([pictures, newPictures]).toEqual([[undefined, undefined, ...Array(10).fill(part(0))], 3]);
      // One that got no answer is answered with the next, so its pictures are new as well.
      expect(messagesFromLog([...events, prompt("again")], new Set(), SAID_LIMIT, new Secrets(), { leftOut: 0, refused: () => false, read: () => part(0) }).newPictures).toBe(0);
      expect(messagesFromLog([...events.slice(0, -1), prompt(picture(13), "again")], new Set(), SAID_LIMIT, new Secrets(), { leftOut: 0, refused: () => false, read: () => part(0) }).newPictures).toBe(4);
      // Those that were left out to make room stay out, and count as the first ones.
      expect(seen(events, [], 4).slice(0, 3)).toEqual([
        user(`${older}\n${older}\n${older}\nfrom 1`),
        ok,
        { role: "user", content: [words(older), part(5), part(6), words("from 4")] },
      ] as never);
      // Those that a server refused say that, before any other reason, and any others beside them are there.
      const refused = "[A picture was here. The server refused a request with it.]";
      expect(seen(events, [], 4, [0, 1])[0]).toEqual(user(`${refused}\n${refused}\n${older}\nfrom 1`));
      expect(seen(events.slice(0, 1), [], 0, [1])[0]).toEqual({ role: "user", content: [part(1), words(refused), part(3), words("from 1")] } as never);
    });

    test("one that the computer does not have any more is a sentence among the others", () => {
      expect(seen([prompt(picture(1), picture(2), picture(3), "Look")], [2])).toEqual([
        { role: "user", content: [part(1), words("gone: Photo 2.jpg"), part(3), words("Look")] },
      ]);
      expect(seen([prompt(picture(1), "Look")], [1])).toEqual([user("gone: Photo 1.jpg\nLook")]);
    });

    test("messages without an answer between them are one, with the pictures of both", () => {
      expect(seen([prompt(picture(1), "one"), prompt("two"), prompt(picture(2))])).toEqual([
        { role: "user", content: [part(1), words("one"), words("two"), part(2)] },
      ]);
      expect(seen([prompt("one"), prompt(picture(1), "two")])).toEqual([{ role: "user", content: [words("one"), part(1), words("two")] }]);
    });

    test("a key and half an emoji are taken out of the words, and nothing out of a picture", () => {
      const events = [prompt(picture(1), `use ${SECRET} \ud83d`)];
      const [message] = messagesFromLog(events, new Set(), SAID_LIMIT, new Secrets([SECRET, "/9j/1"]), { leftOut: 0, refused: () => false, read: () => part(1) }).messages;
      expect(message?.content).toEqual([part(1), words("use [redacted] \ufffd")]);
    });
  });

  test("what another backend left in the background is said to be gone", () => {
    const events = [started("c1"), refined("c1", { command: "serve", background: true }), ended("c1", "pid 7")];
    const value = (own: string[]) => JSON.stringify(messagesFromLog(events, new Set(own)).messages[1]);
    expect(value([])).toContain("pid 7\\n[the session's backend restarted after this call");
    expect(value(["c1"])).not.toContain("restarted");
    const failed = [started("c1"), refined("c1", { command: "serve", background: true }), ended("c1", "no", "failed")];
    expect(JSON.stringify(messagesFromLog(failed, new Set()).messages)).not.toContain("restarted");
  });

  test("the last token count, with the messages it covers", () => {
    const usage = (used: number) => update({ sessionUpdate: "usage_update", used, size: 100 });
    const events = [
      ...[prompt("go"), text("a"), started("c1"), usage(40), ended("c1", "x")],
      ...[text("b", "m2"), started("c2"), usage(70), ended("c2", "y"), prompt("more")],
    ];
    const { measured, messages } = messagesFromLog(events, new Set());
    expect(measured).toEqual({ tokens: 70, messages: 4 });
    expect(messages.map(({ role }) => role)).toEqual(["user", "assistant", "tool", "assistant", "tool", "assistant", "user"]);
    expect(messagesFromLog([prompt("go"), text("a")], new Set()).measured).toBeUndefined();
  });

  test("a call logged with no input at all still rebuilds", () => {
    const bare = update({ sessionUpdate: "tool_call", toolCallId: "c1", name: "shell" });
    expect(rebuild(bare, ended("c1", "x"))[0]).toEqual({ role: "assistant", content: asked(["c1", "shell", {}]) } as never);
  });

  test("events that cannot be read are counted, and the rest is kept", () => {
    const { messages, unreadable } = messagesFromLog(
      [
        prompt("go"),
        event("update", null),
        update({ sessionUpdate: "agent_message_chunk", content: null }),
        ended("never-started", "x"),
        event("prompt", { prompt: "not blocks" }),
        text("ok"),
      ],
      new Set(),
    );
    expect(unreadable).toBe(4);
    expect(messages).toEqual([user("go\n\n(empty message)"), { role: "assistant", content: [{ type: "text", text: "ok" }] }] as never);
  });

  test("a key known now is taken out of all of it, also where a text is cut or came in pieces", () => {
    const long = "x".repeat(SAID_LIMIT - 10);
    const events = [
      ...[prompt(`it is ${SECRET}`), text(long), text(SECRET.slice(0, 8)), text(SECRET.slice(8)), started("c1")],
      ...[refined("c1", { command: `echo ${SECRET}` }), ended("c1", `${SECRET}\n`)],
    ];
    const { messages } = messagesFromLog(events, new Set(), SAID_LIMIT, new Secrets([SECRET]));
    expect(messages).toEqual([
      user("it is [redacted]"),
      { role: "assistant", content: [{ type: "text", text: `${long}[redacted]` }, ...asked(["c1", "shell", { command: "echo [redacted]" }])] },
      answered(["c1", "shell", "[redacted]\n"]),
    ] as never);
  });
});
