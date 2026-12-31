import { describe, expect, test } from "bun:test";
import type { EventKind, EventRecord } from "@aaroncx/protocol";
import {
  deriveTitle,
  type IndexRow,
  MAX_EVENT_TEXT,
  oneLine,
  REDACTION_OVERLAP,
  ROW_HARD_LIMIT,
  ROW_SOFT_LIMIT,
  SessionIndexer,
  snippetOf,
  toFtsQuery,
  WINDOW,
} from "../src/indexer.ts";

/**
 * The index planner on plain values: what one event turns into, with no
 * SQLite involved. The store-level tests (search-index.test.ts) prove the
 * same rules end to end.
 */

const SESSION = Bun.randomUUIDv7();
let nextSeq = 1;

function event(kind: EventKind, payload: unknown, seq = nextSeq++): EventRecord {
  return { seq, sessionId: SESSION, ts: new Date().toISOString(), kind, payload };
}

function prompt(...texts: string[]): unknown {
  return { sessionId: SESSION, prompt: texts.map((text) => ({ type: "text", text })) };
}

function chunk(text: string, sessionUpdate = "agent_message_chunk"): unknown {
  return { sessionId: SESSION, update: { sessionUpdate, content: { type: "text", text } } };
}

function toolCall(fields: Record<string, unknown>, sessionUpdate = "tool_call"): unknown {
  return { sessionId: SESSION, update: { sessionUpdate, toolCallId: "t1", ...fields } };
}

// Built at runtime from short pieces so the secrets check never flags this file.
const TOKEN = ["ghp_", "aB3dE5fG7hJ9", "kL1mN3pQ5rS7", "tU9vW1xY3zA5"].join("");

const ENDED = () => event("turn_ended", { stopReason: "end_turn" });

/** The rows of these events, fed in order to an indexer of their own. */
function rowsOf(events: EventRecord[], indexer = new SessionIndexer(true)): IndexRow[] {
  return events.flatMap((each) => indexer.feed(each).rows);
}

/** The rows of one turn that says these chunks, whose events are 1, 2, 3 and so on. */
const stream = (...chunks: string[]) => rowsOf([...chunks.map((text, index) => event("update", chunk(text), index + 1)), ENDED()]);

/** Fails if any row holds 8 or more consecutive characters of `secret`. */
function expectNoFragment(rows: Array<{ text: string }>, secret: string): void {
  for (const row of rows) {
    for (let start = 0; start + 8 <= secret.length; start += 1) {
      expect(row.text).not.toContain(secret.slice(start, start + 8));
    }
  }
}

/** Pseudo-random numbers below `n`, the same in every run. */
function numbers(seed: number): (n: number) => number {
  let state = seed;
  return (n) => {
    state = (state * 1103515245 + 12345) % 2147483648;
    return Math.floor((state / 2147483648) * n);
  };
}

