import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { graphName, publicGraphs } from './db.js';
import { callTool, repoArg, TOOLS } from './registry.js';

// Avert's MCP server: the named domain tools from the registry.

export function buildServer(opts: { readOnly?: boolean } = {}): McpServer {
  const server = new McpServer({ name: 'avert', version: '0.1.0' }, {
    instructions:
      'Avert knows every external API call in this repository and which provider changes reach them. ' +
      'Start with `recall` to see earlier decisions, then `rank_findings` or `list_changes`. ' +
      'Use `blast_radius` / `explain_path` to show evidence, and `record_decision` to remember what was decided.',
  });
  const ctx = () => ({ agent: server.server.getClientVersion()?.name ?? 'unknown' });

  for (const t of TOOLS) {
    if (t.write && opts.readOnly) continue;
    server.registerTool(t.name, { description: t.description, inputSchema: { repo: repoArg, ...t.shape } }, (async (args: Record<string, unknown>) => {
      try {
        if (opts.readOnly) await assertKnownRepo(args.repo);
        const result = await callTool(t.name, args, ctx());
        return { content: [{ type: 'text' as const, text: JSON.stringify(result, null, 2) }], structuredContent: result };
      } catch (e) {
        return { isError: true, content: [{ type: 'text' as const, text: (e as Error).message }] };
      }
    }) as any);
  }
  return server;
}

/** Read-only (hosted) mode serves only the public graphs, never an arbitrary path, URL or other graph in the database. */
async function assertKnownRepo(repo: unknown): Promise<void> {
  const known = await publicGraphs();
  if (typeof repo !== 'string' || !known.includes(graphName(repo))) throw new Error(`Pass repo as one of: ${known.join(', ')}`);
}
