import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import {
  OPENCODE_PASSED_ON,
  OPENCODE_PROGRAMS,
  OPENCODE_VERSION,
  opencodeUnavailable,
  requireOpencodeAsPinned,
  resolveOpencode,
} from "../../src/opencode/program.ts";
import { setUpCommand } from "../../src/vendor-folder.ts";

let root: string;
beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "monad-opencode-program-")));
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** A folder with a package as npm puts it there. */
function packageAt(name: string, version: string, kind = "linux-x64", file = "opencode"): string {
  const at = join(root, name);
  const folder = join(at, "node_modules/@opencode", `cli-${kind}`);
  mkdirSync(join(folder, "bin"), { recursive: true });
  writeFileSync(join(folder, "package.json"), JSON.stringify({ name: `@opencode/cli-${kind}`, version }));
  writeFileSync(join(folder, "bin", file), "a program");
  return at;
}

const find = (roots: string[], platform = "linux", arch = "x64") => resolveOpencode({ MONAD_HOME: join(root, "state") }, roots, platform, arch);
const errorOf = (promise: Promise<unknown>): Promise<string> => promise.then(() => "none", (error: Error) => error.message);

test("the pinned program is found in the package of its kind of computer", () => {
  const at = packageAt("right", OPENCODE_VERSION);
  expect(find([join(root, "nothing"), at])).toBe(join(at, "node_modules/@opencode/cli-linux-x64/bin/opencode"));
  const windows = packageAt("windows", OPENCODE_VERSION, "windows-x64", "opencode.exe");
  expect(find([windows], "win32")).toBe(join(windows, "node_modules/@opencode/cli-windows-x64/bin/opencode.exe"));
});

test("no other version is started, and the sentence says how to set up the right one", () => {
  const setUp = `Set it up once with: ${setUpCommand([`@opencode/cli-linux-x64@${OPENCODE_VERSION}`], { MONAD_HOME: join(root, "state") }, "linux")}`;
  const older = packageAt("older", "2.6.6");
  expect(() => find([older])).toThrow(
    `monad starts only opencode ${OPENCODE_VERSION}, and found only 2.6.6 at ${join(older, "node_modules/@opencode/cli-linux-x64")}. ${setUp}`,
  );
  expect(() => find([join(root, "nothing")])).toThrow(`monad starts only opencode ${OPENCODE_VERSION}. ${setUp}`);
  // The right version, for another kind of computer, and a kind that there is none for.
  expect(() => find([packageAt("other", OPENCODE_VERSION)], "darwin", "arm64")).toThrow(`monad starts only opencode ${OPENCODE_VERSION}. `);
  expect(() => find([packageAt("none", OPENCODE_VERSION)], "freebsd")).toThrow(`There is no opencode ${OPENCODE_VERSION} for this kind of computer (freebsd-x64).`);
});

test("a package that was fetched only in part is none, and the sentence says how to get it", () => {
  for (const [name, half] of [["no-manifest", undefined], ["half-manifest", '{ "name": "@opencode/cli-linux-x64", "vers']] as const) {
    const at = packageAt(name, OPENCODE_VERSION);
    const manifest = join(at, "node_modules/@opencode/cli-linux-x64/package.json");
    rmSync(manifest);
    if (half !== undefined) {
      writeFileSync(manifest, half);
    }
    expect(() => find([at])).toThrow(`monad starts only opencode ${OPENCODE_VERSION}. Set it up once with: `);
    // And one that is whole further on is taken.
    expect(find([at, join(root, "right")])).toContain(join(root, "right"));
  }
});

test("a program with other bytes is not started, whatever its package says of itself", async () => {
  const at = find([packageAt("changed", OPENCODE_VERSION)]);
  expect(await errorOf(requireOpencodeAsPinned(at, "linux", "x64"))).toBe(
    `The opencode at ${at} is not the program that monad was tested with: its bytes differ from those of opencode ${OPENCODE_VERSION}. So monad does not start it. Take that folder away and set opencode up again.`,
  );
});

test("the versions of the code are those that are installed for the tests, here and in CI, and the bytes are the pinned ones", async () => {
  const { optionalDependencies } = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
  expect(optionalDependencies).toEqual(Object.fromEntries(Object.values(OPENCODE_PROGRAMS).map(({ name }) => [name, OPENCODE_VERSION])));
  const program = resolveOpencode();
  expect(basename(program)).toBe(process.platform === "win32" ? "opencode.exe" : "opencode");
  await requireOpencodeAsPinned(program);
  // A second look at the same file reads nothing, and one at a file that changed since does.
  const copy = join(root, "copy");
  symlinkSync(program, copy);
  await requireOpencodeAsPinned(copy);
  rmSync(copy);
  writeFileSync(copy, "another");
  expect(await errorOf(requireOpencodeAsPinned(copy))).toContain("its bytes differ");
}, 60_000);

test("opencode is available only where the tests of this folder have passed", () => {
  const sentence = "opencode is not available here: on this kind of computer, monad's tests have not shown yet that opencode asks before everything it does.";
  expect(opencodeUnavailable("linux", "x64", ["linux-x64"])).toBeUndefined();
  expect(opencodeUnavailable("linux", "arm64", ["linux-x64"])).toBe(sentence);
  // By the list as it is: Windows stays out (decision record 0021).
  expect(opencodeUnavailable("win32", "x64")).toBe(sentence);
  expect(opencodeUnavailable()).toBe(OPENCODE_PASSED_ON.includes(`${process.platform}-${process.arch}`) ? undefined : sentence);
  expect(OPENCODE_PASSED_ON.filter((kind) => !(kind in OPENCODE_PROGRAMS))).toEqual([]);
  expect(dirname(find([join(root, "right")]))).toContain("@opencode");
});
