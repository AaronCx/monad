import type { IncomingMessage, ServerResponse } from "node:http";
import {
  type FoldersChanged,
  type MACHINE_STREAM_FOLDERS_CHANGED,
  MACHINE_STREAM_QUESTION,
  type MACHINE_STREAM_QUESTION_SETTLED,
  MACHINE_STREAM_QUEUE,
  MACHINE_STREAM_SESSION,
  type MACHINE_STREAM_SESSION_GONE,
  type Question,
  type QuestionSettledNews,
  type SessionGone,
  type SessionSummary,
  type StreamHello,
  type QueueNews,
} from "@aaroncx/protocol";
import type { EndReason } from "./connections.ts";
import { APP_HEADERS, dropAnswer, endWhenTaken, LAST_READ_MS, PIECE_BYTES, wireJson } from "./http.ts";
import type { Reply } from "./reply.ts";

/** A sign of life every 15 seconds, for the phone to notice a dead stream; injectable for tests. */
export const KEEPALIVE_MS = 15_000;

/** What a stream hands to its connection at a time; what comes while that much waits there, waits in monadd. */
export const STREAM_HIGH_WATER = 64 * 1024;

/**
 * A phone for which more than this waits in monadd has stopped reading: its stream is closed. The event that goes next
 * does not count, only what is behind it: a single one can be larger than this, and a phone that is cut because of it
 * would come back to the same one.
 */
export const STREAM_WAITING_LIMIT = 1024 * 1024;

/** A stream is cut at the second sign of life in a row that finds nothing taken of what waits. */
const STALLED_SIGNS = 2;

/**
 * While an event larger than STREAM_HIGH_WATER is on its way it is this one: more than 5 minutes, which is how long the
 * phone waits for one piece. What it takes shows here only when the system's buffers have room again, so a phone that
 * reads such an event slowly but steadily seems to take nothing for longer than two signs. If it were cut then, it would
 * come back to the same event.
 */
const STALLED_SIGNS_LARGE = 21;

/** One server-sent event: an id when it has a number, its name, and its data as JSON on one line. */
export function frame(name: string, data: unknown, id?: number): string {
  return `${id === undefined ? "" : `id: ${id}\n`}event: ${name}\ndata: ${wireJson(data)}\n\n`;
}

/** What a stream to a phone that proved itself is made with (decision record 0014, "An answer"). */
export interface SealedStream {
  /** The first event, before any other: the proof that this stream is monadd's. */
  first: string;
  /** Gives an event as it goes out. It counts, and the phone opens each event only in its place. */
  seal: (event: string) => string;
}

export interface EventStreamDeps {
  keepaliveMs: number;
  /** Asked at every sign of life: a device revoked by any route ends its stream there at the latest. */
  stillPaired: () => boolean;
  /** Notes that the device is still there. */
  seen: () => void;
  /** Registers how to end the stream among its device's streams of its kind; gives how to forget it. */
  track: (end: (why: EndReason) => void) => () => void;
  /** Without it the events go out as they are. */
  sealed?: SealedStream;
  /** For tests. */
  waitingLimit?: number;
  highWater?: number;
}

/**
 * A text/event-stream to one phone, with back-pressure. At most STREAM_HIGH_WATER is handed to the connection
 * at a time (and PIECE_BYTES more, also of a larger event); what comes meanwhile waits here, in order, and goes when the
 * connection takes it. A phone for which more than STREAM_WAITING_LIMIT waits here, or which took nothing of
 * what waited for two signs of life (STALLED_SIGNS_LARGE while a large event is on its way), is cut off: it comes
 * back by number. monadd cannot see a phone go away (its connection ends at `tailscale serve` on this computer),
 * so a stream that takes nothing has to end this way.
 */
/**
 * A frame that waits in monadd, and whether it counts against the limit: what came live does, a backlog not. Bytes are
 * what is left of one that goes in pieces, sealed already.
 */
interface Waiting {
  text: string | Buffer;
  counted: boolean;
}

