import { expect, test } from "bun:test";
import { removeMember, setMember } from "../../src/native/json-edit.ts";

/** A change of one member of a JSON text that leaves every other byte alone, for providers.json (decision record 0017). */

const FILE = `{
    "loop": { "maxSteps":50 },
    "providers": {
        "studio": {"baseURL": "http://127.0.0.1:1234/v1"},
        "8": { "baseURL": "http://192.0.2.7/v1", "apiKey" : "a\\"b}{,:" }
    },

    "models": {
        "studio/a" : {},   "studio/b": { "providerOptions": {"x": [1, 2, {"y": 1.0e2}]} }
    }
}
`;

test("a member that is new goes to the end of its object, written like the one before it", () => {
  expect(setMember(FILE, ["providers", "pc"], { baseURL: "http://pc:11434/" })).toBe(
    FILE.replace('"a\\"b}{,:" }\n', '"a\\"b}{,:" },\n        "pc": { "baseURL": "http://pc:11434/" }\n'),
  );
  expect(setMember(FILE, ["models", "8/m"], {})).toBe(FILE.replace('1.0e2}]} }\n', '1.0e2}]} },   "8/m": {}\n'));
  expect(setMember(FILE, ["providers", "studio", "apiKey"], "k")).toBe(FILE.replace(':1234/v1"}', ':1234/v1","apiKey": "k"}'));
});

test("a member that is there gets another value where it stands", () => {
  expect(setMember(FILE, ["providers", "8", "apiKey"], "new")).toBe(FILE.replace('"a\\"b}{,:"', '"new"'));
  expect(setMember(FILE, ["models", "studio/a"], { contextWindow: 8192, maxOutputTokens: 1024 })).toBe(
    FILE.replace('"studio/a" : {}', '"studio/a" : { "contextWindow": 8192, "maxOutputTokens": 1024 }'),
  );
});

test("a removed member takes its comma along, and an empty object stays", () => {
  expect(removeMember(FILE, ["providers", "studio"])).toBe(FILE.replace('"studio": {"baseURL": "http://127.0.0.1:1234/v1"},\n        ', ""));
  expect(removeMember(FILE, ["providers", "8"])).toBe(FILE.replace(/,\n {8}"8": .*\n/, "\n"));
  expect(removeMember(FILE, ["loop", "maxSteps"])).toBe(FILE.replace('{ "maxSteps":50 }', "{}"));
  expect(removeMember(FILE, ["providers", "none"])).toBe(FILE);
  expect(removeMember(FILE, ["none", "none"])).toBe(FILE);
  // JSON.parse takes the last of two with one name, and neither may come back.
  expect(removeMember('{"a":{"b":1,"c":2,"b":3}}', ["a", "b"])).toBe('{"a":{"c":2}}');
  expect(setMember('{"a":{"b":1,"b":2}}', ["a", "b"], 3)).toBe('{"a":{"b":1,"b":3}}');
  expect(setMember('{"a":{"b":1},"a":{"c":2}}', ["a", "d"], 3)).toBe('{"a":{"b":1},"a":{"c":2,"d": 3}}');
});

test("objects that are not there are made", () => {
  const one = setMember("{}\n", ["providers", "pc"], { baseURL: "http://pc/" });
  expect(one).toBe('{\n  "providers": {\n    "pc": { "baseURL": "http://pc/" }\n  }\n}\n');
  expect(setMember(one, ["models", "pc/m"], {})).toBe(
    '{\n  "providers": {\n    "pc": { "baseURL": "http://pc/" }\n  },\n  "models": {\n    "pc/m": {}\n  }\n}\n',
  );
  expect(setMember('{\r\n\t"models": {}\r\n}', ["models", "a/b"], {})).toBe('{\r\n\t"models": {\r\n\t\t"a/b": {}\r\n\t}\r\n}');
});

test("whatever the text looks like, only the member in question is another one", () => {
  let seed = 7;
  const random = (below: number) => {
    seed = (seed * 48_271) % 2_147_483_647;
    return seed % below;
  };
  const NAMES = ["a", "b/c", "7", "1", 'q"\\', "é", "{", "a:b,"];
  const space = () => ["", " ", "\n", "\n  ", "\t", "\r\n    "][random(6)] as string;
  const value = (depth: number): string => {
    const kind = random(depth > 3 ? 4 : 6);
    if (kind === 4) return `[${space()}${Array.from({ length: random(3) }, () => value(depth + 1)).join(`${space()},${space()}`)}${space()}]`;
    if (kind === 5) return object(depth + 1);
    return ["-1.5e3", "true", "null", JSON.stringify(NAMES[random(8)])][kind] as string;
  };
  const object = (depth: number): string => {
    const names = NAMES.filter(() => random(2) === 0);
    return `{${space()}${names.map((name) => `${JSON.stringify(name)}${space()}:${space()}${value(depth)}`).join(`${space()},${space()}`)}${space()}}`;
  };
  for (let round = 0; round < 3000; round += 1) {
    const text = `${space()}{${space()}"o"${space()}:${space()}${object(0)}${space()},"p":[]}${space()}`;
    const name = NAMES[random(8)] as string;
    const [was, set, removed] = [text, setMember(text, ["o", name], { x: "y" }), removeMember(text, ["o", name])].map((each) => JSON.parse(each));
    const { [name]: _, ...rest } = was.o;
    expect(set).toEqual({ ...was, o: { ...was.o, [name]: { x: "y" } } });
    expect(removed).toEqual({ ...was, o: rest });
  }
});
