import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RequestPermissionRequest } from "@agentclientprotocol/sdk";
import { type BackendHooks, type DeviceRecord, DeviceStore, Projects, SessionManager, SessionStore } from "@aaroncx/engine";
import { type QuestionCard, sha256Hex } from "@aaroncx/protocol";
import { removeDir } from "../../../packages/backends/test/fixtures/remove-dir.ts";
import { NonceBook } from "../src/app/nonces.ts";
import { AppQuestions } from "../src/app/questions.ts";

/**
 * A session whose folder is one that a phone may write to, and that monad cannot place (decision record 0014). In life
 * that is a network share or WSL on Windows. Here it is a folder with a backslash in its name, which containment.ts
 * does not judge either; Bun's realpath does not find it, so the list of projects gets one that does.
 */
test.skipIf(process.platform === "win32")("a call in a session whose folder monad cannot place, commands included, can only be allowed at the computer", async () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "monad-app-unplaced-")));
  const [cwd, home] = [join(root, "back\\slash"), join(root, "home")];
  mkdirSync(join(cwd, ".git"), { recursive: true });
  mkdirSync(home);
  const env = { ...process.env, MONAD_HOME: home };
  const store = new SessionStore({ dbPath: ":memory:" });
  const devices = new DeviceStore({ dbPath: ":memory:" });
  let hooks!: BackendHooks;
  const manager = new SessionManager({
    store,
    env,
    idleEndMs: 0,
    createBackend: (_record, given) => {
      hooks = given;
      return { prompt: () => Promise.reject(new Error("no turns here")), cancel: async () => {}, close: async () => {} };
    },
  });
  try {
    const projects = new Projects(store, { env, realpath: (path) => (path === cwd ? cwd : realpathSync.native(path)) });
    const project = projects.add(cwd);
    const { id } = await manager.create({ cwd });
    const record = manager.get(id);
    expect(record && projects.writable(record)).toEqual({ writable: true, project });
    const questions = new AppQuestions({ manager, projects, devices, nonces: new NonceBook() });
    const phone = { id: "phone", name: "Pocket" } as DeviceRecord;
    const ask = (toolCall: Partial<RequestPermissionRequest["toolCall"]>) =>
      hooks.requestPermission({
        sessionId: "vendor",
        toolCall: { toolCallId: crypto.randomUUID(), ...toolCall },
        options: [
          { optionId: "yes", name: "Yes", kind: "allow_once" },
          { optionId: "no", name: "No", kind: "reject_once" },
        ],
      });
    const path = join(cwd, "a.txt");
    for (const call of [
      { name: "Bash", kind: "execute" as const, title: "ls", rawInput: { command: "ls" } },
      { name: "WebFetch", kind: "fetch" as const, title: "Fetch", rawInput: { url: "https://example.com" } },
      { name: "Read", kind: "read" as const, title: "Read a.txt", rawInput: { file_path: path }, locations: [{ path }] },
      { name: "Write", kind: "edit" as const, title: "Write a.txt", rawInput: { file_path: path, content: "b" }, locations: [{ path }] },
    ]) {
      const outcomes = [ask(call), ask(call)];
      const [one, two] = questions.open() as [string, string];
      const answer = (key: string, choiceId: string) => {
        const { card } = questions.forDevice(key, phone.id) ?? { card: "" };
        expect((JSON.parse(card) as QuestionCard).missing).toStartWith("where its folder is");
        return questions.answer(phone, id, key, { choiceId, cardSha256: sha256Hex(card) });
      };
      expect([call.name, answer(one, "yes")]).toMatchObject([call.name, { ok: false, code: "needs_computer" }]);
      expect(manager.answerQuestion(one, "yes", { kind: "computer" }).state).toBe("accepted");
      // A no needs nothing that the card lacks.
      expect(answer(two, "no")).toMatchObject({ ok: true, value: { accepted: true, by: "this" } });
      expect(await Promise.all(outcomes)).toEqual(["yes", "no"].map((optionId) => ({ outcome: { outcome: "selected", optionId } })));
    }
  } finally {
    await manager.shutdown();
    devices.close();
    store.close();
    await removeDir(root);
  }
});
