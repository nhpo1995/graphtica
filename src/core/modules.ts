import fs from 'node:fs';
import { diskPath, toWorkspace, type Workspace } from './workspace.js';
import path from 'node:path';
import { XMLParser } from 'fast-xml-parser';
import type { WalkedFile } from './walker.js';
import { byCodeUnit } from './format.js';

export interface ModuleInfo {
  name: string;
  /** dir rel to root, '' for root */
  path: string;
  buildTool: 'maven' | 'gradle';
  parentPath: string | null;
  dependsOnPaths: string[];
  /** sorted, distinct "group:artifact" (group "" when unknown), including deps inherited from ancestor modules */
  externalDeps: string[];
  /** build file mentions an OpenAPI generator plugin */
  openApiGenerator: boolean;
}

const dirOf = (p: string): string => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');
const join = (a: string, b: string): string => (a === '' ? b : b === '' ? a : `${a}/${b}`);
const asArray = <T>(v: T | T[] | undefined): T[] => (v === undefined ? [] : Array.isArray(v) ? v : [v]);

function read(ws: Workspace, rel: string): string {
  try {
    return fs.readFileSync(diskPath(ws, rel), 'utf8');
  } catch {
    return '';
  }
}

interface Raw { path: string; buildTool: 'maven' | 'gradle'; name: string; group: string | null; artifactDeps: { group: string | null; artifact: string }[]; projectDeps: string[]; external: string[]; openApi: boolean }

const OPENAPI = /openapi-generator|org\.openapi\.generator/;

function parseMaven(ws: Workspace, rel: string, dir: string): Raw {
  const text = read(ws, rel);
  const xml = new XMLParser({ ignoreAttributes: true }).parse(text) as any;
  const project = xml?.project ?? {};
  const group = project.groupId ?? project.parent?.groupId ?? null;
  const ownGroup = group === null ? null : String(group);
  const deps = asArray(project?.dependencies?.dependency)
    .map((d: any) => {
      const g = d?.groupId === undefined ? null : String(d.groupId);
      return { group: g === '${project.groupId}' || g === '${groupId}' ? ownGroup : g, artifact: String(d?.artifactId ?? '') };
    })
    .filter((d) => d.artifact !== '');
  return {
    path: dir, buildTool: 'maven', name: String(project.artifactId ?? (path.basename(dir) || path.basename(ws.root))), group: ownGroup, artifactDeps: deps, projectDeps: [],
    external: deps.map((d) => `${d.group ?? ''}:${d.artifact}`), openApi: OPENAPI.test(text),
  };
}

function settingsOf(dir: string, settingsDirs: Set<string>): string | null {
  let d: string | null = dir;
  while (d !== null) {
    if (settingsDirs.has(d)) return d;
    d = d === '' ? null : dirOf(d);
  }
  return null;
}

function rootProjectName(ws: Workspace, settingsDir: string, files: Set<string>): string | null {
  for (const f of ['settings.gradle', 'settings.gradle.kts']) {
    const rel = join(settingsDir, f);
    if (!files.has(rel)) continue;
    const m = read(ws, rel).match(/rootProject\.name\s*=\s*['"]([^'"]+)['"]/);
    if (m) return m[1];
  }
  return null;
}

function gradlePath(settingsDir: string, projectPath: string): string {
  return join(settingsDir, projectPath.replace(/^:/, '').split(':').filter(Boolean).join('/'));
}

export function discoverModules(target: string | Workspace, files: WalkedFile[]): ModuleInfo[] {
  const ws = toWorkspace(target);
  const paths = new Set(files.map((f) => f.path));
  const settingsDirs = new Set(files.filter((f) => /(^|\/)settings\.gradle(\.kts)?$/.test(f.path)).map((f) => dirOf(f.path)));
  const raws = new Map<string, Raw>();

  for (const f of files) {
    const base = f.path.slice(f.path.lastIndexOf('/') + 1);
    const dir = dirOf(f.path);
    if (base === 'pom.xml') {
      raws.set(dir, parseMaven(ws, f.path, dir));
    } else if ((base === 'build.gradle' || base === 'build.gradle.kts' || base.startsWith('settings.gradle')) && !raws.has(dir)) {
      const sd = settingsOf(dir, settingsDirs);
      const name = (sd === dir ? rootProjectName(ws, dir, paths) : null) ?? (path.basename(dir) || path.basename(ws.root));
      const projectDeps: string[] = [];
      const external: string[] = [];
      let openApi = false;
      for (const bf of ['build.gradle', 'build.gradle.kts']) {
        const rel = join(dir, bf);
        if (!paths.has(rel)) continue;
        const text = read(ws, rel);
        if (OPENAPI.test(text)) openApi = true;
        for (const m of text.matchAll(/['"]([\w.-]+):([\w.-]+)(:[^'"]*)?['"]/g)) external.push(`${m[1]}:${m[2]}`);
        for (const m of text.matchAll(/project\s*\(\s*(?:path\s*[:=]\s*)?['"](:[^'"]*)['"]/g)) {
          projectDeps.push(gradlePath(sd ?? dir, m[1]));
        }
      }
      raws.set(dir, { path: dir, buildTool: 'gradle', name, group: null, artifactDeps: [], projectDeps, external, openApi });
    }
  }

  const byArtifact = new Map<string, Raw[]>();
  for (const r of raws.values()) {
    if (r.buildTool !== 'maven') continue;
    const list = byArtifact.get(r.name) ?? [];
    list.push(r);
    byArtifact.set(r.name, list);
  }
  /** groupId:artifactId match; if still ambiguous, the module sharing the longest directory prefix; else none. */
  const pick = (from: Raw, dep: { group: string | null; artifact: string }): string | null => {
    let cands = byArtifact.get(dep.artifact) ?? [];
    if (dep.group !== null) cands = cands.filter((c) => c.group === null || c.group === dep.group);
    if (cands.length <= 1) return cands[0]?.path ?? null;
    const common = (a: string, b: string) => {
      const x = a.split('/'); const y = b.split('/'); let i = 0;
      while (i < x.length && i < y.length && x[i] === y[i]) i++;
      return i;
    };
    const scored = cands.map((c) => ({ c, n: common(from.path, c.path) })).sort((a, b) => b.n - a.n);
    return scored[0].n > scored[1].n ? scored[0].c.path : null;
  };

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
      const p = pick(r, a);
      if (p !== null && p !== r.path) deps.add(p);
    }
    for (const p of r.projectDeps) if (raws.has(p) && p !== r.path) deps.add(p);
    const external = new Set<string>(r.external);
    for (let a = parent; a !== null;) {
      const ar = raws.get(a)!;
      for (const e of ar.external) external.add(e);
      let up: string | null = ar.path === '' ? null : dirOf(ar.path);
      a = null;
      while (up !== null) {
        if (raws.has(up)) { a = up; break; }
        up = up === '' ? null : dirOf(up);
      }
    }
    result.push({ name: r.name, path: r.path, buildTool: r.buildTool, parentPath: parent, dependsOnPaths: [...deps].sort(byCodeUnit), externalDeps: [...external].sort(byCodeUnit), openApiGenerator: r.openApi });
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
