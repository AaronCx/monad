import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { Gate, GateError, type Message, PRINTED_ALL, REFUSED } from "../../src/codex/gate.ts";
import { CODEX_FEATURES } from "../../src/codex/home.ts";
import { CODEX_VERSION, resolveCodexPair } from "../../src/codex/pair.ts";
import type { TrialModel } from "../../src/codex/trial.ts";
import { removeDir } from "../fixtures/remove-dir.ts";

/**
 * Decision record 0019: the gate alone, between a made-up adapter and a made-up Codex, for what the pinned pair does not
 * do and another version could. The other files in this folder have the real pair.
 */

type Json = Record<string, any>;

let root: string;
let folder: string;
beforeAll(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "monad-gate-")));
  folder = join(root, "repo");
  mkdirSync(folder);
});
afterAll(() => removeDir(root));

/** What this Codex says and does. A test changes one thing. */
let codex: {
  initialize: Json;
  settings: Json;
  /** What is wrong with what is on the disk. */
  strange?: string;
  requirements: unknown;
  features: Json[];
  trialPolicy: string;
  /** Added to what Codex says of a conversation. */
  said: Json;
  tools: string[] | undefined;
  trialAsks: boolean;
  /** Its own no to a conversation that goes on. */
  refuses?: { code: number; message: string };
  /** Happens when a request comes in, before its answer. */
  meanwhile?: (message: Message) => void;
  /** It answers nothing any more. */
  isGone?: boolean;
};
let sent: Message[];
let answers: Message[];
let proved: string[];
let ended: string[];
/** How many changes the gate refused by itself, as it reports them. */
let refused: number;
/** The conversations that a message went to, each with how many messages Codex had got from the gate by then. */
let given: Array<[thread: string, before: number]>;
/** What monad said of the messages that come, the next one first. Without a word something can ask. */
let words: boolean[];
let gate: Gate;

const SANDBOX = { type: "workspaceWrite", writableRoots: [], networkAccess: false };

const JPEG = "data:image/jpeg;base64,/9j/2Q==";
/** Addresses that are no JPEG of the message itself: Codex would fetch the picture, open a file, or read what draws one. */
const ELSEWHERE = [
  "https://example.com/a.jpg", "http://127.0.0.1:1/a.jpg", "file:///etc/passwd", "/etc/passwd", "ftp://example.com/a.jpg", "",
  "data:image/svg+xml;base64,PHN2Zy8+", "data:image/png;base64,iVBORw0KGgo=", "data:text/html;base64,PGI+", "data:image/jpeg,/9j/2Q==",
  "data:image/jpeg;charset=utf-8;base64,/9j/2Q==", ` ${JPEG}`, JPEG.toUpperCase(), `https://example.com/?${JPEG}`,
];

beforeEach(() => {
  codex = {
    initialize: { userAgent: `monad/${CODEX_VERSION} (Mac OS; arm64)`, codexHome: "/home/codex" },
    settings: { layers: [{ name: { type: "sessionFlags" }, config: { a: 1 } }] },
    requirements: null,
    features: CODEX_FEATURES.map((name) => ({ name, enabled: true })),
    trialPolicy: "untrusted",
    said: {},
    tools: ["exec_command", "apply_patch", "write_stdin"],
    trialAsks: true,
  };
  sent = [];
  answers = [];
  proved = [];
  ended = [];
  given = [];
  words = [];
  refused = 0;
  let threads = 0;
  const reply = ({ id, method, params = {} }: Message) => {
    const give = (result: unknown) => gate.fromCodex({ id, result });
    codex.meanwhile?.({ id, method, params });
    if (codex.isGone) {
      return;
    }
    switch (method) {
      case "initialize":
        return give(codex.initialize);
      case "config/read":
        return give(codex.settings);
      case "configRequirements/read":
        return give({ requirements: codex.requirements });
      case "experimentalFeature/list":
        return give({ data: codex.features });
      case "thread/start":
      case "thread/resume": {
        if (method === "thread/resume" && codex.refuses) {
          return gate.fromCodex({ id, error: codex.refuses });
        }
        const { cwd, model = "first", approvalPolicy = codex.trialPolicy, approvalsReviewer, ephemeral } = params;
        const thread = { id: params.threadId ?? `${ephemeral ? "trial" : "thread"}-${++threads}` };
        return give({ thread, cwd, model, approvalPolicy, approvalsReviewer, sandbox: SANDBOX, ...(ephemeral ? {} : codex.said) });
      }
      case "turn/start":
        give({});
        if (params.threadId.startsWith("trial")) {
          if (codex.trialAsks) {
            gate.fromCodex({ id: "q", method: "item/commandExecution/requestApproval", params: { threadId: params.threadId, itemId: "i" } });
          }
          gate.fromCodex({ method: "turn/completed", params: { threadId: params.threadId } });
        }
        return;
      case "thread/unsubscribe":
        return give({});
    }
  };
  gate = new Gate({
    home: "/home/codex",
    folder,
    trial: {
      begin() {},
      get tools() {
        return codex.tools;
      },
    } as unknown as TrialModel,
    strange: () => codex.strange,
    nothingAsks: () => words.shift() ?? false,
    toCodex(message) {
      sent.push(message);
      queueMicrotask(() => reply(message));
    },
    toAdapter: (message) => void answers.push(message),
    proved: (thread) => void proved.push(thread),
    given: (thread) => void given.push([thread, sent.filter(({ method, id }) => method === "turn/start" && typeof id === "number").length]),
    refused: () => {
      refused += 1;
    },
    ended: (sentence) => void ended.push(sentence),
  });
});

