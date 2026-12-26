import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { RequestPermissionRequest } from "@agentclientprotocol/sdk";
import type { QuestionCard, SessionRecord } from "@aaroncx/protocol";
import { createOpencodeBackend, type OpencodeBackendOptions } from "../../src/index.ts";
import { noteSignIn } from "../../src/opencode/sign-in.ts";
import { prepareOpencodeStart } from "../../src/opencode/start.ts";
import { type Answer, THIS_KIND, within } from "./codex.ts";
import { type CodexMonad, monadWith } from "./codex-monad.ts";
import { type FakeChat, type NextAnswer, startFakeChat } from "./fake-chat.ts";
import { removeDir } from "./remove-dir.ts";

/**
 * The pinned opencode behind monad's gate, for tests: with a home folder of its own, one server on loopback in place of every
 * model, a made-up key, and a proxy that lets nothing out. Everything between a person's message and the disk is what a monadd
 * has. What the tests look at is the disk and the server, never what opencode says.
 */

/** opencode is not available on Windows by design (decision record 0021), so its tests do not run there. */
export const NOT_HERE = process.platform === "win32";

/** What a message led to. */
export interface OpencodeTurn {
  /** The cards of the questions that came, in their order. */
  asked: QuestionCard[];
  /** How the answer ended, or the sentence of its error. */
  ended: string;
  /** What monad told the person meanwhile. Where nothing failed it begins with `notice: `. */
  told: string[];
  /** What the last call of a tool gave the model back. */
  output: string;
  /** The requests to a model that it needed. */
  requests: FakeChat["requests"];
}

export interface OpencodeBench {
  /** Everything of this bench is below it. */
  root: string;
  /** monad's own folder, and the person's home. */
  state: string;
  user: string;
  repo: string;
  model: FakeChat;
  /** The end of each opencode that monad ended: done once none of its processes runs any more. */
  endings: Array<Promise<void>>;
  /** What opencode or a command wanted of any other computer. It got nothing. */
  outside: string[];
  env: Record<string, string | undefined>;
  /** The proxy that wrote that down. */
  proxy: string;
  /** Writes a file by its path below the bench. */
  put(path: string, text: string, mode?: number): string;
  /** The text of a file below the bench, or undefined. */
  read(path: string): string | undefined;
  /** A monad over this bench, whose person is the test. */
  monad(options?: OpencodeBackendOptions & { idleEndMs?: number; db?: string }): CodexMonad;
  close(): Promise<void>;
}

/** The names of the made-up models: opencode gives another set of tools to one of the name gpt. */
export const PLAIN = "fake/m1";
export const PATCHES = "fake/gpt-6";

const model = (name: string) => ({
  name,
  limit: { context: 200_000, output: 8_000 },
  capabilities: { tools: true, input: ["text", "image"], output: ["text"], reasoning: { supported: true, effort: ["low", "high"] } },
});

/** A provider whose server is the bench's, by the name of a real one or of none. */
export const providerAt = (url: string, models: string[] = ["m1", "gpt-6"]) => ({
  name: "Fake",
  package: "@opencode/ai/providers/openai-compatible",
  settings: { baseURL: url, apiKey: "made-up" },
  models: Object.fromEntries(models.map((name) => [name, model(name)])),
});

export function opencodeBench(): OpencodeBench {
  // Under its real name: what opencode makes of another name has its own tests.
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "monad-opencode-")));
  const [state, repo, user] = ["state", "work/repo", "user"].map((name) => join(root, name)) as [string, string, string];
  for (const folder of [state, repo, user]) {
    mkdirSync(folder, { recursive: true });
  }
  Bun.spawnSync(["git", "init", "-q", repo]);
  const fake = startFakeChat();
  const env = { ...process.env, HOME: user, ZDOTDIR: undefined, MONAD_HOME: state };
  const outside: string[] = [];
  // A proxy that lets nothing through: no program of a test reaches another computer.
  const proxy = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      data(socket, data) {
        outside.push(data.toString().split("\r\n")[0] ?? "");
        socket.end();
      },
    },
  });
  const monads: CodexMonad[] = [];
  const endings: Array<Promise<void>> = [];
  return {
    root,
    endings,
    state,
    user,
    repo,
    model: fake,
    outside,
    proxy: `http://127.0.0.1:${proxy.port}`,
    env,
    put(path, text, mode) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), text, { mode });
      return join(root, path);
    },
    read(path) {
      try {
        return readFileSync(join(root, path), "utf8");
      } catch {
        return undefined;
      }
    },
    monad({ idleEndMs, db = `monad-${monads.length}.db`, ...options } = {}) {
      const backend = createOpencodeBackend({
        env,
        passedOn: [THIS_KIND],
        machine: [join(root, "machine")],
        testProviders: { fake: providerAt(fake.url) },
        proxy: `http://127.0.0.1:${proxy.port}`,
        stderr: "ignore",
        ...options,
      });
      const noted: typeof backend = async (...given) => {
        const made = await backend(...given);
        const close = made.close.bind(made);
        made.close = () => {
          const ending = close();
          endings.push(ending.catch(() => {}));
          return ending;
        };
        return made;
      };
      const monad = monadWith({ root, repo }, noted, { idleEndMs, db });
      monads.push(monad);
      return monad;
    },
    async close() {
      await Promise.all(monads.map((monad) => monad.stop().catch(() => {})));
      fake.stop();
      proxy.stop(true);
      await removeDir(root);
    },
  };
}

