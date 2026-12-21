/**
 * What each device has open right now: requests between their token check and their answer, and event
 * streams. Revoking a device ends all of them at once (decision record 0014); monadd cannot see a phone go
 * away, because its connection ends at `tailscale serve` on this same computer, so nothing else would.
 */
export class DeviceConnections {
  private readonly byDevice = new Map<string, Set<() => void>>();

  /**
   * Registers how to end one connection; returns how to forget it. With `cap`, a device that already holds
   * that many loses its oldest first: a phone that reconnects leaves half-open ones behind.
   */
  track(deviceId: string, end: () => void, cap?: number): () => void {
    let ends = this.byDevice.get(deviceId);
    if (!ends) {
      ends = new Set();
      this.byDevice.set(deviceId, ends);
    }
    while (cap !== undefined && ends.size >= cap) {
      const oldest = ends.values().next().value as () => void;
      ends.delete(oldest);
      oldest();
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

  endDevice(deviceId: string): void {
    const ends = this.byDevice.get(deviceId);
    this.byDevice.delete(deviceId);
    for (const end of ends ?? []) {
      end();
    }
  }

  endAll(): void {
    for (const deviceId of [...this.byDevice.keys()]) {
      this.endDevice(deviceId);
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
