import { randomInt } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { decisionsFrom, keypressPrompts, parseArgs, setup, shownIn, toolCallsFrom, turnsFrom } from "./lib.ts";

/**
 * Milestone 1 live acceptance: run, attach, a second attached client,
 * restart, and the permission hold, with the compiled binaries against the
 * real vendor adapter, or with --backend against the model server a native
 * id names (the same steps, so a native session must pass them as a Claude
 * session does).
 *
 *   bun run build && MONAD_E2E=1 bun apps/cli/test/acceptance/m1.ts \
 *     [--work <dir>] [--tmux <name>] [--vendor-model <name>] \
 *     [--backend <id>] [--providers <providers.json>]
 *
 * Its prompts are short recall tasks. A wrong answer while monad did its
 * part is reported as a content failure, not as monad's. See lib.ts for what
 * it needs and what it leaves alone.
 */

const args = parseArgs(process.argv.slice(2), ["--work", "--tmux", "--vendor-model", "--backend", "--providers"]);
const h = await setup("m1", args);

/**
 * Three random letters. Answers are built from two of these so that the
 * expected text appears nowhere in the prompt or in the replayed history,
 * and a match can only be the agent's live answer.
 */
const part = (): string =>
  Array.from({ length: 3 }, () => String.fromCharCode(97 + randomInt(26))).join("");
const joinPrompt = (a: string, b: string): string =>
  `Join these two parts with nothing between them and reply with only the result: ${a} and ${b}`;
/** The turn a command just ran, if the log holds exactly one more than before it. */
const newTurn = (sessionId: string, before: number) => {
  const turns = turnsFrom(h.db, sessionId);
  return turns.length === before + 1 ? turns.at(-1) : undefined;
};
const said = (turn: ReturnType<typeof newTurn>): string =>
  turn === undefined
    ? "no new turn in the event log"
    : `the model said ${JSON.stringify(turn.text.trim().slice(0, 200))}, stop reason ${turn.stopReason ?? "none"}${
        h.native ? `, context used per request ${turn.used.join(", ") || "not reported"}` : ""
      }`;

