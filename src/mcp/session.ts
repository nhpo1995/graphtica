import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { RootsListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js';

type Server = McpServer['server'];

export type FolderSource = 'cwd' | 'roots' | 'server start';
export interface SessionFolder { dir: string; source: FolderSource; rootsSupported: boolean }

const ROOTS_WAIT_MS = 2000;

/**
 * The folder the agent works in, decided on every tool call (P3 spec §5.4, §6.7):
 * the tool's `cwd` argument → the client's first MCP root → the folder the server started in.
 */
export class SessionTracker {
  private roots: string[] = [];
  private rootsSupported = false;
  private pending: Promise<void> | null = null;

  constructor(private readonly startDir: string, private readonly server: Server) {}

  /** After the handshake: read the client's roots and follow `notifications/roots/list_changed`. */
  attach(): void {
    const caps = this.server.getClientCapabilities();
    if (!caps?.roots) return;
    this.rootsSupported = true;
    this.refresh();
    if (caps.roots.listChanged) {
      this.server.setNotificationHandler(RootsListChangedNotificationSchema, async () => this.refresh());
    }
  }

  async folder(cwdArg?: string): Promise<SessionFolder> {
    if (cwdArg) return { dir: path.resolve(this.startDir, cwdArg), source: 'cwd', rootsSupported: this.rootsSupported };
    if (this.pending) {
      await Promise.race([this.pending, new Promise((r) => setTimeout(r, ROOTS_WAIT_MS))]);
    }
    if (this.roots.length > 0) return { dir: this.roots[0], source: 'roots', rootsSupported: true };
    return { dir: path.resolve(this.startDir), source: 'server start', rootsSupported: this.rootsSupported };
  }

  /** Every root the client reported, as last seen. */
  allRoots(): string[] {
    return [...this.roots];
  }

  private refresh(): void {
    const p = this.server.listRoots()
      .then((r) => {
        this.roots = r.roots.filter((x) => x.uri.startsWith('file:')).map((x) => fileURLToPath(x.uri));
      })
      .catch(() => { /* keep the previous roots */ })
      .finally(() => {
        if (this.pending === p) this.pending = null;
      });
    this.pending = p;
  }
}

export function sessionLine(f: SessionFolder): string {
  if (f.source === 'server start' && !f.rootsSupported) return `session folder: ${f.dir} (client did not report roots)`;
  return `session folder: ${f.dir} (${f.source})`;
}
