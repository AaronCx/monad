import type { Socket } from "node:net";
import { LAST_READ_MS } from "./http.ts";

/** Why a connection ends: its device was revoked, the door closes for everybody, or a newer one of its device has its place. */
export type EndReason = "revoked" | "closed" | "replaced";
type End = (why: EndReason) => void;

/**
 * What each device has open right now: requests from their proof on to their answer, and event streams. A pairing's
 * requests are here under its id. Revoking a device ends all of them at once (decision record 0014), and a moment later
 * the connections that they came on; monadd cannot see a phone go away, because its connection ends at `tailscale serve`
 * on this same computer, so nothing else would.
 */
export class DeviceConnections {
  private readonly byDevice = new Map<string, Set<End>>();
  /** Whose request each connection had last. Bun has one object for a connection, however many requests come on it. */
  private readonly lastAskers = new Map<Socket, string>();

  /** `lastReadMs` is for tests. */
  constructor(private readonly lastReadMs = LAST_READ_MS) {}

  /** Registers how to end one connection; returns how to forget it. */
  track(deviceId: string, end: End): () => void {
    let ends = this.byDevice.get(deviceId);
    if (!ends) {
      ends = new Set();
      this.byDevice.set(deviceId, ends);
    }
    ends.add(end);
    return () => {
      const current = this.byDevice.get(deviceId);
      current?.delete(end);
      if (current?.size === 0) {
        this.byDevice.delete(deviceId);
      }
    };
  }

  /**
   * The last request on this connection is one of `deviceId`, whose proof fits. That stays so behind its answer: Bun calls
   * an answer finished when the system's buffers took it, also when its phone reads nothing, so a revocation has to find
   * a connection too that seems to carry nothing.
   */
  remember(socket: Socket, deviceId: string): void {
    this.lastAskers.set(socket, deviceId);
    for (const kept of this.lastAskers.keys()) {
      // Behind an answer Bun says nowhere that the other side went away. Its port is gone then (1.3.10 and 1.3.14).
      if (kept.remotePort === undefined) {
        this.lastAskers.delete(kept);
      }
    }
  }

  /** No revocation closes this connection: a request came on it that can be anybody's, or a refused body still comes. */
  forget(socket: Socket): void {
    this.lastAskers.delete(socket);
  }

  /** Ends the oldest of a device until one more fits under `most`. */
  makeRoom(deviceId: string, most: number): void {
    const ends = this.byDevice.get(deviceId) ?? new Set();
    for (const end of [...ends].slice(0, Math.max(0, ends.size + 1 - most))) {
      end("replaced");
    }
  }

  endDevice(deviceId: string, why: EndReason): void {
    const ends = this.byDevice.get(deviceId);
    this.byDevice.delete(deviceId);
    for (const end of ends ?? []) {
      end(why);
    }
    if (why === "revoked") {
      setTimeout(() => this.drop(deviceId), this.lastReadMs).unref?.();
    }
  }

  /** Not one that another phone's request came on since: `tailscale serve` sends those of all down the same ones. */
  private drop(deviceId: string): void {
    for (const [socket, lastId] of this.lastAskers) {
      if (lastId === deviceId) {
        this.lastAskers.delete(socket);
        socket.destroy();
      }
    }
  }

  endAll(why: EndReason): void {
    for (const deviceId of [...this.byDevice.keys()]) {
      this.endDevice(deviceId, why);
    }
    this.lastAskers.clear();
  }

  count(deviceId?: string): number {
    if (deviceId !== undefined) {
      return this.byDevice.get(deviceId)?.size ?? 0;
    }
    let total = 0;
    for (const ends of this.byDevice.values()) {
      total += ends.size;
    }
    return total;
  }
}
