import { expect, mock, spyOn, test } from "bun:test";
import { cmdMixed } from "../src/mixed.ts";

const id = "019b7720-1690-7000-8000-000000000001";
const projectId = "019b7720-1690-7000-8000-000000000002";
const daemonToken = crypto.randomUUID();
const turn = ["turn", id, "--to", "local", "--role", "review", "--text", "  prompt\ntext  "];

function fakeConnection(reply: Response | ((request: Request) => Response | Promise<Response>), prepared?: string) {
  const requests: Request[] = [];
  const connection: NonNullable<Parameters<typeof cmdMixed>[1]> = {
    findDaemon: async () => ({
      url: "http://127.0.0.1:3210",
      token: daemonToken,
      info: { pid: 1, port: 3210, startedAt: "2026-01-01T00:00:00.000Z" },
    }),
    fetch: async (url, options) => {
      const request = new Request(url, options);
      requests.push(request);
      if (prepared && url.endsWith("/prepare")) return Response.json({ approval: prepared });
      return typeof reply === "function" ? reply(request) : reply;
    },
  };
  return { connection, requests };
}

test("mixed start posts without a body and prints the session ID", async () => {
  const { connection, requests } = fakeConnection(Response.json({ id }));
  const output = spyOn(console, "log").mockImplementation(() => {});
  try {
    await cmdMixed(["start"], connection);
    expect(requests).toHaveLength(1);
    expect(requests[0]?.url).toEndWith("/v1/mixed");
    expect(requests[0]?.method).toBe("POST");
    expect(requests[0]?.body).toBeNull();
    expect(requests[0]?.headers.has("content-type")).toBe(false);
    expect(output.mock.calls).toEqual([[id]]);
  } finally {
    output.mockRestore();
  }
});

test("mixed list requests one bounded metadata page and escapes project labels", async () => {
  const row = {
    id, createdAt: "2026-01-01T00:00:00.000Z", status: "running", activePrompt: 77,
    project: { id: projectId, name: "Project\u202e", available: true },
    lastTurn: {
      destination: "local", backend: "native:openai-compatible/test", role: "writer",
      at: "2026-01-02T00:00:00.000Z", outcome: "running",
    },
  };
  const page = { sessions: [row], before: id };
  const output = spyOn(console, "log").mockImplementation(() => {});
  try {
    const first = fakeConnection(Response.json(page));
    await cmdMixed(["list"], first.connection);
    expect(first.requests[0]?.method).toBe("GET");
    expect(first.requests[0]?.url).toEndWith("/v1/mixed");
    const text = output.mock.calls[0]?.[0] as string;
    expect(text).not.toContain("\u202e");
    expect(JSON.parse(text)).toEqual(page);
    const more = fakeConnection(Response.json({ sessions: [] }));
    await cmdMixed(["list", "--before", id], more.connection);
    expect(more.requests[0]?.url).toEndWith(`/v1/mixed?before=${id}`);
    for (const invalid of [
      { sessions: [{ ...row, prompt: "transcript text" }] },
      { sessions: [{ ...row, project: { ...row.project, path: "folder" } }] },
      { sessions: [{ ...row, lastTurn: { ...row.lastTurn, text: "only in details" } }] },
      { sessions: [{ ...row, lastTurn: { ...row.lastTurn, backend: "native:openai-compatible/test@http://127.0.0.1:1" } }] },
      { ...page, before: projectId },
    ]) {
      const fake = fakeConnection(Response.json(invalid));
      await expect(cmdMixed(["list"], fake.connection)).rejects.toThrow("session page");
    }
    expect(output).toHaveBeenCalledTimes(2);
  } finally {
    output.mockRestore();
  }
});

test("mixed list rejects invalid flags and cursors before discovering a daemon", async () => {
  const findDaemon = async () => { throw new Error("unexpected lookup"); };
  for (const args of [["--before"], ["--before", "partial"], ["--before", id, id], ["--device", id]]) {
    await expect(cmdMixed(["list", ...args], { findDaemon, fetch })).rejects.toThrow("only --before");
  }
});

test("mixed start with a project posts only the full project ID and prints the session ID", async () => {
  const { connection, requests } = fakeConnection(Response.json({ id, projectId }));
  const output = spyOn(console, "log").mockImplementation(() => {});
  try {
    await cmdMixed(["start", "--project", projectId], connection);
    expect(requests).toHaveLength(1);
    expect(requests[0]?.url).toEndWith("/v1/mixed/project");
    expect(requests[0]?.method).toBe("POST");
    expect(requests[0]?.headers.get("content-type")).toBe("application/json");
    expect(await requests[0]?.json()).toEqual({ projectId });
    expect(output.mock.calls).toEqual([[id]]);
  } finally {
    output.mockRestore();
  }
});

test("mixed start rejects invalid project arguments before daemon discovery", async () => {
  const findDaemon = async () => {
    throw new Error("unexpected daemon discovery");
  };
  for (const args of [[], ["folder"], [projectId.slice(0, 8)]]) {
    await expect(cmdMixed(["start", "--project", ...args], { findDaemon, fetch })).rejects.toThrow(
      "full registered project ID",
    );
  }
  await expect(cmdMixed(["start", "--project", projectId, "--project", projectId], { findDaemon, fetch }))
    .rejects.toThrow("Usage");
});

