import { join } from "node:path";
import { RequestError, type SessionNotification } from "@agentclientprotocol/sdk";
import { type BackendFactory, type BackendHooks, BackendSetupError, hasFileText, isPathInside, MONAD_HOME_ENV, replaceOwnFile, resolvePhysicalPath, type SessionBackend, worktreesRoot } from "@aaroncx/engine";
import type { SessionRecord } from "@aaroncx/protocol";
import {
  administratorsFiles,
  CLAUDE_HARNESS,
  type ClaudeBackendOptions,
  createClaudeBackend,
  ELSEWHERE,
  envFile,
  homeOf,
  inRule,
  MANAGED,
  namesAddress,
  ownEnv,
  policyProgram,
  quoted,
  type RefusingRules,
} from "./claude.ts";
import type { AcpHarness } from "./harness.ts";

/**
 * Claude Code on a model of the person's own computers (decision record 0025). It starts as it does with Claude, with the same
 * questions and the person's own settings, and gets a door of monadd's in the place of Anthropic's server. What is here keeps the
 * chat on the way to that door, whatever those settings say, and what is secret out of what the model can ask for. Each was measured
 * on 2.1.355 (test/claude-local.test.ts).
 */

/** Its row in the table of harnesses. The app knows Claude's by its id, and would show this one in its place. */
export const CLAUDE_LOCAL_HARNESS: AcpHarness = { ...CLAUDE_HARNESS, id: "claude-local", name: "Local model", decides: undefined, seesPictures: undefined };

/** Why nobody starts it on this kind of computer. None of it was measured on Windows. */
export const claudeLocalUnavailable = (platform: NodeJS.Platform = process.platform): string | undefined =>
  platform === "win32" ? "A local model in Claude Code is not available on Windows yet." : undefined;

/** Where a session's Claude Code finds its model, and what that takes. */
export interface LocalModel {
  /** Of the door, with the token that opens it for this session alone. */
  address: string;
  token: string;
  model: string;
  /** What the model holds, and its longest answer, in tokens (native/claude-size.ts). */
  size: number;
  answer: number;
}

/** What it can do. The others that a session with Claude has make a first request of 12,000 tokens out of one of 4,400. */
const TOOLS = ["Bash", "Read", "Edit", "Write", "Glob", "Grep"];

/**
 * Who answers it, for its process alone: what a session starts with stands in the arguments of a program for a moment, where every
 * account of the computer can read it. The first switch is made for programs that run Claude Code inside themselves, and takes every
 * server, key and proxy that the person's settings name out of its way. Without a token of its own it would send the person's sign-in
 * to that address.
 */
const forItsProcess = ({ address, token, model }: LocalModel): Record<string, string> => ({
  CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST: "1",
  ANTHROPIC_BASE_URL: address,
  ANTHROPIC_AUTH_TOKEN: token,
  ANTHROPIC_MODEL: model,
  ANTHROPIC_DEFAULT_OPUS_MODEL: model,
  ANTHROPIC_DEFAULT_SONNET_MODEL: model,
  ANTHROPIC_DEFAULT_HAIKU_MODEL: model,
  ANTHROPIC_DEFAULT_FABLE_MODEL: model,
  CLAUDE_CODE_SUBAGENT_MODEL: model,
});

/** What stands above the person's settings as well, which that switch leaves as they are. */
const overTheirSettings = ({ size, answer }: Pick<LocalModel, "size" | "answer">): Record<string, string> => ({
  NO_PROXY: "127.0.0.1",
  no_proxy: "127.0.0.1",
  // Either can send the messages to a server that collects such things.
  CLAUDE_CODE_ENABLE_TELEMETRY: "0",
  ENABLE_BETA_TRACING_DETAILED: "0",
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: "1",
  CLAUDE_CODE_DISABLE_1M_CONTEXT: "1",
  // The door has one model, and says of what will not go away that it will not. Both would only ask again.
  CLAUDE_CODE_NO_MODEL_FALLBACK: "1",
  CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK: "1",
  CLAUDE_STREAM_IDLE_TIMEOUT_MS: "1800000",
  CLAUDE_CODE_MAX_CONTEXT_TOKENS: String(size),
  CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(answer),
  CLAUDE_CODE_FILE_READ_MAX_OUTPUT_TOKENS: "8000",
  DISABLE_AUTO_COMPACT: "0",
  // None of its tools ends such a command, and what Claude Code says by itself as one ends is in no answer of the session.
  CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1",
});

/** Every name that such a start adds. */
const ADDED = [...Object.keys(forItsProcess({ address: "", token: "", model: "", size: 0, answer: 0 })), ...Object.keys(overTheirSettings({ size: 0, answer: 0 }))];

/**
 * What its shell runs before each command: none gets a name of the above. A `claude` that a command starts would have the address
 * without the token otherwise, and its sign-in would go there. Of the person's settings only where no proxy is used comes back.
 */