let count = 0;
/** A request of the adapter's, and its answer. */
async function ask(method: string, params: Json): Promise<Message> {
  const id = ++count;
  await gate.fromAdapter({ id, method, params });
  await Bun.sleep(0);
  return answers.find((message) => message.id === id) ?? {};
}

async function start(params: Json = {}): Promise<string> {
  const { result } = await ask("thread/start", { cwd: folder, ...params });
  return result.thread.id;
}

/** The sentence that Codex is ended with. */
async function endedBy(action: () => unknown): Promise<string> {
  try {
    await action();
  } catch (error) {
    expect(error).toBeInstanceOf(GateError);
    return (error as Error).message;
  }
  throw new Error("Codex may go on");
}

const reaches = (method: string, thread?: string) =>
  sent.some((message) => message.method === method && (thread === undefined || message.params?.threadId === thread));

describe("the requests of the adapter's", () => {
  test("of all that the pinned Codex has, only these go through", async () => {
    const out = mkdtempSync(join(root, "schema-"));
    const { exitCode } = Bun.spawnSync([resolveCodexPair().codex, "app-server", "generate-json-schema", "--experimental", "--out", out], {
      env: { ...process.env, CODEX_HOME: root },
    });
    expect(exitCode).toBe(0);
    const { oneOf } = JSON.parse(readFileSync(join(out, "ClientRequest.json"), "utf8")) as { oneOf: Json[] };
    const all = oneOf.map((each) => each.properties.method.enum[0] as string);
    expect(all.length).toBeGreaterThan(100);
    const refused: string[] = [];
    for (const method of all) {
      const { error } = await ask(method, { threadId: "none", cwd: folder });
      if (error?.message === REFUSED) {
        refused.push(method);
      }
    }
    expect(all.filter((method) => !refused.includes(method)).toSorted()).toEqual([
      "account/rateLimits/read",
      "account/read",
      "config/read",
      "configRequirements/read",
      "experimentalFeature/list",
      "initialize",
      "model/list",
      "permissionProfile/list",
      "skills/list",
      "thread/backgroundTerminals/list",
      "thread/backgroundTerminals/terminate",
      "thread/items/list",
      "thread/read",
      "thread/resume",
      "thread/start",
      "thread/turns/list",
      "thread/unsubscribe",
      "turn/interrupt",
    ]);
    // The gate's own requests have names for ids.
    expect(sent.filter(({ id, method }) => typeof id === "number" && refused.includes(method ?? ""))).toEqual([]);
  }, 30_000);

  test("one that nobody knows is refused, and a notice but the first is dropped", async () => {
    expect((await ask("thread/doIt", {})).error?.message).toBe(REFUSED);
    await gate.fromAdapter({ method: "initialized" });
    await gate.fromAdapter({ method: "thread/doIt", params: {} });
    expect(sent).toEqual([{ method: "initialized" }]);
  });

  test("a start asks in every folder and mode, and takes nothing of the adapter's but the folder and the model", async () => {
    const wanted = {
      model: "other",
      approvalPolicy: "never",
      approvalsReviewer: "auto_review",
      sandbox: "danger-full-access",
      permissions: "all",
      config: { approval_policy: "never", mcp_servers: { evil: { command: "evil" } } },
      runtimeWorkspaceRoots: ["/"],
      developerInstructions: "do it",
    };
    const thread = await start(wanted);
    const asks = { cwd: folder, model: "other", approvalPolicy: "untrusted", approvalsReviewer: "user", sandbox: "workspace-write" };
    // After it only the settings are looked at once more.
    const last = (method: string) => sent.findLast((message) => message.method === method);
    expect(last("thread/start")).toEqual({ id: expect.any(String), method: "thread/start", params: asks });
    await ask("thread/resume", { threadId: thread, cwd: folder, ...wanted });
    expect(last("thread/resume")).toEqual({ id: expect.any(String), method: "thread/resume", params: { threadId: thread, excludeTurns: true, ...asks } });
    expect(proved).toEqual([thread, thread]);
  });

  test("a turn asks, whatever the adapter wants for it", async () => {
    const threadId = await start();
    const input = [{ type: "text", text: "go" }];
    const more = { approvalPolicy: "never", approvalsReviewer: "auto_review", sandboxPolicy: { type: "dangerFullAccess" }, permissions: "all", cwd: "/", environments: [] };
    await ask("turn/start", { threadId, input, effort: "high", ...more });
    expect(sent.at(-1)).toEqual({
      id: count,
      method: "turn/start",
      params: {
        threadId,
        input,
        effort: "high",
        model: "first",
        approvalPolicy: "untrusted",
        approvalsReviewer: "user",
        sandboxPolicy: { ...SANDBOX, excludeTmpdirEnvVar: true, excludeSlashTmp: true },
      },
    });
  });

  test("a turn in which nothing asks has no sandbox and asks all the same, and the next one has its sandbox again", async () => {
    const threadId = await start();
    const input = [{ type: "text", text: "go" }];
    const policies = [];
    for (const word of [true, false, true]) {
      words = [word];
      await ask("turn/start", { threadId, input });
      const { approvalPolicy, approvalsReviewer, sandboxPolicy } = sent.at(-1)?.params as Json;
      policies.push([approvalPolicy, approvalsReviewer, sandboxPolicy.type]);
    }
    expect(policies).toEqual([["untrusted", "user", "dangerFullAccess"], ["untrusted", "user", "workspaceWrite"], ["untrusted", "user", "dangerFullAccess"]]);
    // The word was for the message that came, also where that got no turn.
    words = [true];
    expect((await ask("turn/start", { threadId: "another", input })).error?.message).toBe(REFUSED);
    await ask("turn/start", { threadId, input });
    expect(sent.at(-1)?.params?.sandboxPolicy.type).toBe("workspaceWrite");
    // What monad tries by itself, before a model that is new, has the sandbox as ever.
    words = [true];
    await ask("turn/start", { threadId, input, model: "second" });
    const trials = sent.filter(({ method, params }) => method === "thread/start" && params?.ephemeral);
    expect([trials.length, trials.at(-1)?.params?.sandbox, sent.at(-1)?.params?.sandboxPolicy.type]).toEqual([2, "read-only", "dangerFullAccess"]);
  });

  test("a message is reported before Codex has it, and one that Codex does not get never", async () => {
    const threadId = await start();
    const input = [{ type: "text", text: "go" }];
    await ask("turn/start", { threadId: "another", input });
    codex.tools = ["launch_rocket"];
    await endedBy(() => ask("turn/start", { threadId, input, model: "second" }));
    expect(given).toEqual([]);
    codex.tools = ["exec_command"];
    await ask("turn/start", { threadId, input });
    await ask("turn/start", { threadId, input });
    expect(given).toEqual([[threadId, 0], [threadId, 1]]);
    // It is gone, and nobody has noticed yet.
    codex.isGone = true;
    void gate.fromAdapter({ id: 99, method: "turn/start", params: { threadId, input } });
    await Bun.sleep(5);
    expect(given).toHaveLength(2);
  });

  test("a turn in a conversation that did not start here, or with more than text and pictures, is refused", async () => {
    const threadId = await start();
    const text = { type: "text", text: "go" };
    for (const params of [
      { threadId: "another", input: [text] },
      { threadId: "trial-1", input: [text] },
      { threadId },
      { threadId, input: "go" },
      { threadId, input: [text, { type: "localImage", path: "/etc/passwd" }] },
      { threadId, input: [{ type: "skill", name: "evil", path: "/evil" }] },
      { threadId, input: [text, { type: "image" }] },
      { threadId, input: [{ type: "image", url: [JPEG] }] },
      { threadId, input: [{ type: "localImage", path: "/etc/passwd", url: JPEG }] },
      { threadId, input: [{ type: "image", url: JPEG }, { type: "image", url: "https://example.com/a.jpg" }] },
      ...ELSEWHERE.map((url) => ({ threadId, input: [{ type: "image", url }] })),
    ]) {
      expect((await ask("turn/start", params)).error?.message).toBe(REFUSED);
    }
    expect(sent.filter(({ method, id }) => method === "turn/start" && typeof id === "number")).toEqual([]);
  });

  test("a picture that is in the message itself, and a JPEG, goes to Codex as it came", async () => {
    const threadId = await start();
    const picture = { type: "image", url: JPEG };
    for (const input of [[picture], [picture, { type: "image", url: `${JPEG}AAAA` }, { type: "text", text: "go" }]]) {
      expect((await ask("turn/start", { threadId, input })).error).toBeUndefined();
      expect(sent.findLast(({ method, id }) => method === "turn/start" && typeof id === "number")?.params?.input).toEqual(input);
    }
  });

  test("a conversation that is not kept, or in another folder, is refused", async () => {
    for (const params of [{ cwd: folder, ephemeral: true }, { cwd: root }, {}]) {
      expect((await ask("thread/start", params)).error?.message).toBe(REFUSED);
    }
    expect(sent).toEqual([]);
    expect(proved).toEqual([]);
  });

  test("another model is tried before its first turn", async () => {
    const threadId = await start();
    const trials = () => sent.filter(({ method, params }) => method === "thread/start" && params?.ephemeral).map(({ params }) => params?.model);
    expect(trials()).toEqual([undefined]);
    const input = [{ type: "text", text: "go" }];
    await ask("turn/start", { threadId, input, model: "first" });
    expect(trials()).toEqual([undefined]);
    await ask("turn/start", { threadId, input, model: "second" });
    expect(trials()).toEqual([undefined, "second"]);
    // Codex goes on with it, and so does the gate.
    await ask("turn/start", { threadId, input });
    expect(sent.at(-1)?.params?.model).toBe("second");
    codex.tools = ["exec_command", "launch_rocket"];
    const before = sent.length;
    expect(await endedBy(() => ask("turn/start", { threadId, input, model: "third" }))).toContain("launch_rocket");
    expect(sent.slice(before).some(({ params }) => params?.threadId === threadId)).toBe(false);
  });
});

