import { expect, test } from "bun:test";
import { computerName } from "../src/app/computer-name.ts";

const mac = (settings: string | undefined, host = "Robins-Mac.local") => computerName({ host, platform: "darwin", settings: () => settings });

test("a Mac is called as its settings call it", () => {
  expect(mac("Robin\u2019s Mac\n")).toBe("Robin\u2019s Mac");
  expect(mac("  Studio  \n over there\n")).toBe("Studio over there");
  expect(mac("Mac-1735.local\n")).toBe("Mac-1735"); // So GitHub calls its Macs.
});

test("without one that a phone would take, it is the host name, and .local is no part of a name", () => {
  for (const settings of [undefined, "", " \n", "x".repeat(65), "Stu\u200bdio", "Stu\u202edio", "Stu\u0007dio"]) {
    expect(mac(settings)).toBe("Robins-Mac");
  }
  expect(mac(undefined, "studio.example.com")).toBe("studio.example.com");
  expect(mac(undefined, ".local")).toBe(".local");
});

test("only a Mac is asked", () => {
  const settings = () => {
    throw new Error("nobody asks this one");
  };
  expect(computerName({ host: "box.local", platform: "linux", settings })).toBe("box");
  expect(computerName({ host: "ROBIN-PC", platform: "win32", settings })).toBe("ROBIN-PC");
});

test("this computer has one", () => {
  const name = computerName();
  expect([name.length > 0, name.endsWith(".local"), name.includes("\n")]).toEqual([true, false, false]);
});