export function localCommandEnv(home: string, managed: string | undefined = MANAGED[process.platform]): string {
  const lines = ADDED.map((name) => {
    const own = /^no_proxy$/i.test(name) ? ownEnv(name, home, managed) : undefined;
    return own === undefined ? `unset ${name}` : `export ${name}=${quoted(own)}`;
  });
  return envFile("for a local model (decision record 0025)", lines, home, managed);
}

/**
 * The files that hold the sign-in and the account, with the copies that Claude Code makes of the latter, and the chats with Claude: no tool that
 * reads or searches gives them to the model, whatever the person allows. What somebody pasted into a chat is in a folder of its own, and by the names
 * in the program there is text of chats in three more, and in files behind whose name something is added. Then there are files that came with a chat
 * or were changed in one, its own notes for finding faults, and a key for each session that runs. To read anything else in its folder asks, such as a
 * long result, which Claude Code puts beside the chats. Only a rule of the first kind holds for a search that begins above that folder, so one can
 * show lines of the rest. Each holds by whatever name a call has for the file, also where the folder or the file is a link: a rule with a star in the
 * file's name does not do that, so the name alone is there as well.
 *
 * The last two are outside that folder: Claude Code keeps each picture of a message, and what runs in the background of a chat says, in the folder of
 * the system for such files, and lets every session of the same project read there without a question. They hold wherever that folder is.
 */
const SECRET_FILES: RefusingRules = {
  deny: [
    ...[".credentials.json", "backups/**", "projects/**/*.jsonl*", "history.jsonl", "history.jsonl*", "paste-cache/**", "jobs/**", "usage-data/**", "feedback/**", "uploads/**", "file-history/**", "debug/**", "sessions/**"].map((name) => `Read(~/.claude/${name})`),
    "Read(~/.claude.json)",
    "Read(~/.claude.json*)",
    ...["images", "tasks"].map((name) => `Read(//**/claude-${process.getuid?.()}/*/*/${name}/**)`),
  ],
  ask: ["Read(~/.claude/**)"],
};

/**
 * The same for monad's own folder, which has monadd's token, the keys of the phone's door, and what a phone sent to any chat: Claude Code asks about no
 * read below the session's folder, and that can be the home folder. A copy of the person's folder and the folder of a chat are in `worktrees` there. A
 * session in one gets all but `worktrees` closed, and Claude Code asks about the copies of others, as about every folder outside its own. Measured: a rule
 * of this kind knows no exception, and takes "[^w]" for a w, so the letters that a name may begin with are there. It has a star, so it needs the real path.
 */
function monadsFolder(stateDir: string, cwd: string): string {
  const isInWorktrees = isPathInside(worktreesRoot({ [MONAD_HOME_ENV]: stateDir }), cwd);
  return `Read(/${inRule(resolvePhysicalPath(stateDir) ?? stateDir)}/${isInWorktrees ? "[a-vx-z.]*" : "**"})`;
}

const LEADS_AWAY = /^(ANTHROPIC_(API_KEY|AUTH_TOKEN|BASE_URL)|(HTTPS?|ALL)_PROXY|CLAUDE_CODE_ENABLE_TELEMETRY|ENABLE_BETA_TRACING_DETAILED)$/i;

/**
 * What of an administrator's settings would take such a chat to another place than the door, or a key of theirs to it, as a sentence
 * for the person at the computer. They stand above all that monad can set. A program that says at each start what else is set counts too.
 */
export function administratorLeadsAway(home: string, managed: string | undefined = MANAGED[process.platform]): string | undefined {
  const find = (settings: Record<string, unknown>): string | undefined => {
    const names = Object.entries((settings.env ?? {}) as Record<string, unknown>).filter(([, value]) => !["", "0", "false"].includes(String(value ?? "")));
    return names.find(([name]) => LEADS_AWAY.test(name) || ELSEWHERE.test(name))?.[0] ?? (settings.apiKeyHelper ? "apiKeyHelper" : policyProgram(settings));
  };
  for (const file of administratorsFiles(home, managed)) {
    const found = namesAddress(file, find);
    if (found) {
      return found;
    }
  }
  return undefined;
}

/** What Claude Code says of an answer that failed, by its own words, in words that are true of a local model. */
const IN_OWN_WORDS: Array<[RegExp, string]> = [
  [/^Prompt is too long/i, "This chat is too long for the model, and Claude Code could not shorten it. Start a new chat, or ask for a smaller step."],
  [/^Autocompact is thrashing/i, "This chat was full again right after Claude Code had shortened it. Start a new chat, or ask for a smaller step."],
  [/output token maximum/i, "The model used up its longest answer several times and came to no end. Ask for a smaller step, or start a new chat with another model."],
];
/** In place of the first of these, for a message that has files: a new chat with the same ones would end in the same way. */
const TOO_LONG_WITH_FILES = "This message is too long for the model with its files. Send it again with a part of them, or start a new chat with another model.";
const wordsOf = (said: string, hasFiles: boolean): string => {
  const plain = said.replace(/^(Internal error: )?(API Error: )?(\d{3} )?/, "");
  const words = IN_OWN_WORDS.find(([sign]) => sign.test(plain));
  return hasFiles && words === IN_OWN_WORDS[0] ? TOO_LONG_WITH_FILES : (words?.[1] ?? plain);
};

