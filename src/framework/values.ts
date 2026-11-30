import type { DatabaseSync, StatementSync } from 'node:sqlite';

const stmtCache = new WeakMap<DatabaseSync, Map<string, StatementSync>>();
/** prepared-statement cache per connection (resolveArg runs once per call site / annotation) */
function prep(db: DatabaseSync, sql: string): StatementSync {
  let m = stmtCache.get(db);
  if (!m) stmtCache.set(db, (m = new Map()));
  let st = m.get(sql);
  if (!st) m.set(sql, (st = db.prepare(sql)));
  return st;
}
import type { ArgValue, FileContext, ModuleConfig } from '../core/types.js';
import { ANY_SEGMENT } from '../core/paths.js';

const MAX_RESULTS = 8;
const UNKNOWN = [ANY_SEGMENT];

interface SrcInfo { moduleId: number | null; context: FileContext; enclosing: number[] }

function srcInfo(db: DatabaseSync, srcSymbolId: number): SrcInfo | null {
  const row = prep(db, `SELECT s.file_id, f.module_id, fc.imports_json FROM symbols s JOIN files f ON f.id = s.file_id
    LEFT JOIN file_context fc ON fc.file_id = f.id WHERE s.id = ?`).get(srcSymbolId) as { file_id: number; module_id: number | null; imports_json: string | null } | undefined;
  if (!row) return null;
  const context: FileContext = row.imports_json ? JSON.parse(row.imports_json) : { packageName: '', singleImports: {}, wildcardImports: [], staticImports: [] };
  // enclosing types, nearest first (the symbol itself if it is a type)
  const enclosing: number[] = [];
  const parentOf = prep(db, 'SELECT parent_id, kind FROM symbols WHERE id = ?');
  let cur: number | null = srcSymbolId;
  while (cur !== null) {
    const r = parentOf.get(cur) as { parent_id: number | null; kind: string } | undefined;
    if (!r) break;
    if (!['method', 'constructor', 'field'].includes(r.kind)) enclosing.push(cur);
    cur = r.parent_id;
  }
  return { moduleId: row.module_id, context, enclosing };
}

/** Values of one field symbol: literal constant, or @Value placeholder resolved via config. null = unknown. */
function fieldValues(db: DatabaseSync, config: ModuleConfig, fieldId: number): string[] | null {
  const c = prep(db, 'SELECT value, value_expr FROM constants WHERE symbol_id = ?').get(fieldId) as { value: string | null; value_expr: string | null } | undefined;
  if (!c) return null;
  if (c.value !== null) return [c.value];
  const hasValueAnn = prep(db, "SELECT 1 FROM annotations WHERE symbol_id = ? AND name IN ('Value', 'org.springframework.beans.factory.annotation.Value')").get(fieldId);
  if (hasValueAnn && c.value_expr !== null) return config.resolve(c.value_expr);
  return null;
}

/** Collapse candidate fields to values; several distinct values → unknown (A1). */
function valuesOf(db: DatabaseSync, config: ModuleConfig, fieldIds: number[]): string[] | null {
  if (fieldIds.length === 0) return null;
  const all = new Set<string>();
  for (const id of fieldIds) {
    const v = fieldValues(db, config, id);
    if (v === null) return null;
    for (const x of v) all.add(x);
  }
  if (fieldIds.length > 1 && all.size > 1) return null;
  return [...all];
}