test("mixed start with a project fails without printing an ID or falling back", async () => {
  const output = spyOn(console, "log").mockImplementation(() => {});
  try {
    for (const [reply, error] of [
      [Response.json({ error: "unknown project" }, { status: 404 }), "unknown project"],
      [Response.json({ id }), "requested mixed project ID"],
      [Response.json({ id, projectId: id }), "requested mixed project ID"],
      [Response.json({ id: "short", projectId }), "mixed session ID"],
    ] as const) {
      const { connection, requests } = fakeConnection(reply);
      await expect(cmdMixed(["start", "--project", projectId], connection)).rejects.toThrow(error);
      expect(requests).toHaveLength(1);
      expect(requests[0]?.url).toEndWith("/v1/mixed/project");
    }
    expect(output).not.toHaveBeenCalled();
  } finally {
    output.mockRestore();
  }
});

test("mixed turn sends only literal text and optional excerpt", async () => {
  for (const share of [[], ["--share", "@/tmp/a-file\nsecond line"]]) {
    const { connection, requests } = fakeConnection(Response.json({ error: "busy" }, { status: 409 }));
    await expect(cmdMixed([...turn, ...share], connection)).rejects.toThrow("busy");
    const [request] = requests;
    expect(request?.url).toBe(`http://127.0.0.1:3210/v1/mixed/${id}/turn`);
    expect(request?.method).toBe("POST");
    expect(request?.headers.get("authorization")).toBe(`Bearer ${daemonToken}`);
    expect(request?.redirect).toBe("error");
    expect(await request?.json()).toEqual({
      destination: "local",
      role: "review",
      text: "  prompt\ntext  ",
      ...(share.length > 0 && { context: share[1] }),
    });
  }
});

test("mixed rejects file flags and abbreviated IDs before daemon discovery", async () => {
  const findDaemon = async () => {
    throw new Error("unexpected daemon discovery");
  };
  await expect(cmdMixed([...turn, "--share-file", "private.txt"], { findDaemon, fetch })).rejects.toThrow(
    "unknown mixed turn flag --share-file",
  );
  await expect(cmdMixed(["cancel", id.slice(0, 8)], { findDaemon, fetch })).rejects.toThrow("full session ID");
});

test("mixed cancel without --prompt posts a bodyless session cancellation", async () => {
  const { connection, requests } = fakeConnection(Response.json({ ok: true }));
  await cmdMixed(["cancel", id], connection);
  expect(requests).toHaveLength(1);
  const [request] = requests;
  expect(request?.url).toBe(`http://127.0.0.1:3210/v1/mixed/${id}/cancel`);
  expect(request?.method).toBe("POST");
  expect(request?.headers.has("content-type")).toBe(false);
  expect(request?.body).toBeNull();
});

test("mixed cancel --prompt posts only the prompt sequence to the turn cancellation route", async () => {
  const { connection, requests } = fakeConnection(Response.json({ ok: true }));
  await cmdMixed(["cancel", id, "--prompt", "24"], connection);
  expect(requests).toHaveLength(1);
  const [request] = requests;
  expect(request?.url).toBe(`http://127.0.0.1:3210/v1/mixed/${id}/cancel-turn`);
  expect(request?.method).toBe("POST");
  expect(request?.headers.get("authorization")).toBe(`Bearer ${daemonToken}`);
  expect(request?.headers.get("content-type")).toBe("application/json");
  expect(request?.redirect).toBe("error");
  expect(await request?.json()).toEqual({ promptSeq: 24 });
});

test("mixed cancel --prompt rejects invalid arguments before daemon discovery", async () => {
  const findDaemon = async () => {
    throw new Error("unexpected daemon discovery");
  };
  for (const args of [[], [""], ["0"], ["-1"], ["0x10"], ["1.5"], ["1e2"], ["1\n"], ["9007199254740992"]]) {
    await expect(cmdMixed(["cancel", id, "--prompt", ...args], { findDaemon, fetch })).rejects.toThrow(
      "positive integer prompt sequence",
    );
  }
  for (const args of [["--turn", "24"], ["--prompt", "24", "--prompt", "25"], ["--prompt", "24", "extra"]]) {
    await expect(cmdMixed(["cancel", id, ...args], { findDaemon, fetch })).rejects.toThrow("Usage");
  }
  await expect(cmdMixed(["cancel", id.slice(0, 8), "--prompt", "24"], { findDaemon, fetch })).rejects.toThrow(
    "full session ID",
  );
});

test("mixed cancel --prompt fails without retry or fallback for stale turns and unsupported daemons", async () => {
  for (const [reply, error] of [
    [Response.json({ error: "that mixed turn is no longer active" }, { status: 409 }), "no longer active"],
    [new Response("Not Found", { status: 404 }), "HTTP 404"],
  ] as const) {
    const { connection, requests } = fakeConnection(reply);
    await expect(cmdMixed(["cancel", id, "--prompt", "24"], connection)).rejects.toThrow(error);
    expect(requests.map((request) => new URL(request.url).pathname)).toEqual([`/v1/mixed/${id}/cancel-turn`]);
  }
});

