import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createClaudeBackend } from "../src/index.ts";
import { createNativeBackend } from "../src/native/index.ts";
import { describeBackendContract } from "./contract.ts";
import { BACKEND, call, finish, type Request, say, scriptedModel } from "./native/scripted.ts";

const FAKE_AGENT = fileURLToPath(new URL("./fixtures/fake-agent.ts", import.meta.url));
describeBackendContract(
  "the vendor's agent over ACP",
  () => createClaudeBackend({ command: [process.execPath, FAKE_AGENT] }),
  "claude-acp",
);

/** What the fake agent does: an echo, or for "perm" one call that needs an answer. */
const step = ({ prompt }: Request) => {
  const last = prompt.at(-1);
  const said = last?.role === "user" ? JSON.stringify(last.content) : "";
  return said.includes("perm")
    ? [...call("write_file", { path: "a.txt", content: "x" }), finish("tool-calls")]
    : [...say("echo: ", "hello"), finish()];
};
describeBackendContract(
  "monad's own loop",
  (dir) =>
    createNativeBackend({
      scratchRoot: join(dir, "scratch"),
      shellEnv: "minimal",
      backgroundOnClose: "kill",
      idBaseUrl: "loopback-or-configured",
      env: { PATH: process.env.PATH, MONAD_HOME: join(dir, "home") },
      model: scriptedModel(Array(4).fill(step)),
    }),
  BACKEND,
);
