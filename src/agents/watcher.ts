import { callTool } from '../registry.js';

// Watcher: pulls provider changes into the database, turns impacted call sites into open findings,
// then ranks them and groups them into migration batches for the migrators.

export async function watch(repo: string, opts: { agent?: string } = {}) {
  const ctx = { agent: opts.agent ?? 'watcher' };
  const synced = await callTool('sync_changes', { repo }, ctx);
  console.log(`watcher: ${synced.sdk_changes} SDK changes, ${synced.lifecycle_changes} lifecycle changes, ${synced.findings} findings`);
  const ranked = await callTool('rank_findings', { repo }, ctx);
  const batches = await callTool('migration_batches', { repo }, ctx);
  const summary = `Ranked ${ranked.findings.length} findings into ${batches.batches.length} batches. Top: ${ranked.findings[0]?.change.summary ?? 'none'}.`;
  console.log(summary);
  return { summary, calls: [] };
}