export class EventStream {
  private readonly waiting: Waiting[] = [];
  /** Frames that wait behind everything sent ahead of them (hold, sendAhead), until release. */
  private held: Waiting[] | undefined;
  /** What waits that counts against the limit. */
  private waitingBytes = 0;
  private ended = false;
  /** Whether flush runs: Bun says "drain" inside res.write, once for each write that the connection took whole. */
  private flushing = false;
  private readonly endings: Array<() => void> = [];
  private readonly forget: () => void;
  private readonly timer: ReturnType<typeof setInterval>;
  /** How many signs of life in a row found something waiting, counted anew when some was taken before one. */
  private stalled = 0;
  private took = false;
  /** What the connection held when it was last looked at: less now means the phone took some. */
  private lastLength = 0;
  /** The bytes that the connection got behind the last large event: while it holds more, that one is on its way. */
  private behindLarge = Number.POSITIVE_INFINITY;
  /** Looks again while something waits: not every runtime says "drain" each time. */
  private poller: ReturnType<typeof setTimeout> | undefined;
  /** Who waits for room in the connection. */
  private readonly roomWaiters: Array<() => void> = [];
  private readonly limit: number;
  private readonly highWater: number;

  constructor(
    private readonly req: IncomingMessage,
    private readonly res: ServerResponse,
    private readonly deps: EventStreamDeps,
  ) {
    this.limit = deps.waitingLimit ?? STREAM_WAITING_LIMIT;
    this.highWater = deps.highWater ?? STREAM_HIGH_WATER;
    this.timer = setInterval(() => {
      // Ended from elsewhere (a revocation ends the request too), or the device is gone.
      if (res.writableEnded || res.destroyed || !deps.stillPaired()) {
        this.end();
        return;
      }
      this.noteTaken();
      const pending = res.writableLength > 0 || this.waiting.length > 0;
      this.stalled = !pending ? 0 : this.took ? 1 : this.stalled + 1;
      if (this.stalled >= (res.writableLength > this.behindLarge ? STALLED_SIGNS_LARGE : STALLED_SIGNS)) {
        this.cut();
        return;
      }
      this.took = false;
      deps.seen();
      this.push(": keepalive\n\n");
    }, deps.keepaliveMs);
    this.forget = deps.track((why) => this.end(why === "replaced" ? LAST_READ_MS : undefined));
    res.writeHead(200, { ...APP_HEADERS, "content-type": "text/event-stream; charset=utf-8" });
    // Bun reports a peer that vanished on the socket only, not on the response.
    res.once("close", this.onClose);
    res.once("finish", this.onClose);
    req.socket?.once("close", this.onClose);
    res.on("drain", this.onDrain);
    if (deps.sealed) {
      res.write(deps.sealed.first);
    }
  }

  get isEnded(): boolean {
    return this.ended;
  }

  /** Runs when the stream ends, whatever ended it; at once when it has. */
  onEnd(ending: () => void): void {
    if (this.ended) {
      ending();
    } else {
      this.endings.push(ending);
    }
  }

  /** Sends one frame, now or once there is room; cuts the stream off when too much waits. */
  send(text: string): void {
    if (this.ended) {
      return;
    }
    (this.held ?? this.waiting).push({ text, counted: true });
    this.waitingBytes += text.length;
    this.flush();
    // What came live goes in this order, held or not.
    const next = this.waiting.find((frame) => frame.counted) ?? this.held?.[0];
    if (this.waitingBytes - (next?.text.length ?? 0) > this.limit) {
      this.cut();
    }
  }

  /** From now on, what is sent waits behind what is sent ahead (sendAhead), until release. */
  hold(): void {
    this.held ??= [];
  }

  /**
   * Sends one frame ahead of what is held: a backlog, written a frame at a time when room() says so, which
   * therefore never piles up here and does not count against the limit.
   */
  sendAhead(text: string): void {
    if (this.ended) {
      return;
    }
    this.waiting.push({ text, counted: false });
    this.flush();
  }

