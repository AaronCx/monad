/**
 * What is being read, by what it is: who asks for the same meanwhile shares it, so nothing is read twice at a time. Once
 * that is outdated nobody who asks gets what began before: that is waited for, and then read anew, once for all.
 */
export class SharedReadings<T> {
  private readonly running = new Map<string, { old: boolean; result: Promise<T> }>();

  /** What is being read can have changed since it began. */
  outdate(): void {
    for (const reading of this.running.values()) {
      reading.old = true;
    }
  }

  async get(what: string, read: () => Promise<T>): Promise<T> {
    let reading = this.running.get(what);
    while (reading?.old) {
      await reading.result;
      reading = this.running.get(what);
    }
    if (reading === undefined) {
      reading = { old: false, result: read().finally(() => this.running.delete(what)) };
      this.running.set(what, reading);
    }
    return await reading.result;
  }

  /** The end of all that is under way. */
  async idle(): Promise<void> {
    await Promise.allSettled([...this.running.values()].map(({ result }) => result));
  }
}
