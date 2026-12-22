import { bunIsTooOld, OLDEST_BUN } from "./bun-version.ts";

/**
 * Runs before every `bun build --compile` of the package scripts: a program carries the Bun that built it. That is the
 * first bun on PATH, also when the root's `bun run build` was started with another one: turbo looks there. Without a node
 * on PATH it is the one that was started, because bun then puts itself in front.
 */
if (bunIsTooOld(Bun.version)) {
  console.error(
    `monad is not built with Bun ${Bun.version} (${process.execPath}): the HTTP server of a Bun older than ${OLDEST_BUN} is not safe to use, so install Bun ${OLDEST_BUN} or later, put it first on your PATH, and start the build with it.`,
  );
  process.exit(1);
}
