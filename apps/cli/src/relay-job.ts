import { fstatSync, ftruncateSync } from "node:fs";
import { cmdRelay } from "./relay.ts";
import { localTime } from "./render.ts";

/**
 * `monad relay job`, which nobody types: the relay as launchd starts it on a Mac (relay-mac.ts; decision record 0023, "The Mac at
 * home as the relay"). It is `monad relay` with a clock in what it says, because launchd puts that into a file without one.
 * Nobody else keeps that file small, so this does. It is all that the relay changes on the disk, and it opens nothing for it:
 * launchd handed the file over.
 */

/** A computer that comes and goes once an hour for a year. */
export const LOG_MOST = 1024 * 1024;
/** And so large it gets at most, whoever writes there: launchd sets that as the limit of the job. The relay itself never gets so far. */
export const LOG_LIMIT = 2 * LOG_MOST;

/** Empties the file that this program writes to once it is too large. Where that is no file there is nothing to do. */
function keepSmall(): void {
  try {
    const log = fstatSync(1);
    if (log.isFile() && log.size > LOG_MOST) {
      ftruncateSync(1, 0);
    }
  } catch {
    // Without a word about it the relay goes on: it is there for the phones and not for its log.
  }
}

export async function cmdRelayJob(argv: string[]): Promise<number> {
  const say = (line: string): void => {
    keepSmall();
    console.log(`${localTime(new Date().toISOString())}  ${line}`);
  };
  try {
    return await cmdRelay(argv, say);
  } catch (error) {
    say(`The relay cannot run: ${error instanceof Error ? error.message : String(error)}. launchd tries again every ten seconds.`);
    return 1;
  }
}
