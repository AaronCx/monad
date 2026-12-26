import { readdirSync } from "node:fs";
import { userInfo } from "node:os";
import { join, posix } from "node:path";
import { BackendSetupError, monadStateDir } from "@aaroncx/engine";

type Env = Record<string, string | undefined>;

/**
 * The home folder of monad's own opencode: its sign-in, its conversations and the search program that it unpacks, apart from
 * the opencode that the user has. monad never opens the sign-in.
 */
export function opencodeHome(env: Env = process.env): string {
  return join(monadStateDir(env), "opencode");
}

/** The tools that opencode's model gets, and no others. A model of OpenAI's gets `patch` in place of `write` and `edit`. */
export const OPENCODE_TOOLS: readonly string[] = ["shell", "write", "edit", "patch", "read", "glob", "grep"];

/**
 * Whose models monad lets opencode use, by opencode's names for them, and what people call them: a list of what may be, so that one that a later version
 * brings, or that a key in the environment turns on, is not among them. The free models of opencode's own service are not, and
 * neither are those on this computer, which monad's own loop has.
 */
export const PROVIDER_NAMES: Readonly<Record<string, string>> = {
  anthropic: "Anthropic",
  openai: "OpenAI",
  google: "Google",
  xai: "xAI",
  openrouter: "OpenRouter",
  "github-copilot": "GitHub Copilot",
};
export const OPENCODE_PROVIDERS: readonly string[] = Object.keys(PROVIDER_NAMES);

export const nameOf = (provider: string): string => PROVIDER_NAMES[provider] ?? provider;
export const signInAt = (provider: string): string => `opencode is not signed in with ${nameOf(provider)}. On the computer run: monad harness login opencode`;

/** The name of monad's own model server in opencode's settings, and its two models: opencode gives other tools to one of the name gpt. */
export const TRIAL_PROVIDER = "monad-trial";
export const TRIAL_MODELS: readonly string[] = ["trial", "gpt-6-trial"];

/**
 * Where opencode reads settings that hold for everybody on the computer or that an administrator has set. Nothing turns them
 * off, and their policies rank above monad's. Windows keeps some in the registry too, where monad does not look yet: opencode is
 * not available there.
 */
export function machinePlaces(platform: NodeJS.Platform = process.platform, user: string = userInfo().username): string[] {
  if (platform === "darwin") {
    const managed = "/Library/Managed Preferences";
    return ["/Library/Application Support/opencode", posix.join(managed, user, "ai.opencode.managed.plist"), posix.join(managed, "ai.opencode.managed.plist")];
  }
  return [platform === "win32" ? "C:\\ProgramData\\opencode" : "/etc/opencode"];
}

/** Whether there is a file, or anything in a folder. What cannot be looked at counts as something. */
function hasSomething(path: string): boolean {
  try {
    return readdirSync(path).length > 0;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ENOENT";
  }
}

/** A reason in a sentence for a person: whole for the one at the computer, and for a log that a phone reads without its place and its stop. */
export const reason = (before: string, place = "", after = ""): BackendSetupError =>
  new BackendSetupError(`${before}${place}${after}`, `${before}${after}`.replace(/\.$/, ""));

/** Why nothing may start with the settings of this computer, or undefined. */
export function machineSettings(places: string[] = machinePlaces()): BackendSetupError | undefined {
  const place = places.find(hasSomething);
  return place === undefined
    ? undefined
    : reason(
        "This computer has settings for opencode that hold for everybody on it",
        `, in ${place}`,
        ". They can let opencode act without a question, so monad does not start it.",
      );
}

/** A provider as opencode's settings name it. */
export interface ProviderSettings {
  settings: { baseURL: string; apiKey: string };
  [more: string]: unknown;
}

export interface SettingsOptions {
  /** The program that opencode starts in place of a shell (files.ts). */
  gate: string;
  /** Where monad's own model listens (trial.ts). */
  trialServer: string;
  /** The provider of the session's model, which is then the only one there. Without it all of monad's list are. */
  provider?: string;
  /** With whom somebody may sign in: for the command that does it, and for nothing else (sign-in.ts). */
  connect?: readonly string[];
  /** For tests: providers with their servers on this computer, under a name of theirs or of a real one. */
  testProviders?: Record<string, ProviderSettings>;
}

const MODEL = { limit: { context: 200_000, output: 8_000 }, capabilities: { tools: true, input: ["text"], output: ["text"] } };

