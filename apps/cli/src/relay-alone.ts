import { cmdRelay } from "./relay.ts";

/** `monad relay` as a program of its own, which Bun alone runs: what `monad relay install` puts on a server (relay-text.ts makes one text of it). */
export * from "./relay.ts";

if (import.meta.main) {
  process.exit(
    await cmdRelay(process.argv.slice(2)).catch((error: Error) => {
      console.error(`monad relay: ${error.message}`);
      return 1;
    }),
  );
}