test("mixed help documents interactive instructions and prompt-specific cancellation", async () => {
  const findDaemon = async () => {
    throw new Error("unexpected daemon discovery");
  };
  const output = spyOn(console, "log").mockImplementation(() => {});
  try {
    await cmdMixed(["--help"], { findDaemon, fetch });
    expect(output.mock.calls[0]?.[0]).toContain("Omit --text with --confirm to enter the instruction as one line");
    expect(output.mock.calls[0]?.[0]).toContain("monad mixed cancel <full-id> [--prompt <positive-seq>]");
  } finally {
    output.mockRestore();
  }
});

test("mixed show prints valid JSON with terminal controls escaped", async () => {
  const payload = { session: { id, status: "open" }, events: [{ payload: "line\n\u001b\u202e" }, { payload: "\ufb01\ufeff" }] };
  const { connection, requests } = fakeConnection(Response.json(payload));
  const output = spyOn(console, "log").mockImplementation(() => {});
  try {
    await cmdMixed(["show", id], connection);
    expect(requests[0]?.method).toBe("GET");
    expect(requests[0]?.url).toBe(`http://127.0.0.1:3210/v1/mixed/${id}`);
    const json = output.mock.calls[0]?.[0];
    expect(json).toContain("\\u001b\\u202e");
    expect(json).toContain("\ufb01\\ufeff");
    expect(JSON.parse(json)).toEqual(payload);
  } finally {
    output.mockRestore();
  }
});

async function* stdin(...chunks: Uint8Array[]): AsyncIterable<Uint8Array> {
  yield* chunks;
}

test("mixed turn reads bounded strict JSON and preserves literal UTF-8 text", async () => {
  const data = {
    destination: "local",
    role: "review",
    text: '  café: "example"\ntext: \\"quoted"',
    context: "verbatim: \\ ",
  };
  const json = JSON.stringify(data, null, 2).replace('"destination"', '"\\u0064estination"');
  const bytes = new TextEncoder().encode(json);
  const split = bytes.indexOf(0xc3) + 1;
  const { connection, requests } = fakeConnection(Response.json({ error: "busy" }, { status: 409 }));
  await expect(cmdMixed(["turn", id, "--stdin"], connection, stdin(bytes.slice(0, split), bytes.slice(split))))
    .rejects.toThrow("busy");
  expect(await requests[0]?.json()).toEqual(data);

  const extra = new TextEncoder().encode(JSON.stringify({ ...data, unexpected: "private" }));
  await expect(cmdMixed(["turn", id, "--stdin"], connection, stdin(extra))).rejects.toThrow("requires a valid");
  await expect(cmdMixed(["turn", id, "--stdin"], connection, stdin(new Uint8Array(300_001))))
    .rejects.toThrow("exceeds 300000 bytes");
  const invalid = new TextEncoder().encode("private input");
  await expect(cmdMixed(["turn", id, "--stdin"], connection, stdin(invalid)))
    .rejects.toThrow("requires one UTF-8 JSON object");
  expect(requests).toHaveLength(1);
});

test.each([
  ["context", '"context": "first", "context": "second"'],
  ["escaped destination", '"\\u0064estination": "alternate"'],
  ["prior turn", '"shareTurn": 24, "shareTurn": 25'],
])("mixed turn rejects duplicate %s in stdin before daemon discovery", async (_field, members) => {
  const findDaemon = mock(async () => {
    throw new Error("unexpected daemon discovery");
  });
  const fetch = mock(async () => {
    throw new Error("unexpected daemon request");
  });
  const json = `{"destination": "local", "role": "review", "text": "instruction", ${members}}`;
  await expect(cmdMixed(["turn", id, "--stdin"], { findDaemon, fetch }, stdin(new TextEncoder().encode(json))))
    .rejects.toThrow(/^mixed turn --stdin JSON object must not repeat fields$/);
  expect(findDaemon).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
});

test("mixed turn prints attribution and escapes bidi controls, but no blank of the answer", async () => {
  const { connection } = fakeConnection(
    Response.json({
      stopReason: "end_turn",
      turnId: 24,
      destination: "local\u200f",
      role: "review\nspoof",
      backend: "native:example/model",
      text: "one\u061c\ntwo\u202e\u3000three",
    }),
  );
  const output = spyOn(process.stdout, "write").mockImplementation(() => true);
  const status = spyOn(console, "error").mockImplementation(() => {});
  try {
    await cmdMixed(turn, connection);
    expect(output.mock.calls[0]?.[0]).toBe("one\\u{61c}\ntwo\\u{202e}\u3000three\n");
    expect(status.mock.calls[0]?.[0]).toBe(
      'mixed turn turnId=24 destination="local\\u{200f}" role="review\\nspoof" backend="native:example/model": end_turn',
    );
  } finally {
    output.mockRestore();
    status.mockRestore();
  }
});

