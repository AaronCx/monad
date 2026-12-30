import { dlopen } from "bun:ffi";

/** Handles are multiples of four, and Windows gives the low ones out first. */
const HANDLES_END = 1 << 17;
const HANDLE_FLAG_INHERIT = 1;

/** Once for the whole process: Bun gives nothing back of what it loads for this. */
let loaded: ReturnType<typeof load> | undefined;

/** The handles that a program gets which is started now, and how one is kept from it. */
function load() {
  const { symbols } = dlopen("kernel32.dll", {
    GetHandleInformation: { args: ["u64", "ptr"], returns: "i32" },
    SetHandleInformation: { args: ["u64", "u32", "u32"], returns: "i32" },
  });
  const flags = new Uint32Array(1);
  return {
    list(): Set<number> {
      const found = new Set<number>();
      for (let handle = 4; handle < HANDLES_END; handle += 4) {
        if (symbols.GetHandleInformation(handle, flags) !== 0 && ((flags[0] as number) & HANDLE_FLAG_INHERIT) !== 0) {
          found.add(handle);
        }
      }
      return found;
    },
    keep(handle: number): void {
      symbols.SetHandleInformation(handle, HANDLE_FLAG_INHERIT, 0);
    },
  };
}

/** Undefined where nothing is inherited, or where Bun cannot ask Windows, as on ARM. */
function inheritable(): Set<number> | undefined {
  if (process.platform !== "win32") {
    return undefined;
  }
  try {
    loaded ??= load();
    return loaded.list();
  } catch {
    return undefined;
  }
}

/**
 * Opens a port that no program gets which monadd starts later. On Windows Bun marks the socket of a listener as one that
 * programs inherit (1.3.14, for node:net, node:tls, node:http and Bun.serve alike). An agent that lives on when the port is
 * closed then keeps it open: who connects waits for ever, and the port cannot be opened again. Other systems need nothing.
 *
 * Bun makes the socket as `listen` is called and says so a moment later, so the mark goes at once: nothing can start in
 * between. Where Windows does not let monad do that, the port opens all the same, as it would without this.
 */
export function withOwnPort<T>(listen: () => Promise<T>): Promise<T> {
  const before = inheritable();
  const opened = listen();
  if (before) {
    for (const handle of inheritable() ?? []) {
      if (!before.has(handle)) {
        loaded?.keep(handle);
      }
    }
  }
  return opened;
}
