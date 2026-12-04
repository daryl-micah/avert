---
title: Storage
description: How Avert stores its data in Postgres, runs locally on embedded PGlite, and how the join and the claim are written in SQL.
---

Avert answers one question: *a provider changed something, so which of my routes and teams does that break?* The data it needs fits in
ordinary tables. It runs on Postgres: an embedded copy ([PGlite](https://pglite.dev)) on your machine, so only Node is required, or
any Postgres server (Neon for the hosted demo) when `DATABASE_URL` is set.

## The use case

A retired model id, a removed parameter or a sunset API version does not show up in a manifest. To find what it breaks you have to
follow links that already exist in your code and in the provider's API:

```text
change → API surface (provider → resource → operation → param → value)
       → call site that passes that value (even through a rolling alias)
       → function → the functions that call it → route → owning team
```

The first half goes **down** a hierarchy of unknown depth. The second goes **up** a call chain of unknown depth. Both are recursive
queries, and the result is a path that can be shown as evidence, not a count.

## How Avert uses it

| Need | Postgres feature | Where |
|---|---|---|
| Change → call sites, through aliases | Recursive CTE down `surface.parent`, depth 4, then one hop over `aliases` | `IMPACT_DOWN` |
| Call site → routes and owners | Recursive CTE up `calls`, depth 8, cycle-checked by the path array | `IMPACT_UP` |
| Rank by how central a function is | PageRank in the application over the `calls` edges | `rank_findings` |
| Group findings into one issue each | Connected components in the application over `SAME_FIX_PAIRS` | `migration_batches` |
| Two agents never take the same finding | One `UPDATE ... WHERE status = 'open' RETURNING`, atomic under the row lock | `claim_finding` |
| Agents remember across sessions | `decisions` rows next to the findings | `recall`, `record_decision` |

The full SQL for each row is in the [query reference](/reference/queries/), generated from `src/queries.ts`.

## The path is rebuilt from the rows

Both recursive queries return the nodes they walked (as JSON), and Avert wraps them back into steps, so every tool result carries a
`path`, for example:

```text
ChangeEvent  retired: claude-3-5-sonnet-20241022 …   -AFFECTS->
Value        "claude-3-5-sonnet-20241022"            <-RESOLVES_TO-
Value        "claude-3-5-sonnet-latest" (alias)      <-PASSES-
CallSite     claude.messages.create(  support/app/llm.py:19   <-HAS_CALL_SITE-
Function     answer()  →  draft_reply()  →  reply()   <-HANDLED_BY-
Route        POST /support/reply                     <-OWNS-
Team         @acme/support-ai
```

## How the data is laid out

- **One database, many repositories.** Every table has a `repo` column (`avert:<owner>__<repo>`) that leads every key, so a repository
  is one slice of each table. The surface and change rows a repository needs are written into its own slice, with ids that are
  identical everywhere.
- **Numbered migrations** in `src/sql/` (`001_init.sql`, ...) are applied once each and recorded in `schema_migrations`.
- **Idempotent writes.** Indexing upserts with `INSERT ... ON CONFLICT` and stamps each row with the run id. A final sweep deletes
  rows the run did not see, so a re-index reflects the code as it is now and never duplicates.
- **The claim is the coordination primitive.** Claiming a finding is a single `UPDATE ... WHERE status = 'open' RETURNING id`;
  Postgres re-checks the condition under the row lock, so there is no lock service. `scripts/concurrency.ts` races several
  claimers and asserts no finding is claimed twice. Set `DATABASE_URL` to make them separate processes.

## Running it

With nothing configured, Avert keeps PGlite files in `~/.avert/db` (`AVERT_DATA_DIR` changes it; `memory://` is a throwaway
database, which the tests use). PGlite is one process at a time: to run several (an MCP server and a CLI at once, or racing
migrators), point them all at a Postgres server with `DATABASE_URL`. TLS and credentials come from the connection string.

The hosted server is read-only. `AVERT_READ_ONLY` runs every query in a `READ ONLY` transaction with a 15-second statement timeout,
skips migrations, and should connect as a database role that is granted `SELECT` only. It serves only the repositories on its
allowlist (`AVERT_PUBLIC_GRAPHS`).

To move data between databases, re-run `avert index` and `avert sync` against the target; re-indexing a repository takes seconds.
