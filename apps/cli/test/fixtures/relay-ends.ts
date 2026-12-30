import { generateKeyPairSync, type KeyObject } from "node:crypto";
import { connect, type Socket } from "node:net";
import { publicKeyOf, relayName, relayProofText, signProof } from "@aaroncx/protocol";
import { waitFor } from "../../../daemon/test/helpers.ts";

/** Those who meet at a relay, as a test needs them: each says what the test wants, and nothing by itself. */

export interface Caller {
  socket: Socket;
  /** The end of what he heard. */
  text: string;
  /** How much he heard. */
  size: number;
  over: boolean;
}

export function caller(port: number, first?: string | Uint8Array, host = "127.0.0.1"): Caller {
  const socket = connect(port, host);
  const made: Caller = { socket, text: "", size: 0, over: false };
  socket.on("data", (bytes: Buffer) => {
    made.size += bytes.length;
    made.text = (made.text + bytes.toString("latin1")).slice(-4096);
  });
  socket.on("error", () => {});
  socket.once("close", () => {
    made.over = true;
  });
  if (first !== undefined) {
    socket.write(first);
  }
  return made;
}

export interface Key {
  privateKey: KeyObject;
  signKey: string;
  name: string;
}

export function newKey(): Key {
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const signKey = publicKeyOf(privateKey);
  return { privateKey, signKey, name: relayName(signKey) };
}

/** What a computer answers to a relay's number. */
export const proofLine = ({ privateKey, signKey }: Key, number: string): string => `${signKey} ${signProof(privateKey, relayProofText(number))}\n`;

export const connectLine = (name: string): string => `CONNECT ${name}:7333 HTTP/1.1\r\nHost: ${name}:7333\r\nProxy-Connection: keep-alive\r\n\r\n`;
export const JOINED = "HTTP/1.1 200 OK\r\n\r\n";

export interface FakeComputer extends Key {
  line: Caller;
  /** The numbers that came so far. */
  numbers(): string[];
}

/** A computer that asked for its line and got it. */
export async function computerAt(port: number, key = newKey(), host?: string): Promise<FakeComputer> {
  const line = caller(port, "LINE\n", host);
  await waitFor(() => line.text.endsWith("\n"), "the relay's number");
  const heard = line.text.length;
  line.socket.write(proofLine(key, line.text.trim()));
  await waitFor(() => line.text.length > heard, "the relay's answer");
  if (!line.text.slice(heard).startsWith("ok\n")) {
    throw new Error(`the relay said ${JSON.stringify(line.text.slice(heard))}`);
  }
  return { ...key, line, numbers: () => line.text.slice(heard + "ok\n".length).split("\n").filter(Boolean) };
}
