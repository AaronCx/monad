import { BY_ITSELF_FLAG } from "@aaroncx/engine/by-itself";

/** What the finished monadd begins with. Where Windows starts it by itself, that first program stays, so it does not load the daemon. */
if (process.argv.length === 3 && process.argv[2] === BY_ITSELF_FLAG) {
  process.exit(await (await import("./by-itself.ts")).runByItself());
}
await import("./main.ts");