describe("SessionIndexer: agent text", () => {
  test("waits until its turn ends, and is one row then", () => {
    const indexer = new SessionIndexer(true);
    expect(indexer.idle).toBe(true);
    expect(rowsOf([event("update", chunk("The scroll "), 3), event("update", chunk("clamp is fixed."), 4)], indexer)).toEqual([]);
    expect(indexer.idle).toBe(false);
    expect(rowsOf([ENDED()], indexer)).toEqual([
      { kind: "agent", text: "The scroll clamp is fixed.", firstSeq: 3, lastSeq: 4, ts: expect.any(String) },
    ]);
    expect(indexer.idle).toBe(true);
  });

  test("thought chunks and empty chunks are not indexed", () => {
    expect(rowsOf([event("update", chunk("thinking", "agent_thought_chunk")), event("update", chunk("")), ENDED()])).toEqual([]);
  });

  test("prompt, turn_ended, error and closed end a turn; a tool call does not, and parts two messages", () => {
    const kinds = (...after: EventRecord[]) => rowsOf([event("update", chunk("text")), ...after]).map(({ kind }) => kind);
    expect(kinds(ENDED())).toEqual(["agent"]);
    expect(kinds(event("closed", null))).toEqual(["agent"]);
    expect(kinds(event("error", { message: "boom" }))).toEqual(["agent", "error"]);
    expect(kinds(event("prompt", prompt("next")))).toEqual(["agent", "prompt"]);
    const call = () => event("update", toolCall({ title: "Read file" }));
    expect(kinds(call())).toEqual(["tool"]);
    const around = rowsOf([event("update", chunk("Reading.")), call(), call(), event("update", chunk("It says one.")), ENDED()]);
    expect(around.map(({ text }) => text)).toEqual(["Read file", "Read file", "Reading.\nIt says one."]);
  });

  test("another id of its chunks begins another message", () => {
    const said = (messageId: string, text: string) => event("update", { update: { sessionUpdate: "agent_message_chunk", messageId, content: { type: "text", text } } });
    const rows = rowsOf([said("m1", "The con"), said("m1", "fig"), said("m2", "Opening"), said("m2", " it."), ENDED()]);
    expect(rows.map(({ text }) => text)).toEqual(["The config\nOpening it."]);
  });

  test("a long turn is cut into rows at white space, and at the hard limit without any", () => {
    const words = stream(..."lorem ipsum dolor sit amet ".repeat(1000).match(/.{1,50}/gs) as string[]);
    expect(words.length).toBe(3); // What is left for the last one is under the hard limit.
    expect(words.map(({ text }) => text).join("")).toBe("lorem ipsum dolor sit amet ".repeat(1000));
    for (const { text } of words.slice(0, -1)) {
      expect(text.length).toBeGreaterThan(ROW_SOFT_LIMIT);
      expect(text.length).toBeLessThan(ROW_SOFT_LIMIT + 20);
      expect(text).toEndWith(" ");
    }
    // Together they cover every event, and each says where its text came from.
    expect([words[0]?.firstSeq, words.at(-1)?.lastSeq]).toEqual([1, 540]);
    for (const [index, { firstSeq }] of words.slice(1).entries()) {
      expect(firstSeq - (words[index]?.lastSeq as number)).toBeOneOf([0, 1]);
    }
    const solid = stream("x".repeat(ROW_HARD_LIMIT * 2 + 5));
    expect(solid.map(({ text }) => text.length)).toEqual([ROW_HARD_LIMIT, ROW_HARD_LIMIT, 5]);
  });

  test("a full window is written before the turn ends, and nothing is lost or twice", () => {
    const indexer = new SessionIndexer(true);
    const chunks = Array.from({ length: 400 }, (_, index) => `${index} ${"word ".repeat(300)}`);
    const early = rowsOf(chunks.map((text, index) => event("update", chunk(text), index + 1)), indexer);
    expect(early.length).toBeGreaterThan(10);
    const rows = [...early, ...rowsOf([ENDED()], indexer)];
    expect(rows.map(({ text }) => text).join("")).toBe(chunks.join(""));
    expect(rows.every(({ firstSeq, lastSeq }) => firstSeq <= lastSeq)).toBe(true);
    for (const { text, firstSeq, lastSeq } of rows) {
      expect(chunks.slice(firstSeq - 1, lastSeq).join("")).toContain(text);
    }
  });

  test("a token in pieces is redacted wherever it is cut, next to whatever it stands", () => {
    for (let at = 1; at < TOKEN.length; at += 1) {
      const rows = stream("token is ", TOKEN.slice(0, at), `${TOKEN.slice(at)} done`);
      expect(rows.map(({ text }) => text)).toEqual(["token is [REDACTED:github-personal-access-token] done"]);
    }
    for (const before of ["printf key:\\n", "?q=token%3D", "/tmp/key_", "x", "7"]) {
      for (const after of ["", "_", ".txt", "\\n"]) {
        expectNoFragment(stream(`${before}${TOKEN}${after} done`), TOKEN.slice(4));
      }
    }
  });

  test("a secret is whole on one side of every cut: between rows and between windows", () => {
    const key = [
      ["-----BEGIN RSA", " PRIVATE KEY-----"].join(""),
      ...Array.from({ length: 40 }, (_, line) => `MIIEvQ${line}${"aB3dE5fG7hJ9kL1m".repeat(3)}`),
      ["-----END RSA", " PRIVATE KEY-----"].join(""),
    ].join("\n");
    const secrets: [secret: string, body: string][] = [
      [TOKEN, TOKEN.slice(4)],
      [`password = "correct horse battery"`, "correct horse battery"],
      [key, key.slice(40, -40)],
    ];
    const random = numbers(7);
    for (const limit of [ROW_SOFT_LIMIT, ROW_HARD_LIMIT, WINDOW, WINDOW + REDACTION_OVERLAP]) {
      for (const [secret, body] of secrets) {
        for (const filler of ["ab cd ", "x"]) {
          for (let round = 0; round < (limit < WINDOW ? 6 : 1); round += 1) {
            const lead = limit - 1 - random(secret.length);
            const text = `${filler.repeat(Math.ceil(lead / filler.length)).slice(0, lead)} ${secret} and ${filler.repeat(3000)}`;
            const indexer = new SessionIndexer(true);
            const rows = [event("update", chunk(text.slice(0, lead + 9))), event("update", chunk(text.slice(lead + 9))), ENDED()];
            const written = rowsOf(rows, indexer);
            expectNoFragment(written, body);
            expect(written.filter(({ text: row }) => row.includes("[REDACTED:")).length).toBe(1);
          }
        }
      }
    }
  });

  test("what the end of a turn cuts off is not left readable", () => {
    for (const [said, left] of [
      [`use ${TOKEN.slice(0, 22)}`, "use [REDACTED:cut-off]"],
      [`set password = "correct horse batt`, "set [REDACTED:cut-off]"],
      ["use the task-list and sk-learn", "use the task-list and sk-learn"],
    ] as const) {
      expect(stream(said).map(({ text }) => text)).toEqual([left]);
    }
  });

  test("one huge chunk, and many small ones after it, take no time worth noticing", () => {
    const indexer = new SessionIndexer(true);
    const started = performance.now();
    rowsOf([event("update", chunk("the parser reads a line ".repeat(200_000)))], indexer);
    for (let index = 0; index < 5000; index += 1) {
      indexer.feed(event("update", chunk("a ")));
    }
    indexer.feed(ENDED());
    // It was 90 ms for each small one.
    expect(performance.now() - started).toBeLessThan(3000);
  });
});

