/**
 * An absolute POSIX path as this OS writes it: unchanged on macOS and Linux,
 * `/wt/a.ts` as `C:\wt\a.ts` on Windows. A path without a drive is not a
 * form the vendor's file tool opens as written there, so the allowlist inputs
 * rule counts it whatever its name is: a test that wants the name judged has
 * to give it a drive.
 */
export function nativePath(posix: string): string {
  return process.platform === "win32" ? `C:${posix.replaceAll("/", "\\")}` : posix;
}
