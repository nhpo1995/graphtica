import fs from 'node:fs';
import { WorkspaceSnapshot } from '../snapshot.js';
import { indexWorkspace } from '../indexer.js';
import { diffAgainstIndex, type PendingChange } from '../pending.js';
import { openStore } from '../store/store.js';
import { indexDbPath, toWorkspace, type Workspace } from '../workspace.js';
import { ensureOverlay, overlayIndexed } from '../overlay.js';
import { lockPath } from '../git.js';
import { fileRules } from '../file-rules.js';
import type { RepoInfo } from '../walker.js';
import { byCodeUnit } from '../format.js';
import type { ChangeSink, ChangeSource } from './source.js';
import type { Freshness } from './config.js';

export interface RefresherOptions {
  mode: Freshness;
  profile?: string;
  source: ChangeSource;
  /** no event for this long = settled (default: 100 ms on macOS, 20 ms elsewhere) */
  quietMs?: number;
  /** total settle wait (default 200 ms) */
  maxSettleMs?: number;
  /** startup, git lock and DB busy wait (default 10 000 ms) */
  maxWaitMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
/** an index.lock older than this was left by a crashed git: ignore it instead of waiting on every call */
const STALE_LOCK_MS = 60_000;
const under = (p: string, dir: string) => dir === '' || p === dir || p.startsWith(dir + '/');

export const updatingLine = (n: number) => `⚠ index is updating (${n} files pending) — results may be outdated`;
export function changedLine(changes: PendingChange[]): string {
  const repos = [...new Set(changes.map((c) => c.repo || '(root)'))].sort(byCodeUnit);
  const shown = repos.length > 3 ? [...repos.slice(0, 3), '…'] : repos;
  return `⚠ ${changes.length} files changed since last index (${shown.join(', ')}) — run \`graphtica index\``;
}

/**
 * Keeps one root's index fresh lazily (P3 spec §5.1): the source only records changed paths;
 * before each tool call they are applied — `auto` updates the index, `manual` only reports them.
 */
export class Refresher {
  private paths = new Set<string>();
  private rescans = new Set<string>();
  private lastEventAt = 0;
  private snapshot: WorkspaceSnapshot | null = null;
  private ready: Promise<void> = Promise.resolve();
  private sourceStarted = false;
  private booting = false;
  private queue: Promise<unknown> = Promise.resolve();
  private manualPending: PendingChange[] = [];
  private readonly quietMs: number;
  private readonly maxSettleMs: number;
  private readonly maxWaitMs: number;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly sink: ChangeSink;

  private readonly ws: Workspace;

  constructor(target: string | Workspace, private readonly opts: RefresherOptions) {
    this.ws = toWorkspace(target);
    this.quietMs = opts.quietMs ?? (process.platform === 'darwin' ? 100 : 20);
    this.maxSettleMs = opts.maxSettleMs ?? 200;
    this.maxWaitMs = opts.maxWaitMs ?? 10_000;
    this.now = opts.now ?? Date.now;
    this.sleep = opts.sleep ?? realSleep;
    this.sink = {
      path: (rel) => {
        this.paths.add(rel.replace(/\\/g, '/'));
        this.lastEventAt = this.now();
      },
      rescan: (dir) => {
        this.rescans.add(dir.replace(/\\/g, '/'));
        this.lastEventAt = this.now();
      },
    };
  }

  /** Background init: watch first (so nothing is missed), snapshot, then in `auto` one incremental index. */
  start(): void {
    this.ready = this.boot();
  }

  /** Startup work; when the snapshot fails it is retried by the next tool call (see refresh). */
  private async boot(): Promise<void> {
    this.booting = true;
    try {
      if (!this.sourceStarted) {
        await this.opts.source.start(this.ws, [], this.sink);
        this.sourceStarted = true;
      }
      // an overlay starts as a copy of the main index (P3 spec §6.3 step 4)
      ensureOverlay(this.ws);
      this.snapshot = await WorkspaceSnapshot.create(this.ws, fileRules());
      this.opts.source.updateRepos(this.snapshot.result().repos);
      // an overlay never indexed is indexed once even in manual mode: until then it describes the main checkout
      if (this.opts.mode === 'manual' && overlayIndexed(this.ws)) {
        // changes made while the server was down: the first call diffs the whole workspace (spec §5.1 step 1)
        this.rescans.add('');
        return;
      }
      try {
        await indexWorkspace(this.ws, { walked: this.snapshot.result(), profile: this.opts.profile, deadline: this.now() + this.maxWaitMs });
      } catch (e) {
        // keep the catch-up for the next tool call instead of losing it (A1)
        this.rescans.add('');
        throw e;
      }
    } catch (e) {
      process.stderr.write(`graphtica: startup refresh failed: ${(e as Error).message}\n`);
    } finally {
      this.booting = false;
    }
  }

  /** Warning lines to put before a tool's answer; [] = the index matches the disk. */
  beforeTool(): Promise<string[]> {
    return this.exclusive(() => this.refresh(false));
  }

  /** Rescan everything, then as beforeTool (the `status` tool: last safety net for lost events). */
  fullCheck(): Promise<string[]> {
    return this.exclusive(() => this.refresh(true));
  }

  header(): string {
    const s = this.opts.source.state();
    const watch = s.kind === 'degraded' ? `degraded (${s.reason})` : s.kind;
    return `freshness: ${this.opts.mode}   watch: ${watch}`;
  }

