import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { defaultChildEnv } from "../claude.ts";
import { CODEX_HARNESS, OWN_SIGN_IN, signInEnv } from "./harness.ts";
import { codexHome } from "./home.ts";
import { nowhereElse } from "./start.ts";

type Env = Record<string, string | undefined>;

export interface CodexSignInOptions {
  env?: Env;
  /** For tests: who signs people in, on this computer, in place of OpenAI. */
  issuer?: string;
  /** Ends Codex, and with it what it does. */
  signal?: AbortSignal;
}

/**
 * Runs the pinned Codex for monad's own home, and gives its exit code and its words. It gets no key of monad's environment
 * (defaultChildEnv), and neither this nor anything else of monad's opens the file that it keeps its sign-in in.
 */
async function runCodex(words: string[], { env = process.env, issuer, signal }: CodexSignInOptions, hear: (text: string) => void = () => {}): Promise<{ code: number; said: string }> {
  const { argv: command } = await CODEX_HARNESS.command(env, signal);
  const home = codexHome(env);
  // Codex starts in no home that is not there.
  mkdirSync(home, { recursive: true, mode: 0o700 });
  chmodSync(home, 0o700);
  const child = Bun.spawn([...command, ...OWN_SIGN_IN, ...words], {
    cwd: home,
    env: { ...signInEnv(defaultChildEnv({}, process.platform, env), env), ...nowhereElse(issuer) },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    windowsHide: true,
    signal,
  });
  let said = "";
  const read = async (stream: ReadableStream<Uint8Array>) => {
    const decoder = new TextDecoder();
    for await (const chunk of stream) {
      const text = decoder.decode(chunk, { stream: true });
      said += text;
      hear(text);
    }
  };
  await Promise.all([read(child.stdout), read(child.stderr)]);
  return { code: await child.exited, said };
}

/** Whether Codex keeps a sign-in for monad, whatever it is worth: only that its file is there, which nothing of monad's opens. */
export const hasCodexSignIn = (env: Env = process.env): boolean => existsSync(join(codexHome(env), "auth.json"));

/** Throws, and says how to set it up, where the pinned Codex is not there. With `signal` it ends, and throws too. */
export async function requireCodex(env: Env = process.env, signal?: AbortSignal): Promise<void> {
  await CODEX_HARNESS.command(env, signal);
}

/**
 * Codex's own sign-in with a link and a code, which a person can finish on any device. `hear` gets its words as they come, for
 * the person. Gives whether they are signed in: Codex takes a sign-in from before away first. Throws, and says how to set it
 * up, where the pinned Codex is not there.
 */
export async function signInCodex(hear: (text: string) => void, options: CodexSignInOptions = {}): Promise<boolean> {
  const issuer = options.issuer === undefined ? [] : ["--experimental_issuer", options.issuer];
  return (await runCodex(["login", "--device-auth", ...issuer], options, hear)).code === 0;
}

/** Codex's own sign-out: "was_out" where nobody was signed in. Throws where Codex did not do it. */
export async function signOutCodex(options: CodexSignInOptions = {}): Promise<"out" | "was_out"> {
  if (!existsSync(codexHome(options.env ?? process.env))) {
    return "was_out";
  }
  const { code, said } = await runCodex(["logout"], options);
  if (code !== 0) {
    throw new Error(`Codex did not sign out: ${said.trim() || `it ended with ${code}`}`);
  }
  return /^not logged in\s*$/im.test(said) ? "was_out" : "out";
}
