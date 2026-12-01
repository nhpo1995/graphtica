import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { WorkspaceSnapshot } from '../src/core/snapshot.js';
import { walk, type WalkResult } from '../src/core/walker.js';
import { fileRules } from '../src/core/file-rules.js';
import { tmpDir, writeTree } from './helpers.js';

const cls = (pkg: string, name: string) => `package ${pkg};\npublic class ${name} {}\n`;

function workspace(): string {
  const root = tmpDir();
  writeTree(root, {
    '.git/HEAD': 'ref: refs/heads/main\n',
    '.gitignore': 'secret/\n',
    'pom.xml': '<project/>',
    'svc/pom.xml': '<project/>',
    'svc/src/main/java/a/A.java': cls('a', 'A'),
    'svc/src/main/java/a/B.java': cls('a', 'B'),
    'svc/src/main/java/b/C.java': cls('b', 'C'),
    'svc/src/main/resources/application.yml': 'a: 1\n',
    'secret/S.java': cls('s', 'S'),
  });
  return root;
}

const shape = (w: WalkResult) => ({
  files: w.files.map((f) => `${f.path}|${f.size}|${f.generated}`),
  skippedLarge: w.skippedLarge,
  repos: w.repos.map((r) => `${r.path}|${r.kind}`),
  skippedWorktrees: w.skippedWorktrees,
});

async function expectMatchesWalk(root: string, snap: WorkspaceSnapshot): Promise<void> {
  expect(shape(snap.result())).toEqual(shape(await walk(root, fileRules())));
}

describe('WorkspaceSnapshot', () => {
  it('starts equal to a walk', async () => {
    const root = workspace();
    await expectMatchesWalk(root, await WorkspaceSnapshot.create(root, fileRules()));
  });

  it('tracks edit, add and delete of a file', async () => {
    const root = workspace();
    const snap = await WorkspaceSnapshot.create(root, fileRules());
    fs.appendFileSync(path.join(root, 'svc/src/main/java/a/A.java'), '// more\n');
    writeTree(root, { 'svc/src/main/java/a/D.java': cls('a', 'D') });
    fs.rmSync(path.join(root, 'svc/src/main/java/a/B.java'));
    await snap.applyPaths(['svc/src/main/java/a/A.java', 'svc/src/main/java/a/D.java', 'svc/src/main/java/a/B.java']);
    await expectMatchesWalk(root, snap);
  });

  it('adds a file in a new nested directory (file event or directory event)', async () => {
    const root = workspace();
    const snap = await WorkspaceSnapshot.create(root, fileRules());
    writeTree(root, { 'svc/src/main/java/n/m/E.java': cls('n.m', 'E'), 'svc/src/main/java/z/Z.java': cls('z', 'Z') });
    await snap.applyPaths(['svc/src/main/java/n/m/E.java', 'svc/src/main/java/z']);
    await expectMatchesWalk(root, snap);
  });

  it('drops a deleted directory and handles a package rename', async () => {
    const root = workspace();
    const snap = await WorkspaceSnapshot.create(root, fileRules());
    fs.renameSync(path.join(root, 'svc/src/main/java/a'), path.join(root, 'svc/src/main/java/aa'));
    await snap.applyPaths(['svc/src/main/java/a', 'svc/src/main/java/aa']);
    await expectMatchesWalk(root, snap);
    fs.rmSync(path.join(root, 'svc/src/main/java/b'), { recursive: true });
    await snap.applyPaths(['svc/src/main/java/b']);
    await expectMatchesWalk(root, snap);
  });

  it('follows .gitignore edits (Review Focus 1)', async () => {
    const root = workspace();
    writeTree(root, { 'svc/generated/G.java': cls('g', 'G') });
    const snap = await WorkspaceSnapshot.create(root, fileRules());
    fs.appendFileSync(path.join(root, 'svc/.gitignore'), 'generated/\n');
    await snap.applyPaths(['svc/.gitignore']);
    await expectMatchesWalk(root, snap);
    expect(snap.result().files.some((f) => f.path === 'svc/generated/G.java')).toBe(false);
    fs.rmSync(path.join(root, 'svc/.gitignore'));
    await snap.applyPaths(['svc/.gitignore']);
    await expectMatchesWalk(root, snap);
    expect(snap.result().files.some((f) => f.path === 'svc/generated/G.java')).toBe(true);
  });

  it('ignores build output but keeps generated sources (Review Focus 4)', async () => {
    const root = workspace();
    const snap = await WorkspaceSnapshot.create(root, fileRules());
    writeTree(root, { 'svc/target/classes/X.class': 'x', 'svc/target/classes/Y.java': cls('y', 'Y'), 'svc/target/generated-sources/a/G.java': cls('a', 'G') });
    await snap.applyPaths(['svc/target/classes/X.class', 'svc/target/classes/Y.java', 'svc/target/generated-sources/a/G.java']);
    await expectMatchesWalk(root, snap);
    expect(snap.result().files.find((f) => f.path === 'svc/target/generated-sources/a/G.java')!.generated).toBe(true);
  });

  it('never includes a linked worktree added later', async () => {
    const root = workspace();
    const snap = await WorkspaceSnapshot.create(root, fileRules());
    writeTree(root, {
      '.git/worktrees/wt/commondir': '../..\n',
      'wt/.git': 'gitdir: ../.git/worktrees/wt\n',
      'wt/svc/src/main/java/a/A.java': cls('a', 'A'),
    });
    await snap.applyPaths(['wt']);
    await snap.applyPaths(['wt/svc/src/main/java/a/A.java']);
    await expectMatchesWalk(root, snap);
    expect(snap.result().skippedWorktrees).toEqual(['wt']);
  });

  it('puts an oversized file in skippedLarge', async () => {
    const root = workspace();
    const snap = await WorkspaceSnapshot.create(root, fileRules());
    writeTree(root, { 'svc/src/main/java/a/Big.java': Buffer.alloc(3 * 1024 * 1024, 'a') });
    await snap.applyPaths(['svc/src/main/java/a/Big.java']);
    await expectMatchesWalk(root, snap);
    expect(snap.result().skippedLarge).toEqual(['svc/src/main/java/a/Big.java']);
  });

  it('rescan of the root equals a walk', async () => {
    const root = workspace();
    const snap = await WorkspaceSnapshot.create(root, fileRules());
    writeTree(root, { 'other/.git/HEAD': 'ref: refs/heads/x\n', 'other/src/O.java': cls('o', 'O') });
    await snap.rescan('');
    await expectMatchesWalk(root, snap);
  });
});

