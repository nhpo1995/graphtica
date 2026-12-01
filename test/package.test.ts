import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { GRAPHTICA_VERSION } from '../src/core/version.js';
import { copyFixture, tmpDir } from './helpers.js';

const repo = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(fs.readFileSync(path.join(repo, 'package.json'), 'utf8'));
const npm = (args: string[], cwd = repo) =>
  spawnSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', args, { cwd, encoding: 'utf8', shell: process.platform === 'win32' });

describe('npm package', () => {
  it('ships version 0.3.0 everywhere', () => {
    expect(pkg.version).toBe('0.3.0');
    expect(GRAPHTICA_VERSION).toBe(pkg.version);
  });

  it('has no install scripts anywhere in its runtime dependency tree (A2)', () => {
    expect(pkg.dependencies['tree-sitter-java']).toBeUndefined();
    expect(pkg.devDependencies['tree-sitter-java']).toBeDefined();
    const seen = new Set<string>();
    const withScripts: string[] = [];
    const visit = (name: string, from: string) => {
      let dir = from;
      let pj: string | null = null;
      for (;;) {
        const candidate = path.join(dir, 'node_modules', name, 'package.json');
        if (fs.existsSync(candidate)) {
          pj = candidate;
          break;
        }
        const up = path.dirname(dir);
        if (up === dir) break;
        dir = up;
      }
      if (pj === null || seen.has(pj)) return;
      seen.add(pj);
      const p = JSON.parse(fs.readFileSync(pj, 'utf8'));
      if (p.scripts?.install || p.scripts?.preinstall || p.scripts?.postinstall || p.gypfile) withScripts.push(name);
      for (const d of Object.keys({ ...p.dependencies, ...p.optionalDependencies })) visit(d, path.dirname(pj));
    };
    for (const d of Object.keys(pkg.dependencies)) visit(d, repo);
    expect(withScripts).toEqual([]);
  });

  it('publishes dist with the grammar, README and LICENSE, and builds before publishing', () => {
    expect(pkg.files).toEqual(['dist', 'README.md', 'LICENSE']);
    expect(pkg.scripts.prepublishOnly).toBe('npm run build && npm test');
  });

  it('build copies the Java grammar and its license into dist/grammars', { timeout: 120000 }, () => {
    const b = npm(['run', 'build']);
    expect(b.status, b.stderr).toBe(0);
    expect(fs.existsSync(path.join(repo, 'dist', 'grammars', 'tree-sitter-java.wasm'))).toBe(true);
    expect(fs.existsSync(path.join(repo, 'dist', 'grammars', 'tree-sitter-java.LICENSE'))).toBe(true);
    const r = npm(['pack', '--dry-run', '--json']);
    expect(r.status, r.stderr).toBe(0);
    const files = (JSON.parse(r.stdout)[0].files as { path: string }[]).map((f) => f.path);
    expect(files).toContain('dist/grammars/tree-sitter-java.wasm');
    expect(files).toContain('dist/cli/index.js');
    expect(files.some((f) => f.startsWith('test/'))).toBe(false);
  });

  it.runIf(process.env.GRAPHTICA_E2E)('installs from the tarball and runs init/index/status, with and without --ignore-scripts', { timeout: 600000 }, () => {
    const out = tmpDir();
    const p = npm(['pack', '--pack-destination', out]);
    expect(p.status, p.stderr).toBe(0);
    const tgz = path.join(out, fs.readdirSync(out).find((f) => f.endsWith('.tgz'))!);
    for (const flags of [['--ignore-scripts'], []]) {
      const app = tmpDir();
      fs.writeFileSync(path.join(app, 'package.json'), '{"name":"t","version":"1.0.0"}');
      const i = npm(['install', '--no-audit', '--no-fund', ...flags, tgz], app);
      expect(i.status, i.stderr).toBe(0);
      const ws = copyFixture('java-basic');
      const bin = path.join(app, 'node_modules', 'graphtica', 'dist', 'cli', 'index.js');
      for (const cmd of [['init'], ['index'], ['status']]) {
        const r = spawnSync(process.execPath, [bin, ...cmd], { cwd: ws, encoding: 'utf8' });
        expect(r.status, `${cmd} ${r.stderr}`).toBe(0);
      }
    }
  });
});
