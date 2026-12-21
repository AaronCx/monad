import type { IncomingMessage, ServerResponse } from "node:http";
import { hostname } from "node:os";
import {
  type DeviceRecord,
  DeviceStore,
  ensureAppConfig,
  Projects,
  readAppConfig,
  type SessionManager,
  type SessionStore,
} from "@aaroncx/engine";
import { type AppConfig, type OpenPairingResponse, pairingLink, type PairingStatus } from "@aaroncx/protocol";
import { DeviceConnections } from "./connections.ts";
import { sendError, sendJson } from "./http.ts";
import { FailureLimiter } from "./limiter.ts";
import { openLogStream } from "./log-stream.ts";
import { MachineFeed } from "./machine-feed.ts";
import { NonceBook } from "./nonces.ts";
import { PairingBook } from "./pairing.ts";
import { AppQuestions } from "./questions.ts";
import { APP_ROUTES, type AppRoute, type AppServices, type StreamKind } from "./routes.ts";
import { type AppServer, createAppServer } from "./server.ts";
import { AppSessions } from "./sessions.ts";
import { type EventStreamDeps, KEEPALIVE_MS, openMachineStream } from "./stream.ts";
import { AppWriting } from "./writing.ts";

export interface AppDoorOptions {
  /** monad's database; the door opens its own handle on it. */
  dbPath: string;
  /** $MONAD_HOME/app.json. */
  configPath: string;
  /** --app-port; 0 picks a free port. */
  port: number;
  testMode: boolean;
  version: string;
  keepaliveMs?: number;
  /** How often a port that was taken is tried again while something needs the listener. */
  retryMs?: number;
  requestTimeoutMs?: number;
  /** The sessions a phone reads: monadd's own manager and store. */
  manager: SessionManager;
  store: SessionStore;
  /** The registered folders (milestone 3b); over the same store with the real file system by default. */
  projects?: Projects;
  /** The native backends providers.json configures (main.ts reads it); none by default. */
  nativeBackends?: () => Array<{ id: string; model: string }>;
  /** Whose MONAD_HOME holds the copies and the chats' folders: process.env by default. */
  env?: Record<string, string | undefined>;
  /** For tests: how long the machine stream waits between two news of one session (500 ms). */
  machineFeedIntervalMs?: number;
  /** For tests: what may wait for a stream in monadd before it is cut off, and what goes to a connection at a time. */
  streamWaitingLimit?: number;
  streamHighWater?: number;
  /** Additional routes for the host-opted-in mixed client. */
  mixed?: { routes: readonly AppRoute[]; revoke(device: string): void };
  /** For tests: another route table. */
  routes?: readonly AppRoute[];
  log?: (line: string) => void;
  /** The listener started (its port) or stopped (undefined): monadd.json says which. */
  onListening?: (port: number | undefined) => void;
}

/** A refusal of the master listener's /v1/app routes, in the control API's shape. */
export interface ControlAnswer {
  status: number;
  body: unknown;
}

const RETRY_MS = 30_000;

/**
 * monadd's second door (decision record 0014): the app listener, which runs only while a pairing is live or a
 * device is paired, and everything behind it. The master listener reaches it through the /v1/app routes
 * (apps/daemon/src/app/master.ts); the phone only through APP_ROUTES.
 */
export class AppDoor {
  readonly devices: DeviceStore;
  readonly nonces = new NonceBook();
  readonly limiter = new FailureLimiter();
  /** Requests in flight and streams, per device. */
  readonly connections = new DeviceConnections();
  /** Machine streams alone, for their cap per device. */
  readonly streams = new DeviceConnections();
  /** Streams of a session's log, for their cap per device. */
  readonly logStreams = new DeviceConnections();
  readonly pairings: PairingBook;
  readonly sessions: AppSessions;
  readonly writing: AppWriting;
  readonly questions: AppQuestions;
  readonly projects: Projects;
  readonly feed: MachineFeed;
  private server: AppServer | undefined;
  private listeningPort: number | undefined;
  private listenError: string | undefined;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private queue: Promise<void> = Promise.resolve();
  private closed = false;
  private lastConfigError: string | undefined;
  private readonly log: (line: string) => void;

