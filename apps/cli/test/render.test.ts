import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { EventRecord } from "@aaroncx/protocol";
import type { SessionNotification } from "@agentclientprotocol/sdk";
import { displayProse, displayText, Renderer, replayOf } from "../src/render.ts";
import { renderEvent } from "../src/review.ts";

/**
 * Renderer contract for attach (decision record 0004): updates buffer until
 * the replay count is known, the first N render with a [replay] prefix, one
 * divider prints, and everything after streams live.
 */

let captured = "";
const originalWrite = process.stdout.write;

beforeEach(() => {
  captured = "";
  process.stdout.write = ((chunk: string | Uint8Array) => {
    captured += typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk);
    return true;
  }) as typeof process.stdout.write;
});

afterEach(() => {
  process.stdout.write = originalWrite;
});

function update(sessionUpdate: object): SessionNotification {
  return { sessionId: "s", update: sessionUpdate as SessionNotification["update"] };
}

const chunk = (text: string) =>
  update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
const userChunk = (text: string) =>
  update({ sessionUpdate: "user_message_chunk", content: { type: "text", text } });
const thought = (text: string) =>
  update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text } });

describe("Renderer replay divider", () => {
  test("buffers until beginLive, prefixes replay, prints one divider", () => {
    const renderer = new Renderer({ divider: true });
    renderer.onUpdate(userChunk("hi"));
    renderer.onUpdate(chunk("echo: hi"));
    renderer.onUpdate(chunk(" and more"));
    expect(captured).toBe("");

    // Two of the three buffered updates are replay; the third is live.
    renderer.beginLive(2);
    renderer.onUpdate(chunk(" live tail"));
    renderer.ensureLine();

    const lines = captured.split("\n");
    expect(lines[0]).toBe("[replay] you: hi");
    expect(lines[1]).toBe("[replay] claude: echo: hi");
    expect(lines[2]).toBe("--- live ---");
    expect(lines[3]).toBe(" and more live tail");
    expect(captured.match(/--- live ---/g)).toHaveLength(1);
  });

  test("another message of the agent begins a line of its own, in the replay too, and so do its thoughts", () => {
    const renderer = new Renderer({ divider: true, thoughts: true });
    const said = (messageId: string, text: string) => update({ sessionUpdate: "agent_message_chunk", messageId, content: { type: "text", text } });
    renderer.beginLive(3);
    for (const part of [said("m1", "I "), said("m1", "look."), said("m2", "One."), said("m3", "T"), said("m3", "wo."), said("m4", "Three.")]) {
      renderer.onUpdate(part);
    }
    renderer.ensureLine();
    expect(captured.trimEnd().split("\n")).toEqual(["[replay] claude: I look.", "[replay] claude: One.", "--- live ---", "Two.", "Three."]);
    captured = "";
    for (const [messageId, text] of [["m5", "We "], ["m5", "read."], ["m6", "We need it."]]) {
      renderer.onUpdate(update({ sessionUpdate: "agent_thought_chunk", messageId, content: { type: "text", text } }));
    }
    renderer.ensureLine();
    expect(captured).toBe("[thought] We read.\n[thought] We need it.\n");
  });

  test("a replay names the agent after the backend that served it", () => {
    for (const [backend, label] of [
      ["claude-acp", "claude"],
      ["codex-acp", "codex"],
      ["opencode-acp", "opencode"],
      ["native:openai-compatible/m@http://127.0.0.1:8080/v1", "agent"],
    ]) {
      captured = "";
      const renderer = new Renderer({ backend });
      renderer.onUpdate(chunk("hi"));
      renderer.beginLive(1);
      renderer.ensureLine();
      expect(captured).toBe(`[replay] ${label}: hi\n`);
    }
  });

  const [claude, codex, qwen] = [{ backend: "claude-acp", name: "Claude" }, { backend: "codex-acp", name: "Codex" }, { backend: "native:ollama/qwen3:8b", name: "qwen3:8b" }];
  const passedOn = (why: "limit" | "back", from: object, to: object, message: string) => ({ sessionId: "s", message, notice: true, handover: { why, from, to } });

  test("says how the first AI comes back where another one takes over, and names whoever speaks anew, once", () => {
    const renderer = new Renderer();
    renderer.beginLive(0);
    renderer.onUpdate(chunk("I read"));
    renderer.onError(passedOn("limit", claude, codex, "Codex goes on here."));
    renderer.onUpdate(update({ sessionUpdate: "tool_call", toolCallId: "c", title: "ls", status: "completed" }));
    renderer.onUpdate(chunk("I go "));
    renderer.onUpdate(chunk("on."));
    renderer.turnEnded("end_turn");
    renderer.onUpdate(chunk("Done."));
    expect(renderer.backend).toBe("codex-acp");
    // A question is on the screen as the next one takes over: what waits keeps its order.
    renderer.hold();
    renderer.onUpdate(chunk(" Bye."));
    renderer.onError(passedOn("limit", codex, qwen, "qwen3:8b goes on here."));
    renderer.onUpdate(chunk("Hello."));
    expect(renderer.backend).toBe("codex-acp");
    renderer.flush();
    renderer.onError(passedOn("back", qwen, claude, "Claude goes on here from your next message."));
    renderer.onUpdate(chunk("I am back."));
    renderer.onError({ sessionId: "s", message: "A command still runs.", notice: true });
    renderer.onUpdate(chunk("And done."));
    renderer.ensureLine();
    expect(captured.split("\n")).toEqual([
      "I read",
      "Codex goes on here.",
      "To go back: monad back s",
      "tool: ls (completed)",
      "codex: I go on.",
      "Done. Bye.",
      "qwen3:8b goes on here.",
      "To go back: monad back s",
      "qwen3:8b: Hello.",
      "Claude goes on here from your next message.",
      "claude: I am back.",
      "A command still runs.",
      "And done.",
      "",
    ]);
  });

  test("a replay begins with the AI that the session began with, and each text in it has the name of its own", () => {
    // What monadd says of the session is who has it now. An older one says nothing of who began, and passed nothing on.
    for (const [loaded, first] of [
      [{ _meta: { "monad.sh/replayCount": 4, "monad.sh/backend": "claude-acp" } }, "claude"],
      [{ _meta: { "monad.sh/replayCount": 4 } }, "codex"],
    ] as const) {
      captured = "";
      const renderer = new Renderer({ divider: true, backend: "codex-acp" });
      renderer.onUpdate(userChunk("hi"));
      renderer.onUpdate(chunk("I read."));
      renderer.onError(passedOn("limit", claude, codex, "Codex goes on here."));
      renderer.onUpdate(chunk("I go on."));
      renderer.onUpdate(userChunk("more"));
      renderer.onError(passedOn("back", codex, claude, "Claude goes on here from your next message."));
      renderer.beginLive(...replayOf(loaded));
      renderer.onUpdate(chunk("I am back."));
      renderer.ensureLine();
      expect(captured.split("\n")).toEqual([
        "[replay] you: hi",
        `[replay] ${first}: I read.`,
        "[replay] Codex goes on here.",
        "[replay] To go back: monad back s",
        "[replay] codex: I go on.",
        "[replay] you: more",
        "--- live ---",
        "Claude goes on here from your next message.",
        "claude: I am back.",
        "",
      ]);
    }
    expect([replayOf(undefined), replayOf({ _meta: null }), replayOf({ _meta: { "monad.sh/replayCount": -1, "monad.sh/backend": 7 } })]).toEqual([[0, undefined], [0, undefined], [0, undefined]]);
  });

  test("names another model that somebody chooses for the one that stands in, from the next message on, in the replay and live", () => {
    const chose = (backend: string) => ({ sessionId: "s", backend, by: "human" });
    const llama = "native:ollama/llama3:8b";
    const renderer = new Renderer({ divider: true });
    renderer.onUpdate(userChunk("hi"));
    renderer.onOptions(chose("claude-acp"));
    renderer.onError(passedOn("limit", claude, qwen, "qwen3:8b goes on here."));
    renderer.onUpdate(chunk("I go on"));
    renderer.onOptions(chose(llama));
    renderer.onUpdate(chunk("."));
    renderer.onUpdate(userChunk("more"));
    renderer.onUpdate(chunk("Done."));
    renderer.beginLive(5, "claude-acp");
    renderer.newTurn();
    renderer.onUpdate(chunk("Well."));
    renderer.ensureLine();
    renderer.onOptions(chose(qwen.backend));
    renderer.newTurn();
    renderer.onUpdate(chunk("So."));
    renderer.ensureLine();
    expect(captured.split("\n")).toEqual([
      "[replay] you: hi",
      "[replay] qwen3:8b goes on here.",
      "[replay] To go back: monad back s",
      "[replay] qwen3:8b: I go on.",
      "[replay] you: more",
      "[replay] llama3:8b: Done.",
      "--- live ---",
      "Well.",
      "qwen3:8b: So.",
      "",
    ]);
    expect(renderer.backend).toBe(qwen.backend);
  });

  test("names it also where the first own message is out before the end of the replay is in, and one chosen live waits for the next message", () => {
    const chose = (backend: string, replayed?: true) => ({ sessionId: "s", backend, ...(replayed && { replayed }) });
    const llama = "native:ollama/llama3:8b";
    const replay: Array<(renderer: Renderer) => void> = [
      (renderer) => renderer.onUpdate(userChunk("hi")),
      (renderer) => renderer.onError(passedOn("limit", claude, qwen, "qwen3:8b goes on here.")),
      (renderer) => renderer.onUpdate(chunk("I go on.")),
      (renderer) => renderer.onOptions(chose(llama, true)),
      (renderer) => renderer.onUpdate(chunk(" It is done.")),
      (renderer) => renderer.onOptions(chose(llama, true)),
    ];
    // What comes before the answer to session/load, what comes before the message goes out, and the rest.
    for (let loaded = 0; loaded <= replay.length; loaded += 1) {
      for (let sent = loaded; sent <= replay.length; sent += 1) {
        captured = "";
        const renderer = new Renderer({ divider: true });
        const come = (from: number, to?: number) => replay.slice(from, to).forEach((each) => each(renderer));
        come(0, loaded);
        renderer.beginLive(3, "claude-acp");
        come(loaded, sent);
        renderer.newTurn();
        come(sent);
        renderer.onOptions(chose(qwen.backend));
        renderer.onUpdate(chunk("Well."));
        renderer.ensureLine();
        renderer.newTurn();
        renderer.onUpdate(chunk("So."));
        renderer.ensureLine();
        expect([loaded, sent, ...captured.split("\n").slice(3)]).toEqual([
          ...[loaded, sent],
          "[replay] qwen3:8b: I go on. It is done.",
          "--- live ---",
          "llama3:8b: Well.",
          "qwen3:8b: So.",
          "",
        ]);
      }
    }
  });

  test("keeps the name that the chat has for the one that stands in where only its effort is another one", () => {
    const renderer = new Renderer();
    renderer.beginLive(0);
    renderer.onError(passedOn("limit", claude, { ...qwen, name: "qwen3:8b (native:ollama)" }, "qwen3:8b (native:ollama) goes on here."));
    renderer.onOptions({ sessionId: "s", backend: qwen.backend, effort: "high" });
    renderer.newTurn();
    renderer.onUpdate(chunk("Well."));
    renderer.ensureLine();
    expect(captured.split("\n").at(-2)).toBe("qwen3:8b (native:ollama): Well.");
  });

  test("says nothing of another model where nobody stands in: there no text has the name of one", () => {
    const renderer = new Renderer({ backend: qwen.backend });
    renderer.onUpdate(chunk("One."));
    renderer.beginLive(1);
    renderer.ensureLine();
    renderer.onOptions({ sessionId: "s", backend: "native:ollama/llama3:8b" });
    renderer.newTurn();
    renderer.onUpdate(chunk("Two."));
    renderer.ensureLine();
    expect([captured, renderer.backend]).toEqual(["[replay] agent: One.\nTwo.\n", "native:ollama/llama3:8b"]);
  });

  test("prints the divider immediately for an empty replay", () => {
    const renderer = new Renderer({ divider: true });
    renderer.beginLive(0);
    renderer.onUpdate(chunk("fresh"));
    renderer.ensureLine();
    expect(captured).toBe("--- live ---\nfresh\n");
  });

  test("run mode never prints a divider", () => {
    const renderer = new Renderer({ divider: false });
    renderer.beginLive(0);
    renderer.onUpdate(chunk("hello"));
    renderer.ensureLine();
    expect(captured).toBe("hello\n");
  });
});

