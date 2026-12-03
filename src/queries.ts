// Every SQL statement Avert depends on, in one place.
// Each export is documented with its purpose and the tool or component that uses it;
// the site's query reference is generated from these comments (`pnpm docs:gen`).
// Parameters are positional; $1 is always the repo (graph name). Bulk writes take a JSON array of rows as $2.

// ---------------------------------------------------------------------------
// Indexer writes (code structure). All upsert on stable ids and stamp `seen`,
// so re-indexing is idempotent and stale rows are removed afterwards.
// ---------------------------------------------------------------------------

/** Upsert the repo row. Params: repo, url, run. Used by: indexer. */
export const UPSERT_REPO = `
INSERT INTO repos (name, url, indexed_at) VALUES ($1, $2, $3)
ON CONFLICT (name) DO UPDATE SET url = EXCLUDED.url, indexed_at = EXCLUDED.indexed_at`;

/** The URL a repo name is already bound to, so two repos never share one name. Used by: indexer. */
export const REPO_URL = `SELECT url FROM repos WHERE name = $1`;

/** Repos in the database. Used by: web server, MCP server. */
export const LIST_REPOS = `SELECT name FROM repos ORDER BY name COLLATE "C"`;

/** Upsert files. Params: repo, rows, run. Used by: indexer. */
export const UPSERT_FILES = `
INSERT INTO files (repo, id, path, lang, seen)
SELECT DISTINCT ON (x.id) $1::text, x.id, x.path, x.lang, $3::text
FROM jsonb_to_recordset($2::jsonb) AS x(id text, path text, lang text)
ON CONFLICT (repo, id) DO UPDATE SET path = EXCLUDED.path, lang = EXCLUDED.lang, seen = EXCLUDED.seen`;

/** Upsert functions; `file` is the path of the file that defines them. Used by: indexer. */
export const UPSERT_FUNCTIONS = `
INSERT INTO fns (repo, id, name, file, line, seen)
SELECT DISTINCT ON (x.id) $1::text, x.id, x.name, x.path, x.line, $3::text
FROM jsonb_to_recordset($2::jsonb) AS x(id text, name text, path text, line int)
ON CONFLICT (repo, id) DO UPDATE SET name = EXCLUDED.name, file = EXCLUDED.file, line = EXCLUDED.line, seen = EXCLUDED.seen`;

/** Function-to-function call edges. `via` is "import" (resolved) or "name" (unique-name heuristic). Used by: indexer. */
export const UPSERT_CALLS = `
INSERT INTO calls (repo, src, dst, line, via, seen)
SELECT DISTINCT ON (x."from", x."to") $1::text, x."from", x."to", x.line, x.via, $3::text
FROM jsonb_to_recordset($2::jsonb) AS x("from" text, "to" text, line int, via text)
ON CONFLICT (repo, src, dst) DO UPDATE SET line = EXCLUDED.line, via = EXCLUDED.via, seen = EXCLUDED.seen`;

/** Routes and their handler functions. Used by: indexer. */
export const UPSERT_ROUTES = `
INSERT INTO routes (repo, id, method, path, file, line, handler, seen)
SELECT DISTINCT ON (x.id) $1::text, x.id, x.method, x.path, x.file, x.line, x.handler, $3::text
FROM jsonb_to_recordset($2::jsonb) AS x(id text, method text, path text, file text, line int, handler text)
ON CONFLICT (repo, id) DO UPDATE SET method = EXCLUDED.method, path = EXCLUDED.path, file = EXCLUDED.file, line = EXCLUDED.line, handler = EXCLUDED.handler, seen = EXCLUDED.seen`;

/** CODEOWNERS team handles and the files they own. Used by: indexer. */
export const UPSERT_OWNERS = `
INSERT INTO owners (repo, team, file, seen)
SELECT DISTINCT ON (x.team, x.file) $1::text, x.team, x.file, $3::text
FROM jsonb_to_recordset($2::jsonb) AS x(team text, file text)
ON CONFLICT (repo, team, file) DO UPDATE SET seen = EXCLUDED.seen`;

/**
 * API surface, created on demand by the indexer and in full by the SDK differ; both upsert the same ids:
 * provider > resource (> resource)* > operation > param > value, each row pointing at its parent.
 * Resources are written one depth level per call so each parent already exists.
 * Used by: indexer, SDK differ.
 */