  constructor(private readonly options: AppDoorOptions) {
    this.log = options.log ?? ((line) => console.log(line));
    this.devices = new DeviceStore({ dbPath: options.dbPath });
    this.projects = options.projects ?? new Projects(options.store, { env: options.env });
    this.sessions = new AppSessions(options.manager, options.store, this.projects);
    this.writing = new AppWriting({
      manager: options.manager,
      store: options.store,
      projects: this.projects,
      devices: this.devices,
      sessions: this.sessions,
      nativeBackends: options.nativeBackends,
      env: options.env,
    });
    this.questions = new AppQuestions({
      manager: options.manager,
      projects: this.projects,
      devices: this.devices,
      nonces: this.nonces,
    });
    this.feed = new MachineFeed(options.manager, this.sessions, this.questions, { intervalMs: options.machineFeedIntervalMs });
    this.pairings = new PairingBook({
      devices: this.devices,
      nonces: this.nonces,
      testMode: options.testMode,
      onChange: () => {
        void this.refresh();
      },
      onTokenReplaced: (deviceId) => {
        this.options.mixed?.revoke(deviceId);
        this.endStreams(deviceId);
        this.connections.endDevice(deviceId);
      },
    });
  }

  /** Where the app listener serves now, or undefined while it does not. */
  get port(): number | undefined {
    return this.listeningPort;
  }

  /** At monadd's start: listens when a device is paired already. */
  start(): Promise<void> {
    return this.refresh();
  }

  /**
   * Starts the listener when a pairing is live or a device is paired, and stops it when neither is true. Runs
   * one at a time. A port that is taken is logged once, and tried again while something needs the listener.
   */
  refresh(): Promise<void> {
    this.queue = this.queue.then(() => this.apply()).catch(() => {});
    return this.queue;
  }

