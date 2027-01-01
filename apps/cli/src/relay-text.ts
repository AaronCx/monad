import { fileURLToPath } from "node:url";

/**
 * `monad relay` and all that it needs as one text that Bun alone can run, made from the same files as the command. Imported as a macro, so
 * it runs while monad is bundled or read, and what is left of it in the program is the text. Not minified: a person can read it before it
 * goes to a server.
 */
export function relayText(): string {
  const root = fileURLToPath(new URL("../../..", import.meta.url));
  // Not Bun.build, which cannot run in a macro (1.3.14).
  const { success, stdout, stderr } = Bun.spawnSync([process.execPath, "build", "apps/cli/src/relay-alone.ts", "--target=bun"], { cwd: root });
  if (!success) {
    throw new Error(`the relay could not be bundled: ${stderr}`);
  }
  return stdout.toString();
}
