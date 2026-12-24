import { others } from "../../src/native/ollama.ts";
import { behindKeys } from "../../src/native/provider.ts";
import { kinds } from "../../src/native/servers.ts";

/**
 * For afterEach. All test files of one run share what monad remembers of an address, and Linux soon gives a port of one test to the
 * server of another. That one would then be asked first for what the other was.
 */
export function forgetServers(): void {
  for (const memory of [others, behindKeys, kinds]) {
    memory.clear();
  }
}
