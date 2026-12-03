import type { RepoInfo } from '../walker.js';
import type { Workspace } from '../workspace.js';

export type WatchState = { kind: 'ok' } | { kind: 'off' } | { kind: 'degraded'; reason: string };

/** Where a ChangeSource records what it saw. It never reads files or writes the DB (P3 spec §5.1). */
export interface ChangeSink {
  /** a file or directory (relative to root, `/`) changed */
  path(rel: string): void;
  /** something under this directory changed in an unknown way ('' = the whole root) */
  rescan(dirRel: string): void;
}

export interface ChangeSource {
  start(ws: string | Workspace, repos: RepoInfo[], sink: ChangeSink): Promise<void>;
  /** repos appeared or disappeared: adjust the git watchers */
  updateRepos(repos: RepoInfo[]): void;
  stop(): void;
  state(): WatchState;
}

/** `--no-watch`: no events; the refresher rescans before every tool call. */
export class NoWatchSource implements ChangeSource {
  async start(): Promise<void> {}
  updateRepos(): void {}
  stop(): void {}
  state(): WatchState {
    return { kind: 'off' };
  }
}