function lookupConstant(db: DatabaseSync, config: ModuleConfig, srcSymbolId: number, name: string): string[] | null {
  const info = srcInfo(db, srcSymbolId);
  if (!info) return null;
  const byFqn = prep(db, "SELECT s.id, f.module_id FROM symbols s JOIN files f ON f.id = s.file_id WHERE s.fqn = ? AND s.kind = 'field'");
  const exact = (fqn: string): number[] => {
    const rows = byFqn.all(fqn) as { id: number; module_id: number | null }[];
    const same = rows.filter((r) => r.module_id === info.moduleId);
    return (same.length ? same : rows).map((r) => r.id);
  };
  const dot = name.lastIndexOf('.');
  if (dot < 0) {
    const field = prep(db, "SELECT id FROM symbols WHERE parent_id = ? AND name = ? AND kind = 'field'");
    for (const t of info.enclosing) {
      const f = field.get(t, name) as { id: number } | undefined;
      if (f) return valuesOf(db, config, [f.id]);
    }
    for (const si of info.context.staticImports) {
      if (si.endsWith(`.${name}`)) {
        const owner = si.slice(0, si.length - name.length - 1);
        return valuesOf(db, config, exact(`${owner}#${name}`));
      }
    }
    for (const si of info.context.staticImports) {
      if (si.endsWith('.*')) {
        const ids = exact(`${si.slice(0, -2)}#${name}`);
        if (ids.length) return valuesOf(db, config, ids);
      }
    }
    return null;
  }
  const qual = name.slice(0, dot);
  const member = name.slice(dot + 1);
  const first = qual.split('.')[0];
  // qualifier through a single import, the same package, or fully qualified
  const imported = info.context.singleImports[first];
  if (imported) {
    const ids = exact(`${imported}${qual.slice(first.length)}#${member}`);
    if (ids.length) return valuesOf(db, config, ids);
  }
  if (info.context.packageName) {
    const ids = exact(`${info.context.packageName}.${qual}#${member}`);
    if (ids.length) return valuesOf(db, config, ids);
  }
  {
    const ids = exact(`${qual}#${member}`);
    if (ids.length) return valuesOf(db, config, ids);
  }
  // nested type of an enclosing type, e.g. Outer.Topics.X used inside Outer
  const rows = prep(db, "SELECT s.id, f.module_id FROM symbols s JOIN files f ON f.id = s.file_id WHERE s.kind = 'field' AND s.fqn LIKE ? ESCAPE '\\'")
    .all(`%.${qual.replace(/[\\%_]/g, (c) => `\\${c}`)}#${member.replace(/[\\%_]/g, (c) => `\\${c}`)}`) as { id: number; module_id: number | null }[];
  const same = rows.filter((r) => r.module_id === info.moduleId);
  return valuesOf(db, config, (same.length ? same : rows).map((r) => r.id));
}

function raw(db: DatabaseSync, config: ModuleConfig, srcSymbolId: number, v: ArgValue): string[] {
  switch (v.kind) {
    case 'string': return [v.value];
    case 'number': return [String(v.value)];
    case 'bool': return [String(v.value)];
    case 'name': return lookupConstant(db, config, srcSymbolId, v.name) ?? UNKNOWN;
    case 'array': {
      const out: string[] = [];
      for (const item of v.items) out.push(...raw(db, config, srcSymbolId, item));
      return [...new Set(out)].slice(0, MAX_RESULTS);
    }
    case 'concat': {
      let acc = [''];
      for (const p of v.parts) {
        const vals = raw(db, config, srcSymbolId, p);
        const next: string[] = [];
        for (const a of acc) for (const b of vals) next.push(a + b);
        acc = [...new Set(next)].slice(0, MAX_RESULTS);
      }
      return acc;
    }
    default: return UNKNOWN;
  }
}

/**
 * ArgValue → candidate strings (spec §8 "Dữ liệu tại điểm gọi").
 * Unknown parts become '{*}'; a constant with several distinct candidate values is unknown (A1).
 * Placeholders in the results are resolved through the module config.
 */
export function resolveArg(db: DatabaseSync, config: ModuleConfig, srcSymbolId: number, v: ArgValue): string[] {
  const out: string[] = [];
  for (const r of raw(db, config, srcSymbolId, v)) out.push(...(r.includes('${') ? config.resolve(r) : [r]));
  return [...new Set(out)].slice(0, MAX_RESULTS);
}

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '0.0.0.0', '::1']);

/**
 * Host of a parsed URL → service name. A plain host name is taken as the service id (Eureka / k8s style);
 * localhost or an IP with a port maps to the one service listening on that port; otherwise null.
 */
export function serviceForUrl(db: DatabaseSync, u: { host: string | null; port: number | null }): string | null {
  if (u.host === null) return null;
  const isIp = /^\d{1,3}(\.\d{1,3}){3}$/.test(u.host);
  if (!LOCAL_HOSTS.has(u.host) && !isIp) return u.host;
  if (u.port === null) return null;
  const rows = prep(db, 'SELECT service_name FROM modules WHERE port = ? AND service_name IS NOT NULL').all(u.port) as { service_name: string }[];
  return rows.length === 1 ? rows[0].service_name : null;
}