try {
  // run
  const [a, b] = [part(), part()];
  const word = a + b;
  const run = await h.sh([h.monad, "run", ...h.runFlags, "-p", joinPrompt(a, b)]);
  const sessionId = /session: (\S+)/.exec(run.stdout)?.[1] ?? "";
  const first = sessionId === "" ? undefined : newTurn(sessionId, 0);
  h.judge(
    "run: session/new plus one prompt streams an answer",
    run.code === 0 && sessionId !== "" && first?.stopReason !== undefined && shownIn(run.stdout, first),
    first?.text.includes(word) === true,
    `session ${sessionId}; exit ${run.code}; expected ${word}; ${said(first)}`,
  );
  // What the next two steps ask for again. A model can get the joined word wrong, and then its own wrong word is
  // the right answer to "the word you answered": only the history can hold it.
  const own = /^[a-z]+$/i.exec(first?.text.trim() ?? "")?.[0].toLowerCase() ?? word;
  h.record(
    "ls: the session is listed idle after the turn",
    (await h.lsStatus(sessionId)) === "idle",
    await h.lsLine(sessionId),
  );

  // attach: replay, one divider, and a live turn that has the context
  const attach = await h.sh([
    h.monad,
    "attach",
    sessionId,
    "-p",
    "Reply with only the word you answered just now, in uppercase letters.",
  ]);
  const liveAt = attach.stdout.indexOf("--- live ---");
  const second = newTurn(sessionId, 1);
  h.judge(
    "attach: replays history, prints one live divider, continues with context",
    attach.code === 0 &&
      attach.stdout.slice(0, liveAt).includes("[replay]") &&
      liveAt !== -1 &&
      attach.stdout.indexOf("--- live ---", liveAt + 1) === -1 &&
      second?.stopReason !== undefined &&
      shownIn(attach.stdout.slice(liveAt), second),
    second?.text.includes(own.toUpperCase()) === true,
    `replay lines: ${attach.stdout.split("\n").filter((line) => line.includes("[replay]")).length}; expected ${own.toUpperCase()}; ${said(second)}`,
  );

  // restart: the daemon goes away and comes back, the vendor context survives
  const stop = await h.sh([h.monad, "daemon", "stop"]);
  const restart = await h.daemonStart();
  const after = await h.sh([
    h.monad,
    "attach",
    sessionId,
    "-p",
    "Reply with only the very first word you answered in this conversation, in lowercase, followed immediately by the digit 7.",
  ]);
  const liveAfter = after.stdout.indexOf("--- live ---");
  const notRestored = /NOT restored/i.test(after.stdout + after.stderr);
  const third = newTurn(sessionId, 2);
  h.judge(
    "restart: daemon stop and start, the session survives and vendor context is restored",
    stop.code === 0 &&
      restart.code === 0 &&
      after.code === 0 &&
      !notRestored &&
      liveAfter !== -1 &&
      third?.stopReason !== undefined &&
      shownIn(after.stdout.slice(liveAfter), third),
    third?.text.includes(`${own}7`) === true,
    `${stop.stdout.trim()}; ${restart.stdout.trim()}; "NOT restored" seen: ${notRestored}; expected ${own}7; ${said(third)}`,
  );

  // a second client, attached and idle, sees another client's turn live
  await h.tmuxOpen(h.repo);
  await h.tmuxSend(`'${h.monad}' attach ${sessionId}`);
  await h.waitPane((text) => text.includes("--- live ---"), "the watching client to attach");
  const [c, d] = [part(), part()];
  const other = await h.sh([h.monad, "attach", sessionId, "-p", joinPrompt(c, d)]);
  const fourth = newTurn(sessionId, 3);
  const watched = await h
    .waitPane(
      (text) => {
        const live = text.slice(text.lastIndexOf("--- live ---"));
        return live.includes("user: ") && shownIn(live, fourth);
      },
      "the watching client to show the other client's turn",
      60_000,
    )
    .catch(() => "");
  h.judge(
    "attach: a client that is already attached sees another client's prompt and its answer live",
    other.code === 0 && fourth?.stopReason !== undefined && shownIn(other.stdout, fourth) && watched !== "",
    fourth?.text.includes(c + d) === true,
    `${watched === "" ? "the watching pane never showed the other client's turn" : "user line and answer seen after the divider"}; expected ${c + d}; ${said(fourth)}`,
  );
  await h.tmuxSend("C-d", false);

  // permission hold: the client dies with a question open, the request is
  // held, and a later attach gets it again
  await h.tmuxOpen(h.repo);
  await h.tmuxSend([`'${h.monad}'`, "run", ...h.runFlags.map((flag) => `'${flag}'`)].join(" "));
  const started = await h.waitPane(
    (text) => /session: \S+/.test(text) && text.includes("type a prompt"),
    "the interactive run to start",
  );
  const holdId = /session: (\S+)/.exec(started)?.[1] ?? "";
  await h.tmuxSend(
    "Create a file named hold.txt in the current directory containing exactly the word held. Use your file writing tool right away and do not ask me anything.",
  );
  const asked = await h
    .waitPane((text) => keypressPrompts(text) > 0, "the permission question on the attached client")
    .catch((error: unknown) => error);
  // No permission request at all is the model's choice; a request that no client showed is monad's failure.
  if (asked instanceof Error && decisionsFrom(h.db, holdId).length > 0) {
    throw asked;
  }
  if (asked instanceof Error) {
    h.notRun(
      "permission hold: the client is killed with a question open and the request is held",
      "the model made no tool call that needs permission",
    );
    h.notRun(
      "permission hold: attach delivers the held request again and answering it lets the tool run",
      "nothing was held",
    );
  } else {
    await holdAndRedeliver(holdId);
  }
} catch (error) {
  h.record("driver", false, String(error instanceof Error ? error.stack : error));
}

process.exit(await h.finish());