export const UPSERT_PROVIDERS = `
INSERT INTO surface (repo, id, kind, name)
SELECT DISTINCT ON (x.id) $1::text, x.id, 'provider', x.name
FROM jsonb_to_recordset($2::jsonb) AS x(id text, name text)
ON CONFLICT (repo, id) DO UPDATE SET name = EXCLUDED.name`;

export const UPSERT_RESOURCES = `
INSERT INTO surface (repo, id, kind, name, provider, parent)
SELECT DISTINCT ON (x.id) $1::text, x.id, 'resource', x.name, x.provider, x.parent
FROM jsonb_to_recordset($2::jsonb) AS x(id text, name text, provider text, parent text)
ON CONFLICT (repo, id) DO UPDATE SET name = EXCLUDED.name, provider = EXCLUDED.provider, parent = EXCLUDED.parent`;

export const UPSERT_OPERATIONS = `
INSERT INTO surface (repo, id, kind, name, provider, parent)
SELECT DISTINCT ON (x.id) $1::text, x.id, 'operation', x.name, x.provider, x.parent
FROM jsonb_to_recordset($2::jsonb) AS x(id text, name text, provider text, parent text)
ON CONFLICT (repo, id) DO UPDATE SET name = EXCLUDED.name, provider = EXCLUDED.provider, parent = EXCLUDED.parent`;

export const UPSERT_PARAMS = `
INSERT INTO surface (repo, id, kind, name, parent)
SELECT DISTINCT ON (x.id) $1::text, x.id, 'param', x.name, x.op
FROM jsonb_to_recordset($2::jsonb) AS x(id text, name text, op text)
ON CONFLICT (repo, id) DO UPDATE SET name = EXCLUDED.name, parent = EXCLUDED.parent`;

/** Call sites and the operation they invoke. Params: repo, rows, run. Used by: indexer. */
export const UPSERT_CALL_SITES = `
WITH x AS (
  SELECT DISTINCT ON (id) * FROM jsonb_to_recordset($2::jsonb)
  AS x(id text, fn text, op text, file text, line int, snippet text, provider text, sdk_version text, binding text)
), cs AS (
  INSERT INTO call_sites (repo, id, fn, file, line, snippet, provider, sdk_version, binding, seen)
  SELECT $1::text, id, fn, file, line, snippet, provider, sdk_version, binding, $3::text FROM x
  ON CONFLICT (repo, id) DO UPDATE SET fn = EXCLUDED.fn, file = EXCLUDED.file, line = EXCLUDED.line, snippet = EXCLUDED.snippet,
    provider = EXCLUDED.provider, sdk_version = EXCLUDED.sdk_version, binding = EXCLUDED.binding, seen = EXCLUDED.seen
)
INSERT INTO call_refs (repo, cs, target, rel, seen) SELECT $1::text, id, op, 'INVOKES', $3::text FROM x
ON CONFLICT (repo, cs, target, rel) DO UPDATE SET seen = EXCLUDED.seen`;

/** Param use by a call site; `binding` is literal | dynamic. Used by: indexer. */
export const UPSERT_USES = `
INSERT INTO call_refs (repo, cs, target, rel, binding, seen)
SELECT DISTINCT ON (x.cs, x.param) $1::text, x.cs, x.param, 'USES', x.binding, $3::text
FROM jsonb_to_recordset($2::jsonb) AS x(cs text, param text, binding text)
ON CONFLICT (repo, cs, target, rel) DO UPDATE SET binding = EXCLUDED.binding, seen = EXCLUDED.seen`;

/** Literal values passed by a call site; `role` primary | fallback and `ord` form the fallback chain. Used by: indexer. */
export const UPSERT_PASSES = `
WITH x AS (
  SELECT DISTINCT ON (cs, id) * FROM jsonb_to_recordset($2::jsonb)
  AS x(cs text, param text, id text, value text, pinned boolean, role text, ord int)
), v AS (
  INSERT INTO surface (repo, id, kind, parent, value, pinned)
  SELECT DISTINCT ON (id) $1::text, id, 'value', param, value, pinned FROM x
  ON CONFLICT (repo, id) DO UPDATE SET value = EXCLUDED.value, pinned = EXCLUDED.pinned, parent = EXCLUDED.parent
)
INSERT INTO call_refs (repo, cs, target, rel, role, ord, seen) SELECT $1::text, cs, id, 'PASSES', role, ord, $3::text FROM x
ON CONFLICT (repo, cs, target, rel) DO UPDATE SET role = EXCLUDED.role, ord = EXCLUDED.ord, seen = EXCLUDED.seen`;