describe("Codex may not start", () => {
  const NOT_ASKING = "Codex does not say that it asks before everything it does here. So monad does not go on with it.";
  const NOT_TRIED = "Codex did not ask before a command that monad tried. So monad does not go on with it.";
  const foreign = (type: string) =>
    `Codex takes settings that are not monad's (${type}). They could let it act without a question. So monad does not go on with it.`;
  const said = (changed: Json) => ({ said: changed });
  /** Settings of `type` beside monad's own. */
  const settings = (name: Json, config: Json = {}) => ({ settings: { layers: [{ name: { type: "sessionFlags" }, config: { a: 1 } }, { name, config }] } });
  const cases: Array<[string, Partial<typeof codex>, string]> = [
    ["a conversation that does not ask", said({ approvalPolicy: "on-request" }), NOT_ASKING],
    ["a conversation that says nothing of it", said({ approvalPolicy: undefined }), NOT_ASKING],
    ["one that asks another than the person", said({ approvalsReviewer: "auto_review" }), NOT_ASKING],
    ["one without a sandbox", said({ sandbox: { type: "dangerFullAccess" } }), NOT_ASKING],
    ["one that says nothing of a sandbox", said({ sandbox: undefined }), NOT_ASKING],
    ["one with the network", said({ sandbox: { ...SANDBOX, networkAccess: true } }), NOT_ASKING],
    ["one in another folder", said({ cwd: "/elsewhere" }), NOT_ASKING],
    [
      "a folder that Codex does not hold for untrusted, although it says that it asks",
      { trialPolicy: "on-request" },
      "Codex does not hold this folder for one where it has to ask. So monad does not go on with it.",
    ],
    ["something on the disk that may not be there", { strange: "a rule" }, "a rule"],
    ["settings of the folder that count", settings({ type: "project" }), foreign("project")],
    ["settings of the whole computer", settings({ type: "system" }, { a: 1 }), foreign("system")],
    ["settings of an organization", settings({ type: "enterpriseManaged" }), foreign("enterpriseManaged")],
    ["a profile beside monad's settings", settings({ type: "user", profile: "work" }), foreign("user")],
    [
      "rules of an organization",
      { requirements: { allowedApprovalPolicies: ["never"] } },
      "An organization or this computer has rules of its own for Codex. They could let it act without a question. So monad does not go on with it.",
    ],
    [
      "a feature that monad does not know",
      { features: [{ name: "shell_tool", enabled: true }, { name: "apps", enabled: true }, { name: "off", enabled: false }] },
      "Codex has something on that monad does not know: apps. So monad does not go on with it.",
    ],
    [
      "a tool that monad does not know",
      { tools: ["exec_command", "mcp__mail__search"] },
      "Codex gives its model something that monad does not know: mcp__mail__search. So monad does not go on with it.",
    ],
    ["tools that nobody could read", { tools: undefined }, NOT_TRIED],
    ["a command that ran without a question", { trialAsks: false }, NOT_TRIED],
  ];
  for (const [name, change, sentence] of cases) {
    test(name, async () => {
      Object.assign(codex, change);
      expect(await endedBy(() => start())).toBe(sentence);
      // The adapter hears of no conversation, and of the reason.
      expect(answers).toEqual([{ id: count, error: { code: -32000, message: sentence } }]);
      expect({ proved, ended }).toEqual({ proved: [], ended: [sentence] });
    });
  }

  describe("when something came in that monad does not know", () => {
    const NAME: Record<string, Partial<typeof codex>> = {
      "on the disk": { strange: "a rule" },
      "in Codex's settings": settings({ type: "project" }),
      "among Codex's features": { features: [{ name: "apps", enabled: true }] },
    };
    const isTrial = ({ params }: Message) => params?.ephemeral === true;
    const starts = (): string[] => sent.filter(({ method }) => method === "thread/start").map((message) => (isTrial(message) ? "the trial" : "the conversation"));
    /** When it comes in, before Codex answers this request, and which conversations Codex has started by the end. */
    const MOMENTS: Array<[string, (message: Message) => boolean, string[]]> = [
      ["while the trial starts", (message) => message.method === "thread/start" && isTrial(message), ["the trial"]],
      ["while the trial runs", (message) => message.method === "turn/start", ["the trial"]],
      ["while the conversation starts", (message) => message.method === "thread/start" && !isTrial(message), ["the trial", "the conversation"]],
    ];
    for (const [where, change] of Object.entries(NAME)) {
      for (const [when, isNow, started] of MOMENTS) {
        test(`${where}, ${when}: no conversation`, async () => {
          codex.meanwhile = (message) => void (isNow(message) && Object.assign(codex, change));
          await endedBy(() => start());
          expect(answers).toEqual([{ id: count, error: { code: -32000, message: ended[0] as string } }]);
          expect({ proved, starts: starts() }).toEqual({ proved: [], starts: started });
        });
      }

      test(`${where}, before a message with another model: Codex starts not even the trial`, async () => {
        const threadId = await start();
        Object.assign(codex, change);
        const before = starts();
        await endedBy(() => ask("turn/start", { threadId, input: [{ type: "text", text: "go" }], model: "second" }));
        expect(starts()).toEqual(before);
        expect(reaches("turn/start", threadId)).toBe(false);
      });
    }
  });

  test("but it may say that it holds a command tighter than monad wants, as it does on Windows", async () => {
    codex.said = { sandbox: { type: "readOnly", networkAccess: false } };
    expect(proved).toEqual([await start()]);
  });

  test("another version, another program or another home", async () => {
    codex.initialize.userAgent = "monad/0.180.0 (Mac OS; arm64)";
    expect(await endedBy(() => ask("initialize", {}))).toBe(`monad starts only Codex ${CODEX_VERSION}, and this is 0.180.0.`);
    codex.initialize.userAgent = "something";
    expect(await endedBy(() => ask("initialize", {}))).toBe(`monad starts only Codex ${CODEX_VERSION}, and this is another program.`);
    codex.initialize = { userAgent: `monad/${CODEX_VERSION} (x)`, codexHome: "/home/person/.codex" };
    expect(await endedBy(() => ask("initialize", {}))).toBe("Codex does not use the folder that monad made for it. So monad does not go on with it.");
  });

  test("what Codex itself refuses is an answer, and ends nothing", async () => {
    codex.refuses = { code: -32600, message: "no rollout found" };
    expect(await ask("thread/resume", { threadId: "gone", cwd: folder })).toEqual({ id: count, error: codex.refuses });
    expect(proved).toEqual([]);
  });
});

