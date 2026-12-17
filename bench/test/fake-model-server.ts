/** A model server that a server command manages, told by the test what it does. */
import type { ModelServer } from "../lib/model-server.ts";
import type { Upstream } from "../lib/server.ts";

export class FakeServer implements ModelServer {
  managed = false;
  private upstream: Upstream | undefined;
  private reason = "";
  private count = 0;
  private given = 0;
  private gone: string | undefined;
  private waiters: (() => void)[] = [];
  constructor(url: string) {
    this.upstream = { url: new URL(url) };
  }
  current = () => this.upstream;
  generation = () => this.count;
  yields = () => this.given;
  why = () => this.reason;
  /** Taken down for someone else. */
  yieldTo(why: string): void {
    this.given++;
    this.set(undefined, `was taken down for someone else: ${why}`);
  }
  changed = () => new Promise<void>((resolve) => this.waiters.push(resolve));
  ended = () => this.gone;
  stop = async () => {};
  /** Ready at `url`, or not ready because of `why`. */
  set(url: string | undefined, why = ""): void {
    this.upstream = url ? { url: new URL(url) } : undefined;
    this.reason = why;
    this.count++;
    for (const resolve of this.waiters.splice(0)) resolve();
  }
  end(why: string): void {
    this.gone = why;
    this.set(undefined, "is gone with its command");
  }
}
