import { rmSync } from "node:fs";
import { join } from "node:path";
import { RelayAddressSchema } from "@aaroncx/protocol";
import { z } from "zod";
import { readOwnFile, replaceOwnFile } from "./own-file.ts";
import { monadStateDir } from "./paths.ts";

/** A server whose relay has the same port as the one on this computer. */
export interface ServerBeside {
  /** "<host>:<port>", as monadd is told it. */
  address: string;
  /** Where that was the address of the relay here before: since when it is the server's, as an ISO time. */
  since?: string;
}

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
   * The servers at the same port, as far as monad knows them: the name of the home was led there, or is not led here yet, or they have addresses of their
   * own. monadd never takes the relay here for one of these. The last one that took the address of the relay here is before any other such.
   */
  servers?: ServerBeside[];
  /** When he said so of the port at `relay`, as an ISO time. What a phone did before then shows nothing of it. */
  openedAt?: string;
  /** A phone has come in by that port since, perhaps while the home had another address. */
  isTried?: true;
}

export function relayHerePath(env: Record<string, string | undefined> = process.env): string {
  return join(monadStateDir(env), "relay-here.json");
}

/**
 * What only this file says of itself. app.json has the address of a relay under `relay` too, and is the person's own: somebody who can write the folder
 * could put that in this place, by its name or by a link, and monadd would call this computer instead of the server there.
 */
const ITS = { file: "relay-here" } as const;

const addressIn = (word: unknown): string | undefined => RelayAddressSchema.safeParse(word).data;
const timeIn = (word: unknown): string | undefined => z.iso.datetime().safeParse(word).data;

function serversIn(list: unknown): ServerBeside[] | undefined {
  const servers = (Array.isArray(list) ? list : []).flatMap((each) => {
    const [address, since] = [addressIn(each?.address), timeIn(each?.since)];
    return address === undefined ? [] : [{ address, ...(since && { since }) }];
  });
  return servers.length === 0 ? undefined : servers;
}

/**
 * The note is empty where none is installed, where the file is no such one, or where another user can have written it: it says where monadd calls. Then
 * the relay is looked for as any other one, and the command that made it writes the file anew. `refused` is why a file that is there does not count.
 */
export function relayHereFile(path = relayHerePath()): { note: RelayHere; refused?: string } {
  let text: string;
  try {
    text = readOwnFile(path, "monadd");
  } catch (error) {
    return { note: {}, ...((error as NodeJS.ErrnoException).code === "ENOENT" ? {} : { refused: error instanceof Error ? error.message : String(error) }) };
  }
  let file: { [Field in keyof RelayHere | "file"]?: unknown } | null | undefined;
  try {
    file = JSON.parse(text);
  } catch {
    // Said below.
  }
  if (file?.file !== ITS.file) {
    return { note: {}, refused: `${path} is not what monad relay install --here wrote` };
  }
  return {
    note: {
      relay: addressIn(file.relay),
      next: addressIn(file.next),
      servers: serversIn(file.servers),
      openedAt: timeIn(file.openedAt),
      isTried: file.isTried === true || undefined,
    },
  };
}

export const relayHereNote = (path = relayHerePath()): RelayHere => relayHereFile(path).note;

/** What phones are told of the relay on this computer. */
export const readRelayHere = (path = relayHerePath()): string | undefined => relayHereNote(path).relay;

/** Undefined where there is none any more. */
export function saveRelayHere(note: RelayHere | undefined, path = relayHerePath()): void {
  if (note === undefined) {
    rmSync(path, { force: true });
  } else {
    replaceOwnFile(path, `${JSON.stringify({ ...ITS, ...note })}\n`);
  }
}
