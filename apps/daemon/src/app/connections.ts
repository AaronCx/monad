/** Why a connection ends: its device was revoked, or the door closes for everybody. */
export type EndReason = "revoked" | "closed";
type End = (why: EndReason) => void;

/**
 * What each device has open right now: requests from their proof on to their answer, and event streams. A pairing's
 * requests are here under its id. Revoking a device ends all of them at once (decision record 0014); monadd cannot see a
 * phone go away, because its connection ends at `tailscale serve` on this same computer, so nothing else would.
 */
export class DeviceConnections {
  private readonly byDevice = new Map<string, Set<End>>();

  /**
   * Registers how to end one connection; returns how to forget it. With `cap`, a device that already holds
   * that many loses its oldest first: a phone that reconnects leaves half-open ones behind.
   */
  track(deviceId: string, end: End, cap?: number): () => void {
    let ends = this.byDevice.get(deviceId);
    if (!ends) {
      ends = new Set();
      this.byDevice.set(deviceId, ends);
    }
    while (cap !== undefined && ends.size >= cap) {
      const oldest = ends.values().next().value as End;
      ends.delete(oldest);
      oldest("closed");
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

  endDevice(deviceId: string, why: EndReason): void {
    const ends = this.byDevice.get(deviceId);
    this.byDevice.delete(deviceId);
    for (const end of ends ?? []) {
      end(why);
    }
  }

  endAll(why: EndReason): void {
    for (const deviceId of [...this.byDevice.keys()]) {
      this.endDevice(deviceId, why);
    }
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
