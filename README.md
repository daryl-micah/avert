# Avert

Avert knows every external API your code calls, sees when a provider changes one, and traces what it breaks: the call site, the
route, the owning team. It then opens the fix as a pull request.

Some API changes have no version to bump: a retired model id, a sunset API version, a parameter removed on the server. Dependency
bots only read manifests, so they miss these. Avert indexes your code into Postgres (an embedded copy, so only Node is needed), tracks
provider changes from machine-readable sources, and joins the two with one recursive query.

- **Docs:** https://avert-agent.vercel.app
- **Live demo (read-only path view):** https://avert-web.bravetree-b234f308.uaenorth.azurecontainerapps.io
- **Hosted MCP endpoint (read-only):** `claude mcp add --transport http avert-demo https://avert-web.bravetree-b234f308.uaenorth.azurecontainerapps.io/mcp`

## What it finds

A rolling alias, `claude-3-5-sonnet-latest`, resolves to a model retired on 2025-10-28. Nothing in the manifest changed, and no
version could have been bumped. This is real output from the demo service in [`examples/acme`](examples/acme):

```text
$ pnpm avert blast examples/acme lifecycle:anthropic:claude-3-5-sonnet-20241022
1 call sites; routes: POST /support/reply; owners: @acme/support-ai

ChangeEvent retired: claude-3-5-sonnet-20241022 retired on 2025-10-28; replacement claude-sonnet-5-5
            -AFFECTS->
Value       "claude-3-5-sonnet-20241022"
            <-RESOLVES_TO-
Value       "claude-3-5-sonnet-latest" (unpinned alias)
            <-PASSES-
CallSite    msg = claude.messages.create(  (support/app/llm.py:19)
            <-HAS_CALL_SITE-
Function    answer()  (support/app/llm.py:10)
            <-CALLS-
Function    draft_reply()  (support/app/main.py:19)
            <-CALLS-
Function    reply()  (support/app/main.py:15)
            <-HANDLED_BY-
Route       POST /support/reply  (support/app/main.py:14)
            (file support/app/llm.py) <-OWNS-
Team        @acme/support-ai
```

