import { randomInt } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { decisionsFrom, keypressPrompts, parseArgs, setup } from "./lib.ts";

/**
 * Milestone 1 live acceptance: run, attach, a second attached client,
 * restart, and the permission hold, with the compiled binaries against the
 * real vendor adapter.
 *
 *   bun run build && MONAD_E2E=1 bun apps/cli/test/acceptance/m1.ts \
 *     [--work <dir>] [--tmux <name>] [--vendor-model <name>]
 *
 * See lib.ts for what it needs and what it leaves alone.
 */

const args = parseArgs(process.argv.slice(2), ["--work", "--tmux", "--vendor-model"]);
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

try {
  // run
  const [a, b] = [part(), part()];
  const word = a + b;
  const run = await h.sh([h.monad, "run", "-p", joinPrompt(a, b)]);
  const sessionId = /session: (\S+)/.exec(run.stdout)?.[1] ?? "";
  h.record(
    "run: session/new plus one prompt streams an answer",
    run.code === 0 && sessionId !== "" && run.stdout.includes(word),
    `session ${sessionId}; exit ${run.code}`,
  );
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
  h.record(
    "attach: replays history, prints one live divider, continues with context",
    attach.code === 0 &&
      attach.stdout.slice(0, liveAt).includes("[replay]") &&
      liveAt !== -1 &&
      attach.stdout.indexOf("--- live ---", liveAt + 1) === -1 &&
      attach.stdout.slice(liveAt).includes(word.toUpperCase()),
    `replay lines: ${attach.stdout.split("\n").filter((line) => line.includes("[replay]")).length}`,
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
  h.record(
    "restart: daemon stop and start, the session survives and vendor context is restored",
    stop.code === 0 &&
      restart.code === 0 &&
      after.code === 0 &&
      !notRestored &&
      liveAfter !== -1 &&
      after.stdout.slice(liveAfter).includes(`${word}7`),
    `${stop.stdout.trim()}; ${restart.stdout.trim()}; "NOT restored" seen: ${notRestored}`,
  );

  // a second client, attached and idle, sees another client's turn live
  await h.tmuxOpen(h.repo);
  await h.tmuxSend(`'${h.monad}' attach ${sessionId}`);
  await h.waitPane((text) => text.includes("--- live ---"), "the watching client to attach");
  const [c, d] = [part(), part()];
  const other = await h.sh([h.monad, "attach", sessionId, "-p", joinPrompt(c, d)]);
  const watched = await h
    .waitPane(
      (text) => {
        const live = text.slice(text.lastIndexOf("--- live ---"));
        return live.includes("user: ") && live.includes(c + d);
      },
      "the watching client to show the other client's turn",
      60_000,
    )
    .catch(() => "");
  h.record(
    "attach: a client that is already attached sees another client's prompt and its answer live",
    other.code === 0 && other.stdout.includes(c + d) && watched !== "",
    watched === "" ? "the watching pane never showed the other client's turn" : "user line and answer seen after the divider",
  );
  await h.tmuxSend("C-d", false);

  // permission hold: the client dies with a question open, the request is
  // held, and a later attach gets it again
  await h.tmuxOpen(h.repo);
  await h.tmuxSend(`'${h.monad}' run`);
  const started = await h.waitPane(
    (text) => /session: \S+/.test(text) && text.includes("type a prompt"),
    "the interactive run to start",
  );
  const holdId = /session: (\S+)/.exec(started)?.[1] ?? "";
  await h.tmuxSend(
    "Create a file named hold.txt in the current directory containing exactly the word held. Use your file writing tool right away and do not ask me anything.",
  );
  await h.waitPane((text) => keypressPrompts(text) > 0, "the permission question on the attached client");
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
  const redelivered = await h.waitPane(
    (text) => text.includes("permission requested:") && text.includes("--- live ---") && keypressPrompts(text) > 0,
    "the held permission to be delivered again on attach",
  );
  const questionFirst = redelivered.indexOf("permission requested:") < redelivered.indexOf("[replay]");
  console.log(`the held question printed ${questionFirst ? "before" : "after"} the replay`);
  // The key to press comes from the stored request, not from text on screen.
  const held = decisionsFrom(h.db, holdId).find((decision) => decision.answer === "unresolved");
  const allowKey = (held?.options.findIndex((option) => option.kind === "allow_once") ?? -1) + 1;
  await h.pressKey(allowKey > 0 ? String(allowKey) : "q");
  for (let i = 0; i < 120 && !existsSync(heldFile); i += 1) {
    await Bun.sleep(1000);
  }
  // The attached client did not send the prompt, so it gets no turn-end line;
  // the daemon's own status says when the turn finished.
  for (let i = 0; i < 60 && (await h.lsStatus(holdId)) !== "idle"; i += 1) {
    await Bun.sleep(1000);
  }
  const content = existsSync(heldFile) ? readFileSync(heldFile, "utf8").trim() : "";
  const finalStatus = await h.lsStatus(holdId);
  h.record(
    "permission hold: attach delivers the held request again and answering it lets the tool run",
    allowKey > 0 && content === "held" && finalStatus === "idle",
    `pressed ${allowKey > 0 ? allowKey : "q"} (allow_once); hold.txt: ${JSON.stringify(content)}; status: ${finalStatus}`,
  );
  await h.tmuxSend("C-d", false);
} catch (error) {
  h.record("driver", false, String(error instanceof Error ? error.stack : error));
}

process.exit(await h.finish());
