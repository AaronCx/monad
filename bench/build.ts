/**
 * Compiles the monad CLI for the task containers.
 *
 *     bun bench/build.ts               # the current commit; refuses a dirty tree
 *     bun bench/build.ts --ref <rev>   # any commit, for a baseline next to a change
 *
 * It builds from an export of the commit, never from the working tree, so the
 * commit in a result row is what ran. The dirty check is for the person: an
 * uncommitted edit would silently not be in the binary.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type BuildManifest, DIST_DIR, TARGETS, readManifest } from "./lib/builds.ts";
import { BENCH_DIR } from "./lib/suites.ts";

const REPO = join(BENCH_DIR, "..");

function run(command: string[], cwd: string): string {
  const result = Bun.spawnSync(command, { cwd, stdout: "pipe", stderr: "pipe" });
  if (!result.success) {
    throw new Error(`${command.slice(0, 3).join(" ")} failed (${result.exitCode}): ${result.stderr.toString().trim()}`);
  }
  return result.stdout.toString();
}

function commitToBuild(args: string[]): string {
  if (args.length === 2 && args[0] === "--ref") {
    return run(["git", "rev-parse", "--verify", "--end-of-options", `${args[1]}^{commit}`], REPO).trim();
  }
  if (args.length > 0) throw new Error("usage: bun bench/build.ts [--ref <rev>]");
  // bench/ is not part of the CLI, and a run writes its results there.
  const dirty = run(["git", "status", "--porcelain", "--", ".", ":(exclude)bench"], REPO);
  if (dirty !== "") throw new Error(`uncommitted changes would not be in the binary; commit them first:\n${dirty}`);
  return run(["git", "rev-parse", "HEAD"], REPO).trim();
}

function build(commit: string): void {
  const final = join(DIST_DIR, commit);
  if (readManifest(final)) {
    console.log(`build: ${commit} is built already`);
    return;
  }
  const work = mkdtempSync(join(tmpdir(), "monad-bench-build-"));
  try {
    const source = join(work, "source");
    mkdirSync(source);
    run(["git", "archive", "--format=tar", "-o", join(work, "source.tar"), commit], REPO);
    run(["tar", "-xf", join(work, "source.tar"), "-C", source], work);
    run([process.execPath, "install", "--frozen-lockfile"], source);

    mkdirSync(DIST_DIR, { recursive: true });
    // Built beside its final place and renamed, so a killed build leaves no
    // directory that looks finished.
    const staging = mkdtempSync(join(DIST_DIR, ".build-"));
    try {
      const main = "apps/cli/src/main.ts";
      const bundle = join(work, "bundle.js");
      run([process.execPath, "build", "--target=bun", "--minify", "--outfile", bundle, main], source);
      const sha256 = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
      const manifest: BuildManifest = { commit, code: sha256(bundle), bun: Bun.version, binaries: {} };
      for (const [name, target] of Object.entries(TARGETS)) {
        const outfile = join(staging, name);
        run(
          [process.execPath, "build", "--compile", `--target=${target}`, "--outfile", outfile, main],
          source,
        );
        manifest.binaries[name] = { sha256: sha256(outfile), bytes: statSync(outfile).size };
        console.log(`build: ${name} ${(manifest.binaries[name].bytes / 1e6).toFixed(0)} MB`);
      }
      writeFileSync(join(staging, "build.json"), `${JSON.stringify(manifest, null, 2)}\n`);
      if (existsSync(final)) rmSync(final, { recursive: true });
      renameSync(staging, final);
    } finally {
      rmSync(staging, { recursive: true, force: true });
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  console.log(`build: bench/dist/${commit}`);
}

try {
  build(commitToBuild(process.argv.slice(2)));
} catch (error) {
  console.error(`build: ${(error as Error).message}`);
  process.exit(1);
}