Every result Avert returns carries a path like this, so a finding is never an unexplained claim. The agents open pull requests with
the path as evidence, for example [`avert-demo-acme` #8](https://github.com/daryl-micah/avert-demo-acme/pull/8) for this change.

It also runs on real code. Indexing [`flutter-stripe/flutter_stripe`](https://github.com/flutter-stripe/flutter_stripe) takes
about 3 seconds and finds that stripe-node 23 removed `payment_method_types` from `paymentIntents.create`, which is called at
`example/server/src/index.ts:554` and reached from `POST /payment-sheet`.

## Quickstart

You need Node 22+ and pnpm. There is no database to install: Avert keeps its data in an embedded Postgres (PGlite) under `~/.avert/db`.

```bash
git clone https://github.com/daryl-micah/avert && cd avert
pnpm install

pnpm avert index examples/acme       # routes, functions, call chains, API call sites
pnpm avert sync examples/acme        # SDK diffs + model lifecycle data -> findings
pnpm avert changes examples/acme     # list change ids
pnpm avert blast examples/acme <change_id>
pnpm avert web                       # path view in the browser
```

Connect a coding agent over MCP. Avert is on npm as [`avert-mcp`](https://www.npmjs.com/package/avert-mcp), so no clone is needed:

```bash
claude mcp add avert -- npx -y avert-mcp mcp
```

[Cursor, the MCP Inspector and configuration](https://avert-agent.vercel.app/connect/)
are in the docs.

## How it works

1. **Index.** Tree-sitter reads Python and TypeScript and writes functions, call chains, routes (Express/Fastify-style, Next.js app
   router, FastAPI, Flask), `CODEOWNERS` teams, and every call to a known provider SDK, resolved to an operation, parameters and
   literal values. Fallback calls (in an `except`/`catch`, or a list of models) are marked as fallbacks.
2. **Detect.** Avert diffs the SDK version your manifest declares against the latest release, for npm (`.d.ts`) and PyPI (wheels).
   It also reads hand-curated model lifecycle data ([`data/lifecycle`](data/lifecycle)), each file dated and linked to its source.
   Only changes to operations your code calls become findings.
3. **Join.** One recursive query goes down the API surface from the change to your call sites, through rolling aliases. A second goes up
   the call chain to routes and owners.
4. **Act.** Agents rank findings, group them into batches, and open an issue or a pull request. Nothing is merged automatically.

Launch providers are OpenAI, Anthropic, Google Gemini, Stripe and Twilio. Providers are data, not code: a new one is a few lines in
[`data/providers.yaml`](data/providers.yaml).

## Data model

One Postgres database holds every repository; a `repo` column (`avert:<owner>__<repo>`) leads every key. Migrations are numbered files
in [`src/sql/`](src/sql). Set `DATABASE_URL` to use a Postgres server (Neon, for the hosted demo) instead of the embedded PGlite.

```mermaid
graph LR
  subgraph Changes
    CE[changes] -->|REPLACEMENT| V2[surface: value / param]
    SR[releases] --> CE
  end
  subgraph "API surface"
    P[provider] -->|parent| R[resource] -->|parent| O[operation] -->|parent| PA[param] -->|parent| V[value]
    V -.->|aliases| V3[value]
  end
  subgraph "Code structure"
    CS[call_sites] -->|call_refs: INVOKES| O
    CS -->|USES| PA
    CS -->|PASSES| V
    F[fns] --> CS
    F -->|calls| F
    RT[routes] -->|handler| F
    T[owners] --> FI[files]
  end
  CE -->|AFFECTS| P
  subgraph Memory
    FN[findings] --> CS
    FN --> CE
    D[decisions] --> FN
  end
```

A change can attach at any level of the surface (`AFFECTS` on an operation, param or value), and it reaches every call site beneath
it. The full schema is in the [concepts page](https://avert-agent.vercel.app/concepts/).

## The queries

Every SQL query is in [`src/queries.ts`](src/queries.ts), each with its purpose and the tool that uses it. The
[query reference](https://avert-agent.vercel.app/reference/queries/) is generated from that file. The ones that carry the product:

**The join, downward.** `IMPACT_DOWN`: a recursive CTE from a change, down the surface hierarchy (depth 4) to every leaf, then to the
call sites that reach it, including through a rolling alias.

**The join, upward.** `IMPACT_UP`: a recursive CTE from a call site's function, up the call chain (depth 8, cycle-checked) to the
routes and owners it reaches.

**Ranking** runs PageRank in the application over the call edges, so a shared helper on many paths outranks a leaf. **Batching**
takes connected components over findings that share an owner and a change or a function (`SAME_FIX_PAIRS`); one component becomes
one issue.

**Coordination.** Claiming a finding is one statement; Postgres re-checks `status` under the row lock, so two agents can never both win:

```sql
UPDATE findings SET status = 'claimed', claimed_by = $3, claimed_at = $4
WHERE repo = $1 AND id = $2 AND status = 'open'
RETURNING id
```

[`scripts/concurrency.ts`](scripts/concurrency.ts) races several claimers and asserts there are no double claims (separate processes
when `DATABASE_URL` is set).

## MCP tools

Fourteen named domain tools, not a raw SQL box. The MCP server and the built-in agents use the same registry
([`src/registry.ts`](src/registry.ts)); the [tool reference](https://avert-agent.vercel.app/reference/mcp-tools/) is generated from it.

| Area | Tools |
|---|---|
| Index and detect | `index_repo`, `sync_changes`, `list_changes` |
| Trace | `blast_radius`, `list_findings`, `explain_path`, `sdk_params` |
| Prioritise | `rank_findings`, `migration_batches` |
| Coordinate | `claim_finding` |
| Memory | `record_decision`, `recall` |
| Act | `open_issue`, `open_pr` |

## Agents and memory

- **Watcher** (`avert watch`) syncs changes, then ranks the findings and groups them into batches for the migrators.
- **Migrator** (`avert migrate --agent <name>`) claims findings one at a time, recalls earlier decisions, and opens a pull request
  when the change names a replacement, and an issue for its batch otherwise. A failed run releases its claim.
- Agents never talk to each other. The only handoff is the finding's status in the database: `open → claimed → done | declined`.
- **Memory** lives in the database: decisions (`fix`, `defer`, `wontfix`, `accept_risk`, `note`). A second MCP client calls `recall`
  and gets what the first decided. Try it with `pnpm tsx scripts/act3.ts examples/acme`.
- **Pull requests are stable.** Branches are named from the change event, `avert/<provider>/<verb>-<subject>`, never the clock.
  Re-running updates the same branch and pull request instead of opening another.

The agents call Groq's OpenAI-compatible API (`GROQ_API_KEY`, model from `AVERT_MODEL`, default `openai/gpt-oss-120b`). Without a
key they fall back to a deterministic path.

## Limits

Avert reports what it can show evidence for. It does not see dynamic dispatch or dependency injection, model ids built at runtime,
wrappers more than one module deep, router libraries beyond the ones listed above, or provider-default changes where your code
leaves a parameter out. Owners come from `CODEOWNERS` team handles only. Model lifecycle data is hand-curated and only as current
as its `retrieved` date. OpenAPI spec diffs and raw HTTP calls made without an SDK are not covered yet. See
[Limits and roadmap](https://avert-agent.vercel.app/limits/).

## Development

```bash
pnpm test           # extractor, SDK differ, branch-name and storage suites (PGlite, in memory)
pnpm typecheck
pnpm docs:gen       # regenerate the query and tool reference pages from source
```

The repository layout is described in [Contributing](https://avert-agent.vercel.app/contributing/), including how to add a provider,
lifecycle data or an extractor rule. The docs site lives in [`site/`](site) (Astro Starlight), and the hosted demo is the same
`avert web` server, deployed to Azure Container Apps from the [`Dockerfile`](Dockerfile) by [`deploy.yml`](.github/workflows/deploy.yml).

## Built with AI assistance

This project was written with [Claude Code](https://claude.com/claude-code) using Claude Sonnet 5.5: the code, tests, queries and docs
were produced in sessions with it, with the design, scope and review decisions made by the maintainer. At run time the built-in
agents use a model hosted on Groq. Commits made with Claude Code carry a `Co-Authored-By` trailer.

## Background

Avert existed earlier as a Postgres prototype, since archived. This repository is a ground-up rewrite, and no code was
reused from it.

## License

[MIT](LICENSE)
