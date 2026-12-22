import { describe, expect, test } from "bun:test";
import { Docker, composeProject, imageName, runLimited } from "../lib/docker.ts";
import { FakeDocker } from "./fake-docker.ts";

describe("names", () => {
  test("one image has one name", () => {
    for (const name of ["postgres", "postgres:latest", "library/postgres", "docker.io/library/postgres:latest"]) {
      expect(imageName(name)).toBe("postgres:latest");
    }
    expect(imageName("someone/task:20251031")).toBe("someone/task:20251031");
    expect(imageName("localhost:5000/x")).toBe("localhost:5000/x:latest");
    expect(imageName("x@sha256:ab")).toBe("x@sha256:ab");
  });

  test("a trial's Compose project, as Harbor names it", () => {
    expect(composeProject("hello-world__aV2jqJm")).toBe("hello-world__av2jqjm__env");
    expect(composeProject("a.b__X")).toBe("a-b__x__env");
    expect(composeProject("_x__Y")).toBe("0_x__y__env");
  });
});

describe("Docker", () => {
  test("removes a trial by its project, and nothing by pattern", async () => {
    const fake = new FakeDocker([]);
    fake.leftovers = { container: ["c1", "c2"], network: ["n1"], volume: [] };
    await new Docker(fake.command).removeTrial("task__Ab");
    const label = "label=com.docker.compose.project=task__ab__env";
    expect(fake.calls).toEqual([
      ["container", "ls", "--all", "--quiet", "--filter", label],
      ["container", "rm", "--force", "--volumes", "c1"],
      ["container", "rm", "--force", "--volumes", "c2"],
      ["network", "ls", "--quiet", "--filter", label],
      ["network", "rm", "n1"],
      ["volume", "ls", "--quiet", "--filter", label],
    ]);
  });

  test("says how much memory it has, and in general terms what it is", async () => {
    const info = { ServerVersion: "29.1.0", NCPU: 10, MemTotal: 8319438848, Architecture: "aarch64", Name: "private" };
    const docker = new Docker({ exec: async () => ({ code: 0, stdout: JSON.stringify(info) }), watch: () => async () => true });
    expect(await docker.memoryBytes()).toBe(8319438848);
    expect(await docker.describe()).toBe("Docker 29.1.0, aarch64, 10 CPUs, 7.7 GiB");
    const down = new Docker({ exec: async () => ({ code: 1, stdout: "" }), watch: () => async () => true });
    await expect(down.memoryBytes()).rejects.toThrow("docker does not answer");
  });

  test("reports only what this trial's containers did", async () => {
    const fake = new FakeDocker([]);
    const finish = new Docker(fake.command).watchContainers(new Date(1_800_000_000_500));
    expect(fake.calls[0]!.slice(0, 3)).toEqual(["events", "--since", "1800000000"]);
    fake.event("create", "task__ab__env", "someone/task:1");
    fake.event("create", "task__ab__env", "postgres");
    fake.event("create", "somebody-elses", "private:latest");
    fake.event("oom", "somebody-elses", "private:latest");
    expect(await finish("task__Ab")).toEqual({
      images: ["someone/task:1", "postgres:latest"],
      outOfMemory: false,
      interrupted: false,
    });
  });

  test("notices that a container of the trial ran out of memory", async () => {
    const fake = new FakeDocker([]);
    const docker = new Docker(fake.command);
    const finish = docker.watchContainers(new Date());
    fake.event("oom", "task__ab__env", "x:1");
    expect((await finish("task__Ab")).outOfMemory).toBe(true);
    const other = docker.watchContainers(new Date());
    fake.event("oom", "task__ab__env", "x:1");
    expect(await other(undefined)).toEqual({ images: [], outOfMemory: false, interrupted: false });
  });

  test("notices that Docker stopped reporting before it was told to", async () => {
    const fake = new FakeDocker([]);
    const finish = new Docker(fake.command).watchContainers(new Date());
    fake.restart();
    expect((await finish("task__Ab")).interrupted).toBe(true);
  });

  test("says when something of a trial is left", async () => {
    const fake = new FakeDocker([]);
    fake.up = false;
    expect(await new Docker(fake.command).removeTrial("task__Ab")).toBe(false);
    // Without a list of containers there is nothing more to ask.
    expect(fake.calls).toHaveLength(1);
  });

  test("tells a container that gets no answer from one that could not be asked", async () => {
    const fake = new FakeDocker([]);
    const docker = new Docker(fake.command);
    expect(await docker.reachesHost("c1", "host.docker.internal", 18390)).toBe(true);
    expect(fake.calls[0]!.slice(0, 4)).toEqual(["exec", "c1", "bash", "-c"]);
    expect(fake.calls[0]!.slice(5)).toEqual(["host.docker.internal", "18390"]);
    fake.reach = "monad-bench:no-answer";
    expect(await docker.reachesHost("c1", "host.docker.internal", 18390)).toBe(false);
    fake.reach = "";
    expect(await docker.reachesHost("c1", "host.docker.internal", 18390)).toBeUndefined();
  });
});

describe("the docker command", () => {
  test("is ended when it does not answer in time", async () => {
    const started = Date.now();
    const silent = [process.execPath, "-e", "setTimeout(() => {}, 60_000)"];
    expect(await runLimited(silent, 200)).toEqual({ code: 124, stdout: "" });
    expect(Date.now() - started).toBeLessThan(10_000);
    const quick = [process.execPath, "-e", "console.log('here'); process.exit(3)"];
    expect(await runLimited(quick, 60_000)).toEqual({ code: 3, stdout: "here\n" });
  });
});
