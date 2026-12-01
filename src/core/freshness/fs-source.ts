import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { FileRules } from '../types.js';
import { fileRules } from '../file-rules.js';
import { readGitInfo } from '../git.js';
import { ALWAYS_SKIP, decideDir, decideFile, startState, withGitignore, type Matcher, type RepoInfo } from '../walker.js';
import { GRAPHTICA_DIR } from '../root.js';
import type { ChangeSink, ChangeSource, WatchState } from './source.js';

const slash = (p: string) => p.replace(/\\/g, '/');
const isAbs = (p: string) => p.startsWith('/') || /^[A-Za-z]:\//.test(p);
const dirOf = (p: string) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');
const under = (p: string, dir: string) => dir === '' || p === dir || p.startsWith(dir + '/');
const RULES = `${GRAPHTICA_DIR}/rules.yaml`;

function relTo(root: string, abs: string): string {
  const r = slash(root).replace(/\/+$/, '');
  const a = slash(abs);
  if (a === r) return '';
  return a.startsWith(r + '/') ? a.slice(r.length + 1) : path.posix.relative(r, a);
}

/** OS event → a root-relative `/` path, or a rescan of the watched dir when the OS gave no file name. */
export function normalizeEvent(root: string, watchedDir: string, filename: string | Buffer | null): { path: string } | { rescan: string } {
  if (filename === null || filename === undefined) return { rescan: relTo(root, watchedDir) };
  const name = slash(typeof filename === 'string' ? filename : filename.toString('utf8'));
  const abs = isAbs(name) ? name : `${slash(watchedDir).replace(/\/+$/, '')}/${name}`;
  return { path: relTo(root, abs) };
}

type DirState = { matchers: Matcher[]; generated: boolean } | null;
type WatchFn = typeof fs.watch;

/**
 * Watches the workspace and every repo's git dir, and only records what changed (P3 spec §5.1 step 2).
 * macOS / Windows: one recursive watcher on the root, events filtered by the walker's rules.
 * Linux: one watcher per directory the walker enters, so ignored trees never consume inotify watches.
 */
export class FsChangeSource implements ChangeSource {
  private root = '';
  private sink: ChangeSink | null = null;
  private rules: FileRules = fileRules();
  private repos: RepoInfo[] = [];
  private treeWatchers = new Map<string, fs.FSWatcher>();
  private gitWatchers = new Map<string, fs.FSWatcher>();
  private dirCache = new Map<string, Promise<DirState>>();
  private st: WatchState = { kind: 'ok' };
  private readonly platform: NodeJS.Platform;
  private readonly watchFn: WatchFn;

  constructor(opts: { platform?: NodeJS.Platform; watchFn?: WatchFn } = {}) {
    this.platform = opts.platform ?? process.platform;
    this.watchFn = opts.watchFn ?? fs.watch;
  }

  async start(root: string, repos: RepoInfo[], sink: ChangeSink): Promise<void> {
    this.root = path.resolve(root);
    this.sink = sink;
    if (this.platform === 'darwin' || this.platform === 'win32') {
      this.watchTree(this.root, true);
    } else {
      await this.watchDirsUnder('');
    }
    this.updateRepos(repos);
  }

  updateRepos(repos: RepoInfo[]): void {
    this.repos = repos;
    const wanted = new Map(repos.map((r) => [r.gitDir, r]));
    for (const [dir, w] of this.gitWatchers) {
      if (!wanted.has(dir)) {
        w.close();
        this.gitWatchers.delete(dir);
      }
    }
    for (const r of repos) {
      if (this.gitWatchers.has(r.gitDir)) continue;
      // watch the directory, not the files: git replaces HEAD / index by rename
      const w = this.tryWatch(r.gitDir, false, (_ev, name) => {
        const n = name === null ? null : slash(String(name));
        if (n === null || n === 'HEAD' || n === 'index') this.sink?.rescan(r.path);
      });
      if (w) this.gitWatchers.set(r.gitDir, w);
    }
  }

  stop(): void {
    for (const w of [...this.treeWatchers.values(), ...this.gitWatchers.values()]) w.close();
    this.treeWatchers.clear();
    this.gitWatchers.clear();
  }

  state(): WatchState {
    return this.st;
  }

