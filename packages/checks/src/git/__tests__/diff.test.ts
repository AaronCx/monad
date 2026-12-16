import { describe, test, expect } from "bun:test";
import { splitPatchByFile } from "../diff";

/**
 * Tests for parseNameStatus and parseDiffContent logic from diff.ts.
 *
 * We replicate the pure parsing functions here since they are not exported.
 * This validates the data transformation and ChangedFile contract.
 */

interface ChangedFile {
  path: string;
  content: string;
  patch?: string;
  status: "added" | "modified" | "removed" | "renamed";
}

function parseNameStatus(output: string): { status: string; path: string }[] {
  return output
    .trim()
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => {
      const [status, ...pathParts] = line.split("\t");
      return { status: status.trim(), path: pathParts.join("\t").trim() };
    });
}

function parseDiffContent(
  diffOutput: string,
  nameStatusEntries: { status: string; path: string }[]
): ChangedFile[] {
  const fileMap = new Map<string, string>();

  const fileChunks = diffOutput
    .split(/^diff --git /m)
    .filter((c) => c.length > 0);

  for (const chunk of fileChunks) {
    const headerMatch = chunk.match(/^a\/(.+?) b\/(.+)/m);
    if (headerMatch) {
      const filePath = headerMatch[2];
      fileMap.set(filePath, `diff --git ${chunk}`);
    }
  }

  return nameStatusEntries.map((entry) => {
    let status: ChangedFile["status"];
    switch (entry.status[0]) {
      case "A":
        status = "added";
        break;
      case "D":
        status = "removed";
        break;
      case "M":
        status = "modified";
        break;
      case "R":
        status = "renamed";
        break;
      default:
        status = "modified";
    }

    const patch = fileMap.get(entry.path) || "";

    return {
      path: entry.path,
      status,
      content: patch,
      patch,
    };
  });
}

describe("parseNameStatus", () => {
  test("parses single added file", () => {
    const output = "A\tsrc/newfile.ts\n";
    const entries = parseNameStatus(output);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toEqual({ status: "A", path: "src/newfile.ts" });
  });

  test("parses single modified file", () => {
    const output = "M\tsrc/existing.ts\n";
    const entries = parseNameStatus(output);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toEqual({ status: "M", path: "src/existing.ts" });
  });

  test("parses single deleted file", () => {
    const output = "D\told-file.ts\n";
    const entries = parseNameStatus(output);
    expect(entries[0]).toEqual({ status: "D", path: "old-file.ts" });
  });

  test("parses renamed file with similarity index", () => {
    const output = "R100\told-name.ts\tnew-name.ts\n";
    const entries = parseNameStatus(output);
    expect(entries).toHaveLength(1);
    expect(entries[0].status).toBe("R100");
    // path joins remaining tab parts
    expect(entries[0].path).toBe("old-name.ts\tnew-name.ts");
  });

  test("parses multiple files", () => {
    const output = "A\tfile1.ts\nM\tfile2.ts\nD\tfile3.ts\n";
    const entries = parseNameStatus(output);
    expect(entries).toHaveLength(3);
    expect(entries[0].status).toBe("A");
    expect(entries[1].status).toBe("M");
    expect(entries[2].status).toBe("D");
  });

  test("returns empty array for empty input", () => {
    const entries = parseNameStatus("");
    expect(entries).toHaveLength(0);
  });

  test("returns empty array for whitespace-only input", () => {
    const entries = parseNameStatus("  \n  ");
    expect(entries).toHaveLength(0);
  });

  test("handles paths with spaces", () => {
    const output = "M\tpath with spaces/file.ts\n";
    const entries = parseNameStatus(output);
    expect(entries[0].path).toBe("path with spaces/file.ts");
  });
});