test("mixed turn shares a prior turn by positive stable ID", async () => {
  const approval = "d3dc928c-d9ca-404a-868f-83bcdf7323ed";
  const { connection, requests } = fakeConnection(Response.json({ error: "busy" }, { status: 409 }), approval);
  await expect(cmdMixed([...turn, "--share-turn", "24"], connection)).rejects.toThrow("busy");
  expect(requests[0]?.url).toEndWith("/prepare");
  expect(await requests[0]?.json()).toMatchObject({ shareTurn: 24 });
  expect(requests[1]?.url).toEndWith("/turn");
  expect(await requests[1]?.json()).toMatchObject({ shareTurn: 24, approval });

  const data = { destination: "local", role: "review", text: "follow-up", shareTurn: 24 };
  const json = new TextEncoder().encode(JSON.stringify(data));
  const stdinRequest = fakeConnection(Response.json({ error: "busy" }, { status: 409 }), approval);
  await expect(cmdMixed(["turn", id, "--stdin"], stdinRequest.connection, stdin(json))).rejects.toThrow("busy");
  expect(await stdinRequest.requests[0]?.json()).toEqual(data);

  for (const invalid of ["0", "-1", "0x10", "1.5", "9007199254740992"]) {
    await expect(cmdMixed([...turn, "--share-turn", invalid], connection)).rejects.toThrow(
      "positive integer turn ID",
    );
  }
  await expect(cmdMixed([...turn, "--share", "excerpt", "--share-turn", "24"], connection)).rejects.toThrow(
    "only one of --share and --share-turn",
  );
  expect(requests).toHaveLength(2);
});

const confirmation = "d3dc928c-d9ca-404a-868f-83bcdf7323ed";
const destination = { name: "local", backend: "test", model: "model\u001b", transport: "loopback" };
const preview = {
  confirmation,
  destination,
  outgoing: { role: "review", instruction: "  prompt\ntext  ", selectedContext: "literal\u202e\nexcerpt" },
  shareTurn: 24,
  expiresInMs: 60_000,
};
const confirmTurn = ["turn", id, "--confirm", ...turn.slice(2), "--share-turn", "24"];
const promptTurn = ["turn", id, "--confirm", ...turn.slice(2, -2)];

function fakeTerminal(answer: string | undefined | (string | undefined | Error)[], interactive = true) {
  const answers = Array.isArray(answer) ? [...answer] : [answer];
  const output: string[] = [];
  let interrupt: (() => void) | undefined;
  const removeInterrupt = mock(() => {
    interrupt = undefined;
  });
  const terminal: NonNullable<Parameters<typeof cmdMixed>[3]> = {
    interactive,
    columns: () => undefined,
    rows: () => undefined,
    write: (text) => output.push(text),
    ask: async (question) => {
      output.push(question);
      const next = answers.shift();
      if (next instanceof Error) {
        throw next;
      }
      return next;
    },
    askHidden: async () => {
      throw new Error("mixed asks for nothing that is hidden");
    },
    quietly: (work) => work,
    toTheEnd: (work) => work(),
    unseen: (work) => work(),
    onInterrupt: (handler) => {
      interrupt = handler;
      return removeInterrupt;
    },
  };
  return { output, terminal, pressCtrlC: () => interrupt?.(), removeInterrupt };
}

const mixedUrl = `http://127.0.0.1:3210/v1/mixed/${id}`;
const startedFrame = { type: "started", sessionId: id, promptSeq: 41 };
const cancelledFrame = {
  type: "result",
  result: {
    turnId: 42,
    stopReason: "cancelled",
    destination: "local",
    backend: "native:openai-compatible/test",
    role: "review",
    transport: "loopback",
  },
};
const unavailable = "The selected route is unavailable (HTTP 503). No other destination was tried.";

test.each(["stdin", "redirected"])("an externally cancelled %s turn exits with 130 and no answer", async (mode) => {
  const { terminal } = fakeTerminal(undefined, false);
  const { connection, requests } = fakeConnection(Response.json(cancelledFrame.result));
  const json = new TextEncoder().encode(JSON.stringify({ destination: "local", role: "review", text: "draft" }));
  const status = spyOn(console, "error").mockImplementation(() => {});
  const answer = spyOn(process.stdout, "write").mockImplementation(() => true);
  try {
    const argv = mode === "stdin" ? ["turn", id, "--stdin"] : turn;
    await expect(cmdMixed(argv, connection, stdin(json), terminal)).resolves.toBe(130);
    expect(answer).not.toHaveBeenCalled();
    expect(status.mock.calls.at(-1)?.[0]).toContain("cancelled");
    expect(requests.map(({ url }) => url)).toEqual([`${mixedUrl}/turn`]);
  } finally {
    status.mockRestore();
    answer.mockRestore();
  }
});

function frameLine(frame: unknown): string {
  return `${JSON.stringify(frame)}\n`;
}

function streamedReply(chunks: string[], beforeChunk?: (index: number) => Promise<void>): Response {
  const encoder = new TextEncoder();
  let index = 0;
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      await beforeChunk?.(index);
      controller.enqueue(encoder.encode(chunks[index++]!));
      if (index === chunks.length) controller.close();
    },
  }, { highWaterMark: 0 });
  return new Response(body, { headers: { "content-type": "application/x-ndjson" } });
}