/** Remove code-layer rows not seen in this run (deleted files, moved lines). Params: repo, run. Used by: indexer. */
export const DELETE_STALE = [
  `DELETE FROM files WHERE repo = $1 AND seen <> $2`,
  `DELETE FROM fns WHERE repo = $1 AND seen <> $2`,
  `DELETE FROM routes WHERE repo = $1 AND seen <> $2`,
  `DELETE FROM call_sites WHERE repo = $1 AND seen <> $2`,
  `DELETE FROM owners WHERE repo = $1 AND seen <> $2`,
  `DELETE FROM calls WHERE repo = $1 AND seen <> $2`,
  `DELETE FROM call_refs WHERE repo = $1 AND seen <> $2`,
];

// ---------------------------------------------------------------------------
// Change layer. Changes attach to any surface level (operation, param, value),
// so a change reaches every call site beneath its target.
// ---------------------------------------------------------------------------

/**
 * Upsert a change event and point it at its target. Params: repo, id, kind, severity, summary, provider, source, source_url,
 * effective_date, now, target. Used by: SDK differ, lifecycle sync.
 */
export const UPSERT_CHANGE = `
WITH c AS (
  INSERT INTO changes (repo, id, kind, severity, summary, provider, source, source_url, effective_date, seen_at)
  VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
  ON CONFLICT (repo, id) DO UPDATE SET kind = EXCLUDED.kind, severity = EXCLUDED.severity, summary = EXCLUDED.summary,
    provider = EXCLUDED.provider, source = EXCLUDED.source, source_url = EXCLUDED.source_url, effective_date = EXCLUDED.effective_date, seen_at = EXCLUDED.seen_at
)
INSERT INTO change_targets (repo, change, target, rel)
SELECT $1::text, $2::text, s.id, 'AFFECTS' FROM surface s WHERE s.repo = $1 AND s.id = $11 AND s.kind IN ('operation', 'param', 'value')
ON CONFLICT DO NOTHING`;

/** Link a change to its SDK release. Params: repo, id, package, ecosystem, version, from, change. Used by: SDK differ. */
export const UPSERT_RELEASE = `
WITH r AS (
  INSERT INTO releases (repo, id, package, ecosystem, version, from_version) VALUES ($1, $2, $3, $4, $5, $6)
  ON CONFLICT (repo, id) DO UPDATE SET package = EXCLUDED.package, ecosystem = EXCLUDED.ecosystem, version = EXCLUDED.version, from_version = EXCLUDED.from_version
)
UPDATE changes SET release = $2 WHERE repo = $1 AND id = $7`;

/** Link a change to what replaces it (an operation, param or value). Params: repo, change, target. Used by: SDK differ, lifecycle sync. */
export const UPSERT_REPLACEMENT = `
INSERT INTO change_targets (repo, change, target, rel)
SELECT $1::text, c.id, s.id, 'REPLACEMENT' FROM changes c, surface s
WHERE c.repo = $1 AND c.id = $2 AND s.repo = $1 AND s.id = $3 AND s.kind IN ('operation', 'param', 'value')
ON CONFLICT DO NOTHING`;

/** Operations invoked anywhere in this repo, so SDK diffs only ingest changes that can matter. Used by: watcher. */
export const USED_OPERATIONS = `
SELECT o.id, o.provider,
  COALESCE(array_agg(DISTINCT cs.sdk_version) FILTER (WHERE cs.sdk_version IS NOT NULL), '{}') AS versions,
  array_agg(DISTINCT cs.file) AS files
FROM call_refs r
JOIN call_sites cs ON cs.repo = r.repo AND cs.id = r.cs
JOIN surface o ON o.repo = r.repo AND o.id = r.target AND o.kind = 'operation'
WHERE r.repo = $1 AND r.rel = 'INVOKES'
GROUP BY o.id, o.provider`;

/** Model values a repo passes for one provider (lifecycle data matches against these). Params: repo, provider, param. Used by: lifecycle sync. */
export const MODEL_VALUES = `
SELECT v.id, v.value, pa.id AS param
FROM surface v
JOIN surface pa ON pa.repo = v.repo AND pa.id = v.parent AND pa.kind = 'param' AND pa.name = $3
JOIN surface o ON o.repo = v.repo AND o.id = pa.parent AND o.kind = 'operation' AND o.provider = $2
WHERE v.repo = $1 AND v.kind = 'value'`;

