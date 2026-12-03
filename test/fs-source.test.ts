import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { FsChangeSource, normalizeEvent } from '../src/core/freshness/fs-source.js';
import { walk } from '../src/core/walker.js';
import { fileRules } from '../src/core/file-rules.js';
import { tmpDir, writeTree } from './helpers.js';
import type { Workspace } from '../src/core/workspace.js';
import { resolveWorkspace } from '../src/core/root.js';
import { overlayFixture, ORDER_PKG } from './overlay-helpers.js';

const cls = (name: string) => `package a;\npublic class ${name} {}\n`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function workspace(): string {
  const root = tmpDir();
  writeTree(root, {
    '.gitignore': 'ignored/\n',
    'svc/.git/HEAD': 'ref: refs/heads/main\n',
    'svc/pom.xml': '<project/>',
    'svc/src/main/java/a/A.java': cls('A'),
    'svc/src/main/java/a/B.java': cls('B'),
    'svc/src/main/java/old/O.java': cls('O'),
    'svc/node_modules/x/keep.txt': 'x',
    'svc/target/classes/keep.txt': 'x',
    'ignored/keep.txt': 'x',
  });
  return root;
}

const sources: FsChangeSource[] = [];
afterEach(() => {
  for (const s of sources.splice(0)) s.stop();
});

async function started(root: string | Workspace, opts?: ConstructorParameters<typeof FsChangeSource>[0]) {
  const paths: string[] = [];
  const rescans: string[] = [];
  const src = new FsChangeSource(opts);
  sources.push(src);
  const w = await walk(root, fileRules());
  await src.start(root, w.repos, { path: (p) => paths.push(p), rescan: (d) => rescans.push(d) });
  await sleep(150); // let OS watchers settle before writing
  const covers = (p: string) =>
    paths.some((x) => x === p || p.startsWith(x + '/')) || rescans.some((d) => d === '' || p === d || p.startsWith(d + '/'));
  const waitFor = async (p: string) => {
    for (let i = 0; i < 100 && !covers(p); i++) await sleep(50);
    return covers(p);
  };
  return { src, paths, rescans, covers, waitFor };
}

describe('normalizeEvent', () => {
  it('turns OS file names into root-relative / paths', () => {
    expect(normalizeEvent('C:\\ws', 'C:\\ws', 'svc\\src\\A.java')).toEqual({ path: 'svc/src/A.java' });
    expect(normalizeEvent('C:\\ws', 'C:\\ws\\svc', 'src\\A.java')).toEqual({ path: 'svc/src/A.java' });
    expect(normalizeEvent('/ws', '/ws/svc', 'src/A.java')).toEqual({ path: 'svc/src/A.java' });
    expect(normalizeEvent('/ws', '/ws', '/ws/svc/A.java')).toEqual({ path: 'svc/A.java' });
    expect(normalizeEvent('/ws', '/ws/svc', null)).toEqual({ rescan: 'svc' });
    expect(normalizeEvent('/ws', '/ws', Buffer.from('a/B.java'))).toEqual({ path: 'a/B.java' });
  });
});

