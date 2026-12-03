import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { dbPath, NoRootError, resolveWorkspace } from '../core/root.js';
import { indexDbPath, pathView, type Workspace } from '../core/workspace.js';
import { ensureOverlay, pruneOverlays } from '../core/overlay.js';
import { IndexVersionError, openStore, type Store } from '../core/store/store.js';
import { GRAPHTICA_VERSION } from '../core/version.js';
import { Refresher } from '../core/freshness/refresher.js';
import { NoWatchSource, type ChangeSource } from '../core/freshness/source.js';
import { FsChangeSource } from '../core/freshness/fs-source.js';
import { readFreshnessConfig, type Freshness } from '../core/freshness/config.js';
import { refreshDerived } from '../core/derived.js';
import { SessionTracker, sessionLine, type SessionFolder } from './session.js';
import { serverInstructions } from '../agent/guidance.js';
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
  /** Spring profile whose config values are primary */
  profile?: string;
  /** overrides `<root>/.graphtica/config.json`; default 'auto' */
  freshness?: Freshness;
  /** false = no watchers, rescan before every tool call (`--no-watch`) */
  watch?: boolean;
  /** tests: the change source for each root */
  source?: () => ChangeSource;
  /** tests: clock for the idle stop of refreshers */
  now?: () => number;
}

/** Read-only check that a full index run committed (meta indexed_at), without writing or waiting on a writer. */
function hasCompletedIndex(root: string): boolean {
  if (!fs.existsSync(dbPath(root))) return false;
  try {
    const db = new DatabaseSync(dbPath(root), { readOnly: true });
    try {
      // the CLI and the MCP server may be writing: wait like Store does instead of failing
      db.exec('PRAGMA busy_timeout = 5000');
      const hasMeta = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta'").get() !== undefined;
      return hasMeta && db.prepare("SELECT 1 FROM meta WHERE key = 'indexed_at'").get() !== undefined;
    } finally {
      db.close();
    }
  } catch {
    return false;
  }
}

const KINDS = ['class', 'interface', 'enum', 'record', 'annotation', 'method', 'constructor', 'field'] as const;

/** An index (main or overlay) not used by any tool call for this long has its refresher stopped (P3 spec §6.7). */
export const IDLE_MS = 600_000;