describe("SessionIndexer: prompts, tools, errors", () => {
  test("a prompt indexes all its text blocks, redacted", () => {
    expect(rowsOf([event("prompt", prompt("fix scrolling", `use ${TOKEN}`), 9)])).toEqual([
      {
        kind: "prompt",
        text: "fix scrolling\nuse [REDACTED:github-personal-access-token]",
        firstSeq: 9,
        lastSeq: 9,
        ts: expect.any(String),
      },
    ]);
    expect(rowsOf([event("prompt", prompt("  "))])).toEqual([]);
  });

  test("a long prompt is several rows, up to a limit", () => {
    const rows = rowsOf([event("prompt", prompt("word ".repeat(MAX_EVENT_TEXT / 4)), 5)]);
    expect(rows.every(({ text, firstSeq, lastSeq }) => text.length <= ROW_HARD_LIMIT && firstSeq === 5 && lastSeq === 5)).toBe(true);
    expect(rows.reduce((sum, { text }) => sum + text.length, 0)).toBe(MAX_EVENT_TEXT);
  });

  test("a tool call indexes its title and every path, never its output", () => {
    const rows = rowsOf([
      event(
        "update",
        toolCall({
          title: "Edit store.ts",
          locations: [{ path: "/repo/a/store.ts" }],
          content: [
            { type: "diff", path: "/repo/a/store.ts", oldText: "SECRET OUTPUT", newText: "x" },
            { type: "content", content: { type: "text", text: "tool output text" } },
          ],
          rawInput: { file_path: "/repo/a/store.ts", command: "cd ~/Developer/x && git -C ../y status" },
        }),
      ),
    ]);
    expect(rows.map(({ kind, text }) => [kind, text])).toEqual([["tool", "Edit store.ts\n/repo/a/store.ts\n~/Developer/x\n../y"]]);
  });

  test("a secret in a command does not come back as a path", () => {
    const value = ["/Ab", "wJalrXUtnFEMI/K7MDENG/", "bPxRfiCYEXAMPLE"].join("");
    expect(value).toHaveLength(40);
    for (const command of [
      `export AWS_SECRET_ACCESS_KEY=${value} && ls`,
      `${"true; ".repeat(1364)}AWS_SECRET_ACCESS_KEY=${value}`,
      `cp x /tmp/key_${TOKEN}.txt`,
    ]) {
      const rows = rowsOf([event("update", toolCall({ title: "Run", rawInput: { command } }))]);
      expectNoFragment(rows, value);
      expectNoFragment(rows, TOKEN.slice(4));
    }
  });

  test("what a title or a block of a prompt cuts off is not left readable because something follows", () => {
    const start = TOKEN.slice(0, 22);
    for (const title of [`curl -H "Bearer ${start}`, `curl -H "Bearer ${start}\u2026`, `\`curl -H "Bearer ${start}...\``]) {
      const rows = rowsOf([event("update", toolCall({ title, locations: [{ path: "/a/b.ts" }] }))]);
      expectNoFragment(rows, start.slice(4));
      expect(rows[0]?.text).toEndWith("\n/a/b.ts");
    }
    const cut = prompt(`use ${start}`, "and go on");
    expectNoFragment(rowsOf([event("prompt", cut)]), start.slice(4));
    expect(deriveTitle(cut)).toBe("use [REDACTED:cut-off]");
    // A message before a tool call as well.
    const said = [event("update", chunk(`use ${start}`)), event("update", toolCall({ title: "Read" })), event("update", chunk(" Now.")), ENDED()];
    expectNoFragment(rowsOf(said), start.slice(4));
  });

  test("a status-only tool_call_update is not indexed", () => {
    expect(rowsOf([event("update", toolCall({ status: "completed" }, "tool_call_update"))])).toEqual([]);
  });

  test("an error indexes its message", () => {
    expect(rowsOf([event("error", { message: ` auth failed for ${TOKEN} ` })]).map(({ kind, text }) => [kind, text])).toEqual([
      ["error", "auth failed for [REDACTED:github-personal-access-token]"],
    ]);
  });

  test("session_created, permission events and other updates index nothing", () => {
    expect(rowsOf([event("session_created", { cwd: "/x" })])).toEqual([]);
    expect(rowsOf([event("permission_requested", { toolCall: { title: "x" } })])).toEqual([]);
    expect(rowsOf([event("update", { update: { sessionUpdate: "usage_update", used: 1 } })])).toEqual([]);
  });
});