  /** What was held goes, after everything sent ahead of it. */
  release(): void {
    const held = this.held ?? [];
    this.held = undefined;
    this.waiting.push(...held);
    this.flush();
  }

  /**
   * Resolves once the connection has room and nothing waits here: for a reader that writes a long backlog
   * piece by piece. False when the stream ended meanwhile.
   */
  room(): Promise<boolean> {
    if (this.ended) {
      return Promise.resolve(false);
    }
    if (this.hasRoom()) {
      return Promise.resolve(true);
    }
    const waited = new Promise<boolean>((resolve) => {
      this.roomWaiters.push(() => resolve(!this.ended));
    });
    this.flush();
    return waited;
  }

  /**
   * Ends it as a stream that is done. What was handed to the connection still goes, with the rest of an event that went in
   * part. When its device was revoked the phone has LAST_READ_MS for that: then its connection is closed, whatever waits
   * there (DeviceConnections). `stalledMs` is how long it may take nothing of the rest before its connection is dropped: one
   * whose place a newer stream has is not to stay for minutes, or more would be open than a device may hold.
   */
  end(stalledMs?: number): void {
    if (this.ended) {
      return;
    }
    this.ended = true;
    clearInterval(this.timer);
    clearTimeout(this.poller);
    this.forget();
    this.res.off("close", this.onClose);
    this.res.off("finish", this.onClose);
    this.req.socket?.off("close", this.onClose);
    this.res.off("drain", this.onDrain);
    const next = this.waiting[0]?.text;
    this.waiting.length = 0;
    this.held = undefined;
    this.waitingBytes = 0;
    if (!this.res.writableEnded && !this.res.destroyed) {
      endWhenTaken(this.req, this.res, typeof next === "string" ? undefined : next, stalledMs);
    }
    for (const wake of this.roomWaiters.splice(0)) {
      wake();
    }
    for (const ending of this.endings.splice(0)) {
      try {
        ending();
      } catch {
        // One ending must not keep the others from running.
      }
    }
  }

  /** Ends it and drops the connection: a phone that does not read would otherwise keep what waits for it. */
  private cut(): void {
    this.end();
    dropAnswer(this.req, this.res);
  }

  private hasRoom(): boolean {
    return this.waiting.length === 0 && this.res.writableLength <= this.highWater;
  }

  /**
   * Hands what waits to the connection while it has room. An event is sealed here, as it goes, and nowhere earlier: its
   * place in the seal's count is then its place on the wire, whatever was held, sent ahead or dropped before.
   */
  private flush(): void {
    if (this.ended || this.flushing) {
      return;
    }
    this.noteTaken();
    this.flushing = true;
    try {
      while (this.waiting.length > 0 && this.res.writableLength <= this.highWater) {
        const { text, counted } = this.waiting.shift() as Waiting;
        if (typeof text !== "string") {
          if (text.length > PIECE_BYTES) {
            this.waiting.unshift({ text: text.subarray(PIECE_BYTES), counted });
          }
          this.res.write(text.subarray(0, PIECE_BYTES));
          this.behindLarge = 0;
          continue;
        }
        if (counted) {
          this.waitingBytes -= text.length;
        }
        const sent = this.deps.sealed ? this.deps.sealed.seal(text) : text;
        const bytes = Buffer.byteLength(sent);
        if (bytes > PIECE_BYTES) {
          this.waiting.unshift({ text: Buffer.from(sent), counted: false });
          continue;
        }
        this.res.write(sent);
        // writableLength counts the frame of a chunk too: its length in hex and two line breaks.
        this.behindLarge = bytes > this.highWater ? 0 : this.behindLarge + bytes + bytes.toString(16).length + 4;
      }
    } catch {
      // Larger than the phone reads, which log-stream.ts and questions.ts rule out. Nothing behind it would open there.
      this.cut();
      return;
    } finally {
      this.flushing = false;
    }
    this.lastLength = this.res.writableLength;
    if (this.hasRoom()) {
      for (const wake of this.roomWaiters.splice(0)) {
        wake();
      }
    } else if (this.poller === undefined && (this.waiting.length > 0 || this.roomWaiters.length > 0)) {
      this.poller = setTimeout(() => {
        this.poller = undefined;
        this.flush();
      }, 50);
    }
  }