/** Record what a rolling alias resolves to; the target is a pinned value under the same param. Params: repo, alias, param, target, value, source_url. Used by: lifecycle sync. */
export const UPSERT_ALIAS = `
WITH t AS (
  INSERT INTO surface (repo, id, kind, parent, value, pinned) VALUES ($1, $4, 'value', $3, $5, true)
  ON CONFLICT (repo, id) DO UPDATE SET value = EXCLUDED.value, pinned = true, parent = EXCLUDED.parent
)
INSERT INTO aliases (repo, alias, target, source_url) VALUES ($1, $2, $4, $6)
ON CONFLICT (repo, alias, target) DO UPDATE SET source_url = EXCLUDED.source_url`;

/** Ensure a value exists (replacement targets). Params: repo, param, id, value, pinned. Used by: lifecycle sync. */
export const UPSERT_VALUE = `
INSERT INTO surface (repo, id, kind, parent, value, pinned) VALUES ($1, $3, 'value', $2, $4, $5)
ON CONFLICT (repo, id) DO UPDATE SET value = EXCLUDED.value, pinned = EXCLUDED.pinned, parent = EXCLUDED.parent`;

/** Changes that can produce findings (everything but notices). Used by: sync_changes. */
export const ACTIONABLE_CHANGES = `SELECT id, summary FROM changes WHERE repo = $1 AND kind <> 'added' ORDER BY id`;

// ---------------------------------------------------------------------------
// Impact: the multi-hop join.
//   down:  change -AFFECTS-> surface node -HAS*-> leaf <-RESOLVES_TO- alias <-USES|PASSES|INVOKES- call site
//   up:    call site <- function <-CALLS*- function <-HANDLED_BY- route ; file <-OWNS- team
// Both halves are recursive CTEs; the walked nodes come back with the rows so the path can be rendered.
// ---------------------------------------------------------------------------

/**
 * Call sites a change reaches, walking down the surface hierarchy (and through rolling aliases).
 * Each row is one way in: the downward walk (change target to leaf, as nodes), the edge into the call site and the alias, if any.
 * Params: repo, change. Used by: blast_radius, watcher.
 */
export const IMPACT_DOWN = `
WITH RECURSIVE down (ids, leaf, depth) AS (
  SELECT ARRAY[t.target], t.target, 0 FROM change_targets t WHERE t.repo = $1 AND t.change = $2 AND t.rel = 'AFFECTS'
  UNION ALL
  SELECT d.ids || s.id, s.id, d.depth + 1 FROM down d JOIN surface s ON s.repo = $1 AND s.parent = d.leaf WHERE d.depth < 4
)
SELECT
  (SELECT to_jsonb(c) FROM changes c WHERE c.repo = $1 AND c.id = $2) AS c,
  x.cs AS callsite, x.rel,
  (SELECT jsonb_agg(to_jsonb(s) ORDER BY u.ord) FROM unnest(d.ids) WITH ORDINALITY AS u(id, ord) JOIN surface s ON s.repo = $1 AND s.id = u.id) AS down,
  (SELECT to_jsonb(s) FROM surface s WHERE s.repo = $1 AND s.id = x.alias) AS alias
FROM down d
CROSS JOIN LATERAL (
  SELECT r.cs, r.rel, NULL::text AS alias FROM call_refs r WHERE r.repo = $1 AND r.target = d.leaf
  UNION ALL
  SELECT r.cs, r.rel, a.alias FROM aliases a JOIN call_refs r ON r.repo = a.repo AND r.target = a.alias WHERE a.repo = $1 AND a.target = d.leaf
) x
ORDER BY x.cs COLLATE "C", cardinality(d.ids) DESC, x.rel, x.alias`;

/**
 * Routes and owners above a call site: every route whose handler reaches the call site's function, as the chain of
 * functions from handler down to that function (at most 8 calls). Rows without a route mean none reaches it.
 * Params: repo, callsite. Used by: blast_radius, explain_path, rank_findings.
 */