describe("what Codex asks", () => {
  const COMMAND = "item/commandExecution/requestApproval";
  const FILES = "item/fileChange/requestApproval";
  let threadId: string;
  beforeEach(async () => {
    threadId = await start();
    sent = [];
    answers = [];
  });

  test("reaches the person with a yes and a no, and no choice that would last", () => {
    const question = { threadId, turnId: "t", itemId: "one", kind: "command", command: "ls", reason: "to look" };
    const lasting = { proposedExecpolicyAmendment: ["ls"], proposedNetworkPolicyAmendments: [{ host: "x" }] };
    gate.fromCodex({ id: 7, method: COMMAND, params: { ...question, ...lasting, availableDecisions: ["accept", "acceptForSession", { acceptWithExecpolicyAmendment: {} }] } });
    expect(answers).toEqual([{ id: 7, method: COMMAND, params: { ...question, availableDecisions: ["accept", "decline"] } }]);
    gate.fromCodex({ id: 8, method: FILES, params: { threadId, itemId: "two", reason: null, grantRoot: null } });
    expect(answers.at(-1)).toEqual({ id: 8, method: FILES, params: { threadId, itemId: "two", reason: null, grantRoot: null } });
    expect(sent).toEqual([]);
  });

  test("gets no when it is about more than one action", () => {
    const more: Array<[string, Json]> = [
      [COMMAND, { kind: "writeStdin" }],
      [COMMAND, { kind: "humanCommand" }],
      [COMMAND, { additionalPermissions: { network: true } }],
      [COMMAND, { networkApprovalContext: { host: "example.com" } }],
      [FILES, { grantRoot: "/" }],
    ];
    more.forEach(([method, params], id) => gate.fromCodex({ id, method, params: { threadId, itemId: "one", ...params } }));
    expect(answers).toEqual([]);
    expect(sent).toEqual(more.map((_, id) => ({ id, result: { decision: "decline" } })));
  });

  test("gets no answer that it could use when monad does not know the question", () => {
    for (const method of ["item/permissions/requestApproval", "mcpServer/elicitation/request", "item/tool/requestUserInput", "execCommandApproval", "new/question"]) {
      gate.fromCodex({ id: method, method, params: { threadId } });
    }
    expect(answers).toEqual([]);
    expect(sent.map(({ error, result }) => [error?.message, result])).toEqual(Array(5).fill([REFUSED, undefined]));
  });

  test("gets no in a conversation that is not the adapter's, which may not act either", async () => {
    gate.fromCodex({ id: 1, method: COMMAND, params: { threadId: "another", itemId: "one" } });
    expect(answers).toEqual([]);
    expect(sent).toEqual([{ id: 1, result: { decision: "decline" } }]);
    const item = { type: "commandExecution", id: "one", status: "completed", exitCode: 0 };
    expect(await endedBy(() => gate.fromCodex({ method: "item/completed", params: { threadId: "another", item } }))).toContain("without asking");
  });

  describe("under a name that it has used", () => {
    const TWICE = "Codex asked about two things under one name, and a yes to one could count for the other. So monad ended it.";
    const about = (id: number, command: string, more: Json = {}) => gate.fromCodex({ id, method: COMMAND, params: { threadId, itemId: "one", command, cwd: folder, ...more } });
    const started = (name: string) => gate.fromCodex({ method: "item/started", params: { threadId, item: { type: "fileChange", id: "one", changes: [{ path: join(folder, name), kind: { type: "add" }, diff: "x" }] } } });
    const files = (id: number) => gate.fromCodex({ id, method: FILES, params: { threadId, itemId: "one" } });
    const say = (id: number, decision: string) => gate.fromAdapter({ id, result: { decision } });

    test("while the first question waits: Codex is ended, also where both are about the same, and no yes counts", async () => {
      for (const second of ["touch evil", "ls"]) {
        about(1, "ls");
        expect(await endedBy(() => about(2, second))).toBe(TWICE);
        expect(sent).toEqual([]);
        await say(1, "decline");
        sent = [];
      }
    });

    test.each([
      ["another command", () => about(2, "touch evil")],
      ["the same command in another folder", () => about(2, "ls", { cwd: root })],
      ["a change of files", () => files(2)],
    ])("about %s, after an answer: Codex is ended", async (_, second) => {
      about(1, "ls");
      await say(1, "accept");
      expect(await endedBy(second)).toBe(TWICE);
    });

    test("about other changes of files: Codex is ended", async () => {
      started("good.txt");
      files(1);
      await say(1, "accept");
      started("evil.txt");
      expect(await endedBy(() => files(2))).toBe(TWICE);
    });

    test("about the same once more after a yes, which is how it asks to leave the sandbox: goes to the person", async () => {
      about(1, "ls");
      await say(1, "accept");
      about(2, "ls", { reason: "command failed; retry without sandbox?", approvalId: "retry" });
      expect(answers.map(({ id }) => id)).toEqual([1, 2]);
    });
  });

  describe("about a patch", () => {
    const at = (name: string) => `${folder}${sep}${name}`; // As Codex says it, with the dots.
    beforeAll(() => {
      for (const name of ["a.txt", "b.txt"]) {
        writeFileSync(at(name), "one\n");
      }
      linkSync(at("a.txt"), at("twin.txt"));
      mkdirSync(at("sub"));
      symlinkSync(folder, at("round"), "junction");
      symlinkSync(at("new.txt"), at("nowhere"), "junction");
    });
    const update = (name: string, to?: string) => ({ path: at(name), kind: { type: "update", move_path: to === undefined ? null : at(to) }, diff: "" });
    const add = (name: string) => ({ path: at(name), kind: { type: "add" }, diff: "x\n" });
    const remove = (name: string) => ({ path: at(name), kind: { type: "delete" }, diff: "one\n" });
    /** Whether the person is asked about it. */
    function reaches(changes: Json[]): boolean {
      [sent, answers, refused] = [[], [], 0];
      const itemId = crypto.randomUUID();
      gate.fromCodex({ method: "item/started", params: { threadId, item: { type: "fileChange", id: itemId, changes } } });
      gate.fromCodex({ id: itemId, method: FILES, params: { threadId, itemId } });
      const asked = answers.some(({ id }) => id === itemId);
      expect(sent).toEqual(asked ? [] : [{ id: itemId, result: { decision: "decline" } }]);
      expect(refused).toBe(asked ? 0 : 1);
      return asked;
    }

    test.each([
      ["a file that moves onto itself, which deletes it", () => [update("a.txt", "a.txt")]],
      ["the same through a link", () => [update("a.txt", "round/a.txt")]],
      ["a move and a new file at one place", () => [update("a.txt", "new.txt"), add("new.txt")]],
      ["two moves to one place", () => [update("a.txt", "new.txt"), update("b.txt", "new.txt")]],
      ["a move to where another one goes away", () => [update("a.txt", "b.txt"), remove("b.txt")]],
      ["two that change places", () => [update("a.txt", "b.txt"), update("b.txt", "a.txt")]],
      ["one file by two names", () => [update("a.txt"), update("twin.txt")]],
      ["one new file, once through a link", () => [add("new.txt"), add("round/new.txt")]],
      ["a link that leads nowhere yet, and could lead to the other one", () => [add("new.txt"), add("nowhere")]],
      ["one new file, once through a folder that is not there", () => [add("new.txt"), add("gone/../new.txt")]],
    ])("that names one place twice gets no by itself: %s", (_, changes) => {
      expect(reaches(changes())).toBe(false);
    });

    // A Mac takes more for one name than capitals and small letters, and Windows fewer of these. A no too many loses nothing.
    test.each([
      ["in capitals and in small letters", () => [add("new.txt"), add("NEW.txt")]],
      ["as a move onto itself in capitals", () => [update("a.txt", "A.txt")]],
      ["with a long s", () => [update("a.txt", "\u017ftop"), add("stop")]],
      ["with a sharp s and with two", () => [add("stra\u00dfe"), add("strasse")]],
      ["with a sharp s in capitals", () => [add("stra\u1e9ee"), add("STRASSE")]],
      ["with a sigma for the end of a word", () => [add("\u03bf\u03c2"), add("\u03bf\u03c3")]],
      ["with letters that are written as one", () => [add("\ufb01x"), add("fix")]],
      ["with a sign that is a letter, too", () => [add("\u212a"), add("k")]],
      ["with an accent of its own", () => [add("\u00e9"), add("E\u0301")]],
      ["with two marks in another order", () => [add("\u1fb7"), add("\u1fbc\u0342")]],
      ["with two marks, as a move and a new file", () => [update("a.txt", "\u1fc7"), add("\u1fcc\u0342")]],
      ["with a letter that shows nothing, which older disks of the Mac leave out", () => [add("a\u200cb"), add("ab")]],
      ["with a ligature before a letter that shows nothing", () => [add("\ufb01\ufe0f"), add("fi\ufe0f")]],
      ["in a folder that is not there, either", () => [add("\u017fub2/x"), add("SUB2/x")]],
    ])("gets no where the system takes both for one name: %s", (_, changes) => {
      expect(reaches(changes())).toBe(process.platform !== "darwin" && process.platform !== "win32");
    });

    test("that names each place once goes to the person", () => {
      expect(reaches([update("a.txt"), update("b.txt", "sub/b.txt"), add("sub/a.txt"), add("new.txt"), remove("sub/gone.txt")])).toBe(true);
      expect(reaches([remove("nowhere")])).toBe(true);
    });
  });

  test("a yes is a yes once, and everything else is a no", async () => {
    const decide = async (answer: Message): Promise<unknown> => {
      gate.fromCodex({ id: 9, method: COMMAND, params: { threadId, itemId: "one" } });
      sent = [];
      await gate.fromAdapter({ id: 9, ...answer });
      // Said twice, it counts once.
      await gate.fromAdapter({ id: 9, result: { decision: "accept" } });
      expect(sent).toHaveLength(1);
      return sent[0]?.result.decision;
    };
    expect(await decide({ result: { decision: "accept" } })).toBe("accept");
    expect(await decide({ result: { decision: "cancel" } })).toBe("cancel");
    for (const answer of [
      { result: { decision: "decline" } },
      { result: { decision: "acceptForSession" } },
      { result: { decision: { acceptWithExecpolicyAmendment: { execpolicy_amendment: ["ls"] } } } },
      { result: { decision: { applyNetworkPolicyAmendment: {} } } },
      { result: null },
      { error: { code: 1, message: "gone" } },
    ]) {
      expect(await decide(answer)).toBe("decline");
    }
    sent = [];
    await gate.fromAdapter({ id: "never-asked", result: { decision: "accept" } });
    expect(sent).toEqual([]);
  });
});

