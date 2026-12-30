/** Of those who are here, each with where it comes from: the first of the address that has the most. A flood so pushes out only its own. */
export function firstOfMost<T>(here: ReadonlyMap<T, string>): T | undefined {
  const counts = new Map<string, number>();
  for (const address of here.values()) {
    counts.set(address, (counts.get(address) ?? 0) + 1);
  }
  const most = Math.max(...counts.values());
  return [...here].find(([, address]) => counts.get(address) === most)?.[0];
}
