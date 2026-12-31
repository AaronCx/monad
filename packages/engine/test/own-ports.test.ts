import { afterEach, expect, test } from "bun:test";
import { connect } from "node:net";
import { agent } from "@agentclientprotocol/sdk";
import { type AcpHttpServer, createAcpHttpServer } from "../src/transport/index.ts";

/**
 * An agent lives on when monadd closes a port or ends. On Windows it used to keep that port, because Bun lets every program
 * that it starts inherit its listeners.
 */

let cleanups: Array<() => Promise<unknown> | unknown> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
  cleanups = [];
});

const master = (): AcpHttpServer => createAcpHttpServer(agent({ name: "own-ports-test" }), { authToken: "t".repeat(64) });

/** A program as agents are started. */
function startProgram() {
  const program = Bun.spawn([process.execPath, "-e", "setTimeout(() => {}, 60_000)"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  cleanups.push(() => {
    program.kill();
    return program.exited;
  });
  return program;
}

const accepts = (port: number): Promise<boolean> =>
  new Promise((resolve) => {
    const socket = connect(port, "127.0.0.1", () => {
      socket.destroy();
      resolve(true);
    });
    socket.on("error", () => resolve(false));
  });

test("a program that was started meanwhile does not keep a port that is closed, and it can be opened again", async () => {
  const first = master();
  const opened = first.listen(0);
  // Already here: the port is there a moment before anybody hears of it.
  const early = startProgram();
  const { port } = await opened;
  expect(await accepts(port)).toBe(true);
  const program = startProgram();
  await first.close();
  expect(await accepts(port)).toBe(false);
  const second = master();
  cleanups.push(() => second.close());
  expect((await second.listen(port)).port).toBe(port);
  expect([early.exitCode, program.exitCode]).toEqual([null, null]);
});