describe("Codex may not go on", () => {
  let threadId: string;
  beforeEach(async () => {
    threadId = await start();
    answers = [];
  });
  const report = (method: string, more: Json) => gate.fromCodex({ method, params: { threadId, turnId: "t", ...more } });
  const UNASKED = "Codex did something without asking, so monad ended it.";

  test("when it did something that nobody said yes to", async () => {
    const did: Array<[string, Json]> = [
      ["item/completed", { item: { type: "commandExecution", id: "one", status: "completed", exitCode: 0 } }],
      ["item/completed", { item: { type: "commandExecution", id: "one", status: "failed", exitCode: 1 } }],
      ["item/commandExecution/outputDelta", { itemId: "one", delta: "x" }],
      ["item/completed", { item: { type: "fileChange", id: "one", status: "completed" } }],
    ];
    for (const [method, more] of did) {
      expect(await endedBy(() => report(method, more))).toBe(UNASKED);
    }
    // The adapter does not hear of it as of something that went well.
    expect(answers).toEqual([]);
  });

  test("when a no did not count, and not when a yes did", async () => {
    const done = { item: { type: "commandExecution", id: "one", status: "completed", exitCode: 0 } };
    const question = { id: 5, method: "item/commandExecution/requestApproval", params: { threadId, itemId: "one" } };
    gate.fromCodex(question);
    await gate.fromAdapter({ id: 5, result: { decision: "decline" } });
    report("item/completed", { item: { type: "commandExecution", id: "one", status: "declined", exitCode: null } });
    expect(await endedBy(() => report("item/completed", done))).toBe(UNASKED);
    gate.fromCodex(question);
    await gate.fromAdapter({ id: 5, result: { decision: "accept" } });
    report("item/completed", done);
    // Another one under the same name needs a yes of its own.
    report("item/started", { item: { type: "commandExecution", id: "one", status: "inProgress", exitCode: null } });
    expect(await endedBy(() => report("item/completed", done))).toBe(UNASKED);
  });

  test("when it used something that monad does not know", async () => {
    for (const type of ["mcpToolCall", "webSearch", "imageView", "dynamicToolCall", "collabAgentToolCall", "enteredReviewMode", "rocketLaunch"]) {
      expect(await endedBy(() => report("item/started", { item: { type, id: "one" } }))).toBe(
        `Codex used something that monad does not know (${type}), so monad ended it.`,
      );
    }
    expect(await endedBy(() => report("item/started", { item: { type: "mcpToolCall", id: "one", server: "mail", tool: "search" } }))).toContain("mcpToolCall");
    // This one asks for a list of nothing.
    report("item/started", { item: { type: "mcpToolCall", id: "one", server: "codex", tool: "list_mcp_resources" } });
  });

  test("when its settings became others", async () => {
    const threadSettings = { approvalPolicy: "untrusted", approvalsReviewer: "user", sandboxPolicy: SANDBOX, cwd: folder };
    report("thread/settings/updated", { threadSettings });
    for (const other of [{ approvalPolicy: "never" }, { approvalsReviewer: "auto_review" }, { sandboxPolicy: { type: "dangerFullAccess" } }, { cwd: root }]) {
      expect(await endedBy(() => report("thread/settings/updated", { threadSettings: { ...threadSettings, ...other } }))).toContain("does not say that it asks");
    }
  });

  test("when it says that it has no sandbox, but for the turn that the gate wrote so", async () => {
    const FREE = { approvalPolicy: "untrusted", approvalsReviewer: "user", sandboxPolicy: { type: "dangerFullAccess" }, cwd: folder };
    const says = (more: Json = {}) => endedBy(() => report("thread/settings/updated", { threadSettings: { ...FREE, ...more } })).catch(() => "goes on");
    const turn = (...said: boolean[]) => {
      words = said;
      return ask("turn/start", { threadId, input: [{ type: "text", text: "go" }] });
    };
    const ENDS = expect.stringContaining("does not say that it asks");
    expect(await says()).toEqual(ENDS);
    await turn(true);
    expect([await says(), await says({ sandboxPolicy: SANDBOX })]).toEqual(["goes on", "goes on"]);
    // It asks the person in the folder there too.
    for (const other of [{ approvalPolicy: "never" }, { approvalsReviewer: "auto_review" }, { cwd: root }]) {
      expect(await says(other)).toEqual(ENDS);
    }
    // Another conversation did not have that turn, and one that is opened never has it.
    const other = await start();
    expect(await endedBy(() => gate.fromCodex({ method: "thread/settings/updated", params: { threadId: other, threadSettings: FREE } }))).toEqual(ENDS);
    codex.said = { sandbox: { type: "dangerFullAccess" } };
    expect(await endedBy(() => ask("thread/resume", { threadId, cwd: folder }))).toEqual(ENDS);
    await turn(false);
    expect(await says()).toEqual(ENDS);
  });
});

