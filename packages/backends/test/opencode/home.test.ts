import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { machinePlaces, machineSettings, OPENCODE_PROVIDERS, OPENCODE_TOOLS, opencodeHome, opencodeSettings } from "../../src/opencode/home.ts";

let root: string;
beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "monad-opencode-home-")));
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

const settings = (more: Partial<Parameters<typeof opencodeSettings>[0]> = {}) =>
  JSON.parse(opencodeSettings({ gate: "/gate/zsh", trialServer: "http://127.0.0.1:1/secret", ...more })) as Record<string, any>;

/** What a policy of opencode's says of a thing: the last one that fits counts. */
const effectOf = (action: string, resource: string, all = settings()): string =>
  (all.policies as Array<{ action: string; resource: string; effect: string }>).findLast(
    (each) => each.action === action && new RegExp(`^${each.resource.replaceAll("*", ".*")}$`).test(resource),
  )?.effect ?? "none";

test("opencode's home is in monad's own folder", () => {
  expect(opencodeHome({ MONAD_HOME: "/state" })).toBe(resolve("/state", "opencode"));
});

test("only the seven tools are on, and each of them asks", () => {
  const { plugins, permissions } = settings();
  expect(OPENCODE_TOOLS).toEqual(["shell", "write", "edit", "patch", "read", "glob", "grep"]);
  // Later entries count: all tools off, then these on.
  const last = plugins.lastIndexOf("-opencode.tool.*");
  expect(plugins.slice(last + 1)).toEqual(OPENCODE_TOOLS.map((name) => `opencode.tool.${name}`));
  expect(plugins.slice(0, last).every((name: string) => name.startsWith("-"))).toBe(true);
  const effects = Object.fromEntries((permissions as Array<{ action: string; effect: string }>).map(({ action, effect }) => [action, effect]));
  // A write and a patch ask as an edit. The question about a folder outside is the tool's own here.
  expect(effects).toEqual({ "*": "deny", external_directory: "allow", shell: "ask", edit: "ask", read: "ask", glob: "ask", grep: "ask" });
  expect(permissions[0].action).toBe("*");
});

test("the providers are a list of what may be, and nothing on the computer or for nothing is among them", () => {
  expect(OPENCODE_PROVIDERS).toEqual(["anthropic", "openai", "google", "xai", "openrouter", "github-copilot"]);
  for (const name of OPENCODE_PROVIDERS) {
    expect(effectOf("provider.use", name)).toBe("allow");
  }
  for (const name of ["ollama", "lmstudio", "vllm", "opencode", "claude-agent", "mistral", "one that comes later"]) {
    expect(effectOf("provider.use", name)).toBe("deny");
  }
  for (const action of ["mcp.use", "plugin.use", "skill.use", "websearch.use", "integration.connect", "experimental.permission.save"]) {
    expect(effectOf(action, "anything")).toBe("deny");
  }
  expect(effectOf("experimental.tool.auto", "shell:ls")).toBe("deny");
});

test("a session gets the provider of its model and no other, and what asks another one for its models is off", () => {
  const testProviders = Object.fromEntries(["anthropic", "openrouter"].map((name) => [name, { settings: { baseURL: "http://127.0.0.1:2", apiKey: "made-up" } }]));
  for (const provider of OPENCODE_PROVIDERS) {
    const own = settings({ provider, testProviders });
    expect(OPENCODE_PROVIDERS.filter((name) => effectOf("provider.use", name, own) === "allow")).toEqual([provider]);
    expect(effectOf("provider.use", "monad-trial", own)).toBe("allow");
    expect(Object.keys(own.providers)).toEqual([...(provider in testProviders ? [provider] : []), "monad-trial"]);
    const off = own.plugins.filter((name: string) => /openrouter|copilot/.test(name));
    const both = [["openrouter", "-opencode.provider.openrouter"], ["github-copilot", "-opencode.provider.github.copilot"]] as const;
    expect(off).toEqual(both.filter(([name]) => name !== provider).map(([, plugin]) => plugin));
  }
});

test("only the command for a sign-in lets opencode make one, with the one provider that somebody picked", () => {
  const own = settings({ connect: ["xai"] });
  expect(OPENCODE_PROVIDERS.filter((name) => effectOf("integration.connect", name, own) === "allow")).toEqual(["xai"]);
});

test("no message goes to a model for a title, and without a choice every message goes to monad's own", () => {
  const { agents, model, providers, shell } = settings();
  expect(agents).toEqual({ title: { disabled: true } });
  expect(shell).toBe("/gate/zsh");
  expect(Object.keys(providers)).toEqual([model.split("/")[0]]);
  expect(providers[model.split("/")[0]].settings.baseURL).toBe("http://127.0.0.1:1/secret");
});

test("opencode puts files and variables into its settings where they name some, so monad writes none that do", () => {
  for (const gate of ["/a{env:HOME}/zsh", "/a{file:/etc/passwd}/zsh"]) {
    expect(() => settings({ gate })).toThrow("monad's own folder has a name that opencode would read as something else, so monad does not start it.");
  }
});

test("a provider of a test's has its server on this computer", () => {
  const provider = (baseURL: string) => ({ openrouter: { settings: { baseURL, apiKey: "made-up" } } });
  const own = settings({ testProviders: provider("http://127.0.0.1:2/v1") });
  expect(own.providers.openrouter.settings.apiKey).toBe("made-up");
  expect(() => settings({ testProviders: provider("https://openrouter.ai/api/v1") })).toThrow("a server for tests is on this computer");
  // One with a name of its own is allowed for that test alone.
  expect(effectOf("provider.use", "fake", settings({ testProviders: { fake: provider("http://127.0.0.1:2").openrouter } }))).toBe("allow");
});

test("settings for everybody on the computer, or of an administrator, are seen wherever opencode looks for them", () => {
  expect(machinePlaces("darwin", "ada")).toEqual([
    "/Library/Application Support/opencode",
    "/Library/Managed Preferences/ada/ai.opencode.managed.plist",
    "/Library/Managed Preferences/ai.opencode.managed.plist",
  ]);
  expect(machinePlaces("linux", "ada")).toEqual(["/etc/opencode"]);
  const [folder, file] = [join(root, "folder"), join(root, "file.plist")];
  expect(machineSettings([folder, file])).toBeUndefined();
  mkdirSync(folder);
  expect(machineSettings([folder, file])).toBeUndefined();
  const sentence = (place: string) =>
    `This computer has settings for opencode that hold for everybody on it, in ${place}. They can let opencode act without a question, so monad does not start it.`;
  writeFileSync(file, "");
  expect(machineSettings([folder, file])?.message).toBe(sentence(file));
  writeFileSync(join(folder, "opencode.json"), "{}");
  expect(machineSettings([folder, file])?.message).toBe(sentence(folder));
  // A log that a phone reads has the sentence without the place, whatever its name looks like.
  const odd = join(root, "Ada, in ", "x. They, Inc");
  mkdirSync(odd, { recursive: true });
  writeFileSync(join(odd, "opencode.json"), "{}");
  const shown = "This computer has settings for opencode that hold for everybody on it. They can let opencode act without a question, so monad does not start it";
  expect([machineSettings([odd])?.message, machineSettings([odd])?.shown]).toEqual([sentence(odd), shown]);
});
