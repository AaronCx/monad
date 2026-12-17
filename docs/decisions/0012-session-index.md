# 0012: An index over the session log

Date: 2026-12-16 (written 2026-10-11 as phase 1 of monad Link)
Status: accepted

## Context

A session is an append-only log. To find one again, a person needs a title, the projects it worked in
and a search over what was said. None of this is in the log as such, and the log can hold secrets.

## Decision

- **Derived, never a second truth.** Three things are computed from the log in the transaction of every
  append: a full-text index (SQLite FTS5), the git repositories a session touched, and its title. Each can be
  thrown away and built again. `PRAGMA user_version` holds the generation of the index; a database of an
  older one, or of monad before the index, is caught up when it is opened.
- **Indexing never fails an append.** A row that cannot be indexed is left out, with a warning that names
  the session and the event and never the text.
- **Everything is redacted before it is written** (`packages/checks/src/redact.ts`): the patterns of the
  secrets check and an entropy pass. Agent text arrives in pieces, so a whole row is redacted anew with each
  piece, and a long turn is split into rows that see 4 KiB of text on both sides. Tool output and thoughts
  are never indexed. The log itself is not redacted.
- **A query never reaches `MATCH` as typed.** Every word and phrase is quoted (`toFtsQuery`), so nothing in
  it is an operator. When no row has all words, rows with any of them are given. What was said comes before
  tool calls, and a caller can cap the hits per session.
- **A path is judged before it is looked up** (`lookupPath` in `repos.ts`). Agents name paths in calls that
  nobody has approved. On Windows, looking up `\\server\share` contacts that machine and offers it the user's
  login, so a path on another machine or a device name is refused by its spelling (`containment.ts`), also
  when a `.git` file points there. Only regular, small `.git` files are read, because reading a named pipe
  would stop the daemon. A call counts with its first 200 paths.
- **Not in memory.** `monad exec` keeps its log in memory and ends with it. Indexing 2,000 streamed words costs
  about 250 ms there instead of 20, so such a store has no index unless it is asked for.
- **FTS5 is not required.** Without it the store opens, says so once, and finds nothing; titles and
  repositories work. The database stays at generation 0, so a build with FTS5 indexes it later.

## Limits

- On disk an agent's word costs about 0.3 ms instead of 0.04. Models write far slower than that.
- A secret that no pattern knows and that does not look random is indexed. So is one that is split over more
  than 4 KiB.
- A path with a space is cut at the space when it comes from a command line. Structured paths are not.
- A repository counts as touched when a call names a path in it, also when the call was then denied.
- There is no route for the search yet. The routes for titles are in `docs/architecture.md`.
