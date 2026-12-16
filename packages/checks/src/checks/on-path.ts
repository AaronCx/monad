/**
 * True when `binary` resolves on PATH the way the OS would run it. On Windows
 * a tool on PATH is `pyright.cmd` or `mypy.exe`, never a file named exactly
 * `pyright`, and Bun.which tries those extensions where a plain
 * existsSync(join(dir, binary)) never matches. On macOS and Linux it finds
 * the same files as before, except one without the executable bit, which
 * could not have run anyway. A bare name is never looked up in the working
 * directory. `path` replaces this process's PATH, for tests.
 */
export function isOnPath(binary: string, path?: string): boolean {
  const found = path === undefined ? Bun.which(binary) : Bun.which(binary, { PATH: path });
  return found !== null;
}
