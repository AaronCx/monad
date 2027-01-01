import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { CODEX_ACP_VERSION, CODEX_PASSED_ON, CODEX_VERSION, codexUnavailable, resolveCodexPair, setUpCommand } from "../../src/index.ts";

let root: string;
beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "monad-codex-pair-")));
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** A folder with the packages as npm puts them there. */
function packages(name: string, versions: { adapter?: string; codex?: string; program?: string }): string {
  const at = join(root, name);
  const put = (path: string, manifest: object, file: string) => {
    mkdirSync(dirname(join(at, "node_modules", path, file)), { recursive: true });
    writeFileSync(join(at, "node_modules", path, "package.json"), JSON.stringify(manifest));
    writeFileSync(join(at, "node_modules", path, file), "");
  };
  const { adapter = CODEX_ACP_VERSION, codex = CODEX_VERSION, program = `${CODEX_VERSION}-linux-x64` } = versions;
  put("@agentclientprotocol/codex-acp", { version: adapter, bin: { "codex-acp": "dist/index.js" } }, "dist/index.js");
  put("@openai/codex", { version: codex, bin: { codex: "bin/codex.js" } }, "bin/codex.js");
  put("@openai/codex-linux-x64", { version: program }, "vendor/x86_64-unknown-linux-musl/bin/codex");
  return at;
}

const find = (roots: string[], platform = "linux", arch = "x64") => resolveCodexPair({ MONAD_HOME: join(root, "state") }, roots, platform, arch);

test("the pinned pair is found, Codex as its own program and not as the starter beside it", () => {
  const at = packages("right", {});
  expect(find([join(root, "nothing"), at])).toEqual({
    adapter: join(at, "node_modules/@agentclientprotocol/codex-acp/dist/index.js"),
    codex: join(at, "node_modules/@openai/codex-linux-x64/vendor/x86_64-unknown-linux-musl/bin/codex"),
  });
});

test("no other version of either is started, and the sentence says how to set up the right one", () => {
  const pair = [`@agentclientprotocol/codex-acp@${CODEX_ACP_VERSION}`, `@openai/codex@${CODEX_VERSION}`];
  const setUp = (platform = "linux") => `Set them up once with: ${setUpCommand(pair, { MONAD_HOME: join(root, "state") }, platform)}`;
  const start = `monad starts only Codex ${CODEX_VERSION} with codex-acp ${CODEX_ACP_VERSION}`;
  for (const [name, versions] of [
    ["adapter", { adapter: "2.16.1" }],
    ["codex", { codex: "0.178.0" }],
    ["program", { program: "0.178.0-linux-x64" }],
  ] as const) {
    const at = packages(name, versions);
    expect(() => find([at])).toThrow(new RegExp(`^${start}, and found only ${Object.values(versions)[0]} at `));
    expect(() => find([at])).toThrow(setUp());
  }
  expect(() => find([join(root, "nothing")])).toThrow(`${start}. ${setUp()}`);
  // The right packages, for another kind of computer.
  expect(() => find([packages("other", {})], "win32")).toThrow(`${start}. ${setUp("win32")}`);
});

test("the versions of the code are those that are installed for the tests, here and in CI", () => {
  const { dependencies, devDependencies } = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
  const all = { ...dependencies, ...devDependencies };
  expect([all["@agentclientprotocol/codex-acp"], all["@openai/codex"]]).toEqual([CODEX_ACP_VERSION, CODEX_VERSION]);
  expect(resolveCodexPair().codex).toContain(process.platform === "win32" ? "codex.exe" : "codex");
});

test("Codex is available only where the tests of this folder have passed", () => {
  const sentence = "Codex is not available here: on this kind of computer, monad's tests have not shown yet that Codex asks before everything it does.";
  expect(codexUnavailable("linux", "x64", ["linux-x64"])).toBeUndefined();
  expect(codexUnavailable("win32", "x64", ["linux-x64"])).toBe(sentence);
  expect(codexUnavailable("linux", "arm64", ["linux-x64"])).toBe(sentence);
  expect(codexUnavailable("freebsd", "x64")).toBe(sentence);
  // By the list as it is: Windows has no sandbox of Codex's, and a crash there is untried (decision record 0020).
  expect([codexUnavailable("linux", "x64"), codexUnavailable("win32", "x64")]).toEqual([undefined, sentence]);
  expect(codexUnavailable()).toBe(CODEX_PASSED_ON.includes(`${process.platform}-${process.arch}`) ? undefined : sentence);
});
