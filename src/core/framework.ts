import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Store } from './store/store.js';
import type { WalkedFile } from './walker.js';
import type { ModuleInfo } from './modules.js';
import type { Emit, FrameworkModule, FrameworkPlugin, ModuleConfig } from './types.js';
import { normalizePath } from './paths.js';
import { linkRemoteCalls } from './linker.js';
import { GRAPHTICA_VERSION } from './version.js';
import { GRAPHTICA_DIR } from './root.js';
import { loadModuleConfig } from '../framework/config.js';
import { frameworkPlugins } from '../framework/registry.js';

export interface FrameworkRunOptions {
  profile?: string;
  /** defaults to the registry */
  plugins?: FrameworkPlugin[];
  /** module infos from discovery (for externalDeps); absent → no dependency info */
  modules?: ModuleInfo[];
}

export const RULES_FILE = 'rules.yaml';

export function frameworkFingerprint(root: string, configFiles: WalkedFile[], profile: string | undefined): string {
  const h = crypto.createHash('sha1');
  for (const f of [...configFiles].sort((a, b) => (a.path < b.path ? -1 : 1))) h.update(`${f.path}|${f.size}|${f.mtimeMs}\n`);
  try {
    h.update(fs.readFileSync(path.join(root, GRAPHTICA_DIR, RULES_FILE)));
  } catch { /* no user rules */ }
  h.update(`\nprofile=${profile ?? ''}\nversion=${GRAPHTICA_VERSION}`);
  return h.digest('hex');
}

function deepestModule(modulePaths: { id: number; path: string }[], filePath: string): number | null {
  let best: { id: number; path: string } | null = null;
  for (const m of modulePaths) {
    if (m.path === '' || filePath.startsWith(m.path + '/')) {
      if (best === null || m.path.length > best.path.length) best = m;
    }
  }
  return best?.id ?? null;
}

