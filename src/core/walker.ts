import fs from 'node:fs/promises';
import path from 'node:path';
import ignore, { type Ignore } from 'ignore';
import { byCodeUnit } from './format.js';

export const MAX_FILE_BYTES = 2 * 1024 * 1024;

export interface WalkedFile { path: string; absPath: string; size: number; mtimeMs: number; generated: boolean }
export interface WalkResult { files: WalkedFile[]; skippedLarge: string[] }

const ALWAYS_SKIP = new Set(['.git', 'node_modules', '.gradle', '.graphtica', '.idea', '.vscode']);
/** build output dirs: only the named child is descended into (generated sources) */
const BUILD_DIRS: Record<string, string> = { target: 'generated-sources', build: 'generated' };
/** Spring config files (basename) — collected regardless of extensions */
export const CONFIG_FILE = /^application(-[\w.-]+)?\.(ya?ml|properties)$/;
export const BUILD_FILES = new Set(['pom.xml', 'build.gradle', 'build.gradle.kts', 'settings.gradle', 'settings.gradle.kts']);

interface Matcher { base: string; ig: Ignore }

function isIgnored(matchers: Matcher[], rel: string, isDir: boolean): boolean {
  for (const m of matchers) {
    const sub = m.base === '' ? rel : rel.startsWith(m.base + '/') ? rel.slice(m.base.length + 1) : null;
    if (sub === null || sub === '') continue;
    if (m.ig.ignores(isDir ? sub + '/' : sub)) return true;
  }
  return false;
}

export async function walk(root: string, extensions: string[]): Promise<WalkResult> {
  const files: WalkedFile[] = [];
  const skippedLarge: string[] = [];
  const exts = new Set(extensions.map((e) => e.toLowerCase()));

  async function visit(absDir: string, relDir: string, matchers: Matcher[], generated: boolean): Promise<void> {
    let entries;
    try {
      entries = await fs.readdir(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    let local = matchers;
    if (entries.some((e) => e.isFile() && e.name === '.gitignore')) {
      try {
        const text = await fs.readFile(path.join(absDir, '.gitignore'), 'utf8');
        local = [...matchers, { base: relDir, ig: ignore().add(text) }];
      } catch { /* unreadable .gitignore: ignore it */ }
    }
    for (const e of entries) {
      const rel = relDir === '' ? e.name : `${relDir}/${e.name}`;
      const abs = path.join(absDir, e.name);
      if (e.isDirectory()) {
        if (ALWAYS_SKIP.has(e.name)) continue;
        // a `build`/`target` dir under a source root (src/...) is a Java package, not build output
        const underSrc = relDir === 'src' || relDir.startsWith('src/') || relDir.includes('/src/') || relDir.endsWith('/src');
        const genChild = underSrc ? undefined : BUILD_DIRS[e.name];
        // build dirs are almost always gitignored; their generated-sources child is indexed anyway
        if (genChild === undefined && !generated && isIgnored(local, rel, true)) continue;
        if (genChild !== undefined) {
          const g = path.join(abs, genChild);
          try {
            if ((await fs.stat(g)).isDirectory()) await visit(g, `${rel}/${genChild}`, local, true);
          } catch { /* no generated sources */ }
          continue;
        }
        await visit(abs, rel, local, generated);
      } else if (e.isFile()) {
        const ext = path.extname(e.name).toLowerCase();
        if (!exts.has(ext) && !BUILD_FILES.has(e.name) && !CONFIG_FILE.test(e.name)) continue;
        if (!generated && isIgnored(local, rel, false)) continue;
        let st;
        try {
          st = await fs.stat(abs);
        } catch {
          continue;
        }
        if (st.size > MAX_FILE_BYTES) {
          skippedLarge.push(rel);
          continue;
        }
        files.push({ path: rel, absPath: abs, size: st.size, mtimeMs: Math.floor(st.mtimeMs), generated });
      }
    }
  }

  await visit(path.resolve(root), '', [], false);
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  skippedLarge.sort(byCodeUnit);
  return { files, skippedLarge };
}
