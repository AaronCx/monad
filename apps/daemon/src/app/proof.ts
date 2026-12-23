import { randomBytes } from "node:crypto";
import { headerCount, singleHeader } from "@aaroncx/engine";
import {
  BODY_HEADER,
  DEVICE_HEADER,
  DOOR_HEADER,
  KEY_HEADER,
  NO_APPROVAL,
  NONCE_HEADER,
  NUMBER_HEADER,
  openBody,
  PROOF_HEADER,
  ProofSchema,
  proofFits,
  NEW_PAIRING_REQUEST,
  RequestNumbers,
  type RequestProofFields,
  RequestProofFieldsSchema,
  requestProofText,
  type SealExchange,
  SIGNATURE_HEADER,
  TIME_HEADER,
  toBase64Url,
} from "@aaroncx/protocol";

/**
 * What monadd reads and remembers of the proof that a request carries (decision record 0014, "Proof on both sides").
 * The bytes are those of packages/protocol/src/app-proof.ts; in which order all this is asked is up to the app listener.
 */

/** What a request says of itself, each value of its form, and the signature over it. Nothing of it is proven yet. */
export interface Claim {
  fields: RequestProofFields;
  proof: string;
}

/**
 * The claim of a request, from its line and its headers alone; undefined when one of them is missing, comes twice or is
 * not of its form. `target` is the one that arrived, not decoded: one that was rewritten on its way is refused and never
 * repaired.
 */
export function readClaim(
  { method, target, rawHeaders }: { method: string; target: string; rawHeaders: string[] },
  machine: { address: string; machineId: string },
): Claim | undefined {
  // The answer to a HEAD has no body, so nothing in it would say whose it is: under a pairing's id that is only the seal.
  if (method === "HEAD") {
    return undefined;
  }
  const header = (name: string) => singleHeader(rawHeaders, name);
  const signed = headerCount(rawHeaders, NONCE_HEADER) + headerCount(rawHeaders, SIGNATURE_HEADER) > 0;
  const fields = RequestProofFieldsSchema.safeParse({
    method,
    target,
    address: machine.address,
    machineId: machine.machineId,
    deviceId: header(DEVICE_HEADER),
    door: header(DOOR_HEADER),
    time: header(TIME_HEADER),
    number: header(NUMBER_HEADER),
    oneOffKey: header(KEY_HEADER),
    approvalNonce: signed ? header(NONCE_HEADER) : NO_APPROVAL,
    approvalSignature: signed ? header(SIGNATURE_HEADER) : NO_APPROVAL,
    bodySha256: header(BODY_HEADER),
  }).data;
  const proof = ProofSchema.safeParse(header(PROOF_HEADER)).data;
  // NO_APPROVAL stands for headers that are not there. Written into them it would leave the signed text as it was.
  if (!fields || !proof || signed === (fields.approvalNonce === NO_APPROVAL)) {
    return undefined;
  }
  return { fields, proof };
}

/** Whether the owner of `requestKey` made this request, all but the bytes of its body. */
export function claimFits({ fields, proof }: Claim, requestKey: string): boolean {
  return proofFits(requestKey, requestProofText(fields), proof);
}

/** The body as the phone wrote it, or undefined when it was not sealed for this request. None goes without a seal. */
export function openRequestBody(exchange: SealExchange, fields: RequestProofFields, sent: Uint8Array): Uint8Array | undefined {
  return sent.length === 0 ? sent : openBody(exchange, fields, sent);
}

/** 16 random bytes: a door's id, and the number of an answer. */
export function newNumber(): string {
  return toBase64Url(randomBytes(16));
}

/**
 * So many refusals of one device or pairing at a time wait for the end of their body (Reply.refuse). One more goes out at
 * once and its connection is cut, which loses the requests in line for that. URLSession opens 6 connections to a host. A
 * proxy in between can open more, but has nothing in line for them.
 */
export const DRAINS_PER_SENDER = 8;

/**
 * One opening of the app listener: its id, and what each device and each pairing did at it, by the id that its requests
 * name. The next opening is another one of these, and refuses what was made for this one. Nothing is forgotten before
 * that: there are only as many ids here as the person paired.
 */
export class OpenDoor {
  readonly id = newNumber();
  private readonly numbers = new Map<string, RequestNumbers>();
  private readonly drains = new Map<string, number>();

  constructor(private readonly now: () => number = Date.now) {}

  /**
   * Remembers a request whose proof fits, so that it runs once, or says why it does not run. Before their time two are
   * not remembered. A GET only reads, and a phone whose clock is wrong sends many. The first request of a pairing makes
   * no device, and comes with any keys: whoever saw the code could use up the numbers of the phone that pairs.
   */
  take({ method, target, deviceId, time, number }: RequestProofFields): ReturnType<RequestNumbers["take"]> {
    let numbers = this.numbers.get(deviceId);
    if (!numbers) {
      numbers = new RequestNumbers();
      this.numbers.set(deviceId, numbers);
    }
    const harmless = method === "GET" || `${method} ${target}` === NEW_PAIRING_REQUEST;
    return numbers.take(time, number, this.now(), harmless);
  }

  /** A place among the sender's connections that monadd reads on from: gives how to leave it, or undefined for no place. */
  startDrain(deviceId: string): (() => void) | undefined {
    const running = this.drains.get(deviceId) ?? 0;
    if (running >= DRAINS_PER_SENDER) {
      return undefined;
    }
    this.drains.set(deviceId, running + 1);
    return () => {
      this.drains.set(deviceId, (this.drains.get(deviceId) ?? 0) - 1);
    };
  }
}
