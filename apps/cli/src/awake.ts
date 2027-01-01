import { readAwake, saveAwake } from "@aaroncx/engine";
import {
  AWAKE_LOW_PERCENT,
  AWAKE_PHONE_MINUTES,
  AWAKE_QUESTION_MINUTES,
  type AwakeNeed,
  type AwakeResponse,
  AwakeResponseSchema,
  type AwakeSetting,
  AwakeSettingSchema,
} from "@aaroncx/protocol";
import { call } from "./app-control.ts";
import { findRunningDaemon, pidAlive, readDaemonInfo } from "./daemon.ts";

/** `monad daemon awake`: whether monadd keeps this computer from falling asleep now, why, and when it does (decision record 0029). */

/** monadd answers at once, unless a program of the system hangs that it asks. Then it has given up by then. */
const REQUEST_TIMEOUT_MS = 40_000;

const RULES: Record<AwakeSetting, string> = {
  always: "always: monadd keeps this computer awake while it is plugged in. On battery it does so only while the computer is needed, as with turns.",
  turns: `turns: monadd keeps this computer awake while it is needed: while a session works or a review runs, for up to ${AWAKE_QUESTION_MINUTES} minutes while a question waits for an answer, and for ${AWAKE_PHONE_MINUTES} minutes after each request of a paired phone.`,
  never: "never: monadd does not keep this computer awake. It falls asleep as its own settings say, also while a session works, and then no phone reaches it.",
};
const STILL_SLEEPS = ["The screen may go dark all the same. Closing the lid of a laptop, your own Sleep and a low battery still send it to sleep."];
/** While it is held on Linux. systemd cannot tell who asks for sleep, a person or the desktop's own timer. */
const HELD_ON_LINUX = [
  "The screen may go dark all the same. Closing the lid of a laptop and a low battery still send it to sleep.",
  "On Linux your own Sleep can be refused while monadd keeps it awake. To end that, run: monad daemon awake never",
];
const CHANGE = "To change it: monad daemon awake always, turns or never.";

function inWords(need: AwakeNeed, now: number): string {
  const left = "until" in need ? Math.max(1, Math.ceil((Date.parse(need.until) - now) / 60_000)) : 0;
  const more = `(for ${left} more minute${left === 1 ? "" : "s"})`;
  switch (need.kind) {
    case "always":
      return "it is plugged in";
    case "turns":
      return need.count === 1 ? "a session works" : `${need.count} sessions work`;
    case "reviews":
      return need.count === 1 ? "a review checks its pull request" : `${need.count} reviews check their pull requests`;
    case "questions":
      return `${need.count === 1 ? "a session waits" : `${need.count} sessions wait`} for an answer ${more}`;
    case "phone":
      return `a paired phone asked for something ${more}`;
    case "moment":
      return `what needed it ended just now ${more}`;
  }
}

/** How it is now, and why. */
function standing({ setting, held, needs, power, error }: AwakeResponse, now: number): string {
  const why = needs.map((need) => inWords(need, now)).join(", and ");
  if (held) {
    return `It stays awake now: ${why}.`;
  }
  if (error !== undefined) {
    return `It can fall asleep now although ${why}: ${error}.`;
  }
  if (why !== "") {
    const has = power?.percent === undefined ? "and does not say how full that is" : `with ${power.percent} percent left`;
    return `It can fall asleep now although ${why}: it is on battery, ${has}. With less than ${AWAKE_LOW_PERCENT} percent monadd lets it sleep, before it runs empty.`;
  }
  const source = { plugged: "", battery: "it is on battery, and ", unknown: "this computer does not say whether it is plugged in, and " };
  return `It can fall asleep now: ${setting === "always" && power ? source[power.source] : ""}nothing needs it.`;
}

export function awakeLines(answer: AwakeResponse, now = Date.now(), platform: NodeJS.Platform = process.platform): string[] {
  if (answer.setting === "never") {
    return [RULES.never];
  }
  return [RULES[answer.setting], standing(answer, now), ...(platform === "linux" && answer.held ? HELD_ON_LINUX : STILL_SLEEPS)];
}

export async function cmdAwake(words: string[]): Promise<number> {
  const asked = words.length === 1 ? AwakeSettingSchema.safeParse(words[0]) : undefined;
  if (words.length > 1 || asked?.success === false) {
    console.error("monad: daemon awake takes one of: always, turns, never. Without one it says how it is now.");
    return 1;
  }
  const setting = asked?.data;
  const more = setting === undefined ? [CHANGE] : [];
  const handle = await findRunningDaemon();
  if (!handle) {
    if (setting !== undefined) {
      saveAwake(setting);
    }
    const info = readDaemonInfo();
    if (info && pidAlive(info.pid)) {
      // It reads the file as it starts and not again, so what it does now may be another thing than what was asked for.
      const unknown = setting === undefined ? "whether it keeps this computer awake now is not known" : "it may go on as before. The setting is written down for its next start";
      console.error(`monad: monadd does not answer (pid ${info.pid}), so ${unknown}. Try again, or run monad daemon stop, which ends monadd.`);
      return 1;
    }
    console.log([RULES[readAwake()], "monadd is not running, so nothing keeps this computer awake now.", ...more].join("\n"));
    return 0;
  }
  const { status, json } = await call(handle, setting === undefined ? "GET" : "PUT", "/v1/awake", setting && { setting }, REQUEST_TIMEOUT_MS);
  if (status === 404 || status === 405) {
    console.error("monad: the running monadd cannot keep this computer awake: it is older than this monad. Run monad daemon stop, then try again.");
    return 1;
  }
  const answer = AwakeResponseSchema.safeParse(json);
  if (!answer.success) {
    const { error } = (json ?? {}) as { error?: unknown };
    console.error(`monad: ${typeof error === "string" ? error : `/v1/awake answered HTTP ${status}`}`);
    return 1;
  }
  console.log([...awakeLines(answer.data), ...more].join("\n"));
  return 0;
}