  private tryWatch(abs: string, recursive: boolean, listener: (ev: string, name: string | Buffer | null) => void): fs.FSWatcher | null {
    try {
      const w = this.watchFn(abs, { recursive, persistent: false }, listener as any);
      w.on('error', (e: NodeJS.ErrnoException) => {
        // overflow or the directory went away: whatever happened below it is unknown now
        const rel = relTo(this.root, abs);
        this.sink?.rescan(under(rel, '.git') ? '' : this.repoOf(rel));
        if (e.code !== 'ENOENT' && e.code !== 'EPERM') this.st = { kind: 'degraded', reason: e.code ?? 'watch error' };
        w.close();
        this.treeWatchers.delete(abs);
      });
      return w;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code ?? 'watch error';
      if (code !== 'ENOENT') this.st = { kind: 'degraded', reason: code };
      return null;
    }
  }

  private watchTree(abs: string, recursive: boolean): void {
    if (this.treeWatchers.has(abs)) return;
    const w = this.tryWatch(abs, recursive, (ev, name) => void this.onEvent(abs, ev, name));
    if (w) this.treeWatchers.set(abs, w);
  }

  /** linux: watch `rel` and every directory below it that the walker would enter */
  private async watchDirsUnder(rel: string): Promise<void> {
    const state = await this.dirState(rel);
    if (state === null) return;
    const abs = rel === '' ? this.root : path.join(this.root, rel);
    let entries;
    try {
      entries = await fsp.readdir(abs, { withFileTypes: true });
    } catch {
      return;
    }
    if (rel !== '' && entries.some((e) => e.name === '.git') && readGitInfo(abs)?.kind === 'worktree') return;
    this.watchTree(abs, false);
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      const d = decideDir(rel, e.name, state.matchers, state.generated, this.rules);
      if (d.kind === 'skip') continue;
      const child = rel === '' ? e.name : `${rel}/${e.name}`;
      await this.watchDirsUnder(d.kind === 'build' ? `${child}/${d.child}` : child);
    }
  }

  /** Walker state inside `rel` (own .gitignore included); null = the walker never enters it. Cached. */
  private dirState(rel: string): Promise<DirState> {
    let p = this.dirCache.get(rel);
    if (!p) {
      p = (async () => {
        const s = await startState(this.root, rel, this.rules);
        if (s === null) return null;
        return { matchers: await withGitignore(s.abs, s.rel, s.matchers), generated: s.generated };
      })();
      this.dirCache.set(rel, p);
    }
    return p;
  }

  private repoOf(rel: string): string {
    return this.repos.map((r) => r.path).sort((a, b) => b.length - a.length).find((r) => under(rel, r)) ?? '';
  }

  private async onEvent(watchedAbs: string, ev: string, name: string | Buffer | null): Promise<void> {
    const sink = this.sink;
    if (!sink) return;
    const n = normalizeEvent(this.root, watchedAbs, name);
    if ('rescan' in n) {
      sink.rescan(this.repoOf(n.rescan));
      return;
    }
    const rel = n.path;
    if (rel === '' || rel.startsWith('..')) return;
    if (rel === RULES) {
      sink.path(rel);
      return;
    }
    const parts = rel.split('/');
    if (parts.some((s) => ALWAYS_SKIP.has(s))) return;
    const base = parts[parts.length - 1];
    if (base === '.gitignore') {
      this.dirCache.clear();
      sink.path(rel);
      return;
    }
    const dir = dirOf(rel);
    const state = await this.dirState(dir);
    if (state === null) return;
    if (decideFile(rel, base, state.matchers, state.generated, this.rules)) {
      sink.path(rel);
      return;
    }
    // not a wanted file: a directory created, deleted or renamed?
    let isDir: boolean | null = null;
    try {
      isDir = (await fsp.stat(path.join(this.root, rel))).isDirectory();
    } catch {
      isDir = null; // gone: report it if it could have been a directory we indexed
    }
    if (isDir === false) return;
    if (isDir === true && ev === 'change') return; // a directory's own mtime: its files report themselves
    if (isDir === null && path.extname(base) !== '') return;
    const d = decideDir(dir, base, state.matchers, state.generated, this.rules);
    if (d.kind === 'skip') return;
    sink.path(rel);
    if (isDir && !(this.platform === 'darwin' || this.platform === 'win32')) {
      await this.watchDirsUnder(d.kind === 'build' ? `${rel}/${d.child}` : rel);
    }
  }
}
