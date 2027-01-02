import { dirname, resolve } from "node:path";
import {
  type Answerer,
  type AppKeys,
  appKeysPath,
  type DeviceRecord,
  DeviceStore,
  ensureAppConfig,
  ensureAppKeys,
  Projects,
  readAppConfig,
  readAppKeys,
  readRelayBefore,
  type RelayHere,
  relayBeforePath,
  relayHereFile,
  relayHerePath,
  saveAppRelays,
  saveAppWay,
  type SessionManager,
  type SessionStore,
} from "@aaroncx/engine";
import {
  type AppConfig,
  type AppPermissions,
  type DeviceSummary,
  HOME_DOOR_PORT,
  NO_TAILNET_ADDRESS,
  type NotAsking,
  type OpenPairingResponse,
  type PairingStatus,
  type PermissionsChangedPayload,
  type PermissionsRefusal,
  proofPairingLink,
  type RelayPlace,
  type RelayStanding,
  relayName,
  relayPlace,
  type SessionId,
  TailnetAddressSchema,
  type Unasked,
  type Way,
  type WaysResponse,
} from "@aaroncx/protocol";
import { harnessList, type ListedHarness } from "../harnesses.ts";
import type { NextList } from "../next.ts";
import { computerName, localName } from "./computer-name.ts";
import { DeviceConnections } from "./connections.ts";
import { createDirectDoor, homeHosts, hostsForCode } from "./direct.ts";
import { FailureLimiter } from "./limiter.ts";
import { openLogStream } from "./log-stream.ts";
import { MachineFeed } from "./machine-feed.ts";
import { AppNext } from "./next.ts";
import { NonceBook } from "./nonces.ts";
import { PAIRING_KEPT_MS, PairingBook } from "./pairing.ts";
import { OpenDoor } from "./proof.ts";
import { AppQuestions } from "./questions.ts";
import { openRelayLine, type RelayLine } from "./relay-line.ts";
import type { Reply } from "./reply.ts";
import { APP_ROUTES, type AppRoute, type AppServices, STREAM_CAPS, type StreamKind } from "./routes.ts";
import { type AppServer, type AppServerOptions, createAppServer } from "./server.ts";
import { AppSessions } from "./sessions.ts";
import { type EventStreamDeps, KEEPALIVE_MS, openMachineStream } from "./stream.ts";
import { AppWriting } from "./writing.ts";

export interface AppDoorOptions {
  /** monad's database; the door opens its own handle on it. */
  dbPath: string;
  /** $MONAD_HOME/app.json. The machine's two keys are beside it, in app-keys.json. */
  configPath: string;
  /** --app-port; 0 picks a free port. */
  port: number;
  /** Where the door for the home network listens when app.json has it on: every IPv4 address of this computer by default. */
  homeHost?: string;
  /** Its port, HOME_DOOR_PORT by default; 0 picks a free one. */
  homePort?: number;
  testMode: boolean;
  version: string;
  keepaliveMs?: number;
  /** How often a listener that could not start is tried again while something needs it. */
  retryMs?: number;
  /** How long the body of POST /app/v1/pair may take (10 s). */
  requestTimeoutMs?: number;
  /** For tests: how long a body may take whose proof fits (30 s). */
  provenTimeoutMs?: number;
  /** For tests: how much longer the door stays open behind the last phone that the computer removed (a minute). */
  removedKeptMs?: number;
  /** The sessions a phone reads: monadd's own manager and store. */
  manager: SessionManager;
  store: SessionStore;
  /** The registered folders (milestone 3b); over the same store with the real file system by default. */
  projects?: Projects;
  /** The list of harnesses as far as it is known now (Harnesses.list). Without it nothing is known and nothing asked. */
  harnesses?: (machine: string) => ListedHarness[];
  /** The same for models that the list does not have (unlisted). Without it there is none. */
  unlisted?: (ids: string[], machine: string) => ListedHarness[];
  /** The waits for the servers that are asked for their models (Harnesses). Without them nobody waits. */
  catchUp?: () => Promise<void>;
  lookFor?: (backend: string) => Promise<void>;
  /** The list of the AIs that go on at a limit. Without it nobody is on it. */
  next?: Pick<NextList, "forPhone" | "keep">;
  /** Whether Claude Code can decide by itself as it is set up on this computer now, or why not (claudeCanDecide). Absent is no. */
  canDecide?: () => true | PermissionsRefusal | undefined;
  /** Of `changed_address`: what it is that names another one, for the person at the computer (otherAddress). */
  otherAddress?: () => string | undefined;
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
  /** A paired phone asked for something, on whichever way. The computer stays awake for a while then (awake.ts). */
  onPhone?: (deviceId: string) => void;
  /** That phone is paired no longer, so it needs the computer no longer either. */
  onPhoneRemoved?: (deviceId: string) => void;
}

/** A refusal of the master listener's /v1/app routes, in the control API's shape. */
export interface ControlAnswer {
  status: number;
  body: unknown;
}

const RETRY_MS = 30_000;
/** So long the answer to the person who names a relay waits for the first word from it. */
const RELAY_FIRST_MS = 5_000;

/**
 * One opening of the door: the machine's keys that it answers with, and what it remembers of every request, whichever way
 * that took. Two books of requests would let one run twice (decision record 0023).
 */
interface Opening {
  keys: AppKeys;
  book: OpenDoor;
}