const LATER = Date.now() + 300 * 24 * 60 * 60_000;
const token = `e30.${btoa(JSON.stringify({ chatgpt_account_id: "made-up" })).replaceAll("=", "")}.e30`;
const key = (integrationID: string) => ({ integrationID, value: { type: "key", key: `made-up-key-of-${integrationID}` } });
const link = (integrationID: string, methodID: string, more = {}) => ({ integrationID, value: { type: "oauth", methodID, refresh: "made-up", access: token, expires: LATER, ...more } });

/** What a person can sign in with, all of it made up. */
const SIGN_INS = {
  anthropic: key("anthropic"),
  openai: key("openai"),
  google: key("google"),
  xai: key("xai"),
  openrouter: key("openrouter"),
  chatgpt: link("openai", "chatgpt-headless", { metadata: { accountID: "made-up" } }),
  copilot: link("github-copilot", "device", { metadata: {} }),
};
export type MadeUpSignIn = keyof typeof SIGN_INS;

/** Has opencode take made-up sign-ins into its home, in the way of its own for that. None of them was ever anybody's. */
export async function signedIn(bench: Pick<OpencodeBench, "root" | "env" | "repo">, ...names: MadeUpSignIn[]): Promise<void> {
  if (names.length === 0) {
    return;
  }
  const list = names.map((name) => ({ id: `cred_${crypto.randomUUID().replaceAll("-", "")}`, label: "Made up", active: true, ...SIGN_INS[name] }));
  const connect = [...new Set(list.map(({ integrationID }) => integrationID))];
  const start = await prepareOpencodeStart({ cwd: bench.repo, env: bench.env, passedOn: [THIS_KIND], machine: [], connect, proxy: "http://127.0.0.1:9" });
  const file = join(bench.root, `sign-ins-${crypto.randomUUID()}.json`);
  writeFileSync(file, JSON.stringify(list), { mode: 0o600 });
  try {
    const [program = ""] = start.command;
    const run = Bun.spawn([program, "--standalone", "auth", "import", file], { cwd: start.startIn, env: start.env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const said = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text()]);
    if ((await run.exited) !== 0) {
      throw new Error(`the made-up sign-in did not come to opencode: ${said.join("")}`);
    }
    noteSignIn(bench.env);
  } finally {
    start.dispose();
  }
}

const CHOICE: Record<Answer, "allow_once" | "reject_once"> = { yes: "allow_once", no: "reject_once", always: "allow_once" };

/** One session of a bench's, and the person in front of it. */
export class OpencodeChat {
  private constructor(
    readonly bench: OpencodeBench,
    readonly monad: CodexMonad,
    readonly id: string,
  ) {}

  static async open(bench: OpencodeBench, record: Partial<SessionRecord> = {}, monad: CodexMonad = bench.monad()): Promise<OpencodeChat> {
    return new OpencodeChat(bench, monad, await monad.open({ backend: "opencode-acp", model: PLAIN, ...record }));
  }

  /** The same session in another monad, as after a restart. */
  over(monad: CodexMonad): OpencodeChat {
    return new OpencodeChat(this.bench, monad, this.id);
  }

  /**
   * One message of the person's, which the model answers with `answers`. Each question gets `answer`, or what a function makes of
   * it: that one can also change the disk while the question waits.
   */
  async turn(answers: NextAnswer[], answer: Answer | ((card: QuestionCard, params: RequestPermissionRequest) => Answer | Promise<Answer>) = "no", text = "go"): Promise<OpencodeTurn> {
    const { bench, monad, id } = this;
    // One that monad ended goes on for a moment, and can ask the model once more: it would get the first of these answers.
    await Promise.all(bench.endings);
    bench.model.next.splice(0, Number.POSITIVE_INFINITY, ...answers);
    const [requests, told] = [bench.model.requests.length, monad.told(id).length];
    const asked: QuestionCard[] = [];
    monad.send(id, text);
    const waiting = () => monad.manager.questions().find(({ sessionId }) => sessionId === id);
    await within("an answer", (async () => {
      while (monad.manager.inTurn(id) || (!monad.manager.queue(id).held && monad.manager.queue(id).prompts.length > 0)) {
        if (waiting() === undefined) {
          await Bun.sleep(3);
          continue;
        }
        const { card, params } = await monad.question(id);
        asked.push(card);
        const wanted = typeof answer === "function" ? await answer(card, params) : answer;
        await monad.answer(id, CHOICE[wanted]);
      }
    })());
    const said = monad.told(id).slice(told);
    const made = bench.model.requests.slice(requests);
    const output = made.at(-1)?.messages.findLast(({ role }) => role === "tool")?.content;
    return {
      asked,
      ended: (said.findLast((each) => each.startsWith("turn_ended: ")) ?? said.at(-1) ?? "").replace(/^\w+: /, ""),
      told: said.filter((each) => /^(error|notice): /.test(each)).map((each) => each.replace(/^error: /, "")),
      output: typeof output === "string" ? output : JSON.stringify(output ?? ""),
      requests: made,
    };
  }
}

/** Every file below a folder with its text, to see that nothing changed. */
export function everyFile(folder: string): Record<string, string> {
  const files = readdirSync(folder, { recursive: true, withFileTypes: true }).filter((each) => each.isFile());
  return Object.fromEntries(files.map((each) => [join(each.parentPath, each.name), readFileSync(join(each.parentPath, each.name), "latin1")]).toSorted());
}
