/**
 * Every docker command the runner gives. This Docker also holds other people's
 * work, so nothing here cleans up by pattern or by age: an image, a container or
 * a network is removed only by its own name, and only after it was shown to
 * belong to one of our trials.
 */

/** Runs a docker command to its end. */
export type DockerExec = (args: string[]) => Promise<{ code: number; stdout: string }>;
/** Runs a docker command that keeps printing. The result stops it, and tells whether it was still running. */
export type DockerWatch = (args: string[], onLine: (line: string) => void) => () => Promise<boolean>;

export interface DockerCommand {
  exec: DockerExec;
  watch: DockerWatch;
}

/** Docker's command line waits forever for a Docker that takes the connection and does not answer. */
const LIMIT_MS = 30_000;
/** Removing a large image or a busy container takes a while. */
const REMOVE_LIMIT_MS = 300_000;
/** The exit code of a command that was ended at its limit, as `timeout` gives it. */
const OVER_LIMIT = 124;

export async function runLimited(command: string[], limitMs: number): Promise<{ code: number; stdout: string }> {
  const child = Bun.spawn(command, { stdio: ["ignore", "pipe", "ignore"] });
  const finished = new Response(child.stdout).text().then(async (stdout) => ({ code: await child.exited, stdout }));
  let timer: Timer | undefined;
  const limit = new Promise<{ code: number; stdout: string }>((resolve) => {
    timer = setTimeout(() => {
      child.kill("SIGKILL");
      resolve({ code: OVER_LIMIT, stdout: "" });
    }, limitMs);
  });
  try {
    return await Promise.race([finished, limit]);
  } finally {
    clearTimeout(timer);
  }
}

export const realDocker: DockerCommand = {
  exec: (args) => runLimited(["docker", ...args], args[1] === "rm" ? REMOVE_LIMIT_MS : LIMIT_MS),
  watch: (args, onLine) => {
    const child = Bun.spawn(["docker", ...args], { stdio: ["ignore", "pipe", "ignore"] });
    let running = true;
    const reading = (async () => {
      const decoder = new TextDecoder();
      let rest = "";
      for await (const bytes of child.stdout) {
        const lines = (rest + decoder.decode(bytes, { stream: true })).split("\n");
        rest = lines.pop()!;
        for (const line of lines) if (line !== "") onLine(line);
      }
    })()
      .catch(() => undefined)
      .finally(() => {
        running = false;
      });
    return async () => {
      const uninterrupted = running;
      child.kill("SIGKILL");
      await reading;
      return uninterrupted;
    };
  },
};

interface ContainerEvent {
  action: string;
  image: string;
  project: string;
}

/** What Docker saw the containers of one trial do. */
export interface TrialContainers {
  images: string[];
  outOfMemory: boolean;
  /** Docker's reports broke off during the trial. Docker was restarted, or crashed. */
  interrupted: boolean;
}