describe("Renderer update kinds", () => {
  test("a picture or file of a phone's message is its name and its size, and any other link is none", () => {
    const renderer = new Renderer({ divider: false });
    const link = (more: object) => update({ sessionUpdate: "user_message_chunk", content: { type: "resource_link", uri: `monad-attachment:${"0a".repeat(32)}`, name: "Photo 1.jpg", mimeType: "image/jpeg", size: 412_345, ...more } });
    renderer.onUpdate(link({}));
    renderer.onUpdate(userChunk("What is this?"));
    renderer.beginLive(2);
    renderer.onUpdate(link({ size: 90 }));
    renderer.onUpdate(link({ name: "a\u001b[2Jb\u202e" }));
    renderer.onUpdate(link({ name: "build.log", mimeType: "text/plain", size: 12_345 }));
    renderer.onUpdate(link({ uri: "file:///etc/hosts" }));
    expect(captured).toBe(
      "[replay] you: [picture Photo 1.jpg, 412 KB]\n[replay] you: What is this?\nuser: [picture Photo 1.jpg, 1 KB]\nuser: [picture a\\u{1b}[2Jb\\u{202e}, 412 KB]\nuser: [file build.log, 12 KB]\nuser: [resource_link]\n",
    );
  });

  test("tool calls render one dim status line each", () => {
    const renderer = new Renderer({ divider: false });
    renderer.beginLive(0);
    renderer.onUpdate(
      update({
        sessionUpdate: "tool_call",
        toolCallId: "call_1",
        title: "Reading files",
        status: "pending",
      }),
    );
    renderer.onUpdate(
      update({ sessionUpdate: "tool_call_update", toolCallId: "call_1", status: "completed" }),
    );
    expect(captured).toBe("tool: Reading files (pending)\ntool: call_1 (completed)\n");
  });

  test("thoughts are hidden by default and shown with the flag", () => {
    const hidden = new Renderer({ divider: false });
    hidden.beginLive(0);
    hidden.onUpdate(thought("pondering"));
    hidden.ensureLine();
    expect(captured).toBe("");

    const shown = new Renderer({ divider: false, thoughts: true });
    shown.beginLive(0);
    shown.onUpdate(thought("pondering"));
    shown.ensureLine();
    expect(captured).toBe("[thought] pondering\n");
  });

  test("non-message update kinds are ignored", () => {
    const renderer = new Renderer({ divider: false });
    renderer.beginLive(0);
    renderer.onUpdate(update({ sessionUpdate: "available_commands_update", availableCommands: [] }));
    expect(captured).toBe("");
  });

  test("error notifications render in order with the replay prefix", () => {
    const renderer = new Renderer({ divider: true });
    renderer.onUpdate(userChunk("hi"));
    renderer.onError({ sessionId: "s", message: "context was not restored" });
    renderer.onUpdate(chunk("echo: hi"));
    renderer.beginLive(2);
    renderer.ensureLine();
    const lines = captured.split("\n");
    expect(lines[0]).toBe("[replay] you: hi");
    expect(lines[1]).toBe("[replay] error: context was not restored");
    expect(lines[2]).toBe("[replay] claude: echo: hi");
    expect(lines[3]).toBe("--- live ---");
  });

  test("what tells of no failure is not called an error, in a replay, live and after a question", () => {
    const said = { sessionId: "s", message: "A no ends opencode's answer.", notice: true };
    const renderer = new Renderer({ divider: true });
    renderer.onError(said);
    renderer.onUpdate(userChunk("hi"));
    renderer.beginLive(1);
    renderer.onError(said);
    renderer.hold();
    renderer.onError(said);
    renderer.flush();
    // Only the word itself counts: whatever else stands there is an error.
    renderer.onError({ ...said, notice: "no" });
    renderer.ensureLine();
    const line = "A no ends opencode's answer.\n";
    expect(captured).toBe(`[replay] ${line}[replay] you: hi\n--- live ---\n${line}${line}error: ${line}`);
  });

  test("nor is it in a review", () => {
    const renderer = new Renderer({ divider: false });
    renderer.beginLive(0);
    const said = (payload: object) =>
      renderEvent({ id: "e", sessionId: "s", seq: 1, kind: "error", createdAt: "2026-12-25T00:00:00.000Z", payload } as unknown as EventRecord, renderer);
    said({ message: "The agent did not get the file.", notice: true });
    said({ message: "the backend \u001b[2Jended" });
    said({});
    expect(captured).toBe("The agent did not get the file.\nerror: the backend \\u{1b}[2Jended\nerror: unknown\n");
  });

  test("so do the news of who says yes in the session, and live without it", () => {
    const renderer = new Renderer({ divider: true });
    renderer.onUpdate(userChunk("hi"));
    renderer.onPermissions({ sessionId: "s", message: "Nothing asks in this session from now on." });
    renderer.onUpdate(chunk("echo: hi"));
    renderer.beginLive(2);
    renderer.onPermissions({ sessionId: "s", message: "From now on this session asks.\n\x1b[2J" });
    expect(captured.split("\n")).toEqual([
      "[replay] you: hi",
      "[replay] Nothing asks in this session from now on.",
      "[replay] claude: echo: hi",
      "--- live ---",
      "From now on this session asks.",
      "    \\u{1b}[2J",
      "",
    ]);
  });
});

