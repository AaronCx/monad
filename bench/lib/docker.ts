/**
 * Every docker command the runner gives. This Docker also holds other people's
 * work, so nothing here cleans up by pattern or by age: an image, a container or
 * a network is removed only by its own name, and only after it was shown to
 * belong to one of our trials.
 */

/** Runs a docker command to its end. */
export type DockerExec = (args: string[]) => Promise<{ code: number; stdout: string }>;
/** Runs a docker command that keeps printing. The result stops it. */
export type DockerWatch = (args: string[], onLine: (line: string) => void) => () => Promise<void>;

export interface DockerCommand {
  exec: DockerExec;
  watch: DockerWatch;
}

export const realDocker: DockerCommand = {
  exec: async (args) => {
    const child = Bun.spawn(["docker", ...args], { stdio: ["ignore", "pipe", "ignore"] });
    const stdout = await new Response(child.stdout).text();
    return { code: await child.exited, stdout };
  },
  watch: (args, onLine) => {
    const child = Bun.spawn(["docker", ...args], { stdio: ["ignore", "pipe", "ignore"] });
    const reading = (async () => {
      const decoder = new TextDecoder();
      let rest = "";
      for await (const bytes of child.stdout) {
        const lines = (rest + decoder.decode(bytes, { stream: true })).split("\n");
        rest = lines.pop()!;
        for (const line of lines) if (line !== "") onLine(line);
      }
    })();
    return async () => {
      child.kill();
      await reading.catch(() => undefined);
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

export class Docker {
  constructor(private command: DockerCommand) {}

  async answers(): Promise<boolean> {
    return (await this.command.exec(["version", "--format", "{{.Server.Version}}"])).code === 0;
  }

  /** The Docker machine in general terms. */
  async describe(): Promise<string> {
    const { code, stdout } = await this.command.exec(["info", "--format", "{{json .}}"]);
    if (code !== 0) throw new Error("docker does not answer");
    const info = JSON.parse(stdout) as { ServerVersion: string; NCPU: number; MemTotal: number; Architecture: string };
    const memory = (info.MemTotal / 2 ** 30).toFixed(1);
    return `Docker ${info.ServerVersion}, ${info.Architecture}, ${info.NCPU} CPUs, ${memory} GiB`;
  }

  /** Names of all images present. */
  async images(): Promise<string[]> {
    const { code, stdout } = await this.command.exec(["image", "ls", "--format", "{{.Repository}}:{{.Tag}}"]);
    if (code !== 0) throw new Error("docker image ls failed");
    return stdout.split(/\r?\n/).filter((line) => line !== "" && !line.includes("<none>"));
  }

  /**
   * Removes one image by name. Without --force, so Docker refuses while any
   * container, ours or not, still uses it.
   */
  async removeImage(name: string): Promise<boolean> {
    return (await this.command.exec(["image", "rm", name])).code === 0;
  }

  /** Removes what a killed Harbor left of one trial. */
  async removeTrial(trialName: string): Promise<void> {
    const label = `label=${PROJECT_LABEL}=${composeProject(trialName)}`;
    const ids = async (list: string[]) => {
      const { stdout } = await this.command.exec([...list, "--quiet", "--filter", label]);
      return stdout.split(/\s+/).filter((id) => id !== "");
    };
    for (const id of await ids(["container", "ls", "--all"])) {
      await this.command.exec(["container", "rm", "--force", "--volumes", id]);
    }
    for (const id of await ids(["network", "ls"])) await this.command.exec(["network", "rm", id]);
    for (const id of await ids(["volume", "ls"])) await this.command.exec(["volume", "rm", id]);
  }

  /**
   * Listens to Docker while a trial runs. Harbor does not notice when a container
   * runs out of memory, and does not say which images a task brings in besides
   * its own. Harbor picks the trial's name, so it is asked for at the end.
   */
  watchContainers(since: Date): (trialName: string | undefined) => Promise<TrialContainers> {
    const seen: ContainerEvent[] = [];
    const filters = ["type=container", "event=create", "event=oom"].flatMap((filter) => ["--filter", filter]);
    const from = String(Math.floor(since.getTime() / 1000));
    const stop = this.command.watch(["events", "--since", from, ...filters, "--format", "{{json .}}"], (line) => {
      const { Action, Actor } = JSON.parse(line) as { Action: string; Actor: { Attributes: Record<string, string> } };
      const { image = "", [PROJECT_LABEL]: project = "" } = Actor.Attributes;
      seen.push({ action: Action, image, project });
    });
    return async (trialName) => {
      await stop();
      const ours = trialName ? seen.filter((event) => event.project === composeProject(trialName)) : [];
      return {
        images: [...new Set(ours.map((event) => event.image).filter((image) => image !== ""))].map(imageName),
        outOfMemory: ours.some((event) => event.action === "oom"),
      };
    };
  }
}
