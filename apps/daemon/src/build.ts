import { join } from "node:path";
import "./check-bun.ts";

/**
 * Makes the monadd that people run, in dist or where the first word says. For Windows it is a program without a console: one with a console
 * opens a window of its own wherever Windows starts it by itself (decision record 0022). Only a Bun on Windows takes that flag.
 */
const [outfile = "dist/monadd"] = process.argv.slice(2);
const args = ["--compile", "--no-compile-autoload-bunfig", "--no-compile-autoload-dotenv", ...(process.platform === "win32" ? ["--windows-hide-console"] : [])];
const { exited } = Bun.spawn([process.execPath, "build", ...args, "--outfile", outfile, "src/start.ts"], {
  cwd: join(import.meta.dir, ".."),
  stdio: ["ignore", "inherit", "inherit"],
});
process.exit(await exited);