  /** Files known to differ from the index, per repo ('' = root). */
  pendingByRepo(): Map<string, number> {
    const out = new Map<string, number>();
    if (this.opts.mode === 'manual') {
      for (const c of this.manualPending) out.set(c.repo, (out.get(c.repo) ?? 0) + 1);
    } else {
      for (const p of this.paths) {
        const repo = this.repoOf(p);
        out.set(repo, (out.get(repo) ?? 0) + 1);
      }
    }
    return out;
  }

  /** Git checkouts under the root, as last seen (empty until the startup walk finished). */
  repos(): RepoInfo[] {
    return this.snapshot?.result().repos ?? [];
  }

  stop(): void {
    this.opts.source.stop();
  }

  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async refresh(full: boolean): Promise<string[]> {
    const t0 = this.now();
    // startup ended without a snapshot (it failed): retry it now
    if (this.snapshot === null && !this.booting) this.ready = this.boot();
    const started = await Promise.race([this.ready.then(() => true), this.sleep(this.maxWaitMs).then(() => false)]);
    // manual mode never updates: while starting up it has nothing to report yet
    if (!started || this.snapshot === null) return this.opts.mode === 'manual' ? [] : [updatingLine(this.paths.size)];
    await this.settle();
    if (full || this.opts.source.state().kind !== 'ok') this.rescans.add('');
    return this.opts.mode === 'auto' ? this.update(t0) : this.report();
  }

  /** Events can trail the request (FSEvents latency, event loop order): wait until they stop briefly. */
  private async settle(): Promise<void> {
    await new Promise((r) => setImmediate(r));
    const begin = this.now();
    for (;;) {
      // quiet since the call began too: the event of an edit made just before the call may not have arrived yet
      const quietFor = this.now() - Math.max(this.lastEventAt, begin);
      const left = this.maxSettleMs - (this.now() - begin);
      if (quietFor >= this.quietMs || left <= 0) return;
      await this.sleep(Math.min(this.quietMs - quietFor, left));
    }
  }

  private async update(t0: number): Promise<string[]> {
    if (this.paths.size === 0 && this.rescans.size === 0) return [];
    const paths = this.paths;
    const rescans = this.rescans;
    this.paths = new Set();
    this.rescans = new Set();
    const snap = this.snapshot!;
    const putBack = () => {
      for (const p of paths) this.paths.add(p);
      for (const r of rescans) this.rescans.add(r);
      return [updatingLine(this.paths.size)];
    };
    const deadline = t0 + this.maxWaitMs;
    if (!(await this.waitForGitLocks([...paths, ...rescans], deadline))) return putBack();
    try {
      await this.applyToSnapshot(paths, rescans);
      await indexWorkspace(this.ws, { walked: snap.result(), derived: 'lazy', profile: this.opts.profile, deadline });
      return [];
    } catch (e) {
      if ((e as Error).name !== 'IndexBusyError') process.stderr.write(`graphtica: refresh failed: ${(e as Error).message}\n`);
      return putBack();
    }
  }

  private async report(): Promise<string[]> {
    const taken = [...this.paths];
    const rescans = [...this.rescans];
    this.paths = new Set();
    this.rescans = new Set();
    // re-stat what was already pending too: a pending file may have been indexed (CLI) or edited again since
    const candidates = rescans.length > 0 ? undefined : [...this.manualPending.map((c) => c.path), ...taken];
    await this.applyToSnapshot(new Set(candidates ?? taken), new Set(rescans));
    const store = openStore(indexDbPath(this.ws));
    try {
      this.manualPending = diffAgainstIndex(this.ws, store, this.snapshot!.result(), candidates);
    } finally {
      store.close();
    }
    return this.manualPending.length ? [changedLine(this.manualPending)] : [];
  }

  private async applyToSnapshot(paths: Set<string>, rescans: Set<string>): Promise<void> {
    const snap = this.snapshot!;
    const before = JSON.stringify(snap.result().repos);
    if (rescans.has('')) await snap.rescan('');
    else for (const d of rescans) await snap.rescan(d);
    await snap.applyPaths(paths);
    const repos = snap.result().repos;
    // after a rescan too: it may follow a git watcher error, and updateRepos recreates lost watchers
    if (rescans.size > 0 || JSON.stringify(repos) !== before) this.opts.source.updateRepos(repos);
  }

  /** git is rewriting the working tree of a touched repo: wait until its index.lock is gone. */
  private async waitForGitLocks(touched: string[], deadline: number): Promise<boolean> {
    const repos = this.snapshot!.result().repos;
    const relevant = new Set<RepoInfo>();
    for (const t of touched) {
      if (t === '') repos.forEach((r) => relevant.add(r));
      for (const r of repos) if (under(t, r.path) || under(r.path, t)) relevant.add(r);
    }
    const locks = [...relevant].map((r) => lockPath(r.gitDir));
    while (locks.some((l) => this.isLiveLock(l))) {
      if (this.now() >= deadline) return false;
      await this.sleep(50);
    }
    return true;
  }

  private isLiveLock(lock: string): boolean {
    try {
      return this.now() - fs.statSync(lock).mtimeMs < STALE_LOCK_MS;
    } catch {
      return false;
    }
  }

  private repoOf(p: string): string {
    const repos = this.snapshot?.result().repos.map((r) => r.path).sort((a, b) => b.length - a.length) ?? [];
    return repos.find((r) => under(p, r)) ?? '';
  }
}
