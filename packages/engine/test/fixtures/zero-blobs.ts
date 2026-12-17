import { Database } from "bun:sqlite";
import { closeSync, openSync, readFileSync, writeSync } from "node:fs";

/**
 * Zeroes the blobs of a table (id INTEGER PRIMARY KEY, a BLOB) in the file itself, and nothing else: SQLite guards the
 * inner tables of FTS5 against SQL. The file format is at sqlite.org/fileformat2.html.
 */
export function zeroBlobs(dbPath: string, table: string, ids: (id: number) => boolean): number {
  const db = new Database(dbPath);
  const root = db.query<{ rootpage: number }, [string]>("SELECT rootpage FROM sqlite_master WHERE name = ?").get(table)?.rootpage;
  db.close();
  const bytes = readFileSync(dbPath);
  const size = bytes.readUInt16BE(16) === 1 ? 65536 : bytes.readUInt16BE(16);
  const varint = (at: number): [value: number, next: number] => {
    let value = 0;
    for (let next = at; ; next += 1) {
      const byte = bytes[next] as number;
      value = value * 128 + (byte & 127);
      if (byte < 128) {
        return [value, next + 1];
      }
    }
  };
  let zeroed = 0;
  const visit = (page: number) => {
    const start = (page - 1) * size;
    const leaf = bytes[start] === 13;
    const cells = Array.from({ length: bytes.readUInt16BE(start + 3) }, (_, n) => start + bytes.readUInt16BE(start + (leaf ? 8 : 12) + 2 * n));
    if (!leaf) {
      [...cells.map((cell) => bytes.readUInt32BE(cell)), bytes.readUInt32BE(start + 8)].forEach(visit);
      return;
    }
    for (const cell of cells) {
      const [payload, idAt] = varint(cell);
      const [id, record] = varint(idAt);
      const [header] = varint(record);
      // What does not fit goes to other pages; these blobs do.
      if (ids(id) && payload < size - 100) {
        bytes.fill(0, record + header, record + payload);
        zeroed += 1;
      }
    }
  };
  visit(root as number);
  const file = openSync(dbPath, "r+");
  writeSync(file, bytes, 0, bytes.length, 0);
  closeSync(file);
  return zeroed;
}
