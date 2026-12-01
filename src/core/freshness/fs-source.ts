import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { FileRules } from '../types.js';
import { fileRules } from '../file-rules.js';
import { readGitInfo } from '../git.js';
import { ALWAYS_SKIP, decideDir, decideFile, startState, withGitignore, type Matcher, type RepoInfo } from '../walker.js';
import { GRAPHTICA_DIR } from '../root.js';
import { trimTrailingSlashes } from '../format.js';
import type { ChangeSink, ChangeSource, WatchState } from './source.js';

const slash = (p: string) => p.replace(/\\/g, '/');
const isAbs = (p: string) => p.startsWith('/') || /^[A-Za-z]:\//.test(p);
const dirOf = (p: string) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');
const under = (p: string, dir: string) => dir === '' || p === dir || p.startsWith(dir + '/');
const RULES = `${GRAPHTICA_DIR}/rules.yaml`;

function relTo(root: string, abs: string): string {
  const r = trimTrailingSlashes(slash(root));
  const a = slash(abs);
  if (a === r) return '';
  return a.startsWith(r + '/') ? a.slice(r.length + 1) : path.posix.relative(r, a);
}

/** OS event → a root-relative `/` path, or a rescan of the watched dir when the OS gave no file name. */
export function normalizeEvent(root: string, watchedDir: string, filename: string | Buffer | null): { path: string } | { rescan: string } {
  if (filename === null || filename === undefined) return { rescan: relTo(root, watchedDir) };
  const name = slash(typeof filename === 'string' ? filename : filename.toString('utf8'));
  const abs = isAbs(name) ? name : `${trimTrailingSlashes(slash(watchedDir))}/${name}`;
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
        // drop it from whichever map holds it, so updateRepos / watchTree create a new one
        if (this.treeWatchers.get(abs) === w) this.treeWatchers.delete(abs);
        if (this.gitWatchers.get(abs) === w) this.gitWatchers.delete(abs);
      });
      return w;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code ?? 'watch error';
      if (code !== 'ENOENT') this.st = { kind: 'degraded', reason: code };
      return null;
    }
  }

  /**
   * Watch one directory (or the whole root, recursively). An existing watcher for the same path is replaced:
   * on Linux a deleted directory's inotify watch dies without an error, so a recreated directory needs a new one.
   */
  private watchTree(abs: string, recursive: boolean): void {
    this.treeWatchers.get(abs)?.close();
    this.treeWatchers.delete(abs);
    const w = this.tryWatch(abs, recursive, (ev, name) => void this.onEvent(abs, ev, name));
    if (w) this.treeWatchers.set(abs, w);
  }

  /** Close the watchers of a directory that is gone, and of everything below it. */
  private unwatchUnder(abs: string): void {
    for (const [dir, w] of [...this.treeWatchers]) {
      if (dir === abs || dir.startsWith(abs + path.sep)) {
        w.close();
        this.treeWatchers.delete(dir);
      }
    }
  }

  private get perDirectory(): boolean {
    return !(this.platform === 'darwin' || this.platform === 'win32');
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
    // a linked worktree of a main checkout is never indexed; a bare repo's checkouts are (the walker decides conflicts)
    if (rel !== '' && entries.some((e) => e.name === '.git')) {
      const git = readGitInfo(abs);
      if (git?.kind === 'worktree' && git.mainWorktree !== null) return;
    }
    this.watchTree(abs, false);
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      const d = decideDir(rel, e.name, state.matchers, state.generated, this.rules);
      if (d.kind === 'skip') continue;
      const child = rel === '' ? e.name : `${rel}/${e.name}`;
      if (d.kind === 'build') {
        // watch the build dir itself too: its generated child may be created later (annotation processors)
        this.watchTree(path.join(this.root, child), false);
        await this.watchDirsUnder(`${child}/${d.child}`);
      } else {
        await this.watchDirsUnder(child);
      }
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
    const base = parts[parts.length - 1];
    if (parts.slice(0, -1).some((s) => ALWAYS_SKIP.has(s))) return;
    // a .git file or dir appearing / vanishing changes what the folder is (repo, worktree): the snapshot re-classifies it
    if (base === '.git') {
      sink.path(rel);
      return;
    }
    if (ALWAYS_SKIP.has(base)) return;
    if (base === '.gitignore') {
      this.dirCache.clear();
      sink.path(rel);
      if (this.perDirectory) await this.watchDirsUnder(dirOf(rel));
      return;
    }
    const dir = dirOf(rel);
    const state = await this.dirState(dir);
    if (state === null) {
      // the generated child of a build output dir appearing inside that (watched) dir
      const build = await this.buildChildOf(dir, base);
      if (build) {
        sink.path(rel);
        if (this.perDirectory) await this.watchDirsUnder(rel);
      }
      return;
    }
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
    if (isDir === true && ev === 'change') {
      // macOS: FSEvents "must scan subdirs" arrives as a change on the directory; elsewhere it is the dir's own mtime
      if (this.platform === 'darwin') sink.rescan(rel);
      return;
    }
    // gone: it may have been a directory (names like svc.v2 included); dropping a path that held nothing is free
    const d = decideDir(dir, base, state.matchers, state.generated, this.rules);
    if (d.kind === 'skip') return;
    sink.path(rel);
    if (!this.perDirectory) return;
    if (isDir === null) {
      this.unwatchUnder(path.join(this.root, rel));
    } else if (d.kind === 'build') {
      this.watchTree(path.join(this.root, rel), false);
      await this.watchDirsUnder(`${rel}/${d.child}`);
    } else {
      await this.watchDirsUnder(rel);
    }
  }

  /** true when `dir` is a build output dir the walker reaches and `name` is its generated child */
  private async buildChildOf(dir: string, name: string): Promise<boolean> {
    if (dir === '') return false;
    const parent = await this.dirState(dirOf(dir));
    if (parent === null) return false;
    const d = decideDir(dirOf(dir), dir.slice(dir.lastIndexOf('/') + 1), parent.matchers, parent.generated, this.rules);
    return d.kind === 'build' && d.child === name;
  }
}
