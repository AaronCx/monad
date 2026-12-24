import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { refuseProxy } from "@aaroncx/engine";
import { z } from "zod";
import { ModelsSchema, type OpencodeModel } from "./models.ts";
import { inTurn } from "./run.ts";
import { type OpencodeStart, type OpencodeStartOptions, prepareOpencodeStart } from "./start.ts";

/**
 * What monad has opencode do without a session: in an empty folder, and with no way to any other computer. opencode asks some
 * providers for their models by itself as soon as it runs (home.ts), and nobody chose that they hear of a look.
 */

export interface AskOptions extends Pick<OpencodeStartOptions, "env" | "passedOn" | "machine" | "gateProgram" | "provider" | "connect" | "proxy"> {
  /** It may go where it wants: for a sign-in, of which the provider has to hear. */
  isOnline?: boolean;
  signal: AbortSignal;
}

/** Makes an opencode ready that reaches nobody, and takes everything of it away again after `work`. */
export async function askOpencode<T>(options: AskOptions, work: (start: OpencodeStart) => Promise<T>): Promise<T> {
  const folder = realpathSync.native(mkdtempSync(join(tmpdir(), "monad-opencode-ask-")));
  // In place of a proxy, and it lets everybody go. opencode takes that for a network that is down, and goes by what it brings.
  const nowhere = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data: (socket) => void socket.end() } });
  let start: OpencodeStart | undefined;
  try {
    start = await prepareOpencodeStart({ ...options, cwd: folder, proxy: options.proxy ?? (options.isOnline ? undefined : `http://127.0.0.1:${nowhere.port}`) });
    return await work(start);
  } finally {
    start?.dispose();
    nowhere.stop(true);
    rmSync(folder, { recursive: true, force: true });
  }
}

const PartsSchema = z.object({ data: z.array(z.unknown()) });

/** Between two questions to a server that is not ready yet. It takes about seven tenths of a second. */
const PAUSE_MS = 25;

/**
 * Every model that opencode has with the sign-ins that it keeps, as its own server tells them: the server that opencode itself starts
 * for each session. It runs only for this.
 */
export async function modelsOf({ command: [program = ""], startIn, env }: OpencodeStart, own: AskOptions["env"], signal: AbortSignal): Promise<OpencodeModel[]> {
  return await inTurn(own, signal, async () => {
    signal.throwIfAborted();
    const password = crypto.randomUUID();
    const server = Bun.spawn([program, "serve", "--stdio", "--port", "0"], {
      cwd: startIn,
      env: { ...env, OPENCODE_PASSWORD: password },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "ignore",
      signal,
      killSignal: "SIGKILL",
    });
    try {
      const { url } = JSON.parse(await firstLine(server.stdout)) as { url: string };
      refuseProxy(url);
      const headers = { authorization: `Basic ${btoa(`opencode:${password}`)}` };
      const get = async <S extends z.ZodType>(path: string, shape: S): Promise<z.infer<S>> => {
        const answer = await fetch(new URL(path, url), { headers, signal });
        if (!answer.ok) {
          throw new Error(`opencode's own server answered ${answer.status} at ${path}`);
        }
        return shape.parse(await answer.json());
      };
      // Until its parts are there it says that it has no models.
      while ((await get("/api/plugin", PartsSchema)).data.length === 0) {
        await Bun.sleep(PAUSE_MS);
      }
      return (await get("/api/model", ModelsSchema)).data;
    } finally {
      server.stdin.end(); // It ends with that.
      await server.exited;
    }
  });
}

async function firstLine(stream: ReadableStream<Uint8Array>): Promise<string> {
  const decoder = new TextDecoder();
  let text = "";
  for await (const chunk of stream) {
    text += decoder.decode(chunk, { stream: true });
    const [line, ...rest] = text.split("\n");
    if (rest.length > 0) {
      return line as string;
    }
  }
  throw new Error("opencode's own server ended before it said where it listens");
}
