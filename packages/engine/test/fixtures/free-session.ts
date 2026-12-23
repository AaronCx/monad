import { join } from "node:path";
import { SessionManager } from "../../src/session.ts";
import { SessionStore } from "../../src/store.ts";

/**
 * A monadd, as far as a session in which nothing asks needs one, for a test that kills it: `<state directory> <folder>`.
 * Prints the session's id once a phone chose that there, and stays until it is killed, or until the test that started it is gone.
 */
const [home = "", cwd = ""] = process.argv.slice(2);
const store = new SessionStore({ dbPath: join(home, "monad.db"), index: false });
const manager = new SessionManager({ store, env: { MONAD_HOME: home }, createBackend: () => ({ prompt: () => new Promise(() => {}), cancel: async () => {}, close: async () => {} }) });
manager.judgePermissions(() => ({ registered: true, allowed: true }));
const { id } = await manager.create({ cwd });
manager.setPermissions(id, "skip", { deviceId: "a phone", name: "Pocket" });
console.log(id);
await new Response(Bun.stdin.stream()).text();
process.exit();
