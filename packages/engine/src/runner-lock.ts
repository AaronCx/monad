import { constants, Database } from "bun:sqlite";
import { lstatSync, mkdirSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// POSIX may drop a process's locks on an inode when it closes any descriptor for that inode.
// Require two independent files there so one accidental open and close cannot prove an exit.
const LOCK_COUNT = process.platform === "win32" ? 1 : 2;

/** The random name of one file of a proof. */
const idOf = (part: string): string => part.split(":", 1)[0] ?? "";

/**
 * What a claim's lock says of its runner: "held" is alive, "released" is gone, and "unknown" says nothing (a file
 * that is missing, was replaced or touched, or cannot be read), so the caller has to look at the process.
 */
export type LockState = "held" | "released" | "unknown";

/** A file-backed ordinary store holds these locks for all its turns. A reused pid cannot inherit them. */
export class RunnerLock {
  private held?: { pid: number; proof: string; files: Database[] };
  private disabled = false;
  private readonly dir: string;

  constructor(root: string) {
    this.dir = join(realpathSync(root), "session-runners");
  }

  get proof(): string | undefined {
    return this.held?.proof;
  }

  acquire(pid: number): string | null {
    if (this.held) return this.held.pid === pid ? this.held.proof : null;
    if (this.disabled) return null;

    const files: Database[] = [];
    const proofs: string[] = [];
    try {
      mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      for (let i = 0; i < LOCK_COUNT; i++) {
        const { db, proof } = this.create(pid);
        files.push(db);
        proofs.push(proof);
      }
      const proof = proofs.join(",");
      this.held = { pid, proof, files };
      return proof;
    } catch {
      // A directory that cannot hold the locks can still use pid-only ownership.
      this.disabled = true;
      for (const db of files) db.close();
      for (const proof of proofs) this.removeFile(proof);
      return null;
    }
  }

  private create(pid: number): { db: Database; proof: string } {
    let db: Database | undefined;
    let created: string | undefined;
    try {
      const id = crypto.randomUUID();
      const file = this.path(id);
      writeFileSync(file, "", { flag: "wx", mode: 0o600 });
      created = this.identity(file, id).key;
      db = new Database(file, constants.SQLITE_OPEN_READWRITE | constants.SQLITE_OPEN_NOFOLLOW);
      // A WAL reader can see a committed row through a writer's lock. Use rollback mode instead.
      if (db.query<{ journal_mode: string }, []>("PRAGMA journal_mode = DELETE").get()?.journal_mode !== "delete") {
        throw new Error("no rollback journal");
      }
      db.exec("CREATE TABLE runner (id TEXT NOT NULL, pid INTEGER NOT NULL)");
      db.query("INSERT INTO runner VALUES (?, ?)").run(id, pid);
      db.exec("BEGIN EXCLUSIVE");
      const { key, proof } = this.identity(file, id);
      if (key !== created) throw new Error("runner file changed");
      return { db, proof };
    } catch (error) {
      db?.close();
      if (created) this.removeFile(created, true);
      throw error;
    }
  }

  /** Every file must prove release, and one lock that is still held proves the opposite. */
  state(proof: string, pid: number): LockState {
    if (typeof proof !== "string" || proof.length > 512) return "unknown";
    const parts = proof.split(",");
    // Never open a file of our own again: closing it could drop this process's POSIX locks.
    if (this.held && parts.some((part) => this.held?.proof.split(",").some((own) => idOf(own) === idOf(part)))) return "held";
    if (parts.length !== LOCK_COUNT || new Set(parts).size !== LOCK_COUNT) return "unknown";
    const states = parts.map((part) => this.read(part, pid));
    if (states.includes("held")) return "held";
    return states.every((state) => state === "released") ? "released" : "unknown";
  }

  private read(proof: string, pid: number): LockState {
    let db: Database | undefined;
    try {
      const id = idOf(proof);
      const file = this.path(id);
      const before = this.identity(file, id).proof;
      db = new Database(file, constants.SQLITE_OPEN_READONLY | constants.SQLITE_OPEN_NOFOLLOW);
      db.exec("PRAGMA busy_timeout = 0; PRAGMA trusted_schema = OFF; PRAGMA query_only = ON");
      if (db.query<{ journal_mode: string }, []>("PRAGMA journal_mode").get()?.journal_mode !== "delete") return "unknown";
      const row = db.query<{ id: string; pid: number }, []>("SELECT id, pid FROM runner").get();
      const same = before === proof && this.identity(file, id).proof === proof;
      return same && row?.id === id && row.pid === pid ? "released" : "unknown";
    } catch (error) {
      // Only its runner locks a file of this random name, also after something else touched the file.
      return (error as { code?: string }).code === "SQLITE_BUSY" ? "held" : "unknown";
    } finally {
      db?.close();
    }
  }

  /** For good: a lock that a late turn took afterwards would stay open, and on Windows its folder with it. */
  close(): void {
    this.disabled = true;
    for (const db of this.held?.files ?? []) db.close();
    this.held = undefined;
  }

  /** Only after the last reference to a released lock is gone. Never sweep the directory. */
  remove(proof: string): void {
    for (const part of proof.split(",")) this.removeFile(part);
  }

  private removeFile(proof: string, unpublished = false): void {
    try {
      const id = idOf(proof);
      const file = this.path(id);
      const identity = this.identity(file, id);
      if ((unpublished ? identity.key : identity.proof) === proof) unlinkSync(file);
    } catch {
      // Another recovery can have removed it already. Cleanup cannot undo a committed recovery.
    }
  }

  private path(id: string): string {
    if (!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(id)) {
      throw new Error("invalid runner id");
    }
    const dir = lstatSync(this.dir);
    if (!dir.isDirectory() || (process.platform !== "win32" && (dir.uid !== process.getuid?.() || (dir.mode & 0o077) !== 0))) {
      throw new Error("unsafe runner directory");
    }
    return join(this.dir, `${id}.db`);
  }

  // Do not open a separate descriptor for this check: closing it could drop this process's POSIX locks.
  private identity(file: string, id: string) {
    const info = lstatSync(file, { bigint: true });
    if (
      !info.isFile() || info.nlink !== 1n || info.size > 131072n ||
      (process.platform !== "win32" && (info.uid !== BigInt(process.getuid?.() ?? -1) || (info.mode & 0o077n) !== 0n))
    ) {
      throw new Error("unsafe runner file");
    }
    // Without the device: macOS can number a volume anew at every start.
    const key = `${id}:${info.ino}`;
    // A hard link can have come and gone since the lock was taken. On POSIX even closing a
    // different descriptor for that inode can have dropped the lock. A changed ctime rules it out.
    return { key, proof: process.platform === "win32" ? key : `${key}:${info.ctimeNs}` };
  }
}
