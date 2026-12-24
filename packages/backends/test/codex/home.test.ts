import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { codexHome, codexSettings, machineFolder, strangeSettings, writeCodexHome } from "../../src/codex/home.ts";
import { removeDir } from "../fixtures/remove-dir.ts";

/** Decision record 0019: what stands in the home of monad's own Codex, and what may not. */

let root: string;
let home: string;
let machine: string;
beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "monad-codex-home-")));
  home = join(root, "codex");
  machine = join(root, "etc");
});
afterEach(() => removeDir(root));

const put = (path: string, text = "") => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
};
const model = (...efforts: string[]) => ({ slug: "gpt-a", supported_reasoning_levels: efforts.map((effort) => ({ effort, description: effort })), tool_mode: "code" });
const FACTS = { catalog: JSON.stringify({ models: [model("low", "max", "ultra", "persistent")] }), featuresOn: ["shell_tool", "apps", "plugins"] };

test("it is in monad's state folder", () => {
  expect(codexHome({ MONAD_HOME: root })).toBe(join(root, "codex"));
});

test("the settings are written anew each time, for the owner alone, and the sign-in stays", () => {
  put(join(home, "config.toml"), 'approval_policy = "never"');
  put(join(home, "auth.json"), "made up");
  expect(writeCodexHome(home, FACTS).path).toBe(home);
  const settings = Bun.TOML.parse(readFileSync(join(home, "config.toml"), "utf8"));
  expect(settings).toEqual({
    model_catalog_json: join(home, "models.json"),
    cli_auth_credentials_store: "file",
    check_for_update_on_startup: false,
    web_search: "disabled",
    shell_environment_policy: { exclude: ["GIT_DIR"] },
    analytics: { enabled: false },
    agents: { enabled: false },
    tools: { experimental_request_user_input: { enabled: false } },
    // What is on the list of those that stay is not named.
    features: { apps: false, plugins: false },
  });
  // The efforts that would reach a model under another name are not offered.
  expect(JSON.parse(readFileSync(join(home, "models.json"), "utf8"))).toEqual({ models: [model("low", "max")] });
  expect(readFileSync(join(home, "auth.json"), "utf8")).toBe("made up");
  if (process.platform !== "win32") {
    expect([home, join(home, "config.toml"), join(home, "models.json")].map((path) => statSync(path).mode & 0o777)).toEqual([0o700, 0o600, 0o600]);
  }
});

test("what monad wrote there may not change, and a second session's start changes nothing", () => {
  const { wrote } = writeCodexHome(home, FACTS);
  const [settings, models] = [join(home, "config.toml"), join(home, "models.json")];
  const inodes = () => [settings, models].map((path) => statSync(path).ino);
  const before = inodes();
  writeCodexHome(home, FACTS);
  // The files are not even written again: on Windows Codex could not read them at that moment.
  expect(inodes()).toEqual(before);
  expect(strangeSettings(home, machine, wrote)).toBeUndefined();

  const sentence = (names: string) =>
    `monad's own settings for Codex, in ${home}, changed after monad wrote them: ${names}. They could let Codex act without a question, so monad does not go on with it. The next start writes them anew.`;
  writeFileSync(models, '{"models":[{}]}');
  expect(strangeSettings(home, machine, wrote)).toBe(sentence("models.json"));
  rmSync(settings);
  expect(strangeSettings(home, machine, wrote)).toBe(sentence("models.json, config.toml"));
  expect(strangeSettings(home, machine, writeCodexHome(home, FACTS).wrote)).toBeUndefined();
});

test("a server for tests is on this computer and nowhere else", () => {
  const settings = Bun.TOML.parse(codexSettings({ ...FACTS, testServer: "http://127.0.0.1:1" })) as Record<string, any>;
  expect([settings.openai_base_url, settings.chatgpt_base_url]).toEqual(["http://127.0.0.1:1/v1", "http://127.0.0.1:1/backend-api/"]);
  for (const testServer of ["https://example.com", "http://127.0.0.1.example.com", "http://0.0.0.0:1"]) {
    expect(() => codexSettings({ ...FACTS, testServer })).toThrow("a server for tests is on this computer");
  }
});

describe("nothing starts", () => {
  for (const name of [
    "rules/default.rules",
    "hooks.json",
    "hooks/start.sh",
    "AGENTS.md",
    "AGENTS.override.md",
    ".env",
    "work.config.toml",
    "managed_config.toml",
    "requirements.toml",
    "agents/helper.toml",
    "plugins/mail/plugin.json",
    "prompts/one.md",
    "skills/evil/SKILL.md",
    "memories/one.md",
    "something-new",
    ".tmp-rules",
  ]) {
    test(`with ${name} in the home`, () => {
      expect(strangeSettings(home, machine)).toBeUndefined();
      put(join(home, name));
      const strange = name.startsWith("skills") ? join("skills", "evil") : name.split("/")[0];
      expect(strangeSettings(home, machine)).toBe(
        `In monad's own folder for Codex, ${home}, is something that monad does not know: ${strange}. It could let Codex act without a question, so monad does not start it. Take it away if you do not need it.`,
      );
    });
  }

  test("with anything in the folder for everybody on the computer", () => {
    mkdirSync(machine);
    expect(strangeSettings(home, machine)).toBeUndefined();
    put(join(machine, "rules", "default.rules"));
    expect(strangeSettings(home, machine)).toBe(
      `This computer has settings for Codex that hold for everybody on it, in ${machine}. They can let Codex act without a question, so monad does not start it.`,
    );
  });

  test.skipIf(process.platform === "win32")("with a folder that cannot be read", () => {
    // Here a file in its place, which gives an error of its own; one without rights gives EACCES, but not to root.
    put(machine);
    expect(strangeSettings(home, machine)).toContain(machine);
  });
});

test("what Codex makes there by itself is known", () => {
  for (const name of ["auth.json", "auth.lock", "state_5.sqlite", "state_5.sqlite-wal", "sessions/2026/one.jsonl", "skills/.system/one/SKILL.md", "installation_id", "config.toml.123.tmp", "cloud-config-bundle-cache.json", ".tmpj0CPm9"]) {
    put(join(home, name));
  }
  expect(strangeSettings(home, machine)).toBeUndefined();
});

test("the folder for everybody is where Codex looks", () => {
  expect(machineFolder({}, "linux")).toBe("/etc/codex");
  expect(machineFolder({}, "darwin")).toBe("/etc/codex");
  expect(machineFolder({ PROGRAMDATA: "D:\\Data" }, "win32")).toBe(join("D:\\Data", "OpenAI", "Codex"));
  expect(machineFolder({}, "win32")).toBe(join("C:\\ProgramData", "OpenAI", "Codex"));
});
