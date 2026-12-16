import { describe, expect, test } from "bun:test";
import { componentsInside } from "../src/containment.ts";
import { FakeFs } from "./fixtures/fake-fs.ts";

/**
 * The fake filesystem the win32 rules are tested on (fixtures/fake-fs.ts).
 * A test on it is only worth what the model is, so where NTFS's answer is
 * known the fake must give it.
 */
describe("FakeFs on win32 matches a name the way NTFS does", () => {
  const wt = "C:\\Users\\u\\.monad\\worktrees\\r\\sess";
  const fs = new FakeFs("win32").dir(wt).file(`${wt}\\a.ts`).dir("C:\\Users\\u\\Ärger");
  const host = fs.host();

  test("ASCII and simple case variants open the same entry", () => {
    expect(fs.realpath("c:\\USERS\\U\\.MONAD\\Worktrees\\R\\SESS\\A.TS")).toBe(`${wt}\\a.ts`);
    expect(fs.realpath("C:\\Users\\u\\ärger")).toBe("C:\\Users\\u\\Ärger");
  });

  test("an upcase that changes a name's length is not a match: seß is not sess", () => {
    // NTFS compares names one UTF-16 unit at a time through its $UpCase
    // table, which maps each unit to exactly one. String.prototype
    // .toUpperCase maps ß to SS, which no one-to-one table can do.
    expect(() => fs.realpath("C:\\Users\\u\\.monad\\worktrees\\r\\seß")).toThrow();
    expect(componentsInside(wt, "C:\\Users\\u\\.monad\\worktrees\\r\\seß\\x", host)).toBeUndefined();
    expect(componentsInside(wt, "C:\\Users\\u\\.monad\\worktrees\\r\\SEß\\x", host)).toBeUndefined();
    // The inside control.
    expect(componentsInside(wt, "C:\\Users\\u\\.monad\\worktrees\\r\\SESS\\x", host)).toEqual(["x"]);
  });
});