describe("titles", () => {
  test("an untitled session takes its title from the first prompt, a titled one does not", () => {
    const indexer = new SessionIndexer(false);
    expect(indexer.feed(event("prompt", prompt("  "))).title).toBeUndefined();
    expect(indexer.feed(event("prompt", prompt("Fix the scroll clamp\nmore detail"))).title).toBe("Fix the scroll clamp");
    expect(indexer.feed(event("prompt", prompt("Fix it"))).title).toBeUndefined();
    expect(new SessionIndexer(true).feed(event("prompt", prompt("Fix it"))).title).toBeUndefined();
  });

  test("first non-empty line, whitespace collapsed, at most 80 characters, nothing appended", () => {
    expect(deriveTitle(prompt("\n\n   what   broke\twith  kestrel?  \nrest"))).toBe("what broke with kestrel?");
    const long = "x".repeat(200);
    expect(deriveTitle(prompt(long))).toBe("x".repeat(80));
  });

  test("the cut never splits a code point", () => {
    const title = deriveTitle(prompt(`${"a".repeat(79)}\u{1F600}tail`));
    expect(title).toBe(`${"a".repeat(79)}\u{1F600}`);
    expect(Array.from(title ?? "")).toHaveLength(80);
  });

  test("a peer provenance header line is skipped", () => {
    expect(
      deriveTitle(prompt('[message from monad session 0199 "other", repo /r]\n\nplease rebase')),
    ).toBe("please rebase");
    expect(deriveTitle(prompt("[message from the human at the monad CLI]\nhello"))).toBe("hello");
  });

  test("a prompt with no text names nothing, so the next prompt gets a turn", () => {
    expect(deriveTitle(prompt("   \n  "))).toBeUndefined();
    expect(deriveTitle({ prompt: [{ type: "image", data: "", mimeType: "image/png" }] })).toBeUndefined();
    expect(deriveTitle(null)).toBeUndefined();
  });

  test("a title carrying a token is redacted", () => {
    expect(deriveTitle(prompt(`use ${TOKEN} please`))).toBe(
      "use [REDACTED:github-personal-access-token] please",
    );
  });

  test("a token straddling the 80-character cut is redacted before the cut, not after", () => {
    // Every cut point through the token: whatever prefix the cut would have
    // kept, no character of the token's body may reach the title.
    for (let lead = 40; lead <= 80; lead += 1) {
      const line = `${"x".repeat(lead - 1)} ${TOKEN} thanks`;
      const title = deriveTitle(prompt(line)) ?? "";
      expect(Array.from(title).length).toBeLessThanOrEqual(80);
      for (let start = 4; start + 6 <= TOKEN.length; start += 1) {
        expect(title).not.toContain(TOKEN.slice(start, start + 6));
      }
      expect(title).not.toContain("ghp_");
    }
  });

  test("a cut inside a redaction placeholder drops the partial placeholder", () => {
    const title = deriveTitle(prompt(`${"y".repeat(70)} ${TOKEN}`));
    expect(title).toBe("y".repeat(70));
  });

  test("a secret spanning lines is redacted before the first line is taken", () => {
    const key = ["-----BEGIN PRIVATE", " KEY-----"].join("");
    const title = deriveTitle(prompt(`${key}\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC\n-----END PRIVATE KEY-----\nmore`));
    expect(title).toBe("[REDACTED:private-key]");
    // Also when it ends in the next block.
    expect(deriveTitle(prompt('login with password = "correct horse', 'battery" please'))).toBe(
      "login with [REDACTED:generic-password-assignment]",
    );
  });

  test("a title shows what it says: no controls, and nothing that turns the text around", () => {
    expect(deriveTitle(prompt("fix \u001b[31mred\u0007 \u202egnp.exe\u2066 now"))).toBe("fix [31mred gnp.exe now");
    expect(deriveTitle(prompt("\u202e\u0000\nreal title"))).toBe("real title");
    // Emoji that are joined stay one.
    expect(oneLine("a \u{1F469}\u200d\u{1F4BB} b")).toBe("a \u{1F469}\u200d\u{1F4BB} b");
  });
});

