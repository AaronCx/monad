import { expect } from "bun:test";

/** A command at a terminal of its own, which Windows does not have. What is typed goes in once the screen has the text before it. */
export async function atTerminal(command: string[], { cwd, env }: { cwd: string; env: Record<string, string | undefined> }, ...typed: Array<[seen: string, keys: string]>) {
  let screen = "";
  const decoder = new TextDecoder();
  // At Ctrl-C a terminal throws away what was written and not read yet. Not this one.
  const run = Bun.spawn(["/bin/sh", "-c", 'stty noflsh; exec "$@"', "sh", ...command], {
    cwd,
    env: { ...env, TERM: "xterm-256color" },
    terminal: {
      cols: 100,
      rows: 40,
      data(terminal, data) {
        screen += decoder.decode(data, { stream: true });
        if (typed[0] && screen.includes(typed[0][0])) {
          const [, keys] = typed.shift() as [string, string];
          setTimeout(() => terminal.write(keys), 200);
        }
      },
    },
  });
  const code = await run.exited;
  expect({ typed, screen }).toEqual({ typed: [], screen: expect.any(String) });
  return { code, screen: screen.replaceAll("\r\n", "\n") };
}
