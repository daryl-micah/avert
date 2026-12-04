import { createHash } from 'node:crypto';
import { graphName, query, type Row } from './db.js';
import { backward, forward, join, step, type GNode, type Step } from './path.js';
import * as Q from './queries.js';
import { latest } from './surface/fetch.js';
import { provider as providerInfo } from './surface/providers.js';
import { surfaceOf } from './surface/sdk-diff.js';

// Domain tools. The MCP server, the agents and the hosted demo all call these functions,
// so there is one implementation of every storage operation.

export interface Impact {
  callsite: { id: string; file: string; line: number; snippet: string; provider: string };
  routes: string[];
  owners: string[];
  path: Step[];              // change -> surface -> call site -> function chain -> route
}

// The queries return rows; path.ts renders nodes by label, so rows are wrapped back into labelled nodes here.
const node = (label: string, properties: Row): GNode => ({ labels: [label], properties });
const surfaceNode = (s: Row): GNode => node(s.kind[0].toUpperCase() + s.kind.slice(1), s);
const edge = (relationshipType: string) => ({ relationshipType });

/** Change -> call sites (down the surface), then call site -> routes and owners (up the call chain). */
export async function impactOf(repo: string, changeId: string): Promise<Impact[]> {
  const g = graphName(repo);
  const down = await query(Q.IMPACT_DOWN, [g, changeId]);
  // a call site can be reached several ways (operation, param, value); keep the most specific (longest surface walk)
  const best = new Map<string, (typeof down)[number]>();
  for (const r of down) {
    const prev = best.get(r.callsite);
    if (!prev || r.down.length > prev.down.length) best.set(r.callsite, r);
  }
  const out: Impact[] = [];
  for (const [csId, r] of best) {
    const changeStep = { ...step(node('ChangeEvent', r.c)), edge: '-AFFECTS->' };
    const surface = r.down.map(surfaceNode) as GNode[];
    const leaf = surface[surface.length - 1];
    const ups = await query(Q.IMPACT_UP, [g, csId]);
    if (!ups.length) continue; // call site's function is not indexed
    const cs = ups[0].cs;
    const csNode = node('CallSite', cs);
    const toCallSite = r.alias // leaf <- (alias) <- call site
      ? backward([csNode, surfaceNode(r.alias), leaf], [edge(r.rel), edge('RESOLVES_TO')])
      : backward([csNode, leaf], [edge(r.rel)]);
    const routes: string[] = [];
    let upPath: Step[] = [];
    for (const u of ups) {
      if (!u.r) continue;
      routes.push(`${u.r.method} ${u.r.path}`);
      const chain = u.chain.map((f: Row) => node('Function', f));
      const seg = backward([node('Route', u.r), ...chain], [edge('HANDLED_BY'), ...chain.slice(1).map(() => edge('CALLS'))]); // function <- ... <- handler <- route
      if (!upPath.length || seg.length > upPath.length) upPath = seg;
    }
    if (!upPath.length) upPath = [step(node('Function', ups[0].f))];
    const owners: string[] = ups[0].owners ?? [];
    const path = join([changeStep, ...forward(surface, surface.slice(1).map(() => edge('HAS')))], toCallSite, [{ ...step(csNode), edge: '<-HAS_CALL_SITE-' }, ...upPath]);
    if (owners.length) {
      path[path.length - 1] = { ...path[path.length - 1], edge: `(file ${cs.file}) <-OWNS-` };
      path.push({ kind: 'Team', id: owners[0], label: owners.join(', ') });
    }
    out.push({ callsite: { id: csId, file: cs.file, line: cs.line, snippet: cs.snippet, provider: cs.provider }, routes: [...new Set(routes)], owners, path });
  }
  return out.sort((a, b) => b.routes.length - a.routes.length || a.callsite.id.localeCompare(b.callsite.id));
}

export async function listChanges(args: { repo: string; kind?: string; provider?: string }) {
  const rows = await query(Q.LIST_CHANGES, [graphName(args.repo), args.kind ?? null, args.provider ?? null]);
  return {
    changes: rows.map((r) => {
      const c = r.c;
      return { id: c.id, kind: c.kind, severity: c.severity, provider: c.provider, summary: c.summary, effective_date: c.effective_date ?? null, source: c.source, source_url: c.source_url, targets: r.targets, replacements: r.replacements, release: r.release ?? null };
    }),
  };
}

export async function blastRadius(args: { repo: string; change_id: string }) {
  const impacts = await impactOf(args.repo, args.change_id);
  return {
    change_id: args.change_id,
    call_sites: impacts.length,
    routes: [...new Set(impacts.flatMap((i) => i.routes))],
    owners: [...new Set(impacts.flatMap((i) => i.owners))],
    impacts,
    path: impacts[0]?.path ?? [],
  };
}

// ---------------------------------------------------------------------------
// Findings, ranking, batching
// ---------------------------------------------------------------------------