describe("toFtsQuery", () => {
  test("terms are quoted, joined with AND, and the last bare term is a prefix", () => {
    expect(toFtsQuery("kestrel scroll")).toBe('"kestrel" "scroll"*');
    expect(toFtsQuery("kestrel scroll", "any")).toBe('"kestrel" OR "scroll"*');
  });

  test("quoted phrases stay phrases and are not prefixed", () => {
    expect(toFtsQuery('"status row" clamp')).toBe('"status row" "clamp"*');
    expect(toFtsQuery('clamp "status row"')).toBe('"clamp" "status row"');
  });

  test("embedded quotes are doubled, an unbalanced quote is a plain character", () => {
    expect(toFtsQuery('say"what')).toBe('"say""what"*');
    expect(toFtsQuery('"unbalanced phrase')).toBe('"""unbalanced" "phrase"*');
  });

  test("FTS5 operators are searched as words, never interpreted", () => {
    expect(toFtsQuery("a OR b")).toBe('"a" "OR" "b"*');
    expect(toFtsQuery("NEAR(a b)")).toBe('"NEAR(a" "b)"*');
    expect(toFtsQuery("-excluded")).toBe('"-excluded"*');
    expect(toFtsQuery("prefix* col:value ^start")).toBe('"prefix*" "col:value" "^start"*');
  });

  test("terms with no letter or digit are dropped; nothing left means no query", () => {
    expect(toFtsQuery("* - ( ) \"\" ^")).toBeUndefined();
    expect(toFtsQuery("   ")).toBeUndefined();
    expect(toFtsQuery("")).toBeUndefined();
    expect(toFtsQuery("*** scroll")).toBe('"scroll"*');
  });

  test("unicode letters count as terms", () => {
    expect(toFtsQuery("café 日本")).toBe('"café" "日本"*');
  });

  test("NUL bytes are dropped and the term count is capped", () => {
    expect(toFtsQuery("a\0b")).toBe('"a" "b"*');
    const many = Array.from({ length: 50 }, (_, i) => `t${i}`).join(" ");
    expect(toFtsQuery(many)?.split(" ")).toHaveLength(32);
  });

  test("lone surrogates become separators; paired ones (emoji) are kept", () => {
    expect(toFtsQuery("x\ud800")).toBe('"x"*');
    expect(toFtsQuery("x\ud800\"y")).toBe('"x" "\"\"y"*');
    expect(toFtsQuery("abc\udc00 OR y\ud800 secret")).toBe('"abc" "OR" "y" "secret"*');
    expect(toFtsQuery("hi \u{1F600}x")).toBe('"hi" "\u{1F600}x"*');
    expect(toFtsQuery(JSON.parse('"\\ud800"'))).toBeUndefined();
  });

  test("a long term or phrase is cut to 16 words, and a long query to 32 words and 1,000 characters", () => {
    const words = Array.from({ length: 40 }, (_, index) => `w${index}`);
    expect(toFtsQuery(words.join("."))).toBe(`"${words.slice(0, 16).join(".")}."*`);
    expect(toFtsQuery(`"${words.join(" ")}" x`)).toBe(`"${words.slice(0, 16).join(" ")}" "x"*`);
    expect(toFtsQuery(`${words.slice(0, 20).join(".")} ${words.join(" ")}`)?.match(/w\d+/g)).toHaveLength(32);
    expect(toFtsQuery(`${"x".repeat(1000)} y`)).toBe(`"${"x".repeat(1000)}"*`);
  });
});

