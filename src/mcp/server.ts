import fs from 'node:fs';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { dbPath, NoRootError, resolveRoot, WorktreeError } from '../core/root.js';
import { openStore, type Store } from '../core/store/store.js';
import { indexWorkspace } from '../core/indexer.js';
import { GRAPHTICA_VERSION } from '../core/version.js';
import { findSymbol } from '../query/find-symbol.js';
import { symbolContext } from '../query/symbol-context.js';
import { callers, callees } from '../query/call-graph.js';
import { search } from '../query/search.js';
import { status } from '../query/status.js';
import { endpoint } from '../query/endpoint.js';
import { serviceMap } from '../query/service-map.js';
import { moduleOverview } from '../query/module-overview.js';
import { impact } from '../query/impact.js';

export interface McpOptions {
  /** Minimum time between incremental refreshes before a tool call (P3 replaces this with fs.watch). */
  minRefreshIntervalMs?: number;
  /** Spring profile whose config values are primary */
  profile?: string;
}

const KINDS = ['class', 'interface', 'enum', 'record', 'annotation', 'method', 'constructor', 'field'] as const;

export function createMcpServer(startDir: string, opts: McpOptions = {}): McpServer {
  const interval = opts.minRefreshIntervalMs ?? 2000;
  const lastRefresh = new Map<string, number>();
  const server = new McpServer({ name: 'graphtica', version: GRAPHTICA_VERSION });

  const withStore = async (fn: (root: string, store: Store) => string) => {
    let root: string | null = null;
    let msg = '';
    try {
      root = resolveRoot(startDir);
    } catch (e) {
      if (!(e instanceof NoRootError || e instanceof WorktreeError)) throw e;
      msg = e.message;
    }
    if (root === null) {
      // msg holds the NoRootError / WorktreeError hint
    } else if (!fs.existsSync(dbPath(root))) {
      msg = `No index yet. Run \`graphtica index\` in ${root}.`;
    } else {
      const now = Date.now();
      if (now - (lastRefresh.get(root) ?? 0) > interval) {
        lastRefresh.set(root, now);
        try {
          await indexWorkspace(root, { profile: opts.profile });
        } catch (e) {
          // a failed refresh must not block answering from the existing index
          process.stderr.write(`graphtica: refresh failed: ${(e as Error).message}\n`);
        }
      }
      const store = openStore(dbPath(root));
      try {
        msg = fn(root, store);
      } finally {
        store.close();
      }
    }
    return { content: [{ type: 'text' as const, text: msg }] };
  };

  const limit = z.number().int().positive().max(500).optional().describe('max result lines (default 30)');
  const offset = z.number().int().nonnegative().optional();

  server.registerTool('find_symbol', {
    description: 'Find classes, interfaces, methods or fields by (partial) name or fully-qualified name. Returns kind, FQN, path:line and signature, most important first.',
    inputSchema: { query: z.string(), kind: z.enum(KINDS).optional(), module: z.string().optional(), service: z.string().optional().describe('spring.application.name of a service'), limit, offset },
  }, (a) => withStore((_r, s) => findSymbol(s, a)));

  server.registerTool('symbol_context', {
    description: 'Everything about one symbol: definition, doc, annotations, overrides/implementations, callers and callees. Use before reading a file.',
    inputSchema: { symbol: z.string().describe('FQN like com.acme.UserService#find(Long), or a unique name') },
  }, (a) => withStore((_r, s) => symbolContext(s, a)));

  server.registerTool('callers', {
    description: 'Who calls this method (including calls through the interface it implements). depth 1-3.',
    inputSchema: { symbol: z.string(), depth: z.number().int().min(1).max(3).optional(), limit },
  }, (a) => withStore((_r, s) => callers(s, a)));

  server.registerTool('callees', {
    description: 'What this method calls (resolved project methods). depth 1-3.',
    inputSchema: { symbol: z.string(), depth: z.number().int().min(1).max(3).optional(), limit },
  }, (a) => withStore((_r, s) => callees(s, a)));

  server.registerTool('search', {
    description: 'Search text in indexed source files; scope=code (default) ignores comments and commented-out code, scope=comment searches only comments/javadoc.',
    inputSchema: { query: z.string(), regex: z.boolean().optional(), scope: z.enum(['code', 'comment', 'all']).optional(), glob: z.string().optional(), limit, offset },
  }, (a) => withStore((r, s) => search(r, s, a)));

  server.registerTool('endpoint', {
    description: 'Find an HTTP endpoint (e.g. `POST /orders`, `/orders`, or handler name) and show its handler and call chain down to repositories, remote calls (across services) and Kafka topics.',
    inputSchema: { query: z.string(), limit, offset },
  }, (a) => withStore((_r, s) => endpoint(s, a)));

  server.registerTool('service_map', {
    description: 'All Spring services: port, endpoint count, HTTP calls to other services (and external hosts), Kafka topics produced/consumed, gateway routes.',
    inputSchema: {},
  }, () => withStore((_r, s) => serviceMap(s)));

  server.registerTool('module_overview', {
    description: 'Overview of one module/service (module = path, name or service name) or a directory (path): key types, endpoints, entities, remote calls, Kafka channels.',
    inputSchema: { module: z.string().optional(), path: z.string().optional(), limit },
  }, (a) => withStore((_r, s) => moduleOverview(s, a)));

  server.registerTool('impact', {
    description: 'What breaks if this file/symbol changes: walks callers up to endpoints, Kafka listeners and main methods, across services, grouped by service. Run after editing.',
    inputSchema: { file: z.string().optional().describe('path relative to the workspace root, or a unique suffix'), symbol: z.string().optional(), limit, offset },
  }, (a) => withStore((_r, s) => impact(s, a)));

  server.registerTool('status', {
    description: 'Index health: file/symbol counts, share of resolved references, and whether CODEMAP.md is fresh or stale. Call once at session start.',
    inputSchema: {},
  }, () => withStore((r, s) => status(r, s)));

  return server;
}

export async function runMcpStdio(startDir: string, opts: McpOptions = {}): Promise<void> {
  const server = createMcpServer(startDir, opts);
  await server.connect(new StdioServerTransport());
}
