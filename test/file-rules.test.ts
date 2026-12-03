import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fileRules, isConfigFile } from '../src/core/file-rules.js';
import { walk } from '../src/core/walker.js';
import { tmpDir, writeTree } from './helpers.js';

const here = path.dirname(fileURLToPath(import.meta.url));

describe('file rules come from plugins', () => {
  it('assembles Java and Spring names from the registries', () => {
    const r = fileRules();
    expect(r.extensions).toContain('.java');
    expect(r.buildFiles).toContain('pom.xml');
    expect(r.buildDirs.target).toBe('generated-sources');
    expect(isConfigFile(r, 'application-dev.yml')).toBe(true);
    expect(isConfigFile(r, 'bootstrap.txt')).toBe(false);
  });

  it('walks with arbitrary rules: core has no built-in file names', async () => {
    const root = tmpDir();
    writeTree(root, {
      'package.json': '{}',
      '.env': 'A=1',
      'src/a.ts': 'x',
      'dist/generated/g.ts': 'x',
      'dist/x.ts': 'x',
      'pom.xml': '<project/>',
      'application.yml': 'a: 1',
      'target/generated-sources/T.ts': 'x',
    });
    const w = await walk(root, { extensions: ['.ts'], buildFiles: ['package.json'], buildDirs: { dist: 'generated' }, configFiles: [/^\.env$/] });
    expect(w.files.map((f) => f.path)).toEqual(['.env', 'dist/generated/g.ts', 'package.json', 'src/a.ts', 'target/generated-sources/T.ts']);
    expect(w.files.find((f) => f.path === 'dist/generated/g.ts')!.generated).toBe(true);
  });

  it('no core file except modules.ts names Java/Spring build or config files', () => {
    const dir = path.join(here, '..', 'src', 'core');
    const offenders: string[] = [];
    const visit = (d: string) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) visit(p);
        else if (e.name.endsWith('.ts') && e.name !== 'modules.ts') {
          const text = fs.readFileSync(p, 'utf8');
          for (const needle of ['pom.xml', 'build.gradle', 'settings.gradle', 'generated-sources', 'application(']) {
            if (text.includes(needle)) offenders.push(`${path.relative(dir, p)}: ${needle}`);
          }
        }
      }
    };
    visit(dir);
    expect(offenders).toEqual([]);
  });
});

describe('stored paths reach the disk through diskPath (P3b)', () => {
  it('no source file joins the root with a stored path', () => {
    const src = path.join(here, '..', 'src');
    // still to be converted in later P3b tasks
    const pending = new Set(['core/freshness/fs-source.ts', 'query/search.ts']);
    const bad: string[] = [];
    const visit = (dir: string) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) visit(p);
        else if (p.endsWith('.ts')) {
          const rel = path.relative(src, p).split(path.sep).join('/');
          if (pending.has(rel)) continue;
          const text = fs.readFileSync(p, 'utf8');
          if (/path\.join\((this\.)?root, (rel|f\.path|p|dir)\)/.test(text)) bad.push(rel);
        }
      }
    };
    visit(src);
    expect(bad).toEqual([]);
  });
});
