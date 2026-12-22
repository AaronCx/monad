import { expect, test } from "bun:test";
import type { SessionRecord } from "@aaroncx/protocol";
import { checksBinding } from "../src/index.ts";

const RECORD = { id: "s", cwd: "/repo", mode: "review", base: "b".repeat(40), head: "a".repeat(40) } as SessionRecord;

test("an untrusted session's checks take their rules from the base of its pull request, a trusted one's from its folder", () => {
  const { id: sessionId, cwd, base, head } = RECORD;
  const binding = { sessionId, cwd, base, head };
  expect(checksBinding({ ...RECORD, trust: "untrusted" })).toEqual({ ...binding, trust: "untrusted", configRef: base });
  expect(checksBinding({ ...RECORD, trust: "trusted" })).toEqual({ ...binding, trust: "trusted", configRef: undefined });
  // Also where the head is not known, and the binding's diff begins somewhere else.
  expect(checksBinding({ ...RECORD, trust: "untrusted", head: undefined }).configRef).toBe(base);
});
