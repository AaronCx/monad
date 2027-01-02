import { closeSync, openSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { RelayAddressSchema } from "@aaroncx/protocol";
import { z } from "zod";
import { checkOwnFile, replaceOwnFile } from "./own-file.ts";
import { monadStateDir } from "./paths.ts";

/**
 * $MONAD_HOME/relay-here.json: what `monad relay install --here` noted of the relay that runs on this computer as a job of its own (decision
 * record 0023, "The Mac at home as the relay"). monadd reads it each time that it calls a relay, and knows then that the one at
 * `relay` is the one here, where without this file it can only guess. Nothing in it is a secret.
 */
export interface RelayHere {
  /** What monadd is told of it, and so the phones, "<host>:<port>". That is so only once the person has said that the port is open in his router. */
  relay?: string;
  /** What they are to be told then. The job runs already, and the next command goes on from here. */
  next?: string;
  /**
   * The address of a server at the same port, as far as monad knows one: the name of the home was led there, or is not led here yet, or it has one of its
   * own. monadd never takes the relay here for that one.
   */
  serverAt?: string;
  /** Where that was the address of the relay here before: since when it is the server's, as an ISO time. */
  serverSince?: string;
  /** When he said so of the port at `relay`, as an ISO time. What a phone did before then shows nothing of it. */
  openedAt?: string;
  /** A phone has come in by that port since, perhaps while the home had another address. */
  isTried?: true;
}

export function relayHerePath(env: Record<string, string | undefined> = process.env): string {
  return join(monadStateDir(env), "relay-here.json");
}

const addressIn = (word: unknown): string | undefined => RelayAddressSchema.safeParse(word).data;
const timeIn = (word: unknown): string | undefined => z.iso.datetime().safeParse(word).data;

/** Empty where none is installed, where nobody can make anything of the file, or where another user can have written it: it says where monadd calls. */
export function relayHereNote(path = relayHerePath()): RelayHere {
  try {
    const file = JSON.parse(readOwn(path));
    return {
      relay: addressIn(file?.relay),
      next: addressIn(file?.next),
      serverAt: addressIn(file?.serverAt),
      serverSince: timeIn(file?.serverSince),
      openedAt: timeIn(file?.openedAt),
      isTried: file?.isTried === true || undefined,
    };
  } catch {
    // Without it the relay is looked for as any other one, and the command that made it writes it anew.
    return {};
  }
}

function readOwn(path: string): string {
  const fd = openSync(path, "r");
  try {
    checkOwnFile(fd, path, "monadd");
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}

/** What phones are told of the relay on this computer. */
export const readRelayHere = (path = relayHerePath()): string | undefined => relayHereNote(path).relay;

/** Undefined where there is none any more. */
export function saveRelayHere(note: RelayHere | undefined, path = relayHerePath()): void {
  if (note === undefined) {
    rmSync(path, { force: true });
  } else {
    replaceOwnFile(path, `${JSON.stringify(note)}\n`);
  }
}