/** What a line to a relay leads to. */
interface RelayDoor {
  port: number;
  close(): Promise<void>;
}

/** The line to one relay of the person, with the door of its own that it leads to. */
interface Relay {
  address: string;
  way: Way;
  line: RelayLine;
  close(): Promise<void>;
}

/**
 * monadd's second door (decision record 0014): the app listener, which runs only while a pairing is live, or ended a
 * moment ago, or a device is paired, or the computer removed one a moment ago, and everything behind it. The master
 * listener reaches it through the /v1/app routes (apps/daemon/src/app/master.ts); the phone only through APP_ROUTES. While
 * the app listener runs, and the person switched it on, the same routes are behind the door for the home network too, and
 * behind another such door that only the line to the person's relay leads to (decision record 0023), or behind two while the relay moves.
 */
export class AppDoor {
  readonly devices: DeviceStore;
  readonly nonces: NonceBook;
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
  readonly next: AppNext;
  readonly projects: Projects;
  readonly feed: MachineFeed;
  private readonly keysPath: string;
  private server: AppServer | undefined;
  /** While the app listener runs. */
  private opening: Opening | undefined;
  private listeningPort: number | undefined;
  private listenError: string | undefined;
  /** The door for the home network, while it is open. */
  private home: { port: number; hosts(): string[]; close(): Promise<void> } | undefined;
  private homeError: string | undefined;
  /** The present relay and then the one from before, as far as their lines are there: while a phone is paired, or the last one may still ask. */
  private relays: Relay[] = [];
  /** The address of the present one, as app.json had it last. */
  private presentRelay: string | undefined;
  /** Of each whose door cannot open. */
  private readonly relayErrors = new Map<string, string>();
  /** The one of the two that is on this computer, as far as monadd found it here and not at its address. */
  private relayHere: string | undefined;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private queue: Promise<void> = Promise.resolve();
  /** Answers to phones that are paired no longer and that are not out yet. */
  private lastAnswers = 0;
  /** Until when the door stays for a phone that the computer removed, and what ends that. */
  private removed: { until: number; timer: ReturnType<typeof setTimeout> } | undefined;
  private closed = false;
  private lastConfigError: string | undefined;
  /** The same of the file with the relay from before, and of the one with the relay on this computer. */
  private lastBeforeError: string | undefined;
  private lastHereError: string | undefined;
  /** Asked for once: the next monadd has a name that was changed since. */
  private computerName: string | undefined;
  private readonly stopObserving: () => void;
  private readonly log: (line: string) => void;

  constructor(private readonly options: AppDoorOptions) {
    this.log = options.log ?? ((line) => console.log(line));
    this.keysPath = appKeysPath({ MONAD_HOME: dirname(options.configPath) });
    this.devices = new DeviceStore({ dbPath: options.dbPath });
    this.nonces = new NonceBook({ dropped: () => this.devices.numbersDropped() });
    this.projects = options.projects ?? new Projects(options.store, { env: options.env });
    this.sessions = new AppSessions(options.manager, options.store, this.projects, this.devices);
    const catchUp = async () => await options.catchUp?.();
    this.writing = new AppWriting({
      manager: options.manager,
      store: options.store,
      projects: this.projects,
      devices: this.devices,
      sessions: this.sessions,
      harnesses: () => (options.harnesses ?? ((machine) => harnessList({ state: "unknown" }, { models: [] }, { machine, secret: "" })))(this.machineName()),
      unlisted: (ids) => options.unlisted?.(ids, this.machineName()) ?? [],
      catchUp,
      lookFor: async (backend) => await options.lookFor?.(backend),
      env: options.env,
      canDecide: options.canDecide,
    });
    this.questions = new AppQuestions({
      manager: options.manager,
      projects: this.projects,
      devices: this.devices,
      nonces: this.nonces,
    });
    this.next = new AppNext({
      list: options.next ?? { forPhone: () => [], keep: () => false },
      devices: this.devices,
      catchUp,
    });
    options.manager.takeBackNumbers(() => this.dropNumbers());
    this.stopObserving = options.manager.observe((change) => {
      if (change.kind === "event" && change.event.kind === "permissions_changed") {
        const { from, to, by, deviceId, reason } = change.event.payload as PermissionsChangedPayload;
        this.devices.audit("permissions_changed", { deviceId, detail: { sessionId: change.sessionId, from, to, by, reason } });
      }
    });
    this.feed = new MachineFeed(options.manager, this.sessions, this.questions, this.projects, { intervalMs: options.machineFeedIntervalMs });
    this.pairings = new PairingBook({
      devices: this.devices,
      nonces: this.nonces,
      testMode: options.testMode,
      onChange: () => {
        void this.refresh();
      },
    });
  }

  /** Where the app listener serves now, or undefined while it does not. */
  get port(): number | undefined {
    return this.listeningPort;
  }

  /** Where the door for the home network listens now, or undefined while it does not. */
  get homePort(): number | undefined {
    return this.home?.port;
  }

