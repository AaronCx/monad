import {
  type DeviceStore,
  isPicked,
  oneLine,
  type Projects,
  readEventPage,
  type SessionListing,
  type SessionManager,
  type SessionStore,
  snippetOf,
  startOfDay,
  usageOf,
} from "@aaroncx/engine";
import {
  type AppSearchHit,
  type AppUpdateSessionRequest,
  EVENT_PAGE_DEFAULT,
  type EventPage,
  MACHINE_STREAM_SESSIONS,
  modelInId,
  SEARCH_DEFAULT,
  SEARCH_PER_SESSION,
  SESSION_PAGE_DEFAULT,
  type SessionId,
  SessionIdSchema,
  type SessionPage,
  type SessionState,
  type SessionSummary,
  type Usage,
  type UsageQuery,
} from "@aaroncx/protocol";
import { wellFormedText } from "./http.ts";
import { appEvent } from "./log-stream.ts";

/** A place in the list, as `next` gives it and `cursor` takes it back: base64url of [lastActiveAt, id]. */
function cursorOf(listing: SessionListing): string {
  return Buffer.from(JSON.stringify([listing.updatedAt, listing.id]), "utf8").toString("base64url");
}

function readCursor(cursor: string): { updatedAt: string; id: SessionId } | undefined {
  try {
    const value: unknown = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
    if (
      Array.isArray(value) &&
      value.length === 2 &&
      typeof value[0] === "string" &&
      value[0].length <= 64 &&
      SessionIdSchema.safeParse(value[1]).success
    ) {
      return { updatedAt: value[0], id: value[1] as string };
    }
  } catch {
    // Not one of ours.
  }
  return undefined;
}

/**
 * What a paired phone reads of the sessions (decision record 0014, milestone 3a), from the store's summaries and
 * the manager's open questions: no route reads a log for the list. Every session is read, also one outside a
 * registered folder: reading is what a paired phone may do.
 */
export class AppSessions {
  constructor(
    readonly manager: SessionManager,
    readonly store: SessionStore,
    readonly projects: Projects,
    private readonly devices: DeviceStore,
  ) {}

  /** Whether a message to a session must be signed (SessionManager.signsMessages), for the dispatcher. */
  signsMessages(id: SessionId): boolean {
    const record = this.store.get(id);
    return record !== undefined && this.manager.signsMessages(record);
  }

  /** The summary of one listing: what a list, the machine stream and PATCH answer with. */
  summaryOf(listing: SessionListing, look = this.projects.look()): SessionSummary {
    // The one answer to whether a phone may write to it (Projects.writable), asked now, as every write asks it;
    // a list looks at the folders once for all its summaries.
    const record = this.store.get(listing.id);
    const { writable, project } = record ? this.projects.writable(record, look) : { writable: false, project: undefined };
    const folder = project && this.projects.place(project.path, look);
    const openQuestions = this.manager.openQuestions(listing.id);
    const { summary } = listing;
    let state: SessionState;
    if (listing.status === "closed") {
      state = "closed";
    } else if (listing.status === "waiting_for_permission" || openQuestions > 0) {
      state = "waiting_for_permission";
    } else if (listing.status === "running") {
      state = "running";
    } else {
      state = summary.outcome === "failed" ? "error" : "idle";
    }
    const { permissions } = listing;
    const standsIn = record && this.manager.standsIn(record);
    return {
      id: listing.id,
      title: listing.title ?? null,
      project: project ? { id: project.id, name: project.name } : null,
      ...(folder === undefined ? {} : { folder }),
      ...(isPicked(this.store.writing.origin(listing.id)?.kind) ? { picked: true } : {}),
      backend: listing.backend,
      model: record?.model ?? modelInId(listing.backend) ?? null,
      effort: record?.effort ?? null,
      ...(standsIn && { standsIn: { for: standsIn.first.name, name: standsIn.now.name, ...(standsIn.until === undefined ? {} : { until: standsIn.until }) } }),
      // Where not a person says yes, `mode` has that word too: an app of before knows no `permissions`, and takes
      // "interactive" for a session that asks.
      mode: permissions === "ask" ? listing.mode : permissions,
      permissions,
      ...(permissions === "ask" ? {} : this.chosen(listing.id)),
      state,
      openQuestions,
      lastLine: summary.lastLine ?? null,
      context: summary.context ?? null,
      createdAt: listing.createdAt,
      lastActiveAt: listing.updatedAt,
      pinned: listing.pinned,
      archived: listing.archived,
      writable,
      signsMessages: record !== undefined && this.manager.signsMessages(record),
      lastSeq: summary.seq,
    };
  }

  /** Who chose that a session does not ask, and when that ends by itself. */
  private chosen(id: SessionId): Pick<SessionSummary, "permissionsBy" | "permissionsUntil"> {
    const { deviceId, until } = this.manager.permissionsOf(id);
    const device = deviceId === undefined ? undefined : this.devices.get(deviceId);
    return {
      ...(device === undefined ? {} : { permissionsBy: { deviceId: device.id, name: device.name } }),
      ...(until === undefined ? {} : { permissionsUntil: until }),
    };
  }

  /** One session's summary; undefined for a session that does not exist. */
  summary(id: SessionId): SessionSummary | undefined {
    const listing = this.store.listing(id);
    return listing && this.summaryOf(listing);
  }