describe('WorkspaceSnapshot on case-insensitive file systems', () => {
  it.runIf(process.platform === 'win32' || process.platform === 'darwin')('a case-only rename keeps one entry with the new name (Review Focus 3)', async () => {
    const root = workspace();
    const snap = await WorkspaceSnapshot.create(root, fileRules());
    fs.renameSync(path.join(root, 'svc/src/main/java/a/A.java'), path.join(root, 'svc/src/main/java/a/a.java'));
    await snap.applyPaths(['svc/src/main/java/a/A.java', 'svc/src/main/java/a/a.java']);
    await expectMatchesWalk(root, snap);
    expect(snap.result().files.filter((f) => f.path.toLowerCase() === 'svc/src/main/java/a/a.java').map((f) => f.path)).toEqual(['svc/src/main/java/a/a.java']);
  });
});

describe('WorkspaceSnapshot review fixes', () => {
  it.runIf(process.platform === 'win32' || process.platform === 'darwin')('a case-only folder rename keeps only the new spelling (I4)', async () => {
    const root = workspace();
    const snap = await WorkspaceSnapshot.create(root, fileRules());
    fs.renameSync(path.join(root, 'svc/src/main/java/b'), path.join(root, 'svc/src/main/java/B'));
    await snap.applyPaths(['svc/src/main/java/b', 'svc/src/main/java/B']);
    await expectMatchesWalk(root, snap);
  });

  it('never indexes checkouts of a bare repo that has several of them (I5)', async () => {
    const root = tmpDir();
    writeTree(root, {
      'repo.git/HEAD': 'ref: refs/heads/main\n',
      'repo.git/worktrees/a/commondir': '../..\n',
      'repo.git/worktrees/b/commondir': '../..\n',
      'a/.git': 'gitdir: ../repo.git/worktrees/a\n',
      'a/src/A.java': cls('p', 'A'),
      'b/.git': 'gitdir: ../repo.git/worktrees/b\n',
      'b/src/A.java': cls('p', 'A'),
    });
    const snap = await WorkspaceSnapshot.create(root, fileRules());
    fs.appendFileSync(path.join(root, 'a/src/A.java'), '// x\n');
    await snap.applyPaths(['a/src/A.java']);
    await snap.rescan('b/src');
    await expectMatchesWalk(root, snap);
    expect(snap.result().files).toEqual([]);
  });

  it('files of a worktree reported before its folder are not indexed (M2)', async () => {
    const root = workspace();
    const snap = await WorkspaceSnapshot.create(root, fileRules());
    writeTree(root, {
      '.git/worktrees/x/commondir': '../..\n',
      '.claude/worktrees/x/.git': 'gitdir: ../../../.git/worktrees/x\n',
      '.claude/worktrees/x/svc/src/main/java/a/A.java': cls('a', 'A'),
    });
    await snap.applyPaths(['.claude/worktrees/x/svc/src/main/java/a/A.java']);
    await expectMatchesWalk(root, snap);
  });
});