describe("parseDiffContent", () => {
  test("maps A status to 'added'", () => {
    const entries = [{ status: "A", path: "new.ts" }];
    const result = parseDiffContent("", entries);
    expect(result[0].status).toBe("added");
  });

  test("maps D status to 'removed'", () => {
    const entries = [{ status: "D", path: "old.ts" }];
    const result = parseDiffContent("", entries);
    expect(result[0].status).toBe("removed");
  });

  test("maps M status to 'modified'", () => {
    const entries = [{ status: "M", path: "changed.ts" }];
    const result = parseDiffContent("", entries);
    expect(result[0].status).toBe("modified");
  });

  test("maps R status to 'renamed'", () => {
    const entries = [{ status: "R100", path: "renamed.ts" }];
    const result = parseDiffContent("", entries);
    expect(result[0].status).toBe("renamed");
  });

  test("maps unknown status to 'modified' (default)", () => {
    const entries = [{ status: "C", path: "copied.ts" }];
    const result = parseDiffContent("", entries);
    expect(result[0].status).toBe("modified");
  });

  test("returns ChangedFile with correct shape", () => {
    const entries = [{ status: "A", path: "file.ts" }];
    const result = parseDiffContent("", entries);
    expect(result[0]).toHaveProperty("path");
    expect(result[0]).toHaveProperty("status");
    expect(result[0]).toHaveProperty("content");
    expect(result[0]).toHaveProperty("patch");
  });

  test("associates diff chunks with files by path", () => {
    const diffOutput = [
      "diff --git a/src/foo.ts b/src/foo.ts",
      "index 1234567..abcdefg 100644",
      "--- a/src/foo.ts",
      "+++ b/src/foo.ts",
      "@@ -1,3 +1,4 @@",
      " line1",
      "+newline",
      " line3",
    ].join("\n");

    const entries = [{ status: "M", path: "src/foo.ts" }];
    const result = parseDiffContent(diffOutput, entries);

    expect(result[0].patch).toContain("diff --git");
    expect(result[0].patch).toContain("+newline");
    expect(result[0].content).toBe(result[0].patch!);
  });

  test("handles multiple files in diff output", () => {
    const diffOutput = [
      "diff --git a/a.ts b/a.ts",
      "--- a/a.ts",
      "+++ b/a.ts",
      "@@ -1 +1 @@",
      "-old",
      "+new",
      "diff --git a/b.ts b/b.ts",
      "--- /dev/null",
      "+++ b/b.ts",
      "@@ -0,0 +1 @@",
      "+added line",
    ].join("\n");

    const entries = [
      { status: "M", path: "a.ts" },
      { status: "A", path: "b.ts" },
    ];

    const result = parseDiffContent(diffOutput, entries);
    expect(result).toHaveLength(2);
    expect(result[0].patch).toContain("-old");
    expect(result[1].patch).toContain("+added line");
  });

  test("returns empty patch when file not found in diff output", () => {
    const entries = [{ status: "D", path: "deleted.ts" }];
    const result = parseDiffContent("", entries);
    expect(result[0].patch).toBe("");
    expect(result[0].content).toBe("");
  });

  test("content and patch are identical", () => {
    const diffOutput = [
      "diff --git a/x.ts b/x.ts",
      "--- a/x.ts",
      "+++ b/x.ts",
      "@@ -1 +1 @@",
      "-a",
      "+b",
    ].join("\n");

    const entries = [{ status: "M", path: "x.ts" }];
    const result = parseDiffContent(diffOutput, entries);
    expect(result[0].content).toBe(result[0].patch!);
  });
});

describe("status mapping exhaustiveness", () => {
  const statusMap: [string, ChangedFile["status"]][] = [
    ["A", "added"],
    ["D", "removed"],
    ["M", "modified"],
    ["R", "renamed"],
    ["R050", "renamed"],
    ["R100", "renamed"],
  ];

  for (const [gitStatus, expectedStatus] of statusMap) {
    test(`git status '${gitStatus}' maps to '${expectedStatus}'`, () => {
      const entries = [{ status: gitStatus, path: "file.ts" }];
      const result = parseDiffContent("", entries);
      expect(result[0].status).toBe(expectedStatus);
    });
  }
});