test.each([
  ["turn", "before receipt", turn],
  ["turn", "after receipt", turn],
  ["confirm", "before receipt", confirmTurn],
  ["confirm", "after receipt", confirmTurn],
] as const)("mixed %s Ctrl-C %s cancels only its own prompt once", async (route, timing, argv) => {
  const { terminal, pressCtrlC, removeInterrupt } = fakeTerminal("yes");
  const started = frameLine(startedFrame);
  const result = frameLine(cancelledFrame);
  const chunks = [started.slice(0, 20), started.slice(20), result.slice(0, 16), result.slice(16)];
  const expectedBeforeCancel = [...(route === "confirm" ? [`${mixedUrl}/preview`] : []), `${mixedUrl}/${route}`];
  const expected = [...expectedBeforeCancel, `${mixedUrl}/cancel-turn`];
  const urls = () => requests.map(({ url }) => url);
  let beforeReceipt: string[] | undefined;
  let beforeResult: string[] | undefined;
  const { connection, requests } = fakeConnection(async (request) => {
    if (request.url === `${mixedUrl}/preview`) return Response.json(preview);
    if (request.url === `${mixedUrl}/cancel-turn`) return Response.json({ ok: true });
    if (request.url !== `${mixedUrl}/${route}`) throw new Error("unexpected mixed request");
    if (timing === "before receipt") {
      await Promise.resolve();
      pressCtrlC();
      pressCtrlC();
    }
    return streamedReply(chunks, async (index) => {
      if (index === 1) {
        await Bun.sleep(0);
        beforeReceipt = urls();
      }
      // The next read after the complete receipt starts before any result bytes are available.
      if (index === 2) {
        if (timing === "after receipt") {
          pressCtrlC();
          pressCtrlC();
        }
        await Bun.sleep(0);
        beforeResult = urls();
      }
    });
  });
  const findDaemon = mock(connection.findDaemon);
  connection.findDaemon = findDaemon;
  const status = spyOn(console, "error").mockImplementation(() => {});
  try {
    await expect(cmdMixed(argv, connection, stdin(), terminal)).resolves.toBe(130);
    expect(beforeReceipt).toEqual(expectedBeforeCancel);
    expect(beforeResult).toEqual(expected);
    expect(findDaemon).toHaveBeenCalledTimes(1);
    expect(requests.map(({ method }) => method)).toEqual(expected.map(() => "POST"));
    expect(requests[expectedBeforeCancel.length - 1]?.headers.get("accept")).toBe("application/x-ndjson");
    expect(await requests.at(-1)?.json()).toEqual({ promptSeq: 41 });
    expect(removeInterrupt).toHaveBeenCalledTimes(1);
    pressCtrlC();
    expect(urls()).toEqual(expected);
  } finally {
    status.mockRestore();
  }
});

test.each([
  ["wrong session", frameLine({ ...startedFrame, sessionId: projectId }), projectId],
  ["malformed receipt", frameLine({ ...startedFrame, promptSeq: "private receipt data" }), "private receipt data"],
] as const)("mixed turn Ctrl-C never cancels with a %s", async (_case, receipt, privateDetail) => {
  const { terminal, pressCtrlC, removeInterrupt } = fakeTerminal(undefined);
  const { connection, requests } = fakeConnection(async () => {
    await Promise.resolve();
    pressCtrlC();
    return streamedReply([receipt, frameLine(cancelledFrame)]);
  });
  const command = cmdMixed(turn, connection, stdin(), terminal);
  await expect(command).rejects.toThrow("could not verify the mixed turn");
  await expect(command).rejects.not.toThrow(privateDetail);
  expect(requests.map(({ url }) => url)).toEqual([`${mixedUrl}/turn`]);
  expect(removeInterrupt).toHaveBeenCalledTimes(1);
});

test("mixed streamed confirmation reports the known route failure", async () => {
  const { terminal, removeInterrupt } = fakeTerminal("yes");
  const { connection, requests } = fakeConnection((request) =>
    request.url.endsWith("/preview")
      ? Response.json(preview)
      : streamedReply([frameLine(startedFrame), frameLine({ type: "error", status: 503, routeUnavailable: true })]),
  );
  await expect(cmdMixed(confirmTurn, connection, stdin(), terminal)).rejects.toThrow(unavailable);
  expect(requests.map(({ url }) => url)).toEqual([`${mixedUrl}/preview`, `${mixedUrl}/confirm`]);
  expect(removeInterrupt).toHaveBeenCalledTimes(1);
});

test("an interactive turn that fails says why", async () => {
  const { terminal } = fakeTerminal(undefined);
  const reason = "no answer within 120 seconds";
  const { connection } = fakeConnection(() => streamedReply([frameLine(startedFrame), frameLine({ type: "error", status: 502, reason })]));
  await expect(cmdMixed(turn, connection, stdin(), terminal)).rejects.toThrow(`mixed turn failed (HTTP 502): ${reason}`);
});

