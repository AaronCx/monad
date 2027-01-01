import { mkdirSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";

/** Windows writes it Path, and an environment with both has two. */
const PATH_KEY = Object.keys(process.env).find((name) => name.toUpperCase() === "PATH") ?? "PATH";

/** What a package has beside its name: its version, its files, and whatever else stands in its manifest. */
export type Made = { version: string; files?: Record<string, string> } & Record<string, unknown>;

/**
 * A registry of npm packages on loopback, with these and no others. What a person's Bun fetches for monad is tried against it, because
 * the real packages are 170 MB and somebody else's. `env` leads a Bun there, and keeps all that it writes in `root`.
 */
export async function npmRegistry(root: string, packages: Record<string, Made>) {
  const kept = new Map<string, { manifest: object; tarball: Uint8Array }>();
  for (const [name, { files = {}, ...more }] of Object.entries(packages)) {
    const manifest = { name, ...more };
    const all = { "package.json": JSON.stringify(manifest), ...files };
    const inside = Object.fromEntries(Object.entries(all).map(([path, text]) => [`package/${path}`, text]));
    kept.set(name, { manifest, tarball: await new Bun.Archive(inside, { compress: "gzip" }).bytes() });
  }
  /** Packages whose files it does not give away now. */
  const keptBack = new Set<string>();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch({ url }) {
      const { origin, pathname } = new URL(url);
      const path = decodeURIComponent(pathname).slice(1);
      const name = path.replace(/\/-\/it\.tgz$/, "");
      const found = kept.get(name);
      if (found === undefined) {
        return Response.json({ error: "not found" }, { status: 404 });
      }
      if (name !== path) {
        return keptBack.has(name) ? new Response("not now", { status: 403 }) : new Response(found.tarball);
      }
      const { version } = packages[name] as Made;
      const dist = {
        tarball: `${origin}/${name}/-/it.tgz`,
        integrity: `sha512-${new Bun.CryptoHasher("sha512").update(found.tarball).digest("base64")}`,
      };
      return Response.json({ name, "dist-tags": { latest: version }, versions: { [version]: { ...found.manifest, dist } } });
    },
  });
  const home = join(root, "home");
  mkdirSync(home, { recursive: true });
  return {
    keptBack,
    /** With the Bun of these tests as the first on PATH, whatever the computer has, and no settings of Bun's but those in `home`. */
    env: {
      ...process.env,
      [PATH_KEY]: `${dirname(process.execPath)}${delimiter}${process.env[PATH_KEY] ?? ""}`,
      HOME: home,
      USERPROFILE: home,
      // Bun looks there before it looks into the home, and GitHub's Linux machines have it.
      XDG_CONFIG_HOME: undefined,
      BUN_CONFIG_REGISTRY: String(server.url),
      BUN_INSTALL_CACHE_DIR: join(root, "cache"),
    } as Record<string, string | undefined>,
    stop: () => server.stop(true),
  };
}
