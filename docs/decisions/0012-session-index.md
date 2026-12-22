# 0012: An index over the session log

Date: 2026-12-16 (phase 1 of monad Link, written 2026-10-11, with the index part new)
Status: accepted

## Context

A session is an append-only log. To find one again, a person needs a title, the projects it worked in
and a search over what was said. None of this is in the log as such, and the log can hold secrets.

## Decision

- **Derived, never a second truth.** Three things are computed from the log in the transaction of every
  append: a full-text index (SQLite FTS5), the git repositories a session touched, and its title. Each can be
  thrown away and built again. `PRAGMA user_version` holds the generation of the index. An older database is
  caught up when it is opened; the index of a newer monad is left alone, and that database is not searched.
- **A turn is indexed when it ends** (`SessionIndexer`). What the agent says waits in memory, at most about
  260 KiB of text, and is then redacted and written whole. The October version rewrote a row with every streamed word,
  which cost up to 250 ms a word after a large message, and left half a secret searchable until its
  other half came. The price: what is being said now is not found yet.
- **Rows of a turn that has not ended are provisional.** When the process stops in the middle of one, the next
  open writes what there is. If the turn goes on, its rows are made anew from its beginning. So the index of
  a log is the same whenever monad stopped.
- **Nothing that goes wrong with the index fails an append or the open.** When an append fails, it is made again
  without the index. If that works, the index rests, and the next start builds it anew; so it does when a search
  meets damage. A lock that another program holds fails an append as it did before, and leaves the index alone. An
  event that cannot be read is left out. Warnings name sessions and error codes, never text.
- **Text is redacted before it is written** (`packages/checks/src/redact.ts`): the patterns of the secrets
  check, here also where a token stands right next to letters, an entropy pass, and what the end of a text cuts
  off. A secret is never cut between two rows; one that only shows as a secret through what follows it is found
  within 4 KiB. Derived titles and the paths of commands go through the same. Tool output and thoughts are never
  indexed. The log itself is not redacted.
- **A query never reaches `MATCH` as typed.** Every word and phrase is quoted (`toFtsQuery`), so nothing in it is
  an operator. 1,000 characters and 32 words are read, 16 of one phrase. When no row has all words, rows with any of
  them are given. What was said comes before tool calls, and a caller can cap the hits per session.
- **Snippets are monad's own** (`snippetOf`). SQLite's `snippet()` takes time with the square of the matches in a
  row: one message of 300 KB, the same word over and over, took 26 s.
- **A path is judged before it is looked up** (`lookupPath` and `locate` in `repos.ts`). Agents name paths in calls
  nobody has approved. On Windows, looking up `\\server\share` contacts that machine and offers it the user's
  login. Such paths, device names, and folders that the system mounts at the first look (`/net`, and `/home` on
  macOS) are refused by their spelling, also where a link or a `.git` file leads to them. Only small regular
  `.git` files are read, because a named pipe would stop the daemon. An event gets 200 paths, and no further one
  after 50 ms.
- **Not in memory.** `monad exec` keeps its log in memory and ends with it. Nothing searches that, so such a store has
  no index unless it is asked for.
- **FTS5 is not required.** Without it the store opens, says so, and finds nothing; titles and repositories work. The
  database stays at generation 0, so a build with FTS5 indexes it later.

## Limits

- A secret that no pattern knows and that does not look random is indexed. A title that a person sets is not
  redacted; control characters and those that turn text around are taken out of it. The path of a repository is not
  redacted.
- A token cut in two by something else, such as a line break, is not seen as one.
- A path with a space is cut at the space when it comes from a command line. Structured paths are not.
- A repository counts as touched when a call names a path in it, also when the call was then denied.
- A link that is changed between the look at it and the look behind it is followed. That takes a program that already
  runs on the machine.
- Damage is noticed only when SQLite reports it. Some of it just gives no hits, until an append meets it: an index
  without its list of parts does that in every version tried, one with empty blocks in 3.53.0.
- When the inner tables of FTS5 are damaged as tables, or its settings are, SQLite cannot remove them, and there is no
  search with that file. Nothing else is affected.
- The search has a route for a paired phone only (record 0014), none for the command line. The route for titles is in
  `docs/architecture.md`.