/** Docker's short forms, so that the same image has one name: `x` is `docker.io/library/x:latest`. */
export function imageName(reference: string): string {
  const short = reference.replace(/^docker\.io\//, "").replace(/^library\//, "");
  const last = short.slice(short.lastIndexOf("/") + 1);
  return last.includes(":") || short.includes("@") ? short : `${short}:latest`;
}

/** The Compose project Harbor makes for a trial (environments/docker/docker.py, 0.28.0). */
export function composeProject(trialName: string): string {
  const name = `${trialName}__env`.toLowerCase().replace(/[^a-z0-9_-]/g, "-");
  return /^[a-z0-9]/.test(name) ? name : `0${name}`;
}

const PROJECT_LABEL = "com.docker.compose.project";
const SERVICE_LABEL = "com.docker.compose.service";

/**
 * Asks for a page at $0:$1 with nothing but bash, which Harbor needs in every
 * image anyway. Any answer will do, and the proxy has one for every address.
 */
const REACH = `for i in 1 2 3; do
  if exec 3<>"/dev/tcp/$0/$1" && printf 'GET / HTTP/1.0\\r\\n\\r\\n' >&3 && read -r -t 5 line <&3; then echo monad-bench:reached; exit; fi
  sleep 1
done 2>/dev/null
echo monad-bench:no-answer`;

export class Docker {
  constructor(private command: DockerCommand) {}

  async answers(): Promise<boolean> {
    return (await this.command.exec(["version", "--format", "{{.Server.Version}}"])).code === 0;
  }

  private async info(): Promise<{ ServerVersion: string; NCPU: number; MemTotal: number; Architecture: string }> {
    const { code, stdout } = await this.command.exec(["info", "--format", "{{json .}}"]);
    if (code !== 0) throw new Error("docker does not answer");
    return JSON.parse(stdout);
  }

  /** The Docker machine in general terms. */
  async describe(): Promise<string> {
    const info = await this.info();
    const memory = (info.MemTotal / 2 ** 30).toFixed(1);
    return `Docker ${info.ServerVersion}, ${info.Architecture}, ${info.NCPU} CPUs, ${memory} GiB`;
  }

  /** The memory Docker has for all containers together, in bytes. */
  async memoryBytes(): Promise<number> {
    return (await this.info()).MemTotal;
  }

  /** Names of all images present, or undefined when Docker does not say. */
  async images(): Promise<string[] | undefined> {
    const { code, stdout } = await this.command.exec(["image", "ls", "--format", "{{.Repository}}:{{.Tag}}"]);
    if (code !== 0) return undefined;
    return stdout.split(/\r?\n/).filter((line) => line !== "" && !line.includes("<none>"));
  }

  /**
   * Removes one image by name. Without --force, so Docker refuses while any
   * container, ours or not, still uses it.
   */
  async removeImage(name: string): Promise<boolean> {
    return (await this.command.exec(["image", "rm", name])).code === 0;
  }

  /** Removes what a killed Harbor left of one trial. Says whether all of it is gone. */
  async removeTrial(trialName: string): Promise<boolean> {
    const label = `label=${PROJECT_LABEL}=${composeProject(trialName)}`;
    let gone = true;
    const run = async (args: string[]): Promise<string> => {
      const { code, stdout } = await this.command.exec(args);
      if (code !== 0) gone = false;
      return stdout;
    };
    const ids = async (list: string[]) =>
      (await run([...list, "--quiet", "--filter", label])).split(/\s+/).filter((id) => id !== "");
    const containers = await ids(["container", "ls", "--all"]);
    if (!gone) return false;
    for (const id of containers) await run(["container", "rm", "--force", "--volumes", id]);
    for (const id of await ids(["network", "ls"])) await run(["network", "rm", id]);
    for (const id of await ids(["volume", "ls"])) await run(["volume", "rm", id]);
    return gone;
  }

  /**
   * Whether a container gets an answer from a port of this machine. Undefined when
   * the question could not be asked, which says nothing about the answer.
   */
  async reachesHost(container: string, host: string, port: number): Promise<boolean | undefined> {
    const { code, stdout } = await this.command.exec(["exec", container, "bash", "-c", REACH, host, String(port)]);
    if (stdout.includes("monad-bench:reached")) return true;
    return stdout.includes("monad-bench:no-answer") || code === OVER_LIMIT ? false : undefined;
  }

  /**
   * Listens to Docker while a trial runs. Harbor does not notice when a container
   * runs out of memory, and does not say which images a task brings in besides
   * its own. Harbor picks the trial's name, so it is asked for at the end.
   * `onTaskContainer` is told of every container an agent may be about to work in.
   */
  watchContainers(
    since: Date,
    onTaskContainer: (project: string, id: string) => void = () => {},
  ): (trialName: string | undefined) => Promise<TrialContainers> {
    const seen: ContainerEvent[] = [];
    const events = ["type=container", "event=create", "event=start", "event=oom"];
    const filters = events.flatMap((filter) => ["--filter", filter]);
    const from = String(Math.floor(since.getTime() / 1000));
    const stop = this.command.watch(["events", "--since", from, ...filters, "--format", "{{json .}}"], (line) => {
      const { Action, Actor } = JSON.parse(line) as {
        Action: string;
        Actor: { ID: string; Attributes: Record<string, string> };
      };
      const { image = "", [PROJECT_LABEL]: project = "", [SERVICE_LABEL]: service } = Actor.Attributes;
      seen.push({ action: Action, image, project });
      // Harbor's name for the service the agent works in.
      if (Action === "start" && service === "main") onTaskContainer(project, Actor.ID);
    });
    return async (trialName) => {
      const interrupted = !(await stop());
      const ours = trialName ? seen.filter((event) => event.project === composeProject(trialName)) : [];
      return {
        images: [...new Set(ours.map((event) => event.image).filter((image) => image !== ""))].map(imageName),
        outOfMemory: ours.some((event) => event.action === "oom"),
        interrupted,
      };
    };
  }
}
