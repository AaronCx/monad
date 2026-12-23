/**
 * Loaded into a monadd, or a `monad exec`, of a test before anything of its own (BUN_OPTIONS=--preload=...): a request to
 * a company's own address goes to the fake server that MONAD_TEST_COMPANIES names for it, as JSON
 * {"https://...": "http://127.0.0.1:..."}.
 * Any other request that would leave this computer fails.
 */
const fakes = JSON.parse(process.env.MONAD_TEST_COMPANIES ?? "{}") as Record<string, string>;
const real = globalThis.fetch;

globalThis.fetch = Object.assign(
  async (input: string | URL | Request, init?: RequestInit) => {
    const { origin, hostname, pathname } = new URL(input instanceof Request ? input.url : input);
    const fake = fakes[origin];
    if (fake === undefined && hostname !== "127.0.0.1") {
      throw new Error(`the test would have asked ${origin}`);
    }
    return await real(fake === undefined ? input : `${fake}${pathname}`, init);
  },
  { preconnect: () => {} },
);
