/**
 * One change in a JSON text that somebody wrote by hand: every other byte stays, where JSON.stringify would lose the layout
 * and put names that are numbers first. The text has to be valid, and an object.
 */

interface Member {
  name: string;
  /** Where the name begins, where the value does, and where that ends. */
  start: number;
  value: number;
  end: number;
}

/** The quote that ends a string may be missing here, and never is: so no text makes the expression try twice. */
const TOKEN = /\s*("(?:[^"\\]|\\.)*"?|[{}[\],:]|[^\s{}[\],:"]+)/y;

/** The members of the object that begins at `open`, in their order, and where it ends. */
function readObject(text: string, open: number): { members: Member[]; close: number } {
  const members: Member[] = [];
  TOKEN.lastIndex = open + 1;
  let depth = 0;
  let name: Pick<Member, "name" | "start"> | undefined;
  let member: Member | undefined;
  for (let token = TOKEN.exec(text)?.[1]; token !== undefined; token = TOKEN.exec(text)?.[1]) {
    const end = TOKEN.lastIndex;
    const start = end - token.length;
    if (depth === 0 && token === "}") {
      return { members, close: start };
    }
    if (depth === 0 && token === ",") {
      [name, member] = [undefined, undefined];
      continue;
    }
    if (depth === 0 && !name) {
      name = { name: JSON.parse(token), start };
      continue;
    }
    if (name && !member && token !== ":") {
      member = { ...name, value: start, end };
      members.push(member);
    }
    depth += token === "{" || token === "[" ? 1 : token === "}" || token === "]" ? -1 : 0;
    if (member) {
      member.end = end;
    }
  }
  throw new Error("not a JSON object");
}

/** JSON on one line, with the spaces that a person puts there. */
function oneLine(value: unknown): string {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return JSON.stringify(value);
  }
  const members = Object.entries(value).map(([name, each]) => `${JSON.stringify(name)}: ${oneLine(each)}`);
  return members.length === 0 ? "{}" : `{ ${members.join(", ")} }`;
}

/** Where the object at the end of `path` begins, or undefined. Of two members with one name the last counts, as in JSON.parse. */
function objectAt(text: string, path: string[]): number | undefined {
  let open = text.indexOf("{");
  for (const name of path) {
    const member = readObject(text, open).members.findLast((each) => each.name === name);
    if (member === undefined || text[member.value] !== "{") {
      return undefined;
    }
    open = member.value;
  }
  return open;
}

/** The text with `value` at `path`. A new member goes to the end of its object, and objects on the way are made. */
export function setMember(text: string, path: string[], value: unknown): string {
  const [name, ...before] = path.toReversed() as [string, ...string[]];
  const parents = before.toReversed();
  let whole = text;
  let open = objectAt(whole, parents);
  if (open === undefined) {
    whole = setMember(whole, parents, {});
    open = objectAt(whole, parents) as number;
  }
  const { members, close } = readObject(whole, open);
  const there = members.findLast((each) => each.name === name);
  if (there) {
    return whole.slice(0, there.value) + oneLine(value) + whole.slice(there.end);
  }
  const added = `${JSON.stringify(name)}: ${oneLine(value)}`;
  const last = members.at(-1);
  if (last) {
    // The space before the last one's name stands before the new one too.
    const space = /\s*$/.exec(whole.slice(0, last.start))?.[0] ?? "";
    return `${whole.slice(0, last.end)},${space}${added}${whole.slice(last.end)}`;
  }
  const line = whole.includes("\r\n") ? "\r\n" : "\n";
  const indent = /^[ \t]*/.exec(whole.slice(whole.lastIndexOf("\n", open) + 1))?.[0] ?? "";
  const step = indent.startsWith("\t") ? "\t" : "  ";
  return `${whole.slice(0, open)}{${line}${indent}${step}${added}${line}${indent}}${whole.slice(close + 1)}`;
}

/** The text without the member at `path`, and as it was where there is none. */
export function removeMember(text: string, path: string[]): string {
  const name = path.at(-1);
  const open = objectAt(text, path.slice(0, -1));
  if (open === undefined) {
    return text;
  }
  const { members, close } = readObject(text, open);
  const index = members.findIndex((each) => each.name === name);
  const [member, next, previous] = [members[index], members[index + 1], members[index - 1]];
  if (!member) {
    return text;
  }
  const [from, to] = next ? [member.start, next.start] : previous ? [previous.end, member.end] : [open + 1, close];
  // Another one with the same name would count now.
  return removeMember(text.slice(0, from) + text.slice(to), path);
}