export function createMcpServer(startDir: string, opts: McpOptions = {}): McpServer {
  const server = new McpServer({ name: 'graphtica', version: GRAPHTICA_VERSION }, { instructions: serverInstructions() });
  const refreshers = new Map<string, { r: Refresher; lastUsed: number }>();
  const now = opts.now ?? Date.now;
  const keyOf = (ws: Workspace): string => ws.overlay?.dir ?? ws.root;

  /**
   * One refresher per index (main root or overlay), created on first use. Indexes idle for IDLE_MS lose theirs;
   * the next use starts a new one, whose startup rescans (spec §6.7).
   */
  const refresherFor = (ws: Workspace): Refresher => {
    const t = now();
    const key = keyOf(ws);
    for (const [k, e] of refreshers) {
      if (k !== key && t - e.lastUsed > IDLE_MS) {
        e.r.stop();
        refreshers.delete(k);
      }
    }
    let e = refreshers.get(key);
    if (!e) {
      const source = opts.source?.() ?? (opts.watch === false ? new NoWatchSource() : new FsChangeSource());
      const r = new Refresher(ws, { mode: opts.freshness ?? readFreshnessConfig(ws.root) ?? 'auto', profile: opts.profile, source });
      r.start();
      e = { r, lastUsed: t };
      refreshers.set(key, e);
    }
    e.lastUsed = t;
    return e.r;
  };

  /** Workspace for this call (main index or a worktree overlay), or the hint text (no index yet). */
  const workspaceOrHint = (dir: string): { ws: Workspace } | { hint: string } => {
    let ws: Workspace;
    try {
      ws = resolveWorkspace(dir);
    } catch (e) {
      if (e instanceof NoRootError) return { hint: e.message };
      throw e;
    }
    // index.db exists as soon as a first `graphtica index` starts; it is usable only once that run committed
    if (!hasCompletedIndex(ws.root)) return { hint: `No index yet. Run \`graphtica index\` in ${ws.root}.` };
    try {
      // an overlay starts as a copy of the main index; its refresher indexes the worktree before the first answer
      ensureOverlay(ws);
    } catch (e) {
      return { hint: (e as Error).message };
    }
    return { ws };
  };

  const reply = (msg: string) => ({ content: [{ type: 'text' as const, text: msg }] });

  const session = new SessionTracker(startDir, server.server);

  /** `roots:` lines for status when the client reports several roots: which index each one maps to. */
  const rootsLines = (): string[] => {
    const roots = session.allRoots();
    if (roots.length < 2) return [];
    return ['roots:', ...roots.map((r) => {
      try {
        const ws = resolveWorkspace(r);
        return `  ${r} → ${ws.overlay ? `overlay ${ws.overlay.key}` : 'main'}`;
      } catch {
        return `  ${r} → no index`;
      }
    })];
  };

  /**
   * Run a query against the index of the agent's folder (cwd argument → MCP roots → start dir).
   * A linked worktree gets its overlay index, never the main checkout's map (spec §6, A1).
   */
  const withStore = async (cwd: string | undefined, fn: (ws: Workspace, store: Store, folder: SessionFolder) => string, full = false) => {
    const folder = await session.folder(cwd);
    const target = workspaceOrHint(folder.dir);
    if ('hint' in target) return reply(target.hint);
    const ws = target.ws;
    let store: Store;
    try {
      // fails fast on an index of a newer Graphtica, before the refresher tries to update it
      store = openStore(indexDbPath(ws));
    } catch (e) {
      if (e instanceof IndexVersionError) return reply(e.message);
      throw e;
    }
    store.close();
    const r = refresherFor(ws);
    // a failed refresh never blocks the answer: the refresher returns a warning line instead (A1)
    const lines = full ? await r.fullCheck() : await r.beforeTool();
    store = openStore(indexDbPath(ws));
    store.view = pathView(ws);
    try {
      return reply([...lines, fn(ws, store, folder)].join('\n'));
    } finally {
      store.close();
    }
  };

  // start watching and the startup index once the client is connected (spec §5.1 step 1: never delays the handshake)
  server.server.oninitialized = () => {
    session.attach();
    const target = workspaceOrHint(startDir);
    if (!('ws' in target)) return;
    // a run at the main root drops overlays of removed worktrees (P3 spec §6.8)
    if (!target.ws.overlay) pruneOverlays(target.ws.root);
    refresherFor(target.ws);
  };
  server.server.onclose = () => {
    for (const e of refreshers.values()) e.r.stop();
  };

  const limit = z.number().int().positive().max(500).optional().describe('max result lines (default 30)');
  const offset = z.number().int().nonnegative().optional();
  const cwd = z.string().optional().describe('Absolute path of the folder you work in. Pass it when you work inside a git worktree, e.g. as a subagent.');

  server.registerTool('find_symbol', {
    description: 'Find classes, interfaces, methods or fields by (partial) name or fully-qualified name. Returns kind, FQN, path:line and signature, most important first.',
    inputSchema: { query: z.string(), kind: z.enum(KINDS).optional(), module: z.string().optional(), service: z.string().optional().describe('spring.application.name of a service'), limit, offset, cwd },
  }, (a) => withStore(a.cwd, (_r, s) => findSymbol(s, a)));

  server.registerTool('symbol_context', {
    description: 'Everything about one symbol: definition, doc, annotations, overrides/implementations, callers and callees. Use before reading a file.',
    inputSchema: { symbol: z.string().describe('FQN like com.acme.UserService#find(Long), or a unique name'), cwd },
  }, (a) => withStore(a.cwd, (_r, s) => symbolContext(s, a)));

  server.registerTool('callers', {
    description: 'Who calls this method (including calls through the interface it implements). depth 1-3.',
    inputSchema: { symbol: z.string(), depth: z.number().int().min(1).max(3).optional(), limit, cwd },
  }, (a) => withStore(a.cwd, (_r, s) => callers(s, a)));

  server.registerTool('callees', {
    description: 'What this method calls (resolved project methods). depth 1-3.',
    inputSchema: { symbol: z.string(), depth: z.number().int().min(1).max(3).optional(), limit, cwd },
  }, (a) => withStore(a.cwd, (_r, s) => callees(s, a)));

  server.registerTool('search', {
    description: 'Search text in indexed source files; scope=code (default) ignores comments and commented-out code, scope=comment searches only comments/javadoc.',
    inputSchema: { query: z.string(), regex: z.boolean().optional(), scope: z.enum(['code', 'comment', 'all']).optional(), glob: z.string().optional(), limit, offset, cwd },
  }, (a) => withStore(a.cwd, (ws, s) => search(ws, s, a)));

  server.registerTool('endpoint', {
    description: 'Find an HTTP endpoint (e.g. `POST /orders`, `/orders`, or handler name) and show its handler and call chain down to repositories, remote calls (across services) and Kafka topics.',
    inputSchema: { query: z.string(), limit, offset, cwd },
  }, (a) => withStore(a.cwd, (_r, s) => endpoint(s, a)));

  server.registerTool('service_map', {
    description: 'All Spring services: port, endpoint count, HTTP calls to other services (and external hosts), Kafka topics produced/consumed, gateway routes.',
    inputSchema: { cwd },
  }, (a) => withStore(a.cwd, (_r, s) => serviceMap(s)));

  server.registerTool('module_overview', {
    description: 'Overview of one module/service (module = path, name or service name) or a directory (path): key types, endpoints, entities, remote calls, Kafka channels.',
    inputSchema: { module: z.string().optional(), path: z.string().optional(), limit, cwd },
  }, (a) => withStore(a.cwd, (_r, s) => moduleOverview(s, a)));

  server.registerTool('impact', {
    description: 'What breaks if this file/symbol changes: walks callers up to endpoints, Kafka listeners and main methods, across services, grouped by service. Run after editing.',
    inputSchema: { file: z.string().optional().describe('path relative to the workspace root, or a unique suffix'), symbol: z.string().optional(), limit, offset, cwd },
  }, (a) => withStore(a.cwd, (_r, s) => impact(s, a)));

  server.registerTool('status', {
    description: 'Index health: file/symbol counts, share of resolved references, and whether CODEMAP.md is fresh or stale. Call once at session start.',
    inputSchema: { cwd },
  }, (a) => withStore(a.cwd, (ws, s, folder) => {
    const r = refresherFor(ws);
    refreshDerived(ws, s);
    return status(ws, s, { session: [sessionLine(folder), ...rootsLines()], header: r.header(), pendingByRepo: r.pendingByRepo(), repos: r.repos() });
  }, true));

  return server;
}

export async function runMcpStdio(startDir: string, opts: McpOptions = {}): Promise<void> {
  const server = createMcpServer(startDir, opts);
  await server.connect(new StdioServerTransport());
}