describe('FsChangeSource', () => {
  it('reports modified, added and deleted files, new and deleted directories', { timeout: 20000 }, async () => {
    const root = workspace();
    const { waitFor } = await started(root);
    fs.appendFileSync(path.join(root, 'svc/src/main/java/a/A.java'), '// x\n');
    expect(await waitFor('svc/src/main/java/a/A.java')).toBe(true);
    writeTree(root, { 'svc/src/main/java/a/C.java': cls('C') });
    expect(await waitFor('svc/src/main/java/a/C.java')).toBe(true);
    fs.rmSync(path.join(root, 'svc/src/main/java/a/B.java'));
    expect(await waitFor('svc/src/main/java/a/B.java')).toBe(true);
    writeTree(root, { 'svc/src/main/java/n/m/N.java': cls('N') });
    expect(await waitFor('svc/src/main/java/n/m/N.java')).toBe(true);
    fs.rmSync(path.join(root, 'svc/src/main/java/old'), { recursive: true });
    expect(await waitFor('svc/src/main/java/old/O.java')).toBe(true);
  });

  it('stays silent for node_modules, build output and gitignored files', { timeout: 20000 }, async () => {
    const root = workspace();
    const { paths, rescans } = await started(root);
    writeTree(root, {
      'svc/node_modules/x/X.java': cls('X'),
      'svc/target/classes/T.java': cls('T'),
      'ignored/I.java': cls('I'),
    });
    await sleep(500);
    expect(paths).toEqual([]);
    expect(rescans).toEqual([]);
  });

  it('a HEAD change in a repo asks for a rescan of that repo', { timeout: 20000 }, async () => {
    const root = workspace();
    const { rescans } = await started(root);
    fs.writeFileSync(path.join(root, 'svc/.git/HEAD'), 'ref: refs/heads/feat\n');
    for (let i = 0; i < 100 && !rescans.includes('svc'); i++) await sleep(50);
    expect(rescans).toContain('svc');
  });

  // the per-directory (linux) mode runs on every OS: the platform is injected
  it('per-directory mode never watches ignored directories and follows new ones', { timeout: 20000 }, async () => {
    const root = workspace();
    const watched: string[] = [];
    const watchFn = ((p: string, o: any, l: any) => {
      watched.push(p);
      return fs.watch(p, o, l);
    }) as typeof fs.watch;
    const { waitFor } = await started(root, { platform: 'linux', watchFn });
    const rel = () => watched.map((p) => path.relative(root, p).split(path.sep).join('/'));
    expect(rel().some((p) => p.includes('node_modules') || p.includes('target/classes') || p.startsWith('ignored') || p.includes('.git/'))).toBe(false);
    expect(rel()).toContain('svc/src/main/java/a');
    fs.appendFileSync(path.join(root, 'svc/src/main/java/a/A.java'), '// x\n');
    expect(await waitFor('svc/src/main/java/a/A.java')).toBe(true);
    fs.mkdirSync(path.join(root, 'svc/src/main/java/n'));
    expect(await waitFor('svc/src/main/java/n')).toBe(true);
    for (let i = 0; i < 100 && !rel().includes('svc/src/main/java/n'); i++) await sleep(50);
    expect(rel()).toContain('svc/src/main/java/n');
  });
});

/** fs.watch stand-in with Linux semantics: deleting a watched directory raises no error; the test fires events by hand */
function linuxFake() {
  const regs: { dir: string; listener: (ev: string, name: string | null) => void; closed: boolean }[] = [];
  const watchFn = ((p: string, _o: any, l: any) => {
    const reg = { dir: path.resolve(p), listener: l, closed: false };
    regs.push(reg);
    const w: any = { on: () => w, close: () => { reg.closed = true; } };
    return w;
  }) as unknown as typeof fs.watch;
  const live = (root: string, rel: string) => regs.filter((r) => !r.closed && r.dir === path.join(root, rel));
  const fire = (root: string, rel: string, ev: string, name: string) => {
    for (const r of live(root, rel)) r.listener(ev, name);
  };
  return { regs, watchFn, live, fire };
}

describe('FsChangeSource per-directory mode, Linux semantics (review C1, M2)', () => {
  it('re-watches a directory that was deleted and recreated', { timeout: 20000 }, async () => {
    const root = workspace();
    const fake = linuxFake();
    const { paths } = await started(root, { platform: 'linux', watchFn: fake.watchFn });
    const dir = 'svc/src/main/java/old';
    expect(fake.live(root, dir).length).toBe(1);
    fs.rmSync(path.join(root, dir), { recursive: true });
    fake.fire(root, 'svc/src/main/java', 'rename', 'old');
    writeTree(root, { [`${dir}/N.java`]: cls('N') });
    fake.fire(root, 'svc/src/main/java', 'rename', 'old');
    for (let i = 0; i < 50 && fake.regs.filter((r) => r.dir === path.join(root, dir)).length < 2; i++) await sleep(20);
    expect(fake.live(root, dir).length).toBe(1);
    expect(fake.regs.filter((r) => r.dir === path.join(root, dir)).length).toBeGreaterThanOrEqual(2);
    fake.fire(root, dir, 'change', 'N.java');
    for (let i = 0; i < 50 && !paths.includes(`${dir}/N.java`); i++) await sleep(20);
    expect(paths).toContain(`${dir}/N.java`);
  });

  it('starts watching a folder that a .gitignore edit un-ignores', { timeout: 20000 }, async () => {
    const root = workspace();
    writeTree(root, { 'ignored/src/I.java': cls('I') });
    const fake = linuxFake();
    await started(root, { platform: 'linux', watchFn: fake.watchFn });
    expect(fake.live(root, 'ignored/src').length).toBe(0);
    fs.writeFileSync(path.join(root, '.gitignore'), '');
    fake.fire(root, '', 'change', '.gitignore');
    for (let i = 0; i < 50 && fake.live(root, 'ignored/src').length === 0; i++) await sleep(20);
    expect(fake.live(root, 'ignored/src').length).toBe(1);
  });

  it('notices generated sources created inside an existing build directory', { timeout: 20000 }, async () => {
    const root = workspace();
    const fake = linuxFake();
    const { covers } = await started(root, { platform: 'linux', watchFn: fake.watchFn });
    writeTree(root, { 'svc/target/generated-sources/a/G.java': cls('G') });
    fake.fire(root, 'svc/target', 'rename', 'generated-sources');
    for (let i = 0; i < 50 && !covers('svc/target/generated-sources/a/G.java'); i++) await sleep(20);
    expect(covers('svc/target/generated-sources/a/G.java')).toBe(true);
    for (let i = 0; i < 50 && fake.live(root, 'svc/target/generated-sources/a').length === 0; i++) await sleep(20);
    expect(fake.live(root, 'svc/target/generated-sources/a').length).toBe(1);
  });

  it('watches the single checkout of a bare repo, which the walker indexes', { timeout: 20000 }, async () => {
    const root = tmpDir();
    writeTree(root, {
      'repo.git/HEAD': 'ref: refs/heads/main\n',
      'repo.git/worktrees/a/commondir': '../..\n',
      'a/.git': 'gitdir: ../repo.git/worktrees/a\n',
      'a/src/A.java': cls('A'),
    });
    const fake = linuxFake();
    await started(root, { platform: 'linux', watchFn: fake.watchFn });
    expect(fake.live(root, 'a/src').length).toBe(1);
  });

  it('reports a new .git entry so the folder is re-classified (M2)', { timeout: 20000 }, async () => {
    const root = workspace();
    const fake = linuxFake();
    const { paths } = await started(root, { platform: 'linux', watchFn: fake.watchFn });
    writeTree(root, { 'svc/src/main/java/a/.git': 'gitdir: ../x\n' });
    fake.fire(root, 'svc/src/main/java/a', 'rename', '.git');
    for (let i = 0; i < 50 && !paths.includes('svc/src/main/java/a/.git'); i++) await sleep(20);
    expect(paths).toContain('svc/src/main/java/a/.git');
  });
});

