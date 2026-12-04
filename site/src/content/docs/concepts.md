---
title: Concepts
description: The graph model, the join, and why every result carries a path.
---

## Four layers in one database

Every table carries a `repo` column, `avert:<owner>__<repo>`, so one database holds many repositories and a query never crosses them.

**Code structure** comes from the indexer: `repos`, `files`, `fns`, `routes`, `owners` and `call_sites`, joined by `calls`
(function to function), `routes.handler` and `call_sites.fn`.

**API surface** is a hierarchy in one `surface` table, `provider → resource → operation → param → value`, each row pointing at its
`parent`. A call site `INVOKES` an operation, `USES` params and `PASSES` literal values (with a `role` of primary or fallback and an
`ord`); those links are `call_refs`. Because the surface is a hierarchy, a change attached at any level reaches every call site beneath it.

**Changes** are `changes` rows (kind `removed`, `renamed`, `deprecated`, `retired` or `added`) that `AFFECTS` a surface node, with
`REPLACEMENT` links to what replaces it (`change_targets`) and a `releases` row for the SDK release that caused it.

**Memory** is `findings` and `decisions`: a finding is one change at one call site, and a decision is something an agent or person
said about it.

## The join

A finding is one change at one call site. Two queries produce it (see the [query reference](/reference/queries/)):

1. **Down:** from the change, along `AFFECTS`, down the `parent` links (at most four levels) to every leaf, then to the call site
   that invokes, uses or passes it. One hop over `aliases` lets a change to a pinned model reach calls that pass a rolling alias.
2. **Up:** from the call site's function, up `calls` (at most eight levels) to the function a route is `handler` of, and to the
   teams that own the file.

Both are recursive CTEs. The rows they return carry the walked nodes, which is where the evidence path comes from.

## Every result returns its path

Each tool result carries `path`: an ordered list of steps `{kind, id, label, file?, line?, edge}`. The CLI prints it, the web view
draws it, and issue and pull request bodies embed it, so a finding is never an unexplained claim.

## Ranking and batching

- **Reach:** `rank_findings` scores severity × urgency × reach, where reach counts routes and adds the PageRank of the most central
  function on the chain. PageRank is computed in the application over the `calls` edges.
- **Batches:** `migration_batches` takes connected components over findings that share an owner and a change or a function. One
  batch becomes one issue.
