/**
 * Whether this machine reaches the internet. Harnesses are installed from it when
 * a trial starts, and the tests of a task may download what they run with. Tests
 * that cannot do that report a failure like any other, so nothing in a trial's
 * own result shows that the network was the reason.
 */

/** Where images, harnesses and test tools come from. Any answer will do. */
const HOSTS = [
  "https://registry-1.docker.io/v2/",
  "https://registry.npmjs.org/",
  "https://pypi.org/",
  "https://astral.sh/",
  "https://raw.githubusercontent.com/",
];

const reaches = (url: string, timeoutMs: number): Promise<boolean> =>
  fetch(url, {
    method: "HEAD",
    redirect: "manual",
    signal: AbortSignal.timeout(timeoutMs),
    // An open connection would hide that names no longer resolve.
    keepalive: false,
  }).then(
    () => true,
    () => false,
  );

/** Names the hosts that did not answer twice in a row, or gives undefined. */
export async function networkProblem(urls: string[] = HOSTS, timeoutMs = 10_000): Promise<string | undefined> {
  const missing = await Promise.all(
    urls.map(async (url) =>
      (await reaches(url, timeoutMs)) || (await reaches(url, timeoutMs)) ? [] : [new URL(url).hostname],
    ),
  );
  const hosts = missing.flat();
  return hosts.length === 0 ? undefined : `the network is down (no answer from ${hosts.join(", ")})`;
}
