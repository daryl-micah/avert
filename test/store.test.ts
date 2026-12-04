import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// End to end on in-memory PGlite: index the acme fixture, sync lifecycle changes, trace one, claim concurrently.
process.env.AVERT_DATA_DIR = 'memory://';
const { close, query } = await import('../src/db.js');
const { createFindings, syncLifecycle } = await import('../src/changes.js');
const { indexRepo } = await import('../src/indexer/index.js');
const { render } = await import('../src/path.js');
const T = await import('../src/tools.js');

const repo = 'examples/acme';

beforeAll(async () => {
  await indexRepo(repo);
  await syncLifecycle(repo);
  await createFindings(repo);
});
afterAll(close);

describe('storage on PGlite', () => {
  it('indexes call sites, routes and owners, and re-indexing is idempotent', async () => {
    const count = async () => (await query(`SELECT (SELECT count(*) FROM call_sites)::int AS cs, (SELECT count(*) FROM routes)::int AS r, (SELECT count(*) FROM surface)::int AS s`))[0];
    const first = await count();
    expect(first.cs).toBeGreaterThan(0);
    expect(first.r).toBeGreaterThan(0);
    await indexRepo(repo);
    expect(await count()).toEqual(first);
  });

  it('traces a change down to call sites and up to routes and owners, with a path', async () => {
    const { changes } = await T.listChanges({ repo });
    expect(changes.length).toBeGreaterThan(0);
    const hit = await Promise.all(changes.map((c) => T.blastRadius({ repo, change_id: c.id }))).then((all) => all.find((b) => b.routes.length && b.owners.length));
    expect(hit).toBeDefined();
    const kinds = hit!.path.map((s) => s.kind);
    expect(kinds[0]).toBe('ChangeEvent');
    expect(kinds).toContain('CallSite');
    expect(kinds).toContain('Route');
    expect(kinds[kinds.length - 1]).toBe('Team');
    expect(render(hit!.path)).toContain('<-HAS_CALL_SITE-');
  });

  it('ranks and batches findings', async () => {
    const { findings } = await T.rankFindings({ repo });
    expect(findings.length).toBeGreaterThan(0);
    const { batches } = await T.migrationBatches({ repo });
    expect(batches.flatMap((b) => b.findings).sort()).toEqual(findings.map((f) => f.id).sort());
  });

  it('lets exactly one of many concurrent claims win', async () => {
    const [f] = (await T.listFindings({ repo, status: 'open' })).findings;
    const results = await Promise.all(Array.from({ length: 8 }, (_, i) => T.claimFinding({ repo, finding_id: f.id, agent: `a${i}` })));
    expect(results.filter((r) => r.claimed)).toHaveLength(1);
    const loser = results.find((r) => !r.claimed)!;
    expect(loser.claimed_by).toBe(results.find((r) => r.claimed)!.agent);
    await T.setStatus(repo, f.id, 'open');
  });

  it('records decisions and recalls them', async () => {
    const [f] = (await T.listFindings({ repo })).findings;
    await T.recordDecision({ repo, finding_id: f.id, kind: 'defer', reason: 'later', agent: 'test' });
    expect((await T.recall({ repo, finding_id: f.id })).decisions).toMatchObject([{ kind: 'defer', agent: 'test', finding: f.id }]);
  });
});