describe("splitPatchByFile", () => {
  const realChunk = [
    "diff --git a/real.ts b/real.ts",
    "new file mode 100644",
    "--- /dev/null",
    "+++ b/real.ts",
    "@@ -0,0 +1,2 @@",
    "+export const ok = 1;",
    '+export const api_key = "synthetic-fixture-credential-000";',
  ].join("\n");

  test("splits on each diff --git header and keys by the b/ path", () => {
    const other = ["diff --git a/z.ts b/z.ts", "@@ -1 +1 @@", "-a", "+b"].join("\n");
    const map = splitPatchByFile(`${realChunk}\n${other}\n`);
    expect([...map.keys()]).toEqual(["real.ts", "z.ts"]);
    expect(map.get("real.ts")).toBe(`${realChunk}\n`);
    expect(map.get("z.ts")).toBe(`${other}\n`);
  });

  test("a bare carriage return in content cannot forge a file boundary", () => {
    // z.ts sorts after real.ts, so a forged real.ts chunk inside it would
    // replace the real one and hide its added lines from the scanners.
    const forging = [
      "diff --git a/z.ts b/z.ts",
      "new file mode 100644",
      "--- /dev/null",
      "+++ b/z.ts",
      "@@ -0,0 +1,2 @@",
      "+x\rdiff --git a/real.ts b/real.ts",
      "+nothing here",
    ].join("\n");
    const map = splitPatchByFile(`${realChunk}\n${forging}\n`);
    expect([...map.keys()]).toEqual(["real.ts", "z.ts"]);
    expect(map.get("real.ts")).toBe(`${realChunk}\n`);
    expect(map.get("z.ts")).toBe(`${forging}\n`);
  });

  test("reads the header from a CRLF-terminated patch without the carriage return", () => {
    const crlf = `${realChunk.split("\n").join("\r\n")}\r\n`;
    expect([...splitPatchByFile(crlf).keys()]).toEqual(["real.ts"]);
  });

  test("a name holding ' b/' cannot take another file's patch", () => {
    // What git prints for "q b/x b/q" and "x b/q": each header could also be
    // split as a rename between the other's names.
    const secret = [
      "diff --git a/q b/x b/q b/q b/x b/q",
      "new file mode 100644",
      "--- /dev/null",
      "+++ b/q b/x b/q\t",
      "@@ -0,0 +1 @@",
      '+export const api_key = "synthetic-fixture-credential-000";',
    ].join("\n");
    const harmless = [
      "diff --git a/x b/q b/x b/q",
      "new file mode 100644",
      "--- /dev/null",
      "+++ b/x b/q\t",
      "@@ -0,0 +1 @@",
      "+harmless",
    ].join("\n");
    const map = splitPatchByFile(`${secret}\n${harmless}\n`);
    expect([...map.keys()].sort()).toEqual(["q b/x b/q", "x b/q"]);
    expect(map.get("q b/x b/q")).toBe(`${secret}\n`);
    expect(map.get("x b/q")).toBe(`${harmless}\n`);
  });

  test("two patches for one path are both dropped, so the file is scanned whole", () => {
    // A type change (file to symlink) prints a deletion and an addition.
    const deletion = ["diff --git a/tc b/tc", "deleted file mode 100644", "--- a/tc", "+++ /dev/null", "@@ -1 +0,0 @@", "-t"].join("\n");
    const addition = ["diff --git a/tc b/tc", "new file mode 120000", "--- /dev/null", "+++ b/tc", "@@ -0,0 +1 @@", "+x"].join("\n");
    const map = splitPatchByFile(`${realChunk}\n${deletion}\n${addition}\n${deletion}\n`);
    expect([...map.keys()]).toEqual(["real.ts"]);
  });

  test("a rename or a copy is keyed by its destination, never by its header", () => {
    // Renaming "x" to "q b/x b/q" prints a header whose halves also read as
    // "x b/q" twice; the "rename to" line is not ambiguous.
    const rename = [
      "diff --git a/x b/q b/x b/q",
      "similarity index 90%",
      "rename from x",
      "rename to q b/x b/q",
      "index 1111111..2222222 100644",
      "--- a/x",
      "+++ b/q b/x b/q\t",
      "@@ -1 +1,2 @@",
      " a",
      "+rename to elsewhere",
    ].join("\n");
    const copy = ["diff --git a/a.ts b/c.ts", "similarity index 100%", "copy from a.ts", "copy to c.ts"].join("\n");
    const map = splitPatchByFile(`${rename}\n${copy}\n`);
    expect([...map.keys()]).toEqual(["q b/x b/q", "c.ts"]);
  });

  test("a path git printed quoted is not keyed, so that file is scanned whole", () => {
    // monad asks git for raw non-ASCII names; a double quote, a backslash or
    // a control character is still quoted, and its quoted form could be
    // another file's real name.
    const quoted = ['diff --git "a/a\\"b.ts" "b/a\\"b.ts"', "--- /dev/null", '+++ "b/a\\"b.ts"', "@@ -0,0 +1 @@", "+x"].join("\n");
    // git would quote the header's b/ half too; here it reads as "x b/q"
    // twice, to show a rename's header is never the fallback.
    const renamedToQuoted = [
      "diff --git a/x b/q b/x b/q",
      "rename from x",
      'rename to "q b/x\\tb/q"',
    ].join("\n");
    expect([...splitPatchByFile(`${quoted}\n${renamedToQuoted}\n${realChunk}\n`).keys()]).toEqual(["real.ts"]);
  });
});
