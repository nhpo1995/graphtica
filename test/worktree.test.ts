import { describe, it, expect, beforeAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { walk } from '../src/core/walker.js';
import { fileRules } from '../src/core/file-rules.js';
import { resolveRoot, WorktreeError, NoRootError, dbPath } from '../src/core/root.js';
import { indexWorkspace } from '../src/core/indexer.js';
import { openStore } from '../src/core/store/store.js';
import { createMcpServer } from '../src/mcp/server.js';
import { javaPlugin } from '../src/lang/java/index.js';
import { tmpDir, writeTree } from './helpers.js';

const cls = (pkg: string, name: string) => `package ${pkg};\npublic class ${name} { public void run() {} }\n`;

/** parent (repo) + order-service (repo) + its worktree + .claude worktree of parent + submodule lib */
function parentWorkspace(): string {
  const d = tmpDir();
  const parent = path.join(d, 'parent');
  writeTree(parent, {
    '.graphtica/.keep': '',
    '.git/HEAD': 'ref: refs/heads/main\n',
    '.git/worktrees/x/HEAD': 'ref: refs/heads/claude-x\n',
    '.git/worktrees/x/commondir': '../..\n',
    '.git/modules/lib/HEAD': 'ref: refs/heads/main\n',
    '.claude/worktrees/x/.git': 'gitdir: ../../../.git/worktrees/x\n',
    '.claude/worktrees/x/order-service/src/main/java/a/Order.java': cls('a', 'Order'),
    'order-service/.git/HEAD': 'ref: refs/heads/main\n',
    'order-service/.git/worktrees/task1/HEAD': 'ref: refs/heads/task1\n',
    'order-service/.git/worktrees/task1/commondir': '../..\n',
    'order-service/src/main/java/a/Order.java': cls('a', 'Order'),
    'order-service-task1/.git': 'gitdir: ../order-service/.git/worktrees/task1\n',
    'order-service-task1/src/main/java/a/Order.java': cls('a', 'Order'),
    'lib/.git': 'gitdir: ../.git/modules/lib\n',
    'lib/src/main/java/l/Lib.java': cls('l', 'Lib'),
  });
  return parent;
}

const message = (wt: string, repo: string, root: string) =>
  `This folder is a git worktree of ${repo}; the index at ${root} describes another checkout. Graphtica support for worktrees is coming (P3b).`;

beforeAll(async () => {
  await javaPlugin.init();
});

describe('walker skips linked worktrees', () => {
  it('skips worktrees of child and parent repos, keeps submodules', async () => {
    const parent = parentWorkspace();
    const w = await walk(parent, fileRules());
    expect(w.files.map((f) => f.path)).toEqual(['lib/src/main/java/l/Lib.java', 'order-service/src/main/java/a/Order.java']);
    expect(w.skippedWorktrees).toEqual(['.claude/worktrees/x', 'order-service-task1']);
    expect(w.repos.map((r) => `${r.path}:${r.kind}`)).toEqual([':main', 'lib:submodule', 'order-service:main']);
    expect(w.bareConflicts).toEqual([]);
  });

  it('indexes the single checkout of a bare repo, none when there are several', async () => {
    const one = tmpDir();
    writeTree(one, {
      'repo.git/HEAD': 'ref: refs/heads/main\n',
      'repo.git/worktrees/a/commondir': '../..\n',
      'a/.git': 'gitdir: ../repo.git/worktrees/a\n',
      'a/src/A.java': cls('p', 'A'),
    });
    const w1 = await walk(one, fileRules());
    expect(w1.files.map((f) => f.path)).toEqual(['a/src/A.java']);
    expect(w1.repos.map((r) => `${r.path}:${r.kind}`)).toEqual(['a:worktree']);

    writeTree(one, {
      'repo.git/worktrees/b/commondir': '../..\n',
      'b/.git': 'gitdir: ../repo.git/worktrees/b\n',
      'b/src/A.java': cls('p', 'A'),
    });
    const w2 = await walk(one, fileRules());
    expect(w2.files).toEqual([]);
    expect(w2.bareConflicts).toEqual([path.join(one, 'repo.git').replace(/\\/g, '/')]);
  });

  it('incremental equals full after a worktree appears in an indexed workspace', async () => {
    const parent = parentWorkspace();
    fs.rmSync(path.join(parent, 'order-service-task1'), { recursive: true });
    await indexWorkspace(parent);
    writeTree(parent, {
      'order-service-task1/.git': 'gitdir: ../order-service/.git/worktrees/task1\n',
      'order-service-task1/src/main/java/a/Extra.java': cls('a', 'Extra'),
    });
    await indexWorkspace(parent);
    const s = openStore(dbPath(parent));
    const paths = (s.db.prepare('SELECT path FROM files ORDER BY path').all() as any[]).map((r) => r.path);
    s.close();
    expect(paths.filter((p: string) => p.endsWith('.java'))).toEqual(['lib/src/main/java/l/Lib.java', 'order-service/src/main/java/a/Order.java']);
  });
});

describe('resolveRoot', () => {
  it('rejects a worktree inside the root with the exact message', () => {
    const parent = parentWorkspace();
    const wt = path.join(parent, 'order-service-task1', 'src');
    expect(() => resolveRoot(wt)).toThrow(WorktreeError);
    expect(() => resolveRoot(wt)).toThrow(message(wt, path.join(parent, 'order-service'), parent));
    expect(resolveRoot(path.join(parent, 'order-service', 'src'))).toBe(parent);
  });

  it('rejects the .claude worktree of the parent repo', () => {
    const parent = parentWorkspace();
    expect(() => resolveRoot(path.join(parent, '.claude', 'worktrees', 'x', 'order-service'))).toThrow(message('', parent, parent));
  });

  it('rejects a worktree outside the root whose main checkout is indexed', () => {
    const parent = parentWorkspace();
    const outside = path.join(tmpDir(), 'wt-outside');
    writeTree(parent, {
      'order-service/.git/worktrees/out/HEAD': 'ref: refs/heads/out\n',
      'order-service/.git/worktrees/out/commondir': '../..\n',
    });
    writeTree(outside, { '.git': `gitdir: ${path.join(parent, 'order-service', '.git', 'worktrees', 'out')}\n`, 'src/A.java': cls('a', 'A') });
    expect(() => resolveRoot(path.join(outside, 'src'))).toThrow(message('', path.join(parent, 'order-service'), parent));
  });

  it('keeps NoRootError when nothing is indexed', () => {
    expect(() => resolveRoot(tmpDir())).toThrow(NoRootError);
  });

  it('accepts a worktree that has its own .graphtica', () => {
    const parent = parentWorkspace();
    const wt = path.join(parent, 'order-service-task1');
    fs.mkdirSync(path.join(wt, '.graphtica'));
    expect(resolveRoot(path.join(wt, 'src'))).toBe(wt);
  });
});

describe('mcp in a worktree', () => {
  it('answers with the worktree message instead of throwing', async () => {
    const parent = parentWorkspace();
    await indexWorkspace(parent);
    const server = createMcpServer(path.join(parent, 'order-service-task1'));
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    const client = new Client({ name: 't', version: '0' });
    await client.connect(b);
    const r: any = await client.callTool({ name: 'status', arguments: {} });
    expect(r.content[0].text).toBe(message('', path.join(parent, 'order-service'), parent));
  });
});