  /** app.json as it is now; undefined, and one log line per new problem, when it is missing or unreadable. */
  config(): AppConfig | undefined {
    try {
      const config = readAppConfig(this.options.configPath);
      this.lastConfigError = undefined;
      return config;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message !== this.lastConfigError) {
        this.log(`monadd: the app listener cannot use app.json: ${message}`);
        this.lastConfigError = message;
      }
      return undefined;
    }
  }

  /** POST /v1/app/pairing. */
  async openPairing(): Promise<ControlAnswer> {
    let config: AppConfig;
    try {
      config = ensureAppConfig(this.options.configPath);
    } catch (error) {
      return refusal(500, "app_config", error instanceof Error ? error.message : String(error));
    }
    if (config.address === undefined) {
      return refusal(
        409,
        "no_address",
        "this computer has no address for the app yet; run `monad device expose` first",
      );
    }
    const opened = this.pairings.open();
    if ("busy" in opened) {
      return {
        status: 409,
        body: {
          error: `another pairing is open until ${opened.busy.expiresAt}; finish it or cancel it first`,
          code: "pairing_open",
          pairing: opened.busy,
        },
      };
    }
    await this.refresh();
    if (this.listeningPort === undefined) {
      this.pairings.cancel(opened.opened.id, "the app listener could not start");
      return refusal(
        503,
        "app_port_unavailable",
        `the app listener cannot start: ${this.listenError ?? "it is not running"}. Free the port, or start monadd with --app-port`,
      );
    }
    const body: OpenPairingResponse = {
      id: opened.opened.id,
      secret: opened.opened.secret,
      machineId: config.machineId,
      address: config.address,
      expiresAt: opened.opened.expiresAt,
      link: pairingLink({
        address: config.address,
        pairingId: opened.opened.id,
        secret: opened.opened.secret,
        machineId: config.machineId,
      }),
      appPort: this.listeningPort,
    };
    return { status: 201, body };
  }

  pairingStatus(id: string): PairingStatus | undefined {
    return this.pairings.status(id);
  }

  /**
   * Revokes a device: its token stops working, its nonces go, and its streams and requests in flight end now.
   * Undefined when it is unknown or revoked already.
   */
  revoke(deviceId: string, by: "computer" | "self"): DeviceRecord | undefined {
    const device = this.devices.revoke(deviceId, by);
    if (!device) {
      return undefined;
    }
    // In the same step as the revocation: none of its waiting messages runs after the revocation answered.
    this.options.manager.withdrawDevice(deviceId);
    this.options.mixed?.revoke(deviceId);
    this.nonces.forget(deviceId);
    this.connections.endDevice(deviceId);
    this.endStreams(deviceId);
    this.devices.audit(by === "self" ? "device_removed_self" : "device_revoked", {
      deviceId,
      detail: { name: device.name },
    });
    void this.refresh();
    return device;
  }

  async close(): Promise<void> {
    this.closed = true;
    clearTimeout(this.retryTimer);
    this.pairings.close();
    await this.queue;
    await this.stop();
    this.feed.close();
    this.devices.close();
  }

  private endStreams(deviceId: string): void {
    this.streams.endDevice(deviceId);
    this.logStreams.endDevice(deviceId);
  }

  /** What a stream of a device needs: its signs of life, its device checked at each, and its place among its kind. */
  private streamDeps(device: DeviceRecord, kind: StreamKind): EventStreamDeps {
    const streams = kind === "machine" ? this.streams : this.logStreams;
    return {
      keepaliveMs: this.options.keepaliveMs ?? KEEPALIVE_MS,
      stillPaired: () => this.devices.stillAuthenticated(device),
      seen: () => this.devices.touch(device.id),
      track: (end) => streams.track(device.id, end),
      waitingLimit: this.options.streamWaitingLimit,
      highWater: this.options.streamHighWater,
    };
  }

  private services(): AppServices {
    return {
      version: this.options.version,
      mixedEnabled: this.options.mixed !== undefined,
      machineName: () => this.config()?.name ?? hostname(),
      devices: this.devices,
      pairings: this.pairings,
      nonces: this.nonces,
      sessions: this.sessions,
      writing: this.writing,
      questions: this.questions,
      streamCount: (deviceId, kind) => (kind === "machine" ? this.streams : this.logStreams).count(deviceId),
      openMachineStream: (req: IncomingMessage, res: ServerResponse, device: DeviceRecord, machineId: string) => {
        openMachineStream(req, res, { machineId, deviceId: device.id }, this.feed, this.streamDeps(device, "machine"));
      },
      openLogStream: (req: IncomingMessage, res: ServerResponse, device: DeviceRecord, sessionId: string, after: number) => {
        openLogStream(
          req,
          res,
          { manager: this.options.manager, store: this.options.store, id: sessionId, after },
          this.streamDeps(device, "log"),
        );
      },
      removeSelf: (device: DeviceRecord, res: ServerResponse) => {
        // Like a revocation, except that this request is answered first: ending the device's connections
        // after the answer leaves this one alone, and the listener, which may have nothing left to serve,
        // closes only once the answer is out.
        if (!this.devices.revoke(device.id, "self")) {
          sendError(res, "unauthorized");
          return;
        }
        this.options.manager.withdrawDevice(device.id);
        this.options.mixed?.revoke(device.id);
        this.nonces.forget(device.id);
        this.endStreams(device.id);
        this.devices.audit("device_removed_self", { deviceId: device.id, detail: { name: device.name } });
        let refreshed = false;
        const refresh = (): void => {
          if (!refreshed) {
            refreshed = true;
            setImmediate(() => void this.refresh());
          }
        };
        res.once("finish", refresh);
        res.once("close", refresh);
        sendJson(res, 200, { removed: true });
        this.connections.endDevice(device.id);
      },
    };
  }

  private async apply(): Promise<void> {
    const needed = !this.closed && (this.pairings.live() !== undefined || this.devices.activeCount() > 0);
    if (needed && !this.server) {
      await this.listenNow();
    } else if (!needed && this.server) {
      await this.stop();
      this.log("monadd: the app listener closed: no pairing is open and no device is paired");
    }
  }

  private async listenNow(): Promise<void> {
    const server = createAppServer({
      routes: this.options.routes ?? [...APP_ROUTES, ...(this.options.mixed?.routes ?? [])],
      services: this.services(),
      config: () => this.config(),
      testMode: this.options.testMode,
      limiter: this.limiter,
      connections: this.connections,
      requestTimeoutMs: this.options.requestTimeoutMs,
      log: this.log,
    });
    try {
      const port = await server.listen(this.options.port);
      this.server = server;
      this.listeningPort = port;
      this.listenError = undefined;
      clearTimeout(this.retryTimer);
      this.retryTimer = undefined;
      this.log(`monadd: the app listener serves on http://127.0.0.1:${port}`);
      this.options.onListening?.(port);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      const why =
        code === "EADDRINUSE"
          ? `port ${this.options.port} on 127.0.0.1 is in use by another program`
          : `127.0.0.1:${this.options.port} cannot be used (${code ?? "unknown error"})`;
      if (why !== this.listenError) {
        this.log(`monadd: the app listener cannot start: ${why}; monadd goes on without it`);
      }
      this.listenError = why;
      if (this.retryTimer === undefined && !this.closed) {
        this.retryTimer = setTimeout(() => {
          this.retryTimer = undefined;
          void this.refresh();
        }, this.options.retryMs ?? RETRY_MS);
        this.retryTimer.unref?.();
      }
    }
  }

  private async stop(): Promise<void> {
    const server = this.server;
    if (!server) {
      return;
    }
    this.server = undefined;
    this.listeningPort = undefined;
    this.streams.endAll();
    this.logStreams.endAll();
    this.connections.endAll();
    await server.close();
    this.options.onListening?.(undefined);
  }
}

function refusal(status: number, code: string, error: string): ControlAnswer {
  return { status, body: { error, code } };
}