  private noteTaken(): void {
    const now = this.res.writableLength;
    if (now < this.lastLength) {
      this.took = true;
    }
    this.lastLength = now;
  }

  /** A keepalive goes behind whatever waits, like any frame, without counting against the limit. */
  private push(text: string): void {
    this.waiting.push({ text, counted: false });
    this.flush();
  }

  private readonly onDrain = (): void => {
    this.took = true;
    this.flush();
  };

  private readonly onClose = (): void => {
    this.end();
  };
}

/**
 * What the machine stream is told after its hello: a session that is new or changed, or one that left the list; its
 * queue; a question that waits now, by its key, because each device gets it with a number of its own; or that it
 * was settled.
 */
export type MachineNews =
  | { name: typeof MACHINE_STREAM_QUESTION; key: string }
  | { name: typeof MACHINE_STREAM_QUESTION_SETTLED; data: QuestionSettledNews }
  | { name: typeof MACHINE_STREAM_SESSION; data: SessionSummary }
  | { name: typeof MACHINE_STREAM_SESSION_GONE; data: SessionGone }
  | { name: typeof MACHINE_STREAM_QUEUE; data: QueueNews }
  | { name: typeof MACHINE_STREAM_FOLDERS_CHANGED; data: FoldersChanged };

/** Where the machine stream gets its sessions: the door's MachineFeed. */
export interface MachineSource {
  /** The newest sessions that are not archived, at most MACHINE_STREAM_SESSIONS. */
  snapshot(): SessionSummary[];
  /** The queues that have messages now (milestone 3b), told after the snapshot. */
  queues?(): QueueNews[];
  /** The keys of the questions that wait for a person now (milestone 4), told after the queues. */
  questions?(): string[];
  /** An open question for one device, made as it is sent: it holds a one-time number. Undefined once it is settled. */
  question?(key: string, deviceId: string): Question | undefined;
  /** Every change from now on; gives how to stop. */
  subscribe(listener: (news: MachineNews) => void): () => void;
}

/**
 * GET /app/v1/stream: "hello", then a "session" for each session that is not archived (the newest 200), then
 * a "session" whenever one changes and a "session-gone" when one leaves the list, and a comment at every sign
 * of life. The open questions come after what was there, one by one as the connection has room, because a card can
 * be large: they never count against the stream's limit, and what comes meanwhile waits behind them.
 */
export function openMachineStream(
  reply: Reply,
  hello: StreamHello,
  source: MachineSource,
  deps: EventStreamDeps,
): EventStream {
  const stream = reply.stream(deps);
  stream.send(frame("hello", hello));
  // In one step with the subscription, so that nothing falls between the two.
  for (const summary of source.snapshot()) {
    stream.send(frame(MACHINE_STREAM_SESSION, summary));
  }
  for (const queue of source.queues?.() ?? []) {
    stream.send(frame(MACHINE_STREAM_QUEUE, queue));
  }
  const question = (key: string): string | undefined => {
    const made = source.question?.(key, hello.deviceId);
    return made && frame(MACHINE_STREAM_QUESTION, made);
  };
  const open = source.questions?.() ?? [];
  if (open.length > 0) {
    stream.hold();
  }
  const stop = source.subscribe((news) => {
    const text = news.name === MACHINE_STREAM_QUESTION ? question(news.key) : frame(news.name, news.data);
    if (text !== undefined) {
      stream.send(text);
    }
  });
  stream.onEnd(stop);
  if (open.length > 0) {
    const pump = async (): Promise<void> => {
      for (const key of open) {
        if (!(await stream.room())) {
          return;
        }
        const text = question(key);
        if (text !== undefined) {
          stream.sendAhead(text);
        }
      }
      stream.release();
    };
    // Only a store that closes, as monadd stops, gets here.
    pump().catch(() => stream.end());
  }
  return stream;
}