describe("text monad did not write", () => {
  test("control and reversing characters are shown, not sent to the terminal", () => {
    expect(displayText("a\x1b[2K\r\x07\x00\x7f\x9b1A\u202eb\u2066c\u2069")).toBe(
      "a\\u{1b}[2K\\u{d}\\u{7}\\u{0}\\u{7f}\\u{9b}1A\\u{202e}b\\u{2066}c\\u{2069}",
    );
    const plain = "tabs\tand\nlines\r\n, caf\u00e9 \u{1f600} \u05e9\u05dc\u05d5\u05dd";
    expect(displayText(plain)).toBe(plain);
  });

  test("what shows nothing, or a blank that is no plain space, is shown in a question, and left alone in what an agent writes to be read", () => {
    for (const code of [0xa0, 0xad, 0x34f, 0x61c, 0x115f, 0x1680, 0x2003, 0x200b, 0x200d, 0x2028, 0x2029, 0x202f, 0x2060, 0x2800, 0x3000, 0x3164, 0xfe0f, 0xfeff, 0xffa0, 0xe0061]) {
      const char = String.fromCodePoint(code);
      expect(displayText(`rm a${char}b`)).toBe(`rm a\\u{${code.toString(16)}}b`);
      expect(displayProse(`rm a${char}b`)).toBe(`rm a${char}b`);
    }
    expect(displayText("rm \ufb01\ufeff\ufe0f")).toBe("rm \ufb01\\u{feff}\\u{fe0f}");
    expect(displayProse("a\x1b[2K\r\u202eb")).toBe("a\\u{1b}[2K\\u{d}\\u{202e}b");
  });

  test("it is so in every kind of line the renderer prints", () => {
    const renderer = new Renderer({ thoughts: true });
    renderer.beginLive(0);
    renderer.onUpdate(chunk("\x1b1"));
    renderer.onUpdate(thought("\x1b2"));
    renderer.onUpdate(userChunk("\x1b3"));
    renderer.onUpdate(update({ sessionUpdate: "tool_call", toolCallId: "c", title: "\x1b4" }));
    renderer.onUpdate(update({ sessionUpdate: "tool_call_update", toolCallId: "c", title: "\x1b5" }));
    renderer.onError({ sessionId: "s", message: "\x1b6" });
    expect(captured).not.toContain("\x1b");
    expect(captured.match(/\\u\{1b\}\d/g)).toHaveLength(6);
  });

  test("a title's further lines are indented, and an answer's are left as they are", () => {
    const renderer = new Renderer();
    renderer.beginLive(0);
    renderer.onUpdate(update({ sessionUpdate: "tool_call", toolCallId: "c", title: "git status\nrm -r x" }));
    renderer.onUpdate(chunk("def f():\n  return 1"));
    renderer.ensureLine();
    expect(captured).toBe("tool: git status\n    rm -r x (pending)\ndef f():\n  return 1\n");
  });
});
