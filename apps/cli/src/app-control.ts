import {
  AppControlErrorSchema,
  ConfirmPairingResponseSchema,
  type DeviceSummary,
  ListDevicesResponseSchema,
  type OpenPairingResponse,
  OpenPairingResponseSchema,
  type PairingStatus,
  PairingStatusSchema,
  RevokeDeviceResponseSchema,
  type WaysResponse,
  WaysResponseSchema,
} from "@aaroncx/protocol";
import { authHeaders, type DaemonHandle } from "./daemon.ts";

/**
 * The master listener's /v1/app routes, as `monad device` calls them with the daemon token (decision record
 * 0014). A refusal comes back as its code and monadd's sentence, so the command can say what went wrong in
 * words of its own where it knows the code.
 */

const REQUEST_TIMEOUT_MS = 10_000;

export interface Refusal {
  ok: false;
  status: number;
  code: string;
  error: string;
  /** The pairing the refusal is about, when monadd names one. */
  pairing?: PairingStatus;
}

export type Answer<T> = ({ ok: true } & T) | Refusal;

/** What becomes of the relays that monadd calls when it is told of another one, as the person read it before the yes. */
export interface Beside {
  /** The one that it calls beside it, and null none. Without a word about that it is the one that it called until now, while a phone is paired then. */
  before?: string | null;
  /** Those that it called then, the present one first. Where somebody changed that meanwhile, monadd does nothing and says so. */
  calls: string[];
}

/** What `monad device` needs of monadd; tests can stand in for it. */
export interface PairingControl {
  openPairing(): Promise<Answer<{ pairing: OpenPairingResponse }>>;
  pairing(id: string): Promise<Answer<{ status: PairingStatus }>>;
  /** `done` is the four digits for the phone. No other answer has them, so they cannot be read again. */
  confirm(id: string, digits: string): Promise<Answer<{ status: PairingStatus; done: string }>>;
  cancel(id: string): Promise<Answer<{ status: PairingStatus }>>;
  devices(): Promise<DeviceSummary[]>;
  revoke(id: string): Promise<Answer<{ device: DeviceSummary }>>;
  /** Whether the door for the home network may be open, which relay monadd calls, and how both stand (decision record 0023). */
  ways(): Promise<Answer<{ ways: WaysResponse }>>;
  setHome(home: boolean): Promise<Answer<{ ways: WaysResponse }>>;
  /** Which relay monadd calls, "<host>:<port>", or null for none. */
  setRelay(relay: string | null, beside?: Beside): Promise<Answer<{ ways: WaysResponse }>>;
}

/** One request to the control API: its status, and its answer when that is JSON. */
export async function call(
  handle: DaemonHandle,
  method: string,
  path: string,
  body?: unknown,
  timeoutMs = REQUEST_TIMEOUT_MS,
): Promise<{ status: number; json: unknown }> {
  const response = await fetch(`${handle.url}${path}`, {
    method,
    headers: { ...authHeaders(handle.token), ...(body === undefined ? {} : { "content-type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: "manual",
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await response.text();
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  return { status: response.status, json };
}

function refusal(status: number, json: unknown, path: string): Refusal {
  const parsed = AppControlErrorSchema.safeParse(json);
  if (parsed.success) {
    return { ok: false, status, ...parsed.data };
  }
  // A monadd from before the app door answers 404 without a code.
  return { ok: false, status, code: status === 404 ? "not_found" : "unexpected", error: `${path} answered HTTP ${status}` };
}

function parsed<T>(schema: { safeParse(value: unknown): { success: true; data: T } | { success: false } }, json: unknown, path: string): T {
  const result = schema.safeParse(json);
  if (!result.success) {
    throw new Error(`monadd answered ${path} with something this monad does not understand`);
  }
  return result.data;
}

/** In place of a monadd that does not start, for a command that has something to do without it too: it has `why` for every answer. */
export function noPairingControl(why: string): PairingControl {
  const no = async (): Promise<Refusal> => ({ ok: false, status: 0, code: "no_monadd", error: why });
  return { openPairing: no, pairing: no, confirm: no, cancel: no, revoke: no, ways: no, setHome: no, setRelay: no, devices: async () => [] };
}

export function daemonPairingControl(handle: DaemonHandle): PairingControl {
  const status = async (method: string, path: string): Promise<Answer<{ status: PairingStatus }>> => {
    const { status: code, json } = await call(handle, method, path);
    return code === 200 ? { ok: true, status: parsed(PairingStatusSchema, json, path) } : refusal(code, json, path);
  };
  const ways = async (method: string, body?: unknown): Promise<Answer<{ ways: WaysResponse }>> => {
    const path = "/v1/app/ways";
    const { status: code, json } = await call(handle, method, path, body);
    return code === 200 ? { ok: true, ways: parsed(WaysResponseSchema, json, path) } : refusal(code, json, path);
  };
  return {
    async openPairing() {
      const path = "/v1/app/pairing";
      const { status: code, json } = await call(handle, "POST", path);
      return code === 201 ? { ok: true, pairing: parsed(OpenPairingResponseSchema, json, path) } : refusal(code, json, path);
    },
    pairing: (id) => status("GET", `/v1/app/pairing/${encodeURIComponent(id)}`),
    async confirm(id, digits) {
      const path = `/v1/app/pairing/${encodeURIComponent(id)}/confirm`;
      const { status: code, json } = await call(handle, "POST", path, { digits });
      if (code !== 200) {
        return refusal(code, json, path);
      }
      const { done, ...confirmed } = parsed(ConfirmPairingResponseSchema, json, path);
      return { ok: true, status: confirmed, done };
    },
    cancel: (id) => status("DELETE", `/v1/app/pairing/${encodeURIComponent(id)}`),
    async devices() {
      const path = "/v1/app/devices";
      const { status: code, json } = await call(handle, "GET", path);
      if (code !== 200) {
        const refused = refusal(code, json, path);
        throw new Error(
          refused.code === "not_found"
            ? "the running monadd has no paired devices to list: it is older than this monad. Run monad daemon stop, then try again."
            : refused.error,
        );
      }
      return parsed(ListDevicesResponseSchema, json, path).devices;
    },
    async revoke(id) {
      const path = `/v1/app/devices/${encodeURIComponent(id)}`;
      const { status: code, json } = await call(handle, "DELETE", path);
      if (code !== 200) {
        return refusal(code, json, path);
      }
      return { ok: true, device: parsed(RevokeDeviceResponseSchema, json, path).device };
    },
    ways: () => ways("GET"),
    setHome: (home) => ways("PUT", { home }),
    setRelay: (relay, beside) => ways("PUT", { relay, ...beside }),
  };
}