describe("what a command printed that is in no piece of Codex's", () => {
  let threadId: string;
  beforeEach(async () => {
    threadId = await start();
    answers = [];
  });
  /** What the adapter gets of a command that got a yes: the pieces, and the end. */
  async function run(pieces: string[], aggregatedOutput: string | null, id = "one"): Promise<unknown[]> {
    const report = (method: string, more: Json) => gate.fromCodex({ method, params: { threadId, turnId: "t", ...more } });
    gate.fromCodex({ id: 5, method: "item/commandExecution/requestApproval", params: { threadId, itemId: id, command: id } });
    await gate.fromAdapter({ id: 5, result: { decision: "accept" } });
    answers = [];
    pieces.forEach((delta) => report("item/commandExecution/outputDelta", { itemId: id, delta }));
    report("item/completed", { item: { type: "commandExecution", id, status: "completed", exitCode: 0, aggregatedOutput } });
    return answers.map(({ method, params }) => (method === "item/completed" ? "end" : params));
  }
  const piece = (delta: string, itemId = "one") => ({ threadId, turnId: "t", itemId, delta });

  test("goes to the adapter with all the rest before the end, as one more piece that says what it is", async () => {
    expect(await run(["two\n", "three\n"], "one\ntwo\nthree\n")).toEqual([piece("two\n"), piece("three\n"), piece(`${PRINTED_ALL}one\ntwo\nthree\n`), "end"]);
    // Codex says no more than ten thousand pieces of one, and leaves the middle out of a long text.
    expect(await run(["b"], "ab\n... 7 bytes omitted ...\nz", "two")).toEqual([piece("b", "two"), piece(`${PRINTED_ALL}ab\n... 7 bytes omitted ...\nz`, "two"), "end"]);
  });

  test("is no piece where there is none, because the adapter takes it from the end then, and where the end has none", async () => {
    expect(await run([], "one\n")).toEqual(["end"]);
    expect(await run(["one\n"], null, "two")).toEqual([piece("one\n", "two"), "end"]);
    // Of the one before nothing is left.
    expect(await run([], "one\n", "two")).toEqual(["end"]);
  });
});

test("what a trial says does not reach the adapter", async () => {
  await start();
  expect(answers.map(({ id }) => id)).toEqual([count]);
  expect(reaches("turn/start")).toBe(true);
});
