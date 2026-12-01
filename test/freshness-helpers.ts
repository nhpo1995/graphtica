import fs from 'node:fs';
import path from 'node:path';
import type { ChangeSink, ChangeSource, WatchState } from '../src/core/freshness/source.js';
import type { RepoInfo } from '../src/core/walker.js';
import { indexWorkspace } from '../src/core/indexer.js';
import { initRoot, dbPath } from '../src/core/root.js';
import { openStore } from '../src/core/store/store.js';
import { findSymbol } from '../src/query/find-symbol.js';
import { copyFixture } from './helpers.js';

/** Shared by the freshness tests (refresher, MCP freshness): edits on a copy of java-basic. */
export const APP = 'app/src/main/java/com/acme/app';
export const REPO = `${APP}/UserRepository.java`;

/** A ChangeSource the test drives by hand through `sink`; `startWith` delays start() (a slow startup). */
export class FakeSource implements ChangeSource {
  sink: ChangeSink | null = null;
  repos: RepoInfo[] = [];
  updates = 0;
  constructor(private readonly startWith: Promise<void> = Promise.resolve()) {}
  async start(_root: string, repos: RepoInfo[], sink: ChangeSink): Promise<void> {
    this.sink = sink;
    this.repos = repos;
    await this.startWith;
  }
  updateRepos(repos: RepoInfo[]): void {
    this.repos = repos;
    this.updates++;
  }
  stop(): void {}
  state(): WatchState {
    return { kind: 'ok' };
  }
}

/** A copy of java-basic, initialized and indexed; `gitHead` makes the root a git repo on that HEAD. */
export async function indexedJavaBasic(gitHead?: string): Promise<string> {
  const root = copyFixture('java-basic');
  initRoot(root);
  if (gitHead !== undefined) {
    fs.mkdirSync(path.join(root, '.git'));
    fs.writeFileSync(path.join(root, '.git', 'HEAD'), `${gitHead}\n`);
  }
  await indexWorkspace(root);
  return root;
}

/** Adds `public long <name>()` to UserRepository. */
export function addMethod(root: string, name = 'countAll'): void {
  const p = path.join(root, REPO);
  fs.writeFileSync(p, fs.readFileSync(p, 'utf8').replace('public User findById', `public long ${name}() {\n        return 0;\n    }\n\n    public User findById`));
}

/** find_symbol against the root's index. */
export function findIn(root: string, q: string): string {
  const s = openStore(dbPath(root));
  try {
    return findSymbol(s, { query: q });
  } finally {
    s.close();
  }
}
