import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readModel } from "../lib/models.ts";

const dir = mkdtempSync(join(tmpdir(), "monad-models-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const good = { served_name: "m", context_length: 32768, output_limit: 8192, settings: { temperature: 0.6 } };
const read = (file: object | string) => {
  writeFileSync(join(dir, "x.json"), typeof file === "string" ? file : JSON.stringify(file));
  return readModel("x", dir);
};

describe("a model file", () => {
  test("holds the served name, the window, the output limit and the settings", () => {
    const settings = { temperature: 0.6, reasoning_effort: "high", chat_template_kwargs: { enable_thinking: true } };
    expect(read({ ...good, settings })).toEqual({ ...good, settings });
  });

  test("refuses what would make trials unequal or unclear", () => {
    expect(() => read({ ...good, settings: { seed: 1 } })).toThrow("repeat each other");
    expect(() => read({ ...good, settings: { max_tokens: 100 } })).toThrow("the output limit is output_limit");
    expect(() => read({ ...good, settings: { model: "other" } })).toThrow("served_name");
    expect(() => read({ ...good, settings: [] })).toThrow("must be an object");
    expect(() => read({ ...good, sampling: {} })).toThrow("sampling is not a field");
    expect(() => read({ ...good, served_name: "" })).toThrow("served_name");
    expect(() => read({ ...good, output_limit: 32768 })).toThrow("less than context_length");
    expect(() => read({ ...good, context_length: "32k" })).toThrow("whole numbers");
    expect(() => read("{")).toThrow("not JSON");
    expect(() => readModel("../x", dir)).toThrow("give the name of a file");
    expect(() => readModel("y", dir)).toThrow("there is no bench/models/y.json");
  });
});