export const IMPACT_UP = `
WITH RECURSIVE chain (path, depth) AS (
  SELECT ARRAY[cs.fn], 0 FROM call_sites cs WHERE cs.repo = $1 AND cs.id = $2
  UNION ALL
  SELECT ARRAY[c.src] || ch.path, ch.depth + 1 FROM chain ch JOIN calls c ON c.repo = $1 AND c.dst = ch.path[1]
  WHERE ch.depth < 8 AND NOT c.src = ANY(ch.path)
)
SELECT to_jsonb(cs) AS cs, to_jsonb(f) AS f, x.route AS r,
  (SELECT jsonb_agg(to_jsonb(fx) ORDER BY u.ord) FROM unnest(x.path) WITH ORDINALITY AS u(id, ord) JOIN fns fx ON fx.repo = $1 AND fx.id = u.id) AS chain,
  ARRAY(SELECT o.team FROM owners o WHERE o.repo = $1 AND o.file = cs.file ORDER BY o.team COLLATE "C") AS owners
FROM call_sites cs
JOIN fns f ON f.repo = cs.repo AND f.id = cs.fn
LEFT JOIN (SELECT to_jsonb(r) AS route, r.id AS route_id, ch.path, ch.depth FROM chain ch JOIN routes r ON r.repo = $1 AND r.handler = ch.path[1]) x ON TRUE
WHERE cs.repo = $1 AND cs.id = $2
ORDER BY x.depth, x.route_id COLLATE "C"`;

/** Change events in this repo, optionally filtered. Params: repo, kind, provider. Used by: list_changes. */
export const LIST_CHANGES = `
SELECT to_jsonb(c) AS c,
  ARRAY(SELECT t.target FROM change_targets t WHERE t.repo = c.repo AND t.change = c.id AND t.rel = 'AFFECTS' ORDER BY t.target COLLATE "C") AS targets,
  ARRAY(SELECT t.target FROM change_targets t WHERE t.repo = c.repo AND t.change = c.id AND t.rel = 'REPLACEMENT' ORDER BY t.target COLLATE "C") AS replacements,
  c.release
FROM changes c
WHERE c.repo = $1 AND ($2::text IS NULL OR c.kind = $2) AND ($3::text IS NULL OR c.provider = $3)
ORDER BY c.severity COLLATE "C", c.id COLLATE "C"`;

/**
 * The mechanical edit for a finding: its change's target, the replacement named by the change (if any), and the alias
 * the call site actually passes when the target is a retired value. Params: repo, finding. Used by: open_pr, migrator.
 */
export const PLANNED_EDIT = `
SELECT to_jsonb(t) AS t, to_jsonb(rep) AS rep, to_jsonb(al) AS alias
FROM findings f
JOIN change_targets a ON a.repo = f.repo AND a.change = f.change AND a.rel = 'AFFECTS'
JOIN surface t ON t.repo = f.repo AND t.id = a.target
LEFT JOIN change_targets rt ON rt.repo = f.repo AND rt.change = f.change AND rt.rel = 'REPLACEMENT'
LEFT JOIN surface rep ON rep.repo = f.repo AND rep.id = rt.target
LEFT JOIN LATERAL (
  SELECT v.* FROM call_refs r JOIN aliases a2 ON a2.repo = r.repo AND a2.alias = r.target AND a2.target = t.id
  JOIN surface v ON v.repo = r.repo AND v.id = r.target
  WHERE r.repo = f.repo AND r.cs = f.callsite AND r.rel = 'PASSES' LIMIT 1
) al ON TRUE
WHERE f.repo = $1 AND f.id = $2`;

// ---------------------------------------------------------------------------
// Findings: one per (change, call site). Created by the watcher, claimed by migrators.
// ---------------------------------------------------------------------------

/** Create findings idempotently; status starts `open` and is never reset by a re-run. Params: repo, rows, now. Used by: watcher. */
export const UPSERT_FINDINGS = `
INSERT INTO findings (repo, id, change, callsite, status, created_at, kind, severity, routes, owners, summary)
SELECT DISTINCT ON (x.id) $1::text, x.id, x.change, x.callsite, 'open', $3::text, c.kind, c.severity, x.routes, x.owners, x.summary
FROM jsonb_to_recordset($2::jsonb) AS x(id text, change text, callsite text, routes jsonb, owners jsonb, summary text)
JOIN changes c ON c.repo = $1 AND c.id = x.change
JOIN call_sites cs ON cs.repo = $1 AND cs.id = x.callsite
ON CONFLICT (repo, id) DO UPDATE SET kind = EXCLUDED.kind, severity = EXCLUDED.severity, routes = EXCLUDED.routes, owners = EXCLUDED.owners, summary = EXCLUDED.summary`;

/** Findings with their call site and change. Params: repo, status, id. Used by: rank_findings, migration_batches, explain_path, migrator. */
export const LIST_FINDINGS = `
SELECT to_jsonb(f) AS f, to_jsonb(cs) AS cs, to_jsonb(c) AS c
FROM findings f
JOIN call_sites cs ON cs.repo = f.repo AND cs.id = f.callsite
JOIN changes c ON c.repo = f.repo AND c.id = f.change
WHERE f.repo = $1 AND ($2::text IS NULL OR f.status = $2) AND ($3::text IS NULL OR f.id = $3)
ORDER BY f.id COLLATE "C"`;