  /**
   * The ways to this computer besides the address that a phone knows (decision record 0023). A relay is there also while the line to it
   * is down: a phone needs it when it is away, and hears nothing new then. The address in Tailscale is news to a phone that knows
   * another one: it was paired before the computer had this one.
   */
  ways(device?: DeviceRecord): Way[] {
    const { home } = this;
    const hosts = home?.hosts() ?? [];
    const tailnet = device?.address === undefined ? undefined : tailnetAddress(this.config());
    const ways: Way[] = home && hosts.length > 0 ? [{ kind: "home", hosts, port: home.port }] : [];
    if (tailnet !== undefined && tailnet !== device?.address) {
      const { hostname, port } = new URL(tailnet);
      ways.push({ kind: "tailnet", host: hostname, port: Number(port) });
    }
    return [...ways, ...this.relaysForPhones().map(({ way }) => way)];
  }

  /**
   * The present relay before the old one, because an app that keeps one relay takes the first. But while only the old one stands, the present
   * one would take that from a phone and give it nothing for it, as where the new relay is not started yet, or is closed to everybody.
   */
  private relaysForPhones(): Relay[] {
    const [present, old] = this.relays;
    const stands = ({ line }: Relay): boolean => line.state.state === "connected" || line.state.state === "here";
    return present && old && !stands(present) && stands(old) ? [old, present] : this.relays;
  }

  /** `ways` for an answer to this phone. Once that is out, the phone has heard of the relay that is first in it, or that there is none. */
  private waysFor(device: DeviceRecord, reply: Reply): Way[] {
    const relay = this.relaysForPhones()[0]?.address;
    reply.onSent((out) => {
      if (out) {
        this.note(() => this.devices.heardOf(device.id, relay));
      }
    });
    return this.ways(device);
  }