function makeEmit(store: Store): Emit {
  const db = store.db;
  const insTag = db.prepare('INSERT INTO tags(symbol_id, key, value) SELECT ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM tags WHERE symbol_id = ? AND key = ? AND value = ?)');
  const insEp = db.prepare(`INSERT INTO endpoints(symbol_id, http_method, path, path_norm, module_id) SELECT ?, ?, ?, ?, ?
    WHERE NOT EXISTS (SELECT 1 FROM endpoints WHERE symbol_id = ? AND http_method = ? AND path_norm = ?)`);
  const insRc = db.prepare(`INSERT INTO remote_calls(symbol_id, client, target_service, http_method, path, path_norm, line, confidence, module_id, variants_json)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const insCh = db.prepare(`INSERT INTO channels(symbol_id, broker, direction, name, line, module_id) SELECT ?, ?, ?, ?, ?, ?
    WHERE NOT EXISTS (SELECT 1 FROM channels WHERE symbol_id = ? AND broker = ? AND direction = ? AND name = ? AND line = ?)`);
  const insEn = db.prepare('INSERT INTO entities(symbol_id, table_name) SELECT ?, ? WHERE NOT EXISTS (SELECT 1 FROM entities WHERE symbol_id = ?)');
  const setSvc = db.prepare('UPDATE modules SET service_name = ?, port = ?, context_path = ? WHERE id = ?');
  return {
    service: (e) => { setSvc.run(e.name, e.port, e.contextPath, e.moduleId); },
    endpoint: (e) => {
      const norm = normalizePath(e.path);
      const m = e.httpMethod.toUpperCase();
      insEp.run(e.symbolId, m, e.path, norm, e.moduleId, e.symbolId, m, norm);
    },
    remoteCall: (e) => {
      const variants = e.variants.length ? e.variants : [{ targetService: null, path: null }];
      const p = variants[0];
      insRc.run(e.symbolId, e.client, p.targetService, e.httpMethod.toUpperCase(), p.path, p.path === null ? null : normalizePath(p.path),
        e.line, e.confidence ?? 1, e.moduleId, JSON.stringify(variants));
    },
    channel: (e) => { insCh.run(e.symbolId, e.broker, e.direction, e.name, e.line, e.moduleId, e.symbolId, e.broker, e.direction, e.name, e.line); },
    entity: (e) => { insEn.run(e.symbolId, e.tableName, e.symbolId); },
    tag: (e) => { insTag.run(e.symbolId, e.key, e.value, e.symbolId, e.key, e.value); },
  };
}

/**
 * Recompute every concept table from the graph + config (spec §13 allows a full rerun).
 * Joins the caller's transaction when there is one.
 */
export function runFrameworks(store: Store, root: string, configFiles: string[], opts: FrameworkRunOptions = {}): void {
  const db = store.db;
  store.tx(() => {
    db.exec(`DELETE FROM tags; DELETE FROM remote_calls; DELETE FROM endpoints; DELETE FROM channels; DELETE FROM entities;
      UPDATE modules SET service_name = NULL, port = NULL, context_path = NULL;`);
    const plugins = opts.plugins ?? frameworkPlugins(root);
    const modRows = db.prepare('SELECT id, name, path FROM modules ORDER BY path').all() as { id: number; name: string; path: string }[];
    const infoByPath = new Map((opts.modules ?? []).map((m) => [m.path, m]));

    const filesByModule = new Map<number, string[]>();
    for (const f of configFiles) {
      const id = deepestModule(modRows, f);
      if (id === null) continue;
      const list = filesByModule.get(id) ?? [];
      list.push(f);
      filesByModule.set(id, list);
    }
    const configs = new Map<number, ModuleConfig>();
    const configOf = (id: number): ModuleConfig => {
      let c = configs.get(id);
      if (!c) configs.set(id, (c = loadModuleConfig(root, filesByModule.get(id) ?? [], { profile: opts.profile })));
      return c;
    };
    const importsOf = new Map<number, string[]>();
    const importStmt = db.prepare('SELECT fc.imports_json FROM file_context fc JOIN files f ON f.id = fc.file_id WHERE f.module_id = ?');
    const imports = (id: number): string[] => {
      let list = importsOf.get(id);
      if (!list) {
        list = [];
        for (const r of importStmt.all(id) as { imports_json: string }[]) {
          const c = JSON.parse(r.imports_json) as { singleImports: Record<string, string>; wildcardImports: string[] };
          list.push(...Object.values(c.singleImports), ...c.wildcardImports.map((w) => `${w}.*`));
        }
        importsOf.set(id, list);
      }
      return list;
    };
    const moduleRow = db.prepare('SELECT service_name, port, context_path FROM modules WHERE id = ?');
    const frameworkModule = (m: { id: number; name: string; path: string }): FrameworkModule => {
      const r = moduleRow.get(m.id) as { service_name: string | null; port: number | null; context_path: string | null };
      return {
        id: m.id, name: m.name, path: m.path, externalDeps: infoByPath.get(m.path)?.externalDeps ?? [],
        serviceName: r.service_name, port: r.port, contextPath: r.context_path,
      };
    };

    const emit = makeEmit(store);
    const enabled: string[] = [];
    for (const p of plugins) {
      let n = 0;
      for (const m of modRows) {
        const fm = frameworkModule(m);
        const d = p.detect;
        const always = !d.dependency?.length && !d.import?.length && !d.config?.length;
        const on = always
          || (d.dependency?.some((x) => fm.externalDeps.some((e) => e === x || e.endsWith(`:${x}`))) ?? false)
          || (d.import?.some((x) => imports(m.id).some((i) => i.startsWith(x))) ?? false)
          || (d.config?.some((x) => configOf(m.id).keys(x).length > 0) ?? false);
        if (!on) continue;
        n++;
        p.enrich({ db, module: fm, config: configOf(m.id), emit });
      }
      if (n > 0) enabled.push(`${p.id}:${n}`);
    }
    store.setMeta('plugins_enabled', enabled.join(','));
    linkRemoteCalls(store);
  });
}
