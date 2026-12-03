import { describe, it, expect, beforeAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { walk } from '../src/core/walker.js';
import { fileRules } from '../src/core/file-rules.js';
import { resolveWorkspace, NoRootError, dbPath } from '../src/core/root.js';
import { mainWorkspace } from '../src/core/workspace.js';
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

describe('resolveWorkspace', () => {
  it('maps a worktree inside the root to an overlay of the main checkout', () => {
    const parent = parentWorkspace();
    const ws = resolveWorkspace(path.join(parent, 'order-service-task1', 'src'));
    expect(ws.root).toBe(parent);
    expect(ws.overlay!.mount).toBe('order-service');
    expect(resolveWorkspace(path.join(parent, 'order-service', 'src'))).toEqual(mainWorkspace(parent));
  });

  it('maps the .claude worktree of the parent repo to an overlay with mount ""', () => {
    const parent = parentWorkspace();
    expect(resolveWorkspace(path.join(parent, '.claude', 'worktrees', 'x', 'order-service')).overlay!.mount).toBe('');
  });

  it('maps a worktree outside the root whose main checkout is indexed', () => {
    const parent = parentWorkspace();
    const outside = path.join(tmpDir(), 'wt-outside');
    writeTree(parent, {
      'order-service/.git/worktrees/out/HEAD': 'ref: refs/heads/out\n',
      'order-service/.git/worktrees/out/commondir': '../..\n',
    });
    writeTree(outside, { '.git': `gitdir: ${path.join(parent, 'order-service', '.git', 'worktrees', 'out')}\n`, 'src/A.java': cls('a', 'A') });
    const ws = resolveWorkspace(path.join(outside, 'src'));
    expect(ws.root).toBe(parent);
    expect(ws.overlay!.worktree).toBe(outside);
  });

  it('keeps NoRootError when nothing is indexed', () => {
    expect(() => resolveWorkspace(tmpDir())).toThrow(NoRootError);
  });

  it('accepts a worktree that has its own .graphtica', () => {
    const parent = parentWorkspace();
    const wt = path.join(parent, 'order-service-task1');
    fs.mkdirSync(path.join(wt, '.graphtica'));
    expect(resolveWorkspace(path.join(wt, 'src'))).toEqual(mainWorkspace(wt));
  });
});

describe('mcp in a worktree', () => {
  it('answers from the worktree overlay instead of the main checkout', async () => {
    const parent = parentWorkspace();
    await indexWorkspace(parent);
    const server = createMcpServer(path.join(parent, 'order-service-task1'));
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    const client = new Client({ name: 't', version: '0' });
    await client.connect(b);
    const r: any = await client.callTool({ name: 'status', arguments: {} });
    expect(r.content[0].text).toContain(`worktree: ${path.join(parent, 'order-service-task1')} (branch task1) overlay of ${parent}, mount order-service`);
  });
});