  /** GET /app/v1/sessions. Undefined for a cursor that is not one of ours. */
  list(query: { cursor?: string; limit?: number; archived?: boolean }): SessionPage | undefined {
    const after = query.cursor === undefined ? undefined : readCursor(query.cursor);
    if (query.cursor !== undefined && after === undefined) {
      return undefined;
    }
    const limit = query.limit ?? SESSION_PAGE_DEFAULT;
    const listings = this.store.listSessions({ archived: query.archived ?? false, after, limit: limit + 1 });
    const page = listings.slice(0, limit);
    const last = page.at(-1);
    const look = this.projects.look();
    return {
      sessions: page.map((listing) => this.summaryOf(listing, look)),
      next: listings.length > limit && last ? cursorOf(last) : null,
    };
  }

  /** What the machine stream starts with: the newest sessions that are not archived. */
  newest(): SessionSummary[] {
    const look = this.projects.look();
    return this.store
      .listSessions({ archived: false, limit: MACHINE_STREAM_SESSIONS })
      .map((listing) => this.summaryOf(listing, look));
  }

  /** GET /app/v1/sessions/:id/events?before=. Undefined for a session that does not exist. */
  page(id: SessionId, before: number | "end", limit: number | undefined): EventPage | undefined {
    if (this.store.listing(id) === undefined) {
      return undefined;
    }
    const page = readEventPage(this.store, id, {
      before: before === "end" ? undefined : before,
      limit: limit ?? EVENT_PAGE_DEFAULT,
    });
    return {
      events: page.events.map((event) => ({ ...appEvent(event), ...(event.firstSeq === undefined ? {} : { firstSeq: event.firstSeq }) })),
      isFirst: page.isFirst,
      startsInTurn: page.startsInTurn,
    };
  }

  /**
   * POST /app/v1/search: sessions whose title has every word first, then what was said, at most three hits from
   * one session (decision record 0012), each with its session's title.
   */
  search(q: string, limit: number | undefined): AppSearchHit[] {
    const most = limit ?? SEARCH_DEFAULT;
    const hits: AppSearchHit[] = this.store.sessionsByTitle(q, most).map((listing) => ({
      sessionId: listing.id,
      title: listing.title ?? null,
      kind: "title",
      firstSeq: listing.summary.seq,
      lastSeq: listing.summary.seq,
      ts: listing.updatedAt,
      snippet: snippetOf(listing.title ?? "", q),
    }));
    const titles = new Map<SessionId, string | null>();
    for (const hit of this.store.search(q, { limit: most - hits.length, maxPerSession: SEARCH_PER_SESSION })) {
      if (hits.length >= most) {
        break;
      }
      if (!titles.has(hit.sessionId)) {
        titles.set(hit.sessionId, this.store.listing(hit.sessionId)?.title ?? null);
      }
      const { sessionId, kind, firstSeq, lastSeq, ts, snippet } = hit;
      hits.push({ sessionId, title: titles.get(sessionId) ?? null, kind, firstSeq, lastSeq, ts, snippet });
    }
    return hits;
  }

  /**
   * GET /app/v1/usage: every ordinary session, for every phone the same. A folder that nobody registered or picked is not named, and
   * its sessions are there without one.
   */
  usage({ from, to }: UsageQuery): Usage {
    // With the day before: what Claude Code did by itself is told from a turn by what came before it, over midnight too.
    const events = this.store.turnEnds(startOfDay(from, -1), startOfDay(to, 1));
    const entries = usageOf(events, (id) => this.store.promptsRunOn(id)).filter(({ day }) => day >= from);
    const projects: Record<string, string> = {};
    const sessions: Record<string, string> = {};
    const folders = new Map<SessionId, string | undefined>();
    for (const { sessionId } of entries) {
      if (!folders.has(sessionId)) {
        const folder = this.projects.folderOf(sessionId);
        folders.set(sessionId, folder?.id);
        if (folder) {
          projects[folder.id] = folder.name;
        }
        const title = this.store.listing(sessionId)?.title;
        if (title !== undefined) {
          sessions[sessionId] = title;
        }
      }
    }
    return {
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      entries: entries.map((entry) => {
        const projectId = folders.get(entry.sessionId);
        return projectId === undefined ? entry : { ...entry, projectId };
      }),
      projects,
      sessions,
    };
  }

  /**
   * PATCH /app/v1/sessions/:id: the title (null for the derived one), pinned, archived; none of them is activity.
   * Undefined for a session that does not exist, "invalid" for a title that shows nothing as one line. A refused
   * request changes nothing.
   *
   * No session in which nothing asks goes out of sight (decision record 0018): one that is archived asks again first
   * (`askAgain`, as the phone's own request for it), and where that fails nothing is changed. Only such a one, because it
   * takes back the open numbers of every phone.
   */
  update(id: SessionId, change: AppUpdateSessionRequest, askAgain: () => void): SessionSummary | "invalid" | undefined {
    if (this.store.listing(id) === undefined) {
      return undefined;
    }
    const title = typeof change.title === "string" ? oneLine(wellFormedText(change.title)) : change.title;
    if (title === "") {
      return "invalid";
    }
    if (change.archived === true && this.manager.permissionsOf(id).permissions !== "ask") {
      askAgain();
    }
    if (title !== undefined) {
      this.manager.setTitle(id, title);
    }
    if (change.pinned !== undefined || change.archived !== undefined) {
      this.manager.setMarks(id, { pinned: change.pinned, archived: change.archived });
    }
    return this.summary(id);
  }
}
