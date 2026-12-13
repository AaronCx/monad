import type { DockerCommand } from "../lib/docker.ts";

/** A docker command that records its calls and keeps a list of images. */
export class FakeDocker {
  calls: string[][] = [];
  up = true;
  leftovers: Record<string, string[]> = {};
  private listener: ((line: string) => void) | undefined;

  constructor(public images: string[]) {}

  command: DockerCommand = {
    exec: async (args) => {
      this.calls.push(args);
      if (!this.up) return { code: 1, stdout: "" };
      const [object, verb] = args as [string, string];
      if (object === "image" && verb === "ls") return { code: 0, stdout: this.images.join("\n") };
      if (object === "image" && verb === "rm") {
        const present = this.images.includes(args[2]!);
        this.images = this.images.filter((image) => image !== args[2]);
        return { code: present ? 0 : 1, stdout: "" };
      }
      if (verb === "ls") return { code: 0, stdout: (this.leftovers[object] ?? []).join("\n") };
      return { code: 0, stdout: "" };
    },
    watch: (args, onLine) => {
      this.calls.push(args);
      this.listener = onLine;
      return async () => {
        this.listener = undefined;
      };
    },
  };

  /** A container event, as `docker events --format '{{json .}}'` prints it. */
  event(action: string, project: string, image: string): void {
    const Attributes = { "com.docker.compose.project": project, image, name: `${project}-main-1` };
    this.listener?.(JSON.stringify({ Type: "container", Action: action, Actor: { ID: "1", Attributes }, scope: "local" }));
  }

  /** The images removed so far, in order. */
  get removed(): string[] {
    return this.calls.filter(([object, verb]) => object === "image" && verb === "rm").map((call) => call[2]!);
  }
}