test("an interrupt during discovery withdraws the turn before sending it", async () => {
  const { terminal, pressCtrlC, removeInterrupt } = fakeTerminal(undefined);
  const { connection, requests } = fakeConnection(Response.json({ stopReason: "end_turn" }));
  const opening = connection.findDaemon;
  connection.findDaemon = async () => {
    await Promise.resolve();
    pressCtrlC();
    return opening();
  };
  const status = spyOn(console, "error").mockImplementation(() => {});
  try {
    await expect(cmdMixed(turn, connection, stdin(), terminal)).resolves.toBe(130);
    expect(requests).toHaveLength(0);
    expect(removeInterrupt).toHaveBeenCalledTimes(1);
    expect(status.mock.calls[0]?.[0]).toContain("not sent");
  } finally {
    status.mockRestore();
  }
});

test.each(["legacy", "stale"])("a %s response does not turn a completed answer into a cancellation", async (kind) => {
  const { terminal, pressCtrlC, removeInterrupt } = fakeTerminal(undefined);
  const { connection, requests } = fakeConnection(async (request) => {
    if (request.url.endsWith("/cancel-turn")) return Response.json({ error: "stale" }, { status: 409 });
    pressCtrlC();
    const result = { ...cancelledFrame.result, stopReason: "end_turn", text: "done" };
    if (kind === "legacy") return Response.json(result);
    return streamedReply([frameLine(startedFrame), frameLine({ type: "result", result })]);
  });
  const status = spyOn(console, "error").mockImplementation(() => {});
  const answer = spyOn(process.stdout, "write").mockImplementation(() => true);
  try {
    expect(await cmdMixed(turn, connection, stdin(), terminal)).toBeUndefined();
    expect(status.mock.calls.at(-1)?.[0]).toContain("end_turn");
    expect(answer.mock.calls[0]?.[0]).toBe("done\n");
    expect(requests.map(({ url }) => url)).toEqual([
      `${mixedUrl}/turn`, ...(kind === "stale" ? [`${mixedUrl}/cancel-turn`] : []),
    ]);
    expect(removeInterrupt).toHaveBeenCalledTimes(1);
  } finally {
    status.mockRestore();
    answer.mockRestore();
  }
});

test("an interrupted submission with no receipt times out without guessing which turn to stop", async () => {
  const { terminal, pressCtrlC, removeInterrupt } = fakeTerminal(undefined);
  const timers = spyOn(globalThis, "setTimeout");
  const { connection, requests } = fakeConnection(async (request) => {
    pressCtrlC();
    const expire = timers.mock.calls.find(([, ms]) => ms === 5000)?.[0];
    if (typeof expire !== "function") throw new Error("missing interrupt timeout");
    expire();
    return new Promise<Response>((_, reject) => request.signal.addEventListener("abort", () => reject(new Error())));
  });
  try {
    await expect(cmdMixed(turn, connection, stdin(), terminal)).rejects.toThrow(`monad mixed show ${id}`);
    expect(requests.map(({ url }) => url)).toEqual([`${mixedUrl}/turn`]);
    expect(requests[0]?.signal.aborted).toBe(true);
    expect(removeInterrupt).toHaveBeenCalledTimes(1);
  } finally {
    timers.mockRestore();
  }
});

test("mixed destinations labels first hops and safely prints model names", async () => {
  const { connection, requests } = fakeConnection(Response.json({ destinations: [destination] }));
  const output = spyOn(console, "log").mockImplementation(() => {});
  try {
    await cmdMixed(["destinations"], connection);
    expect(requests[0]?.method).toBe("GET");
    expect(requests[0]?.url).toEndWith("/v1/mixed/destinations");
    const json = output.mock.calls[0]?.[0];
    expect(json).toContain("\\u001b");
    expect(json).toContain("can relay");
    expect(JSON.parse(json).destinations[0]).toMatchObject({ firstHop: "loopback", model: destination.model });
  } finally {
    output.mockRestore();
  }
});

test("mixed destinations lists what cannot be used with its reason", async () => {
  const unavailable = [{ name: "hosted", reason: "native:openai needs an API key" }, { reason: "it holds a configured API key" }];
  const { connection } = fakeConnection(Response.json({ destinations: [destination], unavailable }));
  const output = spyOn(console, "log").mockImplementation(() => {});
  try {
    await cmdMixed(["destinations"], connection);
    expect(JSON.parse(output.mock.calls[0]?.[0]).unavailable).toEqual(unavailable);
  } finally {
    output.mockRestore();
  }
});

test("a turn receipt shows the configured scope, first hop and reported usage", async () => {
  const { connection } = fakeConnection(Response.json({
    destination: "local", role: "review", backend: "native:openai-compatible/test",
    turnId: 7, stopReason: "end_turn", transport: "loopback",
    configuredScope: { kind: "machine", label: "Approved test" }, usage: { inputTokens: 4, outputTokens: 2 },
  }));
  const status = spyOn(console, "error").mockImplementation(() => {});
  try {
    await cmdMixed(turn, connection);
    expect(status.mock.calls[0]?.[0]).toContain('firstHop=loopback configured-machine="Approved test" inputTokens=4 outputTokens=2');
  } finally {
    status.mockRestore();
  }
});

