/**
 * The fake ACP agent (fake-agent.ts), which first runs git the way the vendor
 * does without asking anybody: `git status`, as a child of this process with
 * this process's environment, in the session directory and in its `planted`
 * directory (hostile-repo.ts in packages/engine/test/fixtures). What each run
 * answered goes to fake-agent-git.json in the session directory.
 */
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

const root = process.cwd();
const status = (cwd: string) => {
  const { status: code, stderr } = spawnSync("git", ["status"], { cwd, encoding: "utf8" });
  return { code, stderr };
};
const answers = { root: status(root), planted: status(join(root, "planted")) };
writeFileSync(join(root, "fake-agent-git.json"), JSON.stringify(answers));

await import("./fake-agent.ts");
