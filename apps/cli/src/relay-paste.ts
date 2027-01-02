import { gzipSync } from "node:zlib";
import { serverScript } from "./relay-server.ts";

/**
 * The start script for a server that is still to be ordered (decision record 0023, "A server without ssh"): a provider's form takes it in a
 * field of its own, and the server runs it once, as root, when it starts for the first time. It is the script that ssh runs (relay-server.sh),
 * packed, with what it is to do. And how such a text gets from a terminal into a form.
 */

/** Some providers take no more than this in that field. */
export const FIELD_BYTES = 16 * 1024;
/** By these the person sees in the form that all of it arrived. */
export const FIRST_LINE = "#!/bin/sh";
export const LAST_LINE = "# The end of monad's start script.";

/** Without the lines that only explain, which would take a third of the room. What stands between <<END and END is no comment of the script's. */
export function withoutComments(script: string): string {
  let end: string | undefined;
  return script
    .split("\n")
    .filter((line) => {
      if (end !== undefined) {
        end = line === end ? undefined : end;
        return true;
      }
      end = /<<'?([A-Z][A-Z ]*)'?$/.exec(line)?.[1];
      return line.trim() !== "" && !/^\s*#/.test(line);
    })
    .join("\n");
}

/**
 * For the computers with these names, at the first of the ports that is free. Nothing in it is a secret: a name opens nothing by itself. A
 * text that was cut off or changed on its way does nothing, because gzip looks at the sum of it. Whatever calls it, it has no more than the
 * system gives: no terminal, no HOME, and perhaps nothing at all where its input would be.
 */
export function pastedScript(ports: readonly number[], names: readonly string[], script = serverScript()): string {
  // In lines, so that a person can still find its two ends where it is shown.
  const packed = gzipSync(withoutComments(script), { level: 9 }).toString("base64").replace(/.{1,120}/g, "$&\n");
  return `${FIRST_LINE}
# monad's start script: it makes a new server with Ubuntu or Debian the relay through which your phones reach your computer.
# It belongs into the field "User data", "Startup script" or "Cloud-init" of the order, all of it, from the first line to the last, before
# the server is ordered. There is no secret in it. What is packed here "monad relay install --show" prints, with words that explain it.
# What comes of it is written into /var/log/cloud-init-output.log on the server, or into the system's log: journalctl -b
exec </dev/null
echo "monad: this server is to be a relay. If nothing more of monad's follows, its start script did not arrive whole."
set -- start ${[...ports, ...names].join(" ")}
script=$(base64 -d <<'END' | gzip -d
${packed}END
) || {
  echo "monad: the start script did not arrive whole, so nothing was done. Delete this server at the provider, and order one with all of the script in that field."
  exit 1
}
eval "$script"
${LAST_LINE}
`;
}

/** What is in it, and whether a form takes it. */
export function scriptFacts(script: string): string {
  const bytes = Buffer.byteLength(script);
  return [
    `The script is ${(bytes / 1024).toFixed(1)} KB. There is no secret in it, only what stands for your computer at a relay, which opens nothing.`,
    ...(bytes > FIELD_BYTES ? [`Some providers take no more than ${FIELD_BYTES / 1024} KB in that field, and it is longer than that because of the computers that you named.`] : []),
  ].join("\n");
}

/** What the person reads beside the script that --paste prints. */
export const sayOfScript = (script: string, ports: string): string => `This is the start script for a new server. Paste all of it into the field "User data", "Startup script" or "Cloud-init" of the order, before you order: most servers run it at their first start and never later.
It makes a server with Ubuntu or Debian your relay, at ${ports}. monad needs no key and no password of that server, whatever the form asks for.
${scriptFacts(script)}`;

// ---------------------------------------------------------------- into a clipboard

type Env = Record<string, string | undefined>;

/** What puts a text into the clipboard of the computer that this runs on, or undefined where nothing of that kind is there. */
export function clipboardProgram(env: Env = process.env, platform: NodeJS.Platform = process.platform): string[] | undefined {
  const known = {
    darwin: [["pbcopy"]],
    win32: [["clip.exe"]],
    linux: [
      ...(env.WAYLAND_DISPLAY ? [["wl-copy"]] : []),
      ...(env.DISPLAY ? [["xclip", "-selection", "clipboard"], ["xsel", "--clipboard", "--input"]] : []),
      // Windows' own, for a Linux inside it (WSL).
      ["clip.exe"],
    ],
  }[platform as string];
  for (const [name = "", ...args] of known ?? []) {
    const path = Bun.which(name, { PATH: env.PATH ?? env.Path ?? "" });
    if (path) {
      return [path, ...args];
    }
  }
  return undefined;
}

/** Hands a text to a program, and says whether that took it. */
export async function feed(program: readonly string[], text: string): Promise<boolean> {
  try {
    // Some of them stay and keep the text until somebody else copies something, so they get nothing of this terminal.
    const run = Bun.spawn([...program], { stdin: new Blob([text]), stdout: "ignore", stderr: "ignore", windowsHide: true });
    return (await run.exited) === 0;
  } catch {
    return false;
  }
}

/**
 * Asks the terminal to put a text into the clipboard of the device that shows it, which can be another one than this computer: OSC 52, which
 * many terminals know. Some ask the person, some have to be told to allow it, and some never do. None of them says what it did.
 */
export async function toTerminal(write: (text: string) => void, text: string, env: Env = process.env): Promise<void> {
  // tmux keeps what a program in it says to the terminal. Its own command sends it on to whoever sits in front of it, since version 3.2.
  const tmux = env.TMUX ? Bun.which("tmux", { PATH: env.PATH ?? "" }) : null;
  if (tmux === null || !(await feed([tmux, "load-buffer", "-w", "-"], text))) {
    write(`\u001b]52;c;${Buffer.from(text).toString("base64")}\u0007`);
  }
}