describe('FsChangeSource, renamed folders with a dot in the name (review I3)', () => {
  it('reports the old name of a renamed dotted folder', { timeout: 20000 }, async () => {
    const root = workspace();
    writeTree(root, { 'mod.v2/src/A.java': cls('A') });
    const { waitFor } = await started(root);
    fs.renameSync(path.join(root, 'mod.v2'), path.join(root, 'mod.v3'));
    expect(await waitFor('mod.v2/src/A.java')).toBe(true);
    expect(await waitFor('mod.v3/src/A.java')).toBe(true);
  });
});

describe('FsChangeSource on an overlay', () => {
  for (const platform of [process.platform, 'linux'] as NodeJS.Platform[]) {
    it(`maps worktree events to the mount and drops the replaced checkout (${platform})`, { timeout: 20000 }, async () => {
      const { root, wt } = overlayFixture('outside');
      const ws = resolveWorkspace(wt);
      const { paths, waitFor } = await started(ws, { platform });
      fs.appendFileSync(path.join(root, 'order-service', ORDER_PKG, 'OrderService.java'), '// main checkout\n');
      await sleep(500);
      expect(paths.filter((p) => p.startsWith('order-service/'))).toEqual([]);
      fs.appendFileSync(path.join(wt, ORDER_PKG, 'OrderService.java'), '// worktree\n');
      expect(await waitFor(`order-service/${ORDER_PKG}/OrderService.java`)).toBe(true);
      fs.appendFileSync(path.join(root, 'user-service', 'pom.xml'), '<!-- x -->\n');
      expect(await waitFor('user-service/pom.xml')).toBe(true);
    });
  }
});

describe('FsChangeSource on a monolith overlay (mount "")', () => {
  for (const platform of [process.platform, 'linux'] as NodeJS.Platform[]) {
    it(`sees top-level edits in the worktree (${platform})`, { timeout: 20000 }, async () => {
      const root = path.join(tmpDir(), 'mono');
      writeTree(root, {
        '.graphtica/.keep': '',
        '.git/HEAD': 'ref: refs/heads/main\n',
        '.git/worktrees/x/commondir': '../..\n',
        'pom.xml': '<project/>\n',
        'src/main/java/A.java': cls('A'),
      });
      const wt = path.join(tmpDir(), 'mono-x');
      writeTree(wt, { '.git': `gitdir: ${path.join(root, '.git', 'worktrees', 'x')}\n`, 'pom.xml': '<project/>\n', 'src/main/java/A.java': cls('A') });
      const { waitFor } = await started(resolveWorkspace(wt), { platform });
      fs.appendFileSync(path.join(wt, 'pom.xml'), '<!-- w -->\n');
      expect(await waitFor('pom.xml')).toBe(true);
      writeTree(wt, { 'payment/src/P.java': cls('P') });
      expect(await waitFor('payment/src/P.java')).toBe(true);
    });
  }
});
