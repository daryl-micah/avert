// Several migrators race to claim the same findings. Each claim is one conditional write
// (`UPDATE findings SET status = 'claimed' WHERE status = 'open' RETURNING id`); Postgres re-checks the WHERE under the row lock,
// so every finding must end up claimed exactly once. Usage: tsx scripts/concurrency.ts [repo] [agents]
// With DATABASE_URL each racer is a separate process (a real multi-writer race). PGlite holds one process at a time, so without it
// the racers are concurrent claims inside this one process. Each racer claims every finding through the `claim_finding` tool and
// keeps what it wins (a migrator dry run releases its claims, which would legitimately let another claim the same finding again).
import { spawn } from 'node:child_process';
import { close, graphName, query } from '../src/db.js';
import { callTool } from '../src/registry.js';

async function racer(repo: string, agent: string): Promise<string[]> {
  const ctx = { agent };
  const open = (await callTool('list_findings', { repo, status: 'open' }, ctx)).findings as { id: string }[];
  const claimed: string[] = [];
  for (const f of open) if ((await callTool('claim_finding', { repo, finding_id: f.id }, ctx)).claimed) claimed.push(f.id);
  return claimed;
}

if (process.argv[2] === '--worker') {
  const [, , , repo, agent] = process.argv;
  console.log(JSON.stringify(await racer(repo, agent)));
  await close();
  process.exit(0);
}

const repo = process.argv[2] ?? 'examples/acme';
const n = Number(process.argv[3] ?? 5);
const g = graphName(repo);
await query(`UPDATE findings SET status = 'open', claimed_by = NULL WHERE repo = $1`, [g]);
const total = (await query(`SELECT count(*)::int AS n FROM findings WHERE repo = $1`, [g]))[0].n as number;
console.log(`${n} migrators racing for ${total} findings in ${repo} (${process.env.DATABASE_URL ? 'separate processes' : 'one process, PGlite'})`);

const results = await Promise.all(Array.from({ length: n }, (_, i) => {
  const agent = `migrator-${i + 1}`;
  if (!process.env.DATABASE_URL) return racer(repo, agent).then((claimed) => ({ agent, claimed }));
  return new Promise<{ agent: string; claimed: string[] }>((resolve, reject) => {
    const p = spawn('npx', ['tsx', 'scripts/concurrency.ts', '--worker', repo, agent]);
    let out = '';
    p.stdout.on('data', (d) => (out += d));
    p.on('exit', (code) => (code ? reject(new Error(`${agent} exited ${code}`)) : resolve({ agent, claimed: JSON.parse(out.trim().split('\n').pop()!) })));
  });
}));

const claims = results.flatMap((r) => r.claimed);
for (const r of results) console.log(`  ${r.agent}: ${r.claimed.length} claimed`);
const holders = await query(`SELECT id, status, claimed_by AS by FROM findings WHERE repo = $1`, [g]);
const dupes = claims.length - new Set(claims).size;
const unclaimed = holders.filter((h) => h.status !== 'claimed').length;
const mismatched = holders.filter((h) => !results.find((r) => r.agent === h.by)?.claimed.includes(h.id)).length;
console.log(`claims: ${claims.length}/${total}, double claims: ${dupes}, unclaimed: ${unclaimed}, holder mismatches: ${mismatched}`);
await query(`UPDATE findings SET status = 'open', claimed_by = NULL WHERE repo = $1`, [g]);
await close();
if (dupes || unclaimed || mismatched || claims.length !== total) process.exit(1);
