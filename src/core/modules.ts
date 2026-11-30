import fs from 'node:fs';
import path from 'node:path';
import { XMLParser } from 'fast-xml-parser';
import type { WalkedFile } from './walker.js';

export interface ModuleInfo {
  name: string;
  /** dir rel to root, '' for root */
  path: string;
  buildTool: 'maven' | 'gradle';
  parentPath: string | null;
  dependsOnPaths: string[];
}

const dirOf = (p: string): string => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');
const join = (a: string, b: string): string => (a === '' ? b : b === '' ? a : `${a}/${b}`);
const asArray = <T>(v: T | T[] | undefined): T[] => (v === undefined ? [] : Array.isArray(v) ? v : [v]);

function read(root: string, rel: string): string {
  try {
    return fs.readFileSync(path.join(root, rel), 'utf8');
  } catch {
    return '';
  }
}

interface Raw { path: string; buildTool: 'maven' | 'gradle'; name: string; artifactDeps: string[]; projectDeps: string[] }

function parseMaven(root: string, rel: string, dir: string): Raw {
  const xml = new XMLParser({ ignoreAttributes: true }).parse(read(root, rel)) as any;
  const project = xml?.project ?? {};
  const deps = asArray(project?.dependencies?.dependency).map((d: any) => String(d?.artifactId ?? '')).filter(Boolean);
  return { path: dir, buildTool: 'maven', name: String(project.artifactId ?? (path.basename(dir) || path.basename(root))), artifactDeps: deps, projectDeps: [] };
}

function settingsOf(root: string, dir: string, settingsDirs: Set<string>): string | null {
  let d: string | null = dir;
  while (d !== null) {
    if (settingsDirs.has(d)) return d;
    d = d === '' ? null : dirOf(d);
  }
  return null;
}

function rootProjectName(root: string, settingsDir: string, files: Set<string>): string | null {
  for (const f of ['settings.gradle', 'settings.gradle.kts']) {
    const rel = join(settingsDir, f);
    if (!files.has(rel)) continue;
    const m = read(root, rel).match(/rootProject\.name\s*=\s*['"]([^'"]+)['"]/);
    if (m) return m[1];
  }
  return null;
}

function gradlePath(settingsDir: string, projectPath: string): string {
  return join(settingsDir, projectPath.replace(/^:/, '').split(':').filter(Boolean).join('/'));
}

export function discoverModules(root: string, files: WalkedFile[]): ModuleInfo[] {
  const paths = new Set(files.map((f) => f.path));
  const settingsDirs = new Set(files.filter((f) => /(^|\/)settings\.gradle(\.kts)?$/.test(f.path)).map((f) => dirOf(f.path)));
  const raws = new Map<string, Raw>();

  for (const f of files) {
    const base = f.path.slice(f.path.lastIndexOf('/') + 1);
    const dir = dirOf(f.path);
    if (base === 'pom.xml') {
      raws.set(dir, parseMaven(root, f.path, dir));
    } else if ((base === 'build.gradle' || base === 'build.gradle.kts' || base.startsWith('settings.gradle')) && !raws.has(dir)) {
      const sd = settingsOf(root, dir, settingsDirs);
      const name = (sd === dir ? rootProjectName(root, dir, paths) : null) ?? (path.basename(dir) || path.basename(root));
      const projectDeps: string[] = [];
      for (const bf of ['build.gradle', 'build.gradle.kts']) {
        const rel = join(dir, bf);
        if (!paths.has(rel)) continue;
        for (const m of read(root, rel).matchAll(/project\s*\(\s*(?:path\s*[:=]\s*)?['"](:[^'"]*)['"]/g)) {
          projectDeps.push(gradlePath(sd ?? dir, m[1]));
        }
      }
      raws.set(dir, { path: dir, buildTool: 'gradle', name, artifactDeps: [], projectDeps });
    }
  }

  const byArtifact = new Map<string, string>();
  for (const r of raws.values()) if (r.buildTool === 'maven') byArtifact.set(r.name, r.path);

  const result: ModuleInfo[] = [];
  for (const r of raws.values()) {
    let parent: string | null = null;
    let d: string | null = r.path === '' ? null : dirOf(r.path);
    while (d !== null) {
      if (raws.has(d)) { parent = d; break; }
      d = d === '' ? null : dirOf(d);
    }
    const deps = new Set<string>();
    for (const a of r.artifactDeps) {
      const p = byArtifact.get(a);
      if (p !== undefined && p !== r.path) deps.add(p);
    }
    for (const p of r.projectDeps) if (raws.has(p) && p !== r.path) deps.add(p);
    result.push({ name: r.name, path: r.path, buildTool: r.buildTool, parentPath: parent, dependsOnPaths: [...deps].sort() });
  }
  return result.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

export function moduleForFile(modules: ModuleInfo[], filePath: string): ModuleInfo | null {
  let best: ModuleInfo | null = null;
  for (const m of modules) {
    if (m.path === '' || filePath.startsWith(m.path + '/')) {
      if (best === null || m.path.length > best.path.length) best = m;
    }
  }
  return best;
}
