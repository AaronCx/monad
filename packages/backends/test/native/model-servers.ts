import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { type FakeGguf, type FakeLmModel, startFakeLlama, startFakeLmStudio, startFakeVllm } from "../fixtures/fake-servers.ts";
import { cleanUpDaemons, session, updateOf } from "./scripted.ts";

/** Sessions on a fake LM Studio, llama.cpp or vLLM, for the tests of a turn there. */

const servers: { stop: () => unknown }[] = [];
/** For afterEach: the sessions end before the servers do. */
export async function cleanUpServers(): Promise<void> {
  await cleanUpDaemons();
  for (const server of servers.splice(0)) {
    server.stop();
  }
}
export function started<S extends { stop: () => unknown }>(server: S): S {
  servers.push(server);
  return server;
}
export const lmStudio = (models?: Record<string, FakeLmModel>, more: object = {}) => started(startFakeLmStudio({ ...(models && { models }), ...more }));
export const FILE = "/Users/somebody/models/Qwen3-0.6B-Q4_K_M.gguf";
export const llama = (models?: Record<string, FakeGguf>, router = false) => started(startFakeLlama({ ...(models && { models }), router }));
export const vllm = (options: Parameters<typeof startFakeVllm>[0] = {}) => started(startFakeVllm(options));

export const LM = "native:lm-studio/qwen3-0.6b";
export const LLAMA = "native:llama-cpp/Qwen3-0.6B-Q4_K_M.gguf";
export const VLLM = "native:vllm/ibm-granite/granite-4.0-350m";
const VARIABLES = { "lm-studio": "MONAD_LM_STUDIO_PORT", "llama-cpp": "MONAD_LLAMA_CPP_PORT", "llama-cpp-2": "MONAD_LLAMA_CPP_2_PORT", vllm: "MONAD_VLLM_PORT", ollama: "MONAD_OLLAMA_PORT" };
/** Nothing in the file, and the port of each that is there: every other one would be the one of whoever runs this. */
export const on = (backend: string, ports: Partial<Record<keyof typeof VARIABLES, string>>, setup: Parameters<typeof session>[1] = {}) =>
  session([], {
    backend,
    env: { MONAD_OLLAMA_PORT: "1", ...Object.fromEntries(Object.entries(ports).map(([name, port]) => [VARIABLES[name as keyof typeof VARIABLES], port])) },
    options: { model: undefined },
    ...setup,
  });
export type Run = Awaited<ReturnType<typeof on>>;
export const failed = async (turn: Promise<unknown>) => await turn.then(() => undefined, (error: Error) => error.message);
export const said = (run: Run) =>
  run.log().flatMap((event) => {
    const update = event.kind === "update" ? updateOf(event) : undefined;
    return update?.sessionUpdate === "agent_message_chunk" && update.content.type === "text" ? [update.content.text] : [];
  }).join("");
export async function until(is: () => boolean) {
  for (const start = Date.now(); !is(); await Bun.sleep(5)) {
    if (Date.now() - start > 20_000) {
      throw new Error("it did not come");
    }
  }
}
export const RESULT = "result: 1\t# hello";
export const readme = (run: Run, text = "# hello\nmore\n") => writeFileSync(join(run.cwd, "README.md"), text);