describe("snippetOf", () => {
  test("the place where most of the words are, as one line, with the words marked", () => {
    const text = `${"status of it all. ".repeat(20)}The wheel\nscrolled past the status row of tmux.${" More text.".repeat(40)}`;
    const snippet = snippetOf(text, "scrolling status");
    expect(snippet).toContain("wheel «scrolled» past the «status» row of tmux.");
    expect(snippet).toStartWith("...");
    expect(snippet).toEndWith("...");
    expect(snippet.length).toBeLessThan(260);
  });

  test("accents and case do not matter, the last word may be a beginning, and short texts are whole", () => {
    expect(snippetOf("Das Café ist zu.", "cafe")).toBe("Das «Café» ist zu.");
    expect(snippetOf("The scrollbar is gone", '"the scr')).toBe("«The» «scrollbar» is gone");
    expect(snippetOf("日本 と", "日本")).toBe("«日本» と");
    expect(snippetOf("nothing here", "zebra")).toBe("nothing here");
    expect(snippetOf("", "x")).toBe("");
  });

  test("any text and any query: no error, no endless row, no control characters", () => {
    const random = numbers(3);
    const pieces = ["the ", "a", "\n", "\u202e", "é", "\u001b", "日本", "x".repeat(300), " ", "«", "\ud800", "status "];
    for (let round = 0; round < 2000; round += 1) {
      const some = (n: number) => Array.from({ length: random(n) }, () => pieces[random(pieces.length)]).join("");
      const snippet = snippetOf(some(60), some(6));
      expect(snippet.length).toBeLessThan(700);
      expect(snippet).not.toMatch(/[\p{Cc}\u202e]/u);
    }
  });

  test("a row that is one word over and over takes no time worth noticing", () => {
    const started = performance.now();
    for (let round = 0; round < 50; round += 1) {
      snippetOf("the ".repeat(ROW_HARD_LIMIT / 4), "the");
    }
    expect(performance.now() - started).toBeLessThan(2000);
  });
});