/** The parts of opencode that are off: what acts by itself, what brings instructions or tools of a project, and every tool. */
const PARTS_OFF = [
  "goal",
  "plan",
  "command",
  "skill",
  "home-memory",
  "wellknown",
  "warming",
  "vcs.*",
  "provider.ollama",
  "provider.lmstudio",
  "provider.vllm",
  "tools",
  "tools.*",
  // Among them the one that repairs a call which the model wrote wrongly, after which a question shows other words than what
  // runs. Without it opencode tells the model what is wrong with its call.
  "tool.*",
];

/**
 * The parts that ask their provider for a list of its models as soon as somebody is signed in there, by the provider: in a session
 * with another one they are off, so that nobody but the one who gets the chat hears of it.
 */
const ASKS_FOR_MODELS: Record<string, string> = { openrouter: "provider.openrouter", "github-copilot": "provider.github.copilot" };

/** Whether what a session can run on is what this provider says as it starts, and not what opencode brings. */
export const asksForModels = (provider: string): boolean => Object.hasOwn(ASKS_FOR_MODELS, provider);

/** Of several policies for one thing the last one counts. */
const POLICIES = [
  // Each call needs a decision of its own: no rule, and no yes from before, settles it.
  ["experimental.tool.auto", "*", "deny"],
  ["experimental.tool.auto", "external_directory:*", "allow"],
  ["experimental.permission.save", "*", "deny"],
  ["mcp.use", "*", "deny"],
  ["plugin.use", "*", "deny"],
  ["skill.use", "*", "deny"],
  ["websearch.use", "*", "deny"],
  ["integration.connect", "*", "deny"],
  ["provider.use", "*", "deny"],
];

/**
 * opencode's settings, all of them, as one text that it gets in its environment: they rank above every file, and no file of a
 * project counts. `model` is monad's own, which answers nothing but its trial, so that no message ever goes to a model that
 * nobody chose. The title of a conversation would be such a message: opencode asks another, smaller model for it.
 */
export function opencodeSettings({ gate, trialServer, provider, connect = [], testProviders: all = {} }: SettingsOptions): string {
  const testProviders = Object.fromEntries(Object.entries(all).filter(([name]) => provider === undefined || name === provider));
  if (Object.values(testProviders).some(({ settings }) => new URL(settings.baseURL).hostname !== "127.0.0.1")) {
    throw new Error("a server for tests is on this computer");
  }
  const allowed = [...(provider === undefined ? OPENCODE_PROVIDERS : [provider]), TRIAL_PROVIDER, ...Object.keys(testProviders)];
  const others = provider === undefined ? [] : Object.entries(ASKS_FOR_MODELS).flatMap(([name, part]) => (name === provider ? [] : [part]));
  const text = JSON.stringify({
    update: "disable",
    share: "disabled",
    snapshots: false,
    automations: false,
    formatter: false,
    lsp: false,
    warming: false,
    // Otherwise it can send the whole conversation once more after an answer, to have a shorter one ready. Nobody would hear of that.
    compaction: { background: false },
    shell: gate,
    model: `${TRIAL_PROVIDER}/${TRIAL_MODELS[0]}`,
    agents: { title: { disabled: true } },
    plugins: [...[...PARTS_OFF, ...others].map((name) => `-opencode.${name}`), ...OPENCODE_TOOLS.map((name) => `opencode.tool.${name}`)],
    permissions: [
      ["*", "deny"],
      // A second question for what lies outside the folder. The first one has the place already.
      ["external_directory", "allow"],
      ...["shell", "edit", "read", "glob", "grep"].map((action) => [action, "ask"]),
    ].map(([action, effect]) => ({ action, resource: "*", effect })),
    policies: [
      ...POLICIES,
      ...allowed.map((name) => ["provider.use", name, "allow"]),
      ...connect.map((name) => ["integration.connect", name, "allow"]),
    ].map(([action, resource, effect]) => ({ action, resource, effect })),
    providers: {
      ...testProviders,
      [TRIAL_PROVIDER]: {
        name: "monad",
        package: "@opencode/ai/providers/openai-compatible",
        settings: { baseURL: trialServer, apiKey: "none" },
        models: Object.fromEntries(TRIAL_MODELS.map((name) => [name, { ...MODEL, name }])),
      },
    },
  });
  // It would put the variable or the file in the place of these words.
  if (/\{(env|file):/.test(text)) {
    throw new Error("monad's own folder has a name that opencode would read as something else, so monad does not start it.");
  }
  return text;
}
