import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { copyFixture, tmpDir } from './helpers.js';

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'cli', 'index.ts');
const TSX = pathToFileURL(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'node_modules', 'tsx', 'dist', 'loader.mjs')).href;

function cli(args: string[], cwd: string) {
  const r = spawnSync(process.execPath, ['--import', TSX, CLI, ...args], { cwd, encoding: 'utf8' });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

describe('cli', () => {
  it('init + index + status from a subfolder', () => {
    const root = copyFixture('java-basic');
    expect(cli(['init'], root).code).toBe(0);
    const idx = cli(['index'], root);
    expect(idx.code).toBe(0);
    expect(idx.out).toContain('added');
    expect(fs.existsSync(path.join(root, 'CODEMAP.md'))).toBe(true);
    const st = cli(['status'], path.join(root, 'app', 'src'));
    expect(st.code).toBe(0);
    expect(st.out).toContain('refs resolved:');
    const map = cli(['map', '--stdout', '--budget', '300'], root);
    expect(map.out).toContain('# CODEMAP');
  });

  it('fails with an init hint outside a workspace', () => {
    const r = cli(['status'], tmpDir());
    expect(r.code).toBe(1);
    expect(r.err).toContain('graphtica init');
  });

  it('init --gitignore appends .graphtica/ once in a git repo', () => {
    const d = tmpDir();
    fs.mkdirSync(path.join(d, '.git'));
    fs.writeFileSync(path.join(d, '.gitignore'), 'target/\n');
    cli(['init', '--gitignore'], d);
    cli(['init', '--gitignore'], d);
    const gi = fs.readFileSync(path.join(d, '.gitignore'), 'utf8');
    expect(gi.match(/^\.graphtica\/$/gm)).toHaveLength(1);
    expect(gi).toContain('target/');
  });

  it('update reindexes given files', () => {
    const root = copyFixture('java-basic');
    cli(['init'], root);
    cli(['index'], root);
    const p = path.join(root, 'app/src/main/java/com/acme/app/User.java');
    fs.appendFileSync(p, '\n// tail\n');
    const t = new Date(Date.now() + 5000);
    fs.utimesSync(p, t, t);
    const r = cli(['update', p], root);
    expect(r.code).toBe(0);
    expect(r.out).toContain('changed 1');
  });
});

describe('cli (P2)', () => {
  it('index on the micro fixture writes service sections; --profile works', () => {
    const root = copyFixture('spring-micro');
    expect(cli(['init'], root).code).toBe(0);
    expect(cli(['index'], root).code).toBe(0);
    expect(fs.readFileSync(path.join(root, 'CODEMAP.md'), 'utf8')).toContain('## Services');
    expect(cli(['index', '--profile', 'prod'], root).code).toBe(0);
  });
});

describe('cli init in a git worktree', () => {
  it('refuses and writes nothing in the worktree', () => {
    const parent = path.join(tmpDir(), 'parent');
    const files: Record<string, string> = {
      '.graphtica/.keep': '',
      'order-service/.git/HEAD': 'ref: refs/heads/main\n',
      'order-service/.git/worktrees/t/commondir': '../..\n',
      'order-service-t/.git': 'gitdir: ../order-service/.git/worktrees/t\n',
    };
    for (const [p, c] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(parent, p)), { recursive: true });
      fs.writeFileSync(path.join(parent, p), c);
    }
    const wt = path.join(parent, 'order-service-t');
    const r = cli(['init'], wt);
    expect(r.code).toBe(1);
    expect(r.err).toContain(`This folder is a git worktree of ${path.join(parent, 'order-service')}; run graphtica in ${parent}`);
    expect(fs.readdirSync(wt)).toEqual(['.git']);
    // a folder inside the worktree is refused too (review Minor 3)
    fs.mkdirSync(path.join(wt, 'sub'));
    const sub = cli(['init'], path.join(wt, 'sub'));
    expect(sub.code).toBe(1);
    expect(sub.err).toContain(`is inside the git worktree ${wt} of ${path.join(parent, 'order-service')}; run graphtica in ${parent}`);
    expect(fs.readdirSync(path.join(wt, 'sub'))).toEqual([]);
  });
});