// ---------------------------------------------------------------------------
// Graph algorithms. PageRank and connected components run in the application over these two edge lists.
// ---------------------------------------------------------------------------

/** Call edges, for PageRank: functions many paths flow into score higher. A finding's criticality uses the highest-ranked function on its path. Used by: rank_findings. */
export const CALL_EDGES = `SELECT src, dst FROM calls WHERE repo = $1`;

/** Every function id (the PageRank node set). Used by: rank_findings. */
export const FUNCTION_IDS = `SELECT id FROM fns WHERE repo = $1`;

/** Functions on the call chain above a call site (for summing criticality). Params: repo, callsite. Used by: rank_findings. */
export const CHAIN_FUNCTIONS = `
WITH RECURSIVE up (id, depth) AS (
  SELECT cs.fn, 0 FROM call_sites cs WHERE cs.repo = $1 AND cs.id = $2
  UNION
  SELECT c.src, up.depth + 1 FROM up JOIN calls c ON c.repo = $1 AND c.dst = up.id WHERE up.depth < 8
)
SELECT (SELECT cs.fn FROM call_sites cs WHERE cs.repo = $1 AND cs.id = $2) AS fn,
  COALESCE(array_agg(DISTINCT id) FILTER (WHERE depth > 0), '{}') AS callers
FROM up`;

/**
 * Batching edges: two open findings belong in one fix when they share an owner team and either the same
 * change or the same function (e.g. a primary call and its fallback, or two changes on one call site).
 * The application takes connected components over these pairs: each component is one migration batch. Used by: migration_batches.
 */
export const SAME_FIX_PAIRS = `
SELECT a.id AS a, b.id AS b
FROM findings a JOIN findings b ON b.repo = a.repo AND a.id < b.id AND a.owners = b.owners
WHERE a.repo = $1 AND a.status <> 'done' AND b.status <> 'done' AND (
  a.change = b.change OR EXISTS (
    SELECT 1 FROM call_sites x JOIN call_sites y ON y.repo = x.repo AND y.fn = x.fn
    WHERE x.repo = a.repo AND x.id = a.callsite AND y.id = b.callsite))`;

/** Persist the batch id on each finding. Params: repo, rows. Used by: migration_batches. */
export const SET_BATCH = `
UPDATE findings f SET batch = x.batch FROM jsonb_to_recordset($2::jsonb) AS x(id text, batch text) WHERE f.repo = $1 AND f.id = x.id`;

// ---------------------------------------------------------------------------
// Coordination and memory
// ---------------------------------------------------------------------------

/**
 * Atomic claim: succeeds only if the finding is still open. The UPDATE re-checks the status under the row lock,
 * so two agents can never both win, in one process or many. Params: repo, id, agent, now. Used by: claim_finding, migrator.
 */
export const CLAIM = `
UPDATE findings SET status = 'claimed', claimed_by = $3, claimed_at = $4
WHERE repo = $1 AND id = $2 AND status = 'open'
RETURNING id`;

/** Who holds a finding (for a failed claim's message). Used by: claim_finding. */
export const FINDING_STATUS = `SELECT status, claimed_by, url FROM findings WHERE repo = $1 AND id = $2`;

/** Move a finding through its lifecycle: open -> claimed -> done | declined. Clears the agent holder: only CLAIM sets one. Params: repo, id, status, url, now. Used by: migrator, record_decision. */
export const SET_STATUS = `
UPDATE findings SET status = $3, updated_at = $5, claimed_by = NULL, url = COALESCE($4, url) WHERE repo = $1 AND id = $2`;

/** Episodic memory: a decision about a finding, with who made it and from which client. Params: repo, id, finding, kind, reason, agent, client, now. Used by: record_decision. */
export const RECORD_DECISION = `
INSERT INTO decisions (repo, id, finding, kind, reason, agent, client, at)
SELECT $1, $2, f.id, $4, $5, $6, $7, $8 FROM findings f WHERE f.repo = $1 AND f.id = $3
RETURNING id`;

/** Decisions on the given findings, or on all of them when the list is empty. Params: repo, findings. Used by: recall. */
export const RECALL = `
SELECT finding, id, kind, reason, agent, client, at FROM decisions
WHERE repo = $1 AND (cardinality($2::text[]) = 0 OR finding = ANY($2::text[]))
ORDER BY at DESC, id COLLATE "C" LIMIT 50`;