test("a refused confirmation shows the known route failure and suppresses arbitrary 503 bodies", async () => {
  for (const [error, shown] of [[unavailable, unavailable], [confirmation, "mixed request failed (HTTP 503)"]] as const) {
    const { connection, requests } = fakeConnection(Response.json(preview));
    const getPreview = connection.fetch;
    connection.fetch = async (url, options) => {
      if (!url.endsWith("/confirm")) return getPreview(url, options);
      requests.push(new Request(url, options));
      return Response.json({ error }, { status: 503 });
    };
    await expect(cmdMixed(confirmTurn, connection, stdin(), fakeTerminal("yes").terminal)).rejects.toThrow(shown);
    expect(requests).toHaveLength(2);
  }
});

test("mixed confirm displays exact escaped preview and sends only the token after yes", async () => {
  const { connection, requests } = fakeConnection(Response.json(preview));
  const { terminal, output } = fakeTerminal("yes");
  const fetchPreview = connection.fetch;
  connection.fetch = async (url, options) => {
    if (url.endsWith("/confirm")) {
      expect(output.at(-1)).toBe("Send this mixed turn? [y/N] ");
      requests.push(new Request(url, options));
      return Response.json({ error: confirmation }, { status: 409 });
    }
    return fetchPreview(url, options);
  };

  await expect(cmdMixed(confirmTurn, connection, stdin(), terminal)).rejects.toThrow("HTTP 409");
  expect(requests.map((request) => new URL(request.url).pathname)).toEqual([
    `/v1/mixed/${id}/preview`,
    `/v1/mixed/${id}/confirm`,
  ]);
  expect(await requests[0]?.json()).toEqual({
    destination: "local",
    role: "review",
    text: "  prompt\ntext  ",
    shareTurn: 24,
  });
  expect(await requests[1]?.json()).toEqual({ confirmation });
  const rendered = output[0]!;
  expect(rendered).not.toContain(confirmation);
  expect(rendered).toContain("\\u202e\\n");
  expect(JSON.parse(rendered.slice(rendered.indexOf("\n")))).toMatchObject({
    outgoing: preview.outgoing,
    destination: { firstHop: "loopback", model: destination.model },
    shareTurn: 24,
  });
});

test("mixed confirm reads one instruction line, previews it exactly, and asks again before sending", async () => {
  const instruction = "  café\u202e  ";
  const outgoing = { ...preview.outgoing, instruction };
  const { connection, requests } = fakeConnection(Response.json({ ...preview, outgoing }));
  const { terminal, output } = fakeTerminal([instruction, "yes"]);
  const fetchPreview = connection.fetch;
  connection.fetch = async (url, options) => {
    if (url.endsWith("/confirm")) {
      expect(output.at(-1)).toBe("Send this mixed turn? [y/N] ");
      requests.push(new Request(url, options));
      return Response.json({ error: confirmation }, { status: 409 });
    }
    expect(output).toEqual(["Mixed turn instruction (one line): "]);
    return fetchPreview(url, options);
  };

  await expect(cmdMixed([...promptTurn, "--share-turn", "24"], connection, stdin(), terminal)).rejects.toThrow("HTTP 409");
  expect(requests.map((request) => new URL(request.url).pathname)).toEqual([
    `/v1/mixed/${id}/preview`,
    `/v1/mixed/${id}/confirm`,
  ]);
  expect(await requests[0]?.json()).toEqual({ destination: "local", role: "review", text: instruction, shareTurn: 24 });
  expect(await requests[1]?.json()).toEqual({ confirmation });
  const rendered = output[1]!;
  expect(rendered).toContain("café\\u202e");
  expect(JSON.parse(rendered.slice(rendered.indexOf("\n"))).outgoing).toEqual(outgoing);
});

test("mixed confirm requires a separate yes even when the instruction is yes", async () => {
  for (const answer of ["", "no", undefined]) {
    const outgoing = { role: "review", instruction: "yes", selectedContext: "literal excerpt" };
    const { connection, requests } = fakeConnection(Response.json({ ...preview, outgoing, shareTurn: undefined }));
    const { terminal, output } = fakeTerminal(["yes", answer]);
    await cmdMixed([...promptTurn, "--share", "literal excerpt"], connection, stdin(), terminal);
    expect(requests.map((request) => new URL(request.url).pathname)).toEqual([`/v1/mixed/${id}/preview`]);
    expect(await requests[0]?.json()).toEqual({
      destination: "local",
      role: "review",
      text: "yes",
      context: "literal excerpt",
    });
    expect(output.slice(-2)).toEqual(["Send this mixed turn? [y/N] ", "Mixed turn was not sent.\n"]);
  }
});

