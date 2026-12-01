import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { FsChangeSource, normalizeEvent } from '../src/core/freshness/fs-source.js';
import { walk } from '../src/core/walker.js';
import { fileRules } from '../src/core/file-rules.js';
import { tmpDir, writeTree } from './helpers.js';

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

async function started(root: string, opts?: ConstructorParameters<typeof FsChangeSource>[0]) {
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
    expect(rel().some((p) => p.includes('node_modules') || p.includes('target') || p.startsWith('ignored') || p.includes('.git/'))).toBe(false);
    expect(rel()).toContain('svc/src/main/java/a');
    fs.appendFileSync(path.join(root, 'svc/src/main/java/a/A.java'), '// x\n');
    expect(await waitFor('svc/src/main/java/a/A.java')).toBe(true);
    fs.mkdirSync(path.join(root, 'svc/src/main/java/n'));
    expect(await waitFor('svc/src/main/java/n')).toBe(true);
    for (let i = 0; i < 100 && !rel().includes('svc/src/main/java/n'); i++) await sleep(50);
    expect(rel()).toContain('svc/src/main/java/n');
  });
});