/** Without what is only true of Claude: a price that it makes up, and other models and efforts to choose from. Undefined for what says nothing else. */
function forLocal(params: SessionNotification): SessionNotification | undefined {
  const { update } = params;
  switch (update.sessionUpdate) {
    case "config_option_update":
      return undefined;
    case "usage_update": {
      const { cost: _cost, ...rest } = update;
      return { ...params, update: rest };
    }
    case "agent_message_chunk": {
      // Its own line on an answer that failed, which the end of the answer says too. What the model says has an id of the door's.
      const text = update.content.type === "text" ? update.content.text : "";
      const isItsOwn = !update.messageId?.startsWith("msg_") && (text.startsWith("API Error: ") || IN_OWN_WORDS.some(([sign]) => sign.test(text)));
      return isItsOwn ? undefined : params;
    }
    default:
      return params;
  }
}

export interface ClaudeLocalOptions extends Omit<ClaudeBackendOptions, "checksMcp" | "change" | "commandEnvFile"> {
  /** Where the session's model is and what it takes now. Throws, in words for the person, where none can be had. */
  localModel: (session: SessionRecord, signal: AbortSignal) => Promise<LocalModel>;
  /** monad's own folder. */
  stateDir: string;
  /** The folder of an administrator's settings, for a test. */
  managed?: string;
}

/** The same as createClaudeBackend, for such a session. */
export function createClaudeLocalBackend({ localModel, stateDir, managed, ...options }: ClaudeLocalOptions): BackendFactory {
  const commandEnvFile = join(stateDir, "claude-local-command-env.sh");
  const start = createClaudeBackend({
    ...options,
    change: async (session, hooks, env, signal) => {
      const unavailable = claudeLocalUnavailable();
      if (unavailable !== undefined) {
        throw new BackendSetupError(unavailable, unavailable);
      }
      const home = homeOf(env);
      const away = administratorLeadsAway(home, managed);
      if (away !== undefined) {
        throw new BackendSetupError(
          `an administrator's settings of Claude Code would take this chat elsewhere than to the local model, so it does not start: ${away}`,
          "An administrator's settings of Claude Code on this computer would take this chat elsewhere, so it does not start.",
        );
      }
      const local = await localModel(session, signal);
      const over = overTheirSettings(local);
      replaceOwnFile(commandEnvFile, localCommandEnv(home, managed));
      return {
        harness: CLAUDE_LOCAL_HARNESS,
        // The others as well: it asks for some things before it has read its settings.
        env: { ...forItsProcess(local), ...over },
        options: ({ settings, ...rest }) => ({
          ...rest,
          tools: TOOLS,
          strictMcpConfig: true,
          settings: {
            ...settings,
            env: { ...settings.env, ...over, ANTHROPIC_MODEL: "", CLAUDE_ENV_FILE: commandEnvFile },
            permissions: { ask: [...(settings.permissions?.ask ?? []), ...SECRET_FILES.ask], deny: [...SECRET_FILES.deny, monadsFolder(stateDir, session.cwd)] },
            // The model of its process, which is not named here. The person's own would come before it, with a size of its own.
            model: "default",
            availableModels: [],
            agent: "",
            // A message with that word has it tell the model to use a tool that is not among the six.
            workflowKeywordTriggerEnabled: false,
            autoMemoryEnabled: false,
            autoCompactEnabled: true,
          },
        }),
        hooks: {
          ...hooks,
          noteOffer: undefined,
          onUpdate: (params) => {
            const update = forLocal(params);
            if (update) {
              hooks.onUpdate(update);
            }
          },
        } satisfies BackendHooks,
        wrap: asLocal,
      };
    },
  });
  // It has the one model of its process. Claude Code would look for its name among Claude's.
  return ({ model: _model, ...session }, hooks, signal) => start(session, hooks, signal);
}

/** The backend, which keeps its model and whose failures say what is so. */
function asLocal(backend: SessionBackend): SessionBackend {
  backend.useOptions = () => {};
  const prompt = backend.prompt.bind(backend);
  backend.prompt = (request, ...asked) =>
    prompt(request, ...asked).catch((error: unknown) => {
      throw error instanceof RequestError ? new Error(wordsOf(error.message, hasFileText(request.prompt))) : error;
    });
  return backend;
}
