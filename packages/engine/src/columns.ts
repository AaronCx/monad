import type { Database } from "bun:sqlite";

/**
 * Adds a column to a table that an older monad may have made without it. SQLite has no ADD COLUMN IF NOT EXISTS: one that
 * is there already is an error, for which it waits for no other writer. Any other error is thrown, so that monad does not
 * start without a column that it reads.
 */
export function addColumn(db: Database, table: string, column: string): void {
  try {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column}`);
  } catch (error) {
    if (!String(error).includes("duplicate column name")) {
      throw error;
    }
  }
}