const SEVERITY_WEIGHT: Record<string, number> = { high: 3, medium: 2, low: 1, info: 0 };

function findingSummary(r: any) {
  const f = r.f, cs = r.cs, c = r.c;
  return {
    id: f.id, status: f.status, claimed_by: f.claimed_by ?? null, kind: f.kind, severity: f.severity, batch: f.batch ?? null,
    change: { id: c.id, summary: c.summary, effective_date: c.effective_date ?? null, source_url: c.source_url },
    callsite: { id: cs.id, file: cs.file, line: cs.line, snippet: cs.snippet },
    routes: f.routes ?? [], owners: f.owners ?? [], url: f.url ?? null,
  };
}

export async function listFindings(args: { repo: string; status?: string }) {
  return { findings: (await query(Q.LIST_FINDINGS, [graphName(args.repo), args.status ?? null, null])).map(findingSummary) };
}

async function getFinding(repo: string, id: string) {
  const rows = await query(Q.LIST_FINDINGS, [graphName(repo), null, id]);
  if (!rows.length) throw new Error(`No finding ${id} in ${repo}`);
  return findingSummary(rows[0]);
}

export async function explainPath(args: { repo: string; finding_id: string }) {
  const f = await getFinding(args.repo, args.finding_id);
  const hit = (await impactOf(args.repo, f.change.id)).find((i) => i.callsite.id === f.callsite.id);
  return { finding: f, path: hit?.path ?? [] };
}

/**
 * Score = severity x urgency x reach. Reach counts routes and adds the PageRank of the most central
 * function on the call chain, so a shared helper on many paths outranks a leaf.
 */
export async function rankFindings(args: { repo: string; status?: string }) {
  const g = graphName(args.repo);
  const pr = pageRank((await query(Q.FUNCTION_IDS, [g])).map((r) => r.id), await query(Q.CALL_EDGES, [g]));
  const findings = (await listFindings({ repo: args.repo, status: args.status })).findings.filter((f) => f.status !== 'done');
  const now = Date.now();
  const ranked = [];
  for (const f of findings) {
    const [chain] = await query(Q.CHAIN_FUNCTIONS, [g, f.callsite.id]);
    const fns = chain?.fn ? [chain.fn, ...chain.callers] : [];
    const centrality = Math.max(0, ...fns.map((id: string) => pr.get(id) ?? 0));
    const days = f.change.effective_date ? Math.round((Date.parse(f.change.effective_date) - now) / 86_400_000) : null;
    const urgency = days === null ? 1 : days <= 0 ? 3 : days <= 30 ? 2.5 : days <= 90 ? 2 : 1;
    const severity = SEVERITY_WEIGHT[f.severity] ?? 1;
    const reach = 1 + f.routes.length + centrality * 10;
    const score = Math.round(severity * urgency * reach * 100) / 100;
    ranked.push({ ...f, score, breakdown: { severity, urgency, days_until_effective: days, routes: f.routes.length, max_pagerank: Math.round(centrality * 1000) / 1000 } });
  }
  ranked.sort((a, b) => b.score - a.score);
  const top = ranked[0] ? await explainPath({ repo: args.repo, finding_id: ranked[0].id }) : undefined;
  return { findings: ranked, path: top?.path ?? [] };
}

/** PageRank (damping 0.85) over call edges: score flows from caller to callee, so shared helpers rank high. */
function pageRank(nodes: string[], edges: { src: string; dst: string }[]): Map<string, number> {
  const out = new Map<string, string[]>();
  for (const e of edges) out.set(e.src, [...(out.get(e.src) ?? []), e.dst]);
  let score = new Map(nodes.map((n) => [n, 1 / nodes.length]));
  for (let i = 0; i < 100; i++) {
    const dangling = nodes.reduce((t, n) => t + (out.has(n) ? 0 : score.get(n)!), 0);
    const next = new Map(nodes.map((n) => [n, (0.15 + 0.85 * dangling) / nodes.length]));
    for (const [src, dsts] of out) for (const d of dsts) if (next.has(d)) next.set(d, next.get(d)! + (0.85 * (score.get(src) ?? 0)) / dsts.length);
    const delta = nodes.reduce((t, n) => t + Math.abs(next.get(n)! - score.get(n)!), 0);
    score = next;
    if (delta < 1e-6) break;
  }
  return score;
}