async function holdAndRedeliver(holdId: string): Promise<void> {
  const heldFile = join(h.repo, "hold.txt");
  const existedBeforeAnswer = existsSync(heldFile);
  const clientPid = await h.paneClientPid();
  if (clientPid !== undefined) {
    process.kill(clientPid, "SIGKILL");
  }
  // The daemon only declares the client gone after its SSE grace period.
  let status = "";
  for (let i = 0; i < 30 && status !== "waiting_for_permission"; i += 1) {
    await Bun.sleep(1000);
    status = await h.lsStatus(holdId);
  }
  await Bun.sleep(3000);
  status = await h.lsStatus(holdId);
  h.record(
    "permission hold: the client is killed with a question open and the request is held",
    clientPid !== undefined &&
      status === "waiting_for_permission" &&
      !existedBeforeAnswer &&
      !existsSync(heldFile),
    clientPid === undefined
      ? "could not find exactly one monad client in the pane to kill"
      : `session ${holdId} is ${status}; hold.txt exists: ${existsSync(heldFile)}`,
  );

  // A fresh pane for the second client, so only its own question is on it.
  await h.tmuxOpen(h.repo);
  await h.tmuxSend(`'${h.monad}' attach ${holdId}`);
  await h.waitPane(
    (text) => text.includes("permission requested:") && text.includes("--- live ---"),
    "the held permission to be delivered again on attach",
  );
  // The question prints its options and its keypress hint in one go; give the screen a moment to settle.
  await Bun.sleep(1000);
  const redelivered = await h.pane();
  const hinted = keypressPrompts(redelivered) > 0;
  const questionFirst = redelivered.indexOf("permission requested:") < redelivered.indexOf("[replay]");
  console.log(`the held question printed ${questionFirst ? "before" : "after"} the replay`);
  console.log(`--- the pane from the held question on ---\n${redelivered.slice(redelivered.indexOf("permission requested:")).trimEnd()}\n---`);
  // The key to press comes from the stored request, not from text on screen.
  const held = decisionsFrom(h.db, holdId).find((decision) => decision.answer === "unresolved");
  const allowKey = (held?.options.findIndex((option) => option.kind === "allow_once") ?? -1) + 1;
  await h.pressKey(allowKey > 0 ? String(allowKey) : "q");
  for (let i = 0; i < 120 && !existsSync(heldFile); i += 1) {
    await Bun.sleep(1000);
  }
  // The attached client did not send the prompt, so it gets no turn-end line;
  // the daemon's own status says when the turn finished.
  // A model may want to check its work with another call. Each further question is answered no, so that nothing
  // it thinks of runs here, and the turn goes on.
  const refused: string[] = [];
  for (let i = 0; i < 180 && (await h.lsStatus(holdId)) !== "idle"; i += 1) {
    const next = decisionsFrom(h.db, holdId).find((decision) => decision.answer === "unresolved");
    const rejectKey = (next?.options.findIndex((option) => option.kind === "reject_once") ?? -1) + 1;
    if (next !== undefined && rejectKey > 0 && next.toolCallId !== held?.toolCallId) {
      await h.waitPane((text) => keypressPrompts(text) > refused.length + 1, "the next question on the attached client");
      refused.push(toolCallsFrom(h.db, holdId).find((entry) => entry.toolCallId === next.toolCallId)?.title ?? "?");
      await h.pressKey(String(rejectKey));
    }
    await Bun.sleep(1000);
  }
  const content = existsSync(heldFile) ? readFileSync(heldFile, "utf8").trim() : "";
  const finalStatus = await h.lsStatus(holdId);
  const answered = decisionsFrom(h.db, holdId).find((decision) => decision.toolCallId === held?.toolCallId);
  const call = toolCallsFrom(h.db, holdId).find((entry) => entry.toolCallId === held?.toolCallId);
  // A hold.txt other than "held" is the model's doing only if the call it asked about did run.
  h.judge(
    "permission hold: attach delivers the held request again and answering it lets the tool run",
    hinted &&
      allowKey > 0 &&
      finalStatus === "idle" &&
      answered?.optionKind === "allow_once" &&
      (content === "held" || call?.status === "completed"),
    content === "held",
    `${hinted ? "" : "the held question came back, but its keypress hint (press 1-N, or q to cancel) is not on screen; "}pressed ${allowKey > 0 ? allowKey : "q"} (allow_once); the call ${JSON.stringify(call?.title ?? "?")} ended ${call?.status ?? "?"}; hold.txt: ${JSON.stringify(content)}; ${refused.length > 0 ? `then refused ${refused.map((title) => JSON.stringify(title)).join(", ")}; ` : ""}status: ${finalStatus}`,
  );
  await h.tmuxSend("C-d", false);
}
