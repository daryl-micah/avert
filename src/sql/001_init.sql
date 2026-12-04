-- One database holds every repo; `repo` is the graph name (`avert:<owner>__<name>`) and leads every key.
-- `seen` stamps rows with the indexer run id so a final sweep deletes what the run did not see.

CREATE TABLE repos (name text PRIMARY KEY, url text, indexed_at text);

-- code layer
CREATE TABLE files (repo text NOT NULL, id text NOT NULL, path text, lang text, seen text, PRIMARY KEY (repo, id));
CREATE TABLE fns (repo text NOT NULL, id text NOT NULL, name text, file text, line int, seen text, PRIMARY KEY (repo, id));
CREATE TABLE calls (repo text NOT NULL, src text NOT NULL, dst text NOT NULL, line int, via text, seen text, PRIMARY KEY (repo, src, dst));
CREATE INDEX calls_dst ON calls (repo, dst);
CREATE TABLE routes (repo text NOT NULL, id text NOT NULL, method text, path text, file text, line int, handler text, seen text, PRIMARY KEY (repo, id));
CREATE INDEX routes_handler ON routes (repo, handler);
CREATE TABLE owners (repo text NOT NULL, team text NOT NULL, file text NOT NULL, seen text, PRIMARY KEY (repo, team, file));

-- API surface: provider > resource* > operation > param > value, one row per node; `parent` is the HAS edge.
CREATE TABLE surface (
  repo text NOT NULL, id text NOT NULL, kind text NOT NULL, name text, provider text, parent text, value text, pinned boolean,
  PRIMARY KEY (repo, id)
);
CREATE INDEX surface_parent ON surface (repo, parent);
CREATE INDEX surface_value ON surface (repo, value);

CREATE TABLE call_sites (
  repo text NOT NULL, id text NOT NULL, fn text, file text, line int, snippet text, provider text, sdk_version text, binding text, seen text,
  PRIMARY KEY (repo, id)
);
CREATE INDEX call_sites_fn ON call_sites (repo, fn);
-- call site -> surface node. rel is INVOKES (operation), USES (param, with binding) or PASSES (value, with role and ord).
CREATE TABLE call_refs (
  repo text NOT NULL, cs text NOT NULL, target text NOT NULL, rel text NOT NULL, binding text, role text, ord int, seen text,
  PRIMARY KEY (repo, cs, target, rel)
);
CREATE INDEX call_refs_target ON call_refs (repo, target);

-- change layer
CREATE TABLE changes (
  repo text NOT NULL, id text NOT NULL, kind text, severity text, summary text, provider text, source text, source_url text,
  effective_date text, seen_at text, release text,
  PRIMARY KEY (repo, id)
);
-- a change attaches to any surface level: rel is AFFECTS or REPLACEMENT
CREATE TABLE change_targets (repo text NOT NULL, change text NOT NULL, target text NOT NULL, rel text NOT NULL, PRIMARY KEY (repo, change, target, rel));
CREATE INDEX change_targets_target ON change_targets (repo, target);
CREATE TABLE releases (repo text NOT NULL, id text NOT NULL, package text, ecosystem text, version text, from_version text, PRIMARY KEY (repo, id));
-- a rolling alias value resolves to a dated model value
CREATE TABLE aliases (repo text NOT NULL, alias text NOT NULL, target text NOT NULL, source_url text, PRIMARY KEY (repo, alias, target));
CREATE INDEX aliases_target ON aliases (repo, target);

-- findings and decisions
CREATE TABLE findings (
  repo text NOT NULL, id text NOT NULL, change text NOT NULL, callsite text NOT NULL, status text NOT NULL,
  kind text, severity text, routes jsonb NOT NULL DEFAULT '[]', owners jsonb NOT NULL DEFAULT '[]', summary text, batch text, url text,
  created_at text, claimed_by text, claimed_at text, updated_at text,
  PRIMARY KEY (repo, id)
);
CREATE INDEX findings_status ON findings (repo, status);
CREATE TABLE decisions (repo text NOT NULL, id text NOT NULL, finding text NOT NULL, kind text, reason text, agent text, client text, at text, PRIMARY KEY (repo, id));
CREATE INDEX decisions_finding ON decisions (repo, finding);