/** Group open findings into batches: connected components over the findings that belong in one fix. */
export async function migrationBatches(args: { repo: string }) {
  const g = graphName(args.repo);
  const findings = new Map((await listFindings({ repo: args.repo })).findings.map((f) => [f.id, f]));
  const parent = new Map([...findings.values()].filter((f) => f.status !== 'done').map((f) => [f.id, f.id]));
  const root = (x: string): string => (parent.get(x) === x ? x : root(parent.get(x)!));
  for (const p of await query(Q.SAME_FIX_PAIRS, [g])) if (parent.has(p.a) && parent.has(p.b)) parent.set(root(p.a), root(p.b));
  const comps = new Map<string, string[]>();
  for (const id of parent.keys()) comps.set(root(id), [...(comps.get(root(id)) ?? []), id]);
  const batches = [...comps.values()].map((ids) => {
    const items = ids.map((id) => findings.get(id)!).sort((a, b) => a.id.localeCompare(b.id));
    const id = 'batch:' + shortHash(items[0].id);
    return {
      id, size: items.length,
      changes: [...new Set(items.map((f) => f.change.summary))],
      owners: [...new Set(items.flatMap((f) => f.owners))],
      routes: [...new Set(items.flatMap((f) => f.routes))],
      files: [...new Set(items.map((f) => `${f.callsite.file}:${f.callsite.line}`))],
      findings: items.map((f) => f.id),
    };
  }).sort((a, b) => a.findings[0].localeCompare(b.findings[0]));
  await query(Q.SET_BATCH, [g, JSON.stringify(batches.flatMap((b) => b.findings.map((id) => ({ id, batch: b.id }))))]);
  const first = batches[0] ? await explainPath({ repo: args.repo, finding_id: batches[0].findings[0] }) : undefined;
  return { batches, path: first?.path ?? [] };
}

/** Content id: 64 bits of sha256, so two different ids cannot be made to share an id (a 32-bit hash could be). */
function shortHash(...parts: string[]): string {
  return createHash('sha256').update(parts.join('\0')).digest('hex').slice(0, 16);
}

// ---------------------------------------------------------------------------
// Coordination and memory
// ---------------------------------------------------------------------------

export async function claimFinding(args: { repo: string; finding_id: string; agent: string }) {
  const g = graphName(args.repo);
  const ok = await query(Q.CLAIM, [g, args.finding_id, args.agent, new Date().toISOString()]);
  if (ok.length) return { claimed: true, finding_id: args.finding_id, agent: args.agent, path: (await explainPath(args)).path };
  const [s] = await query(Q.FINDING_STATUS, [g, args.finding_id]);
  return { claimed: false, finding_id: args.finding_id, status: s?.status ?? 'missing', claimed_by: s?.claimed_by ?? null, url: s?.url ?? null, path: [] };
}

export async function setStatus(repo: string, findingId: string, status: 'open' | 'claimed' | 'done' | 'declined', url?: string) {
  await query(Q.SET_STATUS, [graphName(repo), findingId, status, url ?? null, new Date().toISOString()]);
}

export const DECISION_KINDS = ['fix', 'defer', 'wontfix', 'accept_risk', 'note'] as const;

export async function recordDecision(args: { repo: string; finding_id: string; kind: string; reason: string; agent: string; client?: string }) {
  const id = `decision:${Date.now().toString(36)}:${Math.random().toString(36).slice(2, 6)}`;
  await query(Q.RECORD_DECISION, [graphName(args.repo), id, args.finding_id, args.kind, args.reason, args.agent, args.client ?? null, new Date().toISOString()]);
  if (args.kind === 'wontfix' || args.kind === 'accept_risk') await setStatus(args.repo, args.finding_id, 'declined');
  return { decision_id: id, finding_id: args.finding_id, path: (await explainPath(args)).path };
}

/** Recall decisions for a finding, a change, or (with neither) the repo's whole history. */
export async function recall(args: { repo: string; finding_id?: string; change_id?: string }) {
  let findings: string[] = [];
  if (args.finding_id) findings = [(await getFinding(args.repo, args.finding_id)).id];
  else if (args.change_id) {
    findings = (await listFindings({ repo: args.repo })).findings.filter((f) => f.change.id === args.change_id).map((f) => f.id);
    if (!findings.length) return { decisions: [], path: [] }; // [] would mean "all decisions"
  }
  return {
    decisions: await query(Q.RECALL, [graphName(args.repo), findings]),
    path: args.finding_id ? (await explainPath({ repo: args.repo, finding_id: args.finding_id })).path : [],
  };
}

/** Params (with doc text and deprecation) of a finding's operation in the latest SDK: context for proposing a fix. */
export async function sdkParams(args: { repo: string; finding_id: string }) {
  const { finding } = await explainPath(args);
  const [opId] = finding.callsite.id.split(':').slice(-1);
  const [provider, ...rest] = opId.split('.');
  const eco = finding.callsite.file.endsWith('.py') ? 'pypi' : 'npm';
  const p = providerInfo(provider);
  const version = await latest(eco, eco === 'npm' ? p.npm : p.pypi);
  const op = (await surfaceOf(provider, eco, version)).get(rest.join('.'));
  return { operation: opId, sdk: `${eco}:${eco === 'npm' ? p.npm : p.pypi}@${version}`, params: op?.params ?? {}, path: [] };
}