test("mixed confirm stops before daemon discovery when the instruction is missing or invalid", async () => {
  const findDaemon = async () => {
    throw new Error("unexpected daemon discovery");
  };
  for (const answer of ["", " \t ", undefined]) {
    const { terminal, output } = fakeTerminal([answer, "yes"]);
    await cmdMixed(promptTurn, { findDaemon, fetch }, stdin(), terminal);
    expect(output).toEqual(["Mixed turn instruction (one line): ", "Mixed turn was not sent.\n"]);
  }
  for (const [answer, error] of [
    [new Error("private input"), /^mixed turn could not read the instruction$/],
    ["private\ninput", /^mixed turn instruction must be one line$/],
    ["private input".repeat(2_001), /^mixed turn requires a valid destination, role, text, and optional context or shareTurn$/],
  ] as const) {
    const { terminal, output } = fakeTerminal([answer, "yes"]);
    await expect(cmdMixed(promptTurn, { findDaemon, fetch }, stdin(), terminal)).rejects.toThrow(error);
    expect(output).toEqual(["Mixed turn instruction (one line): "]);
  }
});

test("a misplaced confirmation or input option is never treated as literal text and sent", async () => {
  let lookups = 0;
  const findDaemon = async () => { lookups++; return undefined; };
  const { terminal, output } = fakeTerminal("yes");
  for (const flag of ["--confirm", "--stdin", "--share-turn", "--to", "--role", "--text", "--share"]) {
    for (const argv of [[...turn.slice(0, -1), flag, "--share-turn", "24"], [...turn, "--share", flag]]) {
      await expect(cmdMixed(argv, { findDaemon, fetch }, stdin(), terminal)).rejects.toThrow("needs a value");
    }
  }
  expect(lookups).toBe(0);
  expect(output).toEqual([]);
});

test("mixed confirm rejects missing or invalid options before prompting for an instruction", async () => {
  const findDaemon = async () => {
    throw new Error("unexpected daemon discovery");
  };
  for (const [argv, error] of [
    [promptTurn.slice(0, -2), "requires --to and --role"],
    [promptTurn.slice(0, -1), "--role needs a value"],
    [[...promptTurn, "--text"], "--text needs a value"],
    [[...promptTurn, "--share"], "--share needs a value"],
    [[...promptTurn, "--share-turn"], "--share-turn needs a value"],
    [[...promptTurn, "--share-turn", "0"], "positive integer turn ID"],
    [[...promptTurn, "--share", "excerpt", "--share-turn", "24"], "only one of --share and --share-turn"],
    [[...promptTurn.slice(0, -1), "bad role"], "requires a valid destination"],
    [promptTurn.filter((arg) => arg !== "--confirm"), "requires --to, --role, and --text"],
  ] as [string[], string][]) {
    const { terminal, output } = fakeTerminal(["private input", "yes"]);
    await expect(cmdMixed(argv, { findDaemon, fetch }, stdin(), terminal)).rejects.toThrow(error);
    expect(output).toEqual([]);
  }
});

test("mixed confirm only previews for a declined or interrupted prompt", async () => {
  for (const answer of ["", "no", undefined]) {
    const { terminal } = fakeTerminal(answer);
    const { connection, requests } = fakeConnection(Response.json(preview));
    await cmdMixed(confirmTurn, connection, stdin(), terminal);
    expect(requests).toHaveLength(1);
    expect(requests[0]?.url).toEndWith("/preview");
  }
});

test("confirmation makes hidden Unicode visible without changing the previewed text", async () => {
  const selectedContext = "before\u200b\u{e0061}\u{e007f}\u0600after";
  const { connection } = fakeConnection(Response.json({ ...preview, outgoing: { ...preview.outgoing, selectedContext } }));
  const { terminal, output } = fakeTerminal("no");
  await cmdMixed(confirmTurn, connection, stdin(), terminal);
  const rendered = output[0]!;
  expect(rendered).toContain("before\\u200b\\udb40\\udc61\\udb40\\udc7f\\u0600after");
  expect(JSON.parse(rendered.slice(rendered.indexOf("\n"))).outgoing.selectedContext).toBe(selectedContext);
});

test("a preview for a different turn or destination never asks for confirmation", async () => {
  for (const changed of [
    { destination: { ...destination, name: "elsewhere" } },
    { outgoing: { ...preview.outgoing, instruction: "changed" } },
    { outgoing: { ...preview.outgoing, selectedContext: undefined } },
    { shareTurn: 25 },
  ]) {
    const { connection, requests } = fakeConnection(Response.json({ ...preview, ...changed }));
    const { terminal, output } = fakeTerminal("yes");
    await expect(cmdMixed(confirmTurn, connection, stdin(), terminal)).rejects.toThrow("does not match");
    expect(requests).toHaveLength(1);
    expect(output).toEqual([]);
  }
});

test("mixed confirm rejects noninteractive invocation and stdin mode before daemon discovery", async () => {
  const { connection } = fakeConnection(Response.json(preview));
  connection.findDaemon = async () => {
    throw new Error("unexpected daemon discovery");
  };
  for (const argv of [confirmTurn, promptTurn]) {
    const { terminal, output } = fakeTerminal("yes", false);
    const pipedYes = stdin(new TextEncoder().encode("yes\n"));
    await expect(cmdMixed(argv, connection, pipedYes, terminal)).rejects.toThrow("requires interactive stdin and stdout");
    expect(output).toEqual([]);
  }
  await expect(cmdMixed(["turn", id, "--confirm", "--stdin"], connection, stdin(), fakeTerminal("yes").terminal))
    .rejects.toThrow("cannot be combined with --stdin");
});
