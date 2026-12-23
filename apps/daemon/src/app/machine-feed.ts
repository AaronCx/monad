import { type Projects, type QuestionChange, type SessionManager, settledBy } from "@aaroncx/engine";
import {
  MACHINE_STREAM_FOLDERS_CHANGED,
  MACHINE_STREAM_PER_SECOND,
  MACHINE_STREAM_QUESTION,
  MACHINE_STREAM_QUESTION_SETTLED,
  MACHINE_STREAM_QUEUE,
  MACHINE_STREAM_SESSION,
  MACHINE_STREAM_SESSION_GONE,
  type Question,
  type QueueNews,
  type SessionId,
  type SessionSummary,
} from "@aaroncx/protocol";
import type { AppQuestions } from "./questions.ts";
import type { AppSessions } from "./sessions.ts";
import type { MachineNews, MachineSource } from "./stream.ts";

/** What of a summary is news: everything but the newest event's number and time, which move with every word. */
function newsKey(summary: SessionSummary): string {
  const { lastSeq: _seq, lastActiveAt: _at, ...rest } = summary;
  return JSON.stringify(rest);
}

interface Pending {
  /** What was last sent for it to every stream: a key of newsKey, or "gone"; undefined when not all have it. */
  sent?: string;
  lastSentAt: number;
  timer?: ReturnType<typeof setTimeout>;
}

/**
 * The machine streams' one source (decision record 0014, milestone 3a): it observes every session while a
 * stream is open, and tells each stream when a session's summary changed (state, title, last line, context,
 * questions, marks), at most MACHINE_STREAM_PER_SECOND times a second per session and always with its last
 * state, or that a session left the list (archived). Each summary is computed once for all streams. That the lists of
 * the folders changed goes to every stream at once.
 */
export class MachineFeed implements MachineSource {
  private readonly listeners = new Set<(news: MachineNews) => void>();
  private readonly pending = new Map<SessionId, Pending>();
  private stopObserving: (() => void) | undefined;
  private readonly intervalMs: number;

  constructor(
    private readonly manager: SessionManager,
    private readonly sessions: AppSessions,
    private readonly asked: Pick<AppQuestions, "open" | "forDevice">,
    private readonly projects: Pick<Projects, "observe">,
    options: { intervalMs?: number } = {},
  ) {
    this.intervalMs = options.intervalMs ?? 1000 / MACHINE_STREAM_PER_SECOND;
  }

  snapshot(): SessionSummary[] {
    return this.sessions.newest();
  }

  queues(): QueueNews[] {
    return this.manager.queuedSessions().map((id) => this.queueNews(id));
  }

  questions(): string[] {
    return this.asked.open();
  }

  question(key: string, deviceId: string): Question | undefined {
    return this.asked.forDevice(key, deviceId);
  }

  /** What the machine stream says of a session's queue: whether it is held, what it waits for then, and the ids that wait. */
  private queueNews(id: SessionId): QueueNews {
    const { prompts, ...hold } = this.manager.queue(id);
    return { sessionId: id, ...hold, prompts: prompts.map((entry) => ({ id: entry.promptId, queuedAt: entry.queuedAt })) };
  }

  subscribe(listener: (news: MachineNews) => void): () => void {
    const own = (news: MachineNews) => listener(news);
    this.listeners.add(own);
    // The new stream's snapshot is newer than what was sent of a change that waits, and the change can go back
    // to what was sent before it is told: so its news goes to every stream whatever was sent (a double at worst).
    // A session without a change that waits is in the snapshot as it was last sent.
    for (const entry of this.pending.values()) {
      if (entry.timer !== undefined) {
        entry.sent = undefined;
      }
    }
    if (this.stopObserving === undefined) {
      const stops = [
        this.manager.observe((change) =>
          change.kind === "queue" ? this.queueChanged(change.sessionId) : this.changed(change.sessionId),
        ),
        this.manager.observeQuestions((change) => this.questionChanged(change)),
        this.projects.observe(() => this.toEveryone({ name: MACHINE_STREAM_FOLDERS_CHANGED, data: {} })),
      ];
      this.stopObserving = () => {
        for (const stop of stops) {
          stop();
        }
      };
    }
    return () => {
      this.listeners.delete(own);
      if (this.listeners.size === 0) {
        this.close();
      }
    };
  }

  /** Stops observing and forgets every pending change. */
  close(): void {
    this.stopObserving?.();
    this.stopObserving = undefined;
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
    }
    this.pending.clear();
    this.listeners.clear();
  }

  /** A queue changed: every stream hears it at once, with the whole queue's ids; a phone asks for the texts. */
  private queueChanged(id: SessionId): void {
    let news: MachineNews;
    try {
      news = { name: MACHINE_STREAM_QUEUE, data: this.queueNews(id) };
    } catch {
      return; // The store is closing: monadd stops.
    }
    this.toEveryone(news);
  }

  /** A question waits for a person, or was settled: every stream hears it at once. */
  private questionChanged(change: QuestionChange): void {
    this.toEveryone(
      "asked" in change
        ? { name: MACHINE_STREAM_QUESTION, key: change.asked.key }
        : { name: MACHINE_STREAM_QUESTION_SETTLED, data: { key: change.settled.key, by: settledBy(change.settled) } },
    );
  }

  private toEveryone(news: MachineNews): void {
    for (const listener of this.listeners) {
      try {
        listener(news);
      } catch {
        // One stream must not keep the others from hearing it.
      }
    }
  }

  private changed(id: SessionId): void {
    let entry = this.pending.get(id);
    if (!entry) {
      entry = { lastSentAt: Number.NEGATIVE_INFINITY };
      this.pending.set(id, entry);
    }
    if (entry.timer !== undefined) {
      return;
    }
    // Never at once: the change that is told is over when its caller returns, and a question is counted then.
    const wait = Math.max(0, entry.lastSentAt + this.intervalMs - Date.now());
    entry.timer = setTimeout(() => this.tell(id), wait);
  }

  private tell(id: SessionId): void {
    const entry = this.pending.get(id);
    if (!entry) {
      return;
    }
    entry.timer = undefined;
    let summary: SessionSummary | undefined;
    try {
      summary = this.sessions.summary(id);
    } catch {
      return; // The store is closing: monadd stops.
    }
    if (summary === undefined) {
      return;
    }
    let news: MachineNews;
    if (summary.archived) {
      if (entry.sent === "gone") {
        return;
      }
      entry.sent = "gone";
      news = { name: MACHINE_STREAM_SESSION_GONE, data: { id } };
    } else {
      const key = newsKey(summary);
      if (entry.sent === key) {
        return;
      }
      entry.sent = key;
      news = { name: MACHINE_STREAM_SESSION, data: summary };
    }
    entry.lastSentAt = Date.now();
    this.toEveryone(news);
  }
}