  /** Writes down what only the person at the computer reads. That it cannot be written now stops no phone. */
  private note(write: () => void): void {
    try {
      write();
    } catch (error) {
      this.log(`monadd: cannot note by which relay a phone comes: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** What this phone knows of the relays that monadd calls now, in their order. */
  relaysOf(deviceId: string): NonNullable<DeviceSummary["relays"]> {
    const heard = this.devices.get(deviceId)?.relay;
    return this.namedRelays().map((address) => {
      const cameAt = this.devices.cameThrough(deviceId, address);
      return { address, heard: address === heard, ...(cameAt === undefined ? {} : { cameAt }) };
    });
  }

  /** GET /v1/app/ways: what the person switched on, and how it stands. */
  waysNow(): WaysResponse {
    const [relay, relayBefore] = this.namedRelays().map((address) => this.relayNow(address));
    const ways = { ways: this.ways(), ...(relay ? { relay } : {}), ...(relayBefore ? { relayBefore } : {}) };
    if (this.home || !this.config()?.home) {
      return { home: this.home !== undefined, ...ways };
    }
    const closed = this.needed()
      ? ({ code: "cannot_open", error: this.homeError ?? this.listenError ?? "it is not running" } as const)
      : ({ code: "nobody_paired", error: "no phone is paired" } as const);
    return { home: true, ...ways, closed };
  }

  /** The relays that the person named, the present one first. Those whose lines are there, where app.json cannot be read now. */
  private namedRelays(): string[] {
    const relay = this.config()?.relay;
    const called = this.relays.map(({ address }) => address);
    if (this.lastConfigError !== undefined) {
      return called;
    }
    return [relay, this.relayBefore(relay, called)].filter((address) => address !== undefined);
  }

  /** The one that is called beside `relay`, the one in app.json. Where its file cannot be read it is the one that is `called` beside that now: only a person ends it. */
  private relayBefore(relay: string | undefined, called: readonly string[]): string | undefined {
    try {
      const noted = readRelayBefore(relay, relayBeforePath({ MONAD_HOME: dirname(this.options.configPath) }));
      this.lastBeforeError = undefined;
      this.relayHere ??= noted?.here;
      return noted?.before;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message !== this.lastBeforeError) {
        this.log(`monadd: cannot tell which relay was there before the present one: ${message}. Where monadd calls it now, it goes on. From the next start on it calls the present one only`);
        this.lastBeforeError = message;
      }
      return relay === this.presentRelay ? called.find((address) => address !== relay) : undefined;
    }
  }

  /** What is noted of the relay on this computer. That its file is refused changes where monadd calls, so it is said. */
  private notedHere(): RelayHere {
    const { note, refused } = relayHereFile(relayHerePath({ MONAD_HOME: dirname(this.options.configPath) }));
    if (refused !== undefined && refused !== this.lastHereError) {
      this.log(`monadd: ${refused}. So monadd looks for the relay on this computer as for any other one. monad relay install --here writes that file anew`);
    }
    this.lastHereError = refused;
    return note;
  }

  /** How the line to a relay stands that the person named. */
  private relayNow(address: string): RelayStanding {
    let keys = this.opening?.keys;
    // Who is paired or pairs knows those that the door answers with. In the minute behind the last one the file can have others
    // by now, and the next phone will know these.
    if (!keys || (this.devices.activeCount() === 0 && !this.pairings.canPair())) {
      try {
        keys = readAppKeys(this.keysPath) ?? keys;
      } catch {
        // What is wrong with the file is in the reason below: without it the app listener does not start either.
      }
    }
    const name = keys && relayName(keys.signKey);
    const down: Pick<RelayStanding, "state" | "error"> =
      this.devices.activeCount() > 0
        ? { state: "unreachable", error: this.relayErrors.get(address) ?? this.listenError ?? "it is not running" }
        : { state: "nobody_paired" };
    return { address, ...(name === undefined ? {} : { name }), ...(this.relays.find((relay) => relay.address === address)?.line.state ?? down) };
  }

  /** PUT /v1/app/ways: opens the door for the home network, or closes it with every connection through it. */
  async setHome(home: boolean): Promise<ControlAnswer> {
    try {
      saveAppWay({ home }, this.options.configPath);
    } catch (error) {
      return refusal(500, "app_config", error instanceof Error ? error.message : String(error));
    }
    await this.refresh();
    return { status: 200, body: this.waysNow() };
  }

  /**
   * PUT /v1/app/ways: keeps a line to the relay there, or to none, which ends every connection through any. `before` is the one that is called
   * beside it, and null none. Without a word about that it is the present one, because a phone that is out may know only that: it ends by
   * what a person does, and by nobody's clock. `calls` are those that were called when the person was asked: one that was
   * ended in between stays so, and one that was named in between stays too.
   */
  async setRelay(relay: string | null, before?: string | null, calls?: readonly string[]): Promise<ControlAnswer> {
    const named = this.namedRelays();
    const [present, old] = named;
    if (calls !== undefined && calls.join(" ") !== named.join(" ")) {
      return refusal(409, "relay_changed", "the relays that monadd calls are others by now than when this command began, so it changed nothing at monadd. Run it again");
    }
    // To call none needs no word from the database.
    const phones = relay === null ? [] : this.devices.active();
    let stays = before ?? undefined;
    if (relay !== null && before === undefined) {
      // Without a phone there is nobody who knows one.
      stays = relay === present ? old : phones.length > 0 ? present : undefined;
      const unaware = phones.filter((phone) => phone.relay !== present).length;
      if (relay !== present && relay !== old && old !== undefined && unaware > 0) {
        return refusal(
          409,
          "relay_still_needed",
          `monadd calls two relays already, and ${unaware === 1 ? "one phone has" : `${unaware} phones have`} heard of no later one than that at ${old}, which would be called no more`,
        );
      }
    }
    try {
      // The relay has to be told the computer's name, which comes from its keys. Paired phones know those that were there.
      if (relay !== null && phones.length === 0) {
        ensureAppKeys(this.keysPath);
      }
      saveAppRelays(relay, { before: stays === relay ? undefined : stays, here: this.relayHere }, this.options.configPath);
    } catch (error) {
      return refusal(500, "app_config", error instanceof Error ? error.message : String(error));
    }
    await this.refresh();
    const line = this.relays.find(({ address }) => address === relay)?.line;
    // The command can have changed before this who is at an address, this Mac or a server. So the one beside it looks again too.
    for (const other of this.relays.filter((each) => each.line !== line)) {
      void other.line.tryNow();
    }
    if (line) {
      const { promise: late, resolve } = Promise.withResolvers<void>();
      const timer = setTimeout(resolve, RELAY_FIRST_MS);
      await Promise.race([line.tryNow(), late]);
      clearTimeout(timer);
    }
    return { status: 200, body: this.waysNow() };
  }

  /** At monadd's start: listens when a device is paired already. */
  start(): Promise<void> {
    return this.refresh();
  }

  /**
   * Starts the listeners when a pairing or a paired device needs them, and stops them when nothing does. Runs one at a time.
   * What is in its way, a port that is taken or keys that cannot be read, is logged once, and it is tried again.
   */
  refresh(): Promise<void> {
    this.queue = this.queue.then(() => this.apply()).catch(() => {});
    return this.queue;
  }

  /** Where the phones and what they may are written down. */
  get database(): string {
    return resolve(this.options.dbPath);
  }

  /** What a phone calls this computer. */
  machineName(): string {
    const given = this.config()?.name;
    if (given !== undefined) {
      return given;
    }
    this.computerName ??= computerName();
    return this.computerName;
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
    const tailnet = tailnetAddress(config);
    if (tailnet === undefined && !config.home) {
      return NO_ADDRESS;
    }
    if (tailnet !== undefined && !this.options.testMode && !TailnetAddressSchema.safeParse(tailnet).success) {
      return refusal(
        409,
        "address_outside_tailnet",
        `the address for phones, ${tailnet}, does not end in .ts.net, and no phone takes a link with such a one; run \`monad device expose\` to set it again`,
      );
    }
    let keys: AppKeys;
    try {
      keys = ensureAppKeys(this.keysPath);
    } catch (error) {
      return refusal(500, "app_keys", error instanceof Error ? error.message : String(error));
    }
    this.forgetOtherKeys(keys);
    const address = tailnet ?? NO_TAILNET_ADDRESS;
    const opened = this.pairings.open(keys, address);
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
    if (this.opening && this.opening.keys.fingerprint !== keys.fingerprint) {
      // The file was exchanged under an open listener, which goes on answering with the keys that it began with.
      this.queue = this.queue.then(() => this.stop());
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
    const { home: door, listeningPort: appPort } = this;
    const { hosts, leftOut } = await hostsForCode(door?.hosts() ?? []);
    if (tailnet === undefined && hosts.length === 0) {
      const why = door ? "it is in no private network now" : `the door for the home network cannot open: ${this.homeError ?? "it is not running"}`;
      this.pairings.cancel(opened.opened.id, "no phone can reach this computer");
      return refusal(503, "home_unavailable", `no phone can reach this computer: ${why}`);
    }
    const { id, secret, expiresAt } = opened.opened;
    const { machineId } = config;
    const { signKey, agreeKey } = keys;
    const fields = { address, pairingId: id, secret, machineId, signKey, agreeKey };
    // Without home addresses it is the link that every app knows. Where the code has them, the link to copy is still that one.
    const home = door && hosts.length > 0 ? { hosts, port: door.port } : undefined;
    const body: OpenPairingResponse = {
      id,
      secret,
      machineId,
      address,
      expiresAt,
      link: proofPairingLink({ ...fields, ...(home ? { home } : {}) }),
      ...(home && tailnet !== undefined ? { pasteLink: proofPairingLink(fields) } : {}),
      ...(leftOut.length > 0 ? { leftOut } : {}),
      appPort,
    };
    return { status: 201, body };
  }

  pairingStatus(id: string): PairingStatus | undefined {
    return this.pairings.status(id);
  }

  /**
   * Revokes a device: its key stops working, its nonces go, its requests in flight are refused, and its streams end now.
   * Undefined when it is unknown or revoked already.
   */
  revoke(deviceId: string, by: "computer" | "self"): DeviceRecord | undefined {
    const device = this.devices.revoke(deviceId, by);
    if (!device) {
      return undefined;
    }
    this.endDevice(device);
    this.devices.audit(by === "self" ? "device_removed_self" : "device_revoked", {
      deviceId,
      detail: { name: device.name },
    });
    if (by === "computer") {
      this.stayForRemoved();
    }
    void this.refresh();
    return device;
  }

  /**
   * Has a session ask a person again (decision record 0018), for the computer and for every paired phone: nobody signs
   * that. First every open one-time number goes, also where the session asks already: a signed request that chooses
   * otherwise and that got stuck on its way must not arrive after this one and undo it, here or at another monadd on this
   * database. Whoever wants a session to ask calls this, never the manager, which does the same by itself only where a session
   * goes to another AI (SessionManager.takeBackNumbers). False when it asked already. Where the database is locked it
   * throws, and nothing says yes in the session from then on all the same.
   */
  askAgain(id: SessionId, by?: Answerer): boolean {
    let changed = false;
    try {
      this.dropNumbers();
    } finally {
      changed = this.options.manager.askAgain(id, by);
    }
    return changed;
  }

  /** Takes back every open one-time number of every phone, here and at another monadd on this database. */
  private dropNumbers(): void {
    this.nonces.dropOpen();
    this.devices.dropNumbers();
  }

  /** Takes the right to choose one of the two words from every phone, and ends it in every session, at once. */
  forbid(to: Unasked): { phones: DeviceRecord[]; sessions: number } {
    this.nonces.dropOpen();
    const phones = this.devices.forbid(to);
    return { phones, sessions: this.recheckPermissions() };
  }

  /** Why Claude Code cannot decide by itself on this computer now, whichever phone wants it. Empty where it can. */
  whyNoAuto(): Pick<AppPermissions, "autoRefused" | "autoDetail"> {
    const { canDecide, otherAddress } = this.options;
    const can = canDecide?.() ?? "not_available";
    return can === true ? {} : { autoRefused: can, ...(can === "changed_address" ? { autoDetail: otherAddress?.() } : {}) };
  }

  /** Ends it where the computer does not allow it any more (SessionManager.recheckPermissions). */
  recheckPermissions(): number {
    return this.options.manager.recheckPermissions();
  }

  /** The sessions in which something else than a person says yes. */
  notAsking(): NotAsking[] {
    const { manager, store } = this.options;
    this.recheckPermissions(); // The hour can have passed while the computer slept, and no timer ran.
    return store.sessionsNotAsking().flatMap((id) => {
      const { permissions, deviceId, until } = manager.permissionsOf(id);
      const by = deviceId === undefined ? undefined : this.devices.get(deviceId)?.name;
      return permissions === "ask" ? [] : [{ id, title: store.get(id)?.title ?? null, permissions, by: by ?? "a phone", until }];
    });
  }

  async close(): Promise<void> {
    this.closed = true;
    clearTimeout(this.retryTimer);
    this.pairings.close();
    this.writing.stop();
    await this.queue;
    await this.stop();
    this.feed.close();
    this.stopObserving();
    this.devices.close();
  }

  /** What a revocation ends, in the same step: none of the device's waiting messages runs after the revocation answered. */
  private endDevice({ id, pairingId }: DeviceRecord): void {
    this.options.manager.withdrawDevice(id);
    this.options.mixed?.revoke(id);
    this.options.onPhoneRemoved?.(id);
    this.nonces.forget(id);
    this.connections.endDevice(id, "revoked");
    if (pairingId !== undefined) {
      // Its phone asks under this id until it knows that it is paired.
      this.connections.endDevice(pairingId, "revoked");
    }
    this.streams.endDevice(id, "revoked");
    this.logStreams.endDevice(id, "revoked");
    this.recheckPermissions(); // What it chose goes with it.
  }

  /** The phones that know other keys of this computer take no answer made with these, so they are paired no longer. */
  private forgetOtherKeys(keys: AppKeys): void {
    for (const device of this.devices.forgetOtherKeys(keys.fingerprint)) {
      this.endDevice(device);
      this.devices.audit("device_revoked", {
        deviceId: device.id,
        detail: { name: device.name, reason: "this computer has other keys now" },
      });
    }
  }

  /**
   * Keeps the listener open until an answer is out that its phone would lose with it: the last one to a phone that is
   * paired no longer. That is over when the rest of its request was read, and never later than a body may take, which
   * the Reply sees to.
   */
  private waitForLastAnswer(reply: Reply): void {
    this.lastAnswers += 1;
    reply.onSent(() => {
      this.lastAnswers -= 1;
      setImmediate(() => void this.refresh());
    });
  }

  /**
   * The computer removed a phone. One that is not connected now hears of it only when it asks, and if it was the last one, and the
   * door went with it, it would see a computer that is not there. So every way that is open stays so for as long as behind a pairing
   * that ended without a device. The timer ends that whatever the clock says by then: somebody can have put it back.
   */
  private stayForRemoved(): void {
    this.stayNoLonger();
    const ms = this.options.removedKeptMs ?? PAIRING_KEPT_MS;
    const timer = setTimeout(() => {
      this.stayNoLonger();
      void this.refresh();
    }, ms);
    timer.unref?.();
    this.removed = { until: Date.now() + ms, timer };
  }

  private stayNoLonger(): void {
    clearTimeout(this.removed?.timer);
    this.removed = undefined;
  }

  /** What a stream of a device needs: its signs of life, its device checked at each, and its place among its kind. `relay` is where it came through. */
  private streamDeps(device: DeviceRecord, kind: StreamKind, relay: string | undefined): EventStreamDeps {
    const streams = kind === "machine" ? this.streams : this.logStreams;
    return {
      keepaliveMs: this.options.keepaliveMs ?? KEEPALIVE_MS,
      stillPaired: () => {
        const paired = this.devices.stillActive(device);
        if (!paired) {
          // Another process revoked it, and only a stream finds that out. That stream ends without a word, so the phone asks now, and
          // the minute begins here. Not for one that removed itself there, which had its answer, nor for one whose keys are gone,
          // which would take none.
          this.endDevice(device);
          if (this.devices.byRequestId(device.id)?.revokedBy === "computer") {
            this.stayForRemoved();
          }
          void this.refresh();
        }
        return paired;
      },
      seen: () => {
        this.devices.touch(device.id);
        this.cameThrough(device.id, relay);
      },
      track: (end) => {
        // The older ones may be on a connection that is dead, which monadd cannot see. Only the phone's own key opens a new one.
        streams.makeRoom(device.id, STREAM_CAPS[kind]);
        return streams.track(device.id, end);
      },
      waitingLimit: this.options.streamWaitingLimit,
      highWater: this.options.streamHighWater,
    };
  }

  private cameThrough(deviceId: string, relay: string | undefined): void {
    if (relay !== undefined) {
      this.note(() => this.devices.comesThrough(deviceId, relay));
    }
  }

  /** What the routes work with, for phones that come through the relay there, or past every relay. */
  private services(relay: string | undefined): AppServices {
    return {
      version: this.options.version,
      mixedEnabled: this.options.mixed !== undefined,
      machineName: () => this.machineName(),
      waysFor: (device, reply) => this.waysFor(device, reply),
      devices: this.devices,
      pairings: this.pairings,
      nonces: this.nonces,
      sessions: this.sessions,
      writing: this.writing,
      attachments: this.options.manager.attachments,
      questions: this.questions,
      next: this.next,
      recheckPermissions: () => this.recheckPermissions(),
      askAgain: (device, id) => this.askAgain(id, { kind: "device", deviceId: device.id, name: device.name }),
      openMachineStream: (reply, device, machineId) => {
        openMachineStream(reply, { machineId, deviceId: device.id }, this.feed, this.streamDeps(device, "machine", relay));
      },
      openLogStream: (reply, device, sessionId, after) => {
        openLogStream(
          reply,
          { manager: this.options.manager, store: this.options.store, id: sessionId, after },
          this.streamDeps(device, "log", relay),
        );
      },
      removeSelf: (device, reply) => {
        // Like a revocation, except that this request is answered first, so that ending the device's connections
        // does not refuse it.
        if (!this.devices.revoke(device.id, "self")) {
          reply.refuse("device_revoked");
          return;
        }
        this.devices.audit("device_removed_self", { deviceId: device.id, detail: { name: device.name } });
        this.waitForLastAnswer(reply);
        reply.json(200, { removed: true });
        this.endDevice(device);
      },
    };
  }

  /** Whether somebody can pair or is paired: only for them a listener starts. */
  private needed(): boolean {
    return !this.closed && (this.pairings.needsDoor() || this.devices.activeCount() > 0);
  }

  /** Whether what is open stays so for a phone that the computer removed a moment ago. Nothing opens for it. */
  private staysForRemoved(): boolean {
    return this.removed !== undefined && Date.now() < this.removed.until;
  }

  /**
   * Whether every phone that is paired no longer has its last answer, and none may still come for one. Asked anew for each
   * thing that closes: the computer can remove the last phone while a door opens, and that one has its minute on every way.
   */
  private allSaid(): boolean {
    return (this.lastAnswers === 0 || this.closed) && !this.staysForRemoved();
  }

  private async apply(): Promise<void> {
    const config = this.config();
    // A file that cannot be read now says nothing about the door for the home network: that stays as it is, and lets
    // nobody in without the machine's id in the file.
    const unread = this.lastConfigError !== undefined;
    // Both before all the rest, so that nothing which goes wrong there leaves one open.
    if (!unread && !config?.home) {
      await this.closeHome();
    }
    if (!unread) {
      await this.keepRelays(this.namedRelays());
    }
    if (!this.server && this.needed()) {
      const keys = this.readKeys();
      // Without keys every phone would be refused. With others than the phones know, none of them is paired any more.
      if (keys && this.needed()) {
        await this.listenNow(keys);
      }
    } else if (this.server && !this.needed() && this.allSaid()) {
      await this.stop();
      this.log("monadd: the app listener closed: no pairing is open and no device is paired");
    }
    if (this.opening && unread) {
      this.tryAgainLater();
    } else if (this.opening && config?.home && !this.home && this.needed()) {
      await this.openHome(this.opening);
    }
    // Only for phones that are paired, or may still hear that they are not: nobody pairs through it.
    if (this.relays.length > 0 && this.allSaid() && this.devices.activeCount() === 0) {
      await this.keepRelays([]);
    } else if (!unread) {
      const doors: Array<{ address: string; opening: Opening; door: RelayDoor }> = [];
      // Asked anew for each, because the last phone can go while a door opens.
      for (const address of this.namedRelays()) {
        if (this.opening && !this.relays.some((relay) => relay.address === address) && this.devices.activeCount() > 0) {
          const { opening } = this;
          const door = await this.openRelayDoor(opening, address);
          doors.push(...(door ? [{ address, opening, door }] : []));
        }
      }
      // Both lines begin at once: whose a relay on this computer is depends on what the other one finds.
      for (const { address, opening, door } of doors) {
        this.callRelay(opening, address, door);
      }
    }
  }

  private async closeHome(): Promise<void> {
    const { home } = this;
    this.homeError = undefined;
    if (home) {
      this.home = undefined;
      await home.close();
      this.log("monadd: the door for the home network closed");
    }
  }

  private async openHome(opening: Opening): Promise<void> {
    const { homeHost, homePort = HOME_DOOR_PORT } = this.options;
    try {
      const { port, close } = await this.openDirect(opening, homePort, homeHost ?? "0.0.0.0");
      // Asked for once: on a Mac another program says it.
      const name = homeHost === undefined ? localName() : undefined;
      this.home = { port, hosts: () => (homeHost === undefined ? homeHosts(name) : [homeHost]), close };
      this.homeError = undefined;
      this.log(`monadd: the door for the home network is open on port ${port}`);
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      const why = code === "EADDRINUSE" ? `port ${homePort} is in use by another program` : `port ${homePort} cannot be used (${code ?? "unknown error"})`;
      if (why !== this.homeError) {
        this.log(`monadd: the door for the home network cannot open: ${why}; monadd goes on without it`);
      }
      this.homeError = why;
      this.tryAgainLater();
    }
  }

  /** A listener with TLS and an app server of its own behind it (direct.ts). Nobody pairs at the one that `relay` leads to. */
  private async openDirect(opening: Opening, port: number, host: string, relay?: string): Promise<RelayDoor> {
    const server = this.appServer(opening, { direct: true, pairsNobody: relay !== undefined }, relay);
    const knows = (id: string) => this.devices.byRequestId(id) !== undefined || (relay === undefined && this.pairings.knows(id));
    try {
      const direct = createDirectDoor({ signPrivateKey: opening.keys.signPrivateKey, appPort: await server.listen(0), knows });
      return {
        port: await direct.listen(port, host),
        close: () => {
          direct.close();
          return server.close();
        },
      };
    } catch (error) {
      await server.close();
      throw error;
    }
  }

  /** Ends the lines to all relays but these, whose first is the present one from now on. */
  private async keepRelays(addresses: readonly string[]): Promise<void> {
    const ended = this.relays.filter(({ address }) => !addresses.includes(address));
    this.presentRelay = addresses[0] ?? this.presentRelay;
    this.relayHere = addresses.find((address) => address === this.relayHere);
    this.relays = addresses.flatMap((address) => this.relays.filter((relay) => relay.address === address));
    this.relayErrors.clear();
    for (const { address, close } of ended) {
      await close();
      this.log(`monadd: the line to the relay at ${address} ended`);
    }
  }

  /**
   * To everybody who comes through a relay belongs a door of its own, on 127.0.0.1: there they all have one address, and
   * with the door for the home network, or that of the other relay, they would share its places, for a flood on one side to take from the other.
   */
  private async openRelayDoor(opening: Opening, address: string): Promise<RelayDoor | undefined> {
    try {
      return await this.openDirect(opening, 0, "127.0.0.1", address);
    } catch (error) {
      this.relayErrors.set(address, `its door on this computer cannot open (${(error as NodeJS.ErrnoException).code ?? "unknown error"})`);
      this.tryAgainLater();
      return undefined;
    }
  }

  /** Keeps a line to the relay there, which leads to that door. */
  private callRelay({ keys: { signPrivateKey, signKey } }: Opening, address: string, door: RelayDoor): void {
    const [place, name] = [relayPlace(address) as RelayPlace, relayName(signKey)];
    const isOld = (): boolean => address !== this.presentRelay;
    // Asked each time, because the person can install it while monadd runs, or take it away.
    const noted = (): RelayHere => this.notedHere();
    const isHere = (): boolean => noted().relay === address;
    const isServers = (): boolean => {
      const { relay, servers = [] } = noted();
      return relay !== address && servers.some((server) => server.address === address);
    };
    const jobAt = (): string | undefined => {
      const { relay, next } = noted();
      const jobs = relay === address || next === address ? [] : [relay, next].map((each) => relayPlace(each ?? ""));
      return jobs.find((job) => job?.port === place.port)?.host;
    };
    let said = "";
    const line = openRelayLine({
      place,
      signPrivateKey,
      doorPort: door.port,
      other: () => this.relays.find((relay) => relay.address !== address)?.line,
      ownsHere: () => (this.relayHere ?? this.presentRelay) === address,
      isHere,
      isServers,
      jobAt,
      onChange: ({ state, error }) => {
        this.relayHere = state === "here" ? address : this.relayHere;
        const line = `the line to the relay at ${address}`;
        // The old one is to go anyway, so why it does not answer is no news, and it has one sentence for all reasons.
        const old = `the old relay at ${address} does not answer. monadd goes on calling it, for phones that know only that one`;
        const now = {
          connected: `${line} stands`,
          here: `${line} stands. It runs on this computer${isHere() ? "" : ", and was not found at that address from here"}`,
          refused: isOld() ? old : `${line} is refused: it has to run with --allow ${name}. monadd tries again`,
          unreachable: isOld() ? old : `${line} does not stand: ${error}. monadd tries again`,
          trying: "",
        }[state];
        // Only what is new: a relay that is away for a night is one line.
        if (now !== said) {
          this.log(`monadd: ${now}`);
        }
        said = now;
      },
    });
    this.relays.push({
      address,
      way: { kind: "relay", ...place, name },
      line,
      close: () => {
        line.close();
        return door.close();
      },
    });
    this.relays.sort((a, b) => Number(a.address !== this.presentRelay) - Number(b.address !== this.presentRelay));
    this.relayErrors.delete(address);
  }

  /** The machine's keys. Undefined, and one log line, when paired phones wait for a file that is gone or refused. */
  private readKeys(): AppKeys | undefined {
    let why = `${this.keysPath}, which holds this computer's keys, is missing: put it back, or pair every phone again`;
    try {
      const keys = readAppKeys(this.keysPath);
      if (keys) {
        this.forgetOtherKeys(keys);
        return keys;
      }
    } catch (error) {
      why = error instanceof Error ? error.message : String(error);
    }
    this.cannotStart(why);
    return undefined;
  }

  private cannotStart(why: string): void {
    if (why !== this.listenError) {
      this.log(`monadd: the app listener cannot start: ${why}; monadd goes on without it`);
    }
    this.listenError = why;
    this.tryAgainLater();
  }

  private tryAgainLater(): void {
    if (this.retryTimer === undefined && !this.closed) {
      this.retryTimer = setTimeout(() => {
        this.retryTimer = undefined;
        void this.refresh();
      }, this.options.retryMs ?? RETRY_MS);
      this.retryTimer.unref?.();
    }
  }

  private appServer({ keys, book }: Opening, way: Pick<AppServerOptions, "direct" | "pairsNobody"> = {}, relay?: string): AppServer {
    return createAppServer({
      routes: this.options.routes ?? [...APP_ROUTES, ...(this.options.mixed?.routes ?? [])],
      services: this.services(relay),
      config: () => this.config(),
      keys,
      door: book,
      ...way,
      testMode: this.options.testMode,
      limiter: this.limiter,
      connections: this.connections,
      onLastAnswer: (reply) => this.waitForLastAnswer(reply),
      onPhone: (deviceId) => {
        this.options.onPhone?.(deviceId);
        this.cameThrough(deviceId, relay);
      },
      requestTimeoutMs: this.options.requestTimeoutMs,
      provenTimeoutMs: this.options.provenTimeoutMs,
      log: this.log,
    });
  }

  private async listenNow(keys: AppKeys): Promise<void> {
    const opening = { keys, book: new OpenDoor() };
    const server = this.appServer(opening);
    try {
      const port = await server.listen(this.options.port);
      this.server = server;
      this.opening = opening;
      this.listeningPort = port;
      this.listenError = undefined;
      clearTimeout(this.retryTimer);
      this.retryTimer = undefined;
      this.log(`monadd: the app listener serves on http://127.0.0.1:${port}`);
      this.options.onListening?.(port);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      this.cannotStart(
        code === "EADDRINUSE"
          ? `port ${this.options.port} on 127.0.0.1 is in use by another program`
          : `127.0.0.1:${this.options.port} cannot be used (${code ?? "unknown error"})`,
      );
    }
  }

  private async stop(): Promise<void> {
    const { server, home, relays } = this;
    this.stayNoLonger();
    if (!server) {
      return;
    }
    this.server = undefined;
    this.opening = undefined;
    this.home = undefined;
    this.homeError = undefined;
    this.relays = [];
    this.relayErrors.clear();
    this.listeningPort = undefined;
    this.streams.endAll("closed");
    this.logStreams.endAll("closed");
    this.connections.endAll("closed");
    await Promise.all([server.close(), home?.close(), ...relays.map((relay) => relay.close())]);
    this.options.onListening?.(undefined);
  }
}

function refusal(status: number, code: string, error: string): ControlAnswer {
  return { status, body: { error, code } };
}

/** The address at which the app listener is published in the person's Tailscale network now. */
const tailnetAddress = (config: AppConfig | undefined): string | undefined => (config?.withdrawn ? undefined : config?.address);

const NO_ADDRESS = refusal(409, "no_address", "no phone can reach this computer yet; run `monad device expose --home` first, or `monad device expose` for Tailscale");
