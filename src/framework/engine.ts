import type { DatabaseSync } from 'node:sqlite';
import { parseAllDocuments } from 'yaml';
import { z } from 'zod';
import type { ArgValue, EnrichContext, FrameworkPlugin, RemoteCallVariant } from '../core/types.js';
import { ANY_SEGMENT, joinPaths, parseUrl } from '../core/paths.js';
import { resolveArg, serviceForUrl } from './values.js';

/**
 * Declarative framework rules (spec §6.1): annotation → endpoint / tag / entity / channel / remote call.
 * The same format is used by built-in rule files and the user's `.graphtica/rules.yaml`.
 */

const list = z.union([z.string(), z.array(z.string())]).transform((v) => (Array.isArray(v) ? v : [v]));
const methodRule = z.object({
  annotation: z.string(),
  http: z.string().optional(),
  http_from_arg: z.string().optional(),
  arg: list.optional(),
}).strict();
const onKind = z.enum(['class', 'method', 'field', 'any']);
const ruleSchema = z.object({
  id: z.string(),
  language: z.string(),
  detect: z.object({ dependency: list.optional(), import: list.optional(), config: list.optional() }).strict().optional(),
  endpoints: z.object({
    require_class: list.optional(),
    class_prefix: z.object({ annotation: z.string(), arg: list.optional() }).strict().optional(),
    inherit: z.boolean().optional(),
    methods: z.array(methodRule),
  }).strict().optional(),
  tags: z.array(z.object({
    annotation: z.string().optional(),
    extends: list.optional(),
    key: z.string(),
    value: z.string(),
    on: onKind.optional(),
  }).strict().refine((t) => t.annotation !== undefined || t.extends !== undefined, 'tag rule needs annotation or extends')).optional(),
  entities: z.array(z.object({
    annotation: z.string(),
    table: z.object({ annotation: z.string(), arg: list.optional() }).strict().optional(),
    default: z.enum(['snake_case', 'class_name']).optional(),
  }).strict()).optional(),
  channels: z.array(z.object({
    annotation: z.string(),
    broker: z.string(),
    direction: z.enum(['produce', 'consume']),
    arg: list.optional(),
    on: onKind.optional(),
  }).strict()).optional(),
  remote_interfaces: z.array(z.object({
    client: z.string(),
    class: z.object({ annotation: z.string(), service_arg: list.optional(), url_arg: list.optional(), path_arg: list.optional() }).strict(),
    methods: z.array(methodRule),
  }).strict()).optional(),
}).strict();

type Rule = z.infer<typeof ruleSchema>;
type MethodRule = z.infer<typeof methodRule>;

const TYPE_KINDS = new Set(['class', 'interface', 'enum', 'record', 'annotation']);
const last = (n: string): string => n.slice(n.lastIndexOf('.') + 1);
const snake = (n: string): string => n.replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/([A-Z])([A-Z][a-z])/g, '$1_$2').toLowerCase();

interface Sym { id: number; kind: string; name: string; parent_id: number | null; line: number }
interface Ann { name: string; args: Record<string, ArgValue> }
interface Match { args: Record<string, ArgValue> }

/** Annotation lookup with meta-annotations (an annotation type in the repo annotated with X counts as X, depth ≤ 3). */
class Annotations {
  private readonly bySymbol = new Map<number, Ann[]>();
  private readonly metaByName = new Map<string, Ann[]>();
  private readonly stmt;

  constructor(private readonly db: DatabaseSync, moduleId: number, metas: { owner: string; name: string; args_json: string }[]) {
    this.stmt = db.prepare('SELECT name, args_json FROM annotations WHERE symbol_id = ?');
    // bulk-load the module's annotations once; other symbols (e.g. overridden methods elsewhere) are fetched lazily
    const all = db.prepare(`SELECT a.symbol_id, a.name, a.args_json FROM annotations a JOIN symbols s ON s.id = a.symbol_id JOIN files f ON f.id = s.file_id
      WHERE f.module_id = ?`).all(moduleId) as { symbol_id: number; name: string; args_json: string }[];
    const ids = db.prepare('SELECT s.id FROM symbols s JOIN files f ON f.id = s.file_id WHERE f.module_id = ?').all(moduleId) as { id: number }[];
    for (const { id } of ids) this.bySymbol.set(id, []);
    for (const a of all) this.bySymbol.get(a.symbol_id)?.push({ name: last(a.name), args: JSON.parse(a.args_json) });
    for (const m of metas) {
      const l = this.metaByName.get(m.owner) ?? [];
      l.push({ name: last(m.name), args: JSON.parse(m.args_json) });
      this.metaByName.set(m.owner, l);
    }
  }

  of(symbolId: number): Ann[] {
    let l = this.bySymbol.get(symbolId);
    if (!l) {
      l = (this.stmt.all(symbolId) as { name: string; args_json: string }[]).map((r) => ({ name: last(r.name), args: JSON.parse(r.args_json) }));
      this.bySymbol.set(symbolId, l);
    }
    return l;
  }

  /** args from the usage site, falling back to the meta-annotation's own args */
  private metaMatch(name: string, wanted: string, depth: number): Record<string, ArgValue> | null {
    if (depth > 3) return null;
    for (const m of this.metaByName.get(name) ?? []) {
      if (m.name === wanted) return m.args;
      const deeper = this.metaMatch(m.name, wanted, depth + 1);
      if (deeper) return { ...deeper, ...m.args };
    }
    return null;
  }

  find(symbolId: number, wanted: string): Match | null {
    for (const a of this.of(symbolId)) {
      if (a.name === wanted) return { args: a.args };
      const meta = this.metaMatch(a.name, wanted, 1);
      if (meta) return { args: { ...meta, ...a.args } };
    }
    return null;
  }
}

function argOf(args: Record<string, ArgValue>, keys: string[] | undefined): ArgValue | null {
  for (const k of keys ?? ['value']) if (args[k] !== undefined) return args[k];
  return null;
}

/** HTTP methods from a raw arg (`RequestMethod.GET`, `{GET, POST}`, `"get"`); absent → ANY. */
function httpMethods(v: ArgValue | null): string[] {
  if (v === null) return ['ANY'];
  const one = (x: ArgValue): string | null =>
    x.kind === 'name' ? last(x.name).toUpperCase() : x.kind === 'string' ? x.value.toUpperCase() : null;
  const items = v.kind === 'array' ? v.items : [v];
  const out = items.map(one).filter((x): x is string => x !== null);
  return out.length ? [...new Set(out)] : ['ANY'];
}

interface ModuleData { anns: Annotations; symbols: Sym[]; children: Map<number, Sym[]> }

/** A module's symbols and annotations, loaded once per framework run and shared by every rule (backlog: Runner hot spot). */
function moduleData(ctx: EnrichContext): ModuleData {
  const key = `engine:module:${ctx.module.id}`;
  const cached = ctx.shared?.get(key) as ModuleData | undefined;
  if (cached) return cached;
  let metas = ctx.shared?.get('engine:metas') as { owner: string; name: string; args_json: string }[] | undefined;
  if (!metas) {
    metas = ctx.db.prepare(`SELECT s.name AS owner, a.name, a.args_json FROM annotations a JOIN symbols s ON s.id = a.symbol_id WHERE s.kind = 'annotation'`)
      .all() as { owner: string; name: string; args_json: string }[];
    ctx.shared?.set('engine:metas', metas);
  }
  const symbols = ctx.db.prepare(`SELECT s.id, s.kind, s.name, s.parent_id, s.line_start AS line FROM symbols s JOIN files f ON f.id = s.file_id
    WHERE f.module_id = ? ORDER BY s.id`).all(ctx.module.id) as unknown as Sym[];
  const children = new Map<number, Sym[]>();
  for (const s of symbols) {
    if (s.parent_id === null) continue;
    const l = children.get(s.parent_id) ?? [];
    l.push(s);
    children.set(s.parent_id, l);
  }
  const data = { anns: new Annotations(ctx.db, ctx.module.id, metas), symbols, children };
  ctx.shared?.set(key, data);
  return data;
}

class Runner {
  private readonly anns: Annotations;
  private readonly db: DatabaseSync;
  private readonly symbols: Sym[];
  private readonly children: Map<number, Sym[]>;

  constructor(private readonly ctx: EnrichContext, private readonly rule: Rule) {
    this.db = ctx.db;
    const d = moduleData(ctx);
    this.anns = d.anns;
    this.symbols = d.symbols;
    this.children = d.children;
  }

  private values(srcId: number, args: Record<string, ArgValue>, keys: string[] | undefined): string[] | null {
    const v = argOf(args, keys);
    return v === null ? null : resolveArg(this.db, this.ctx.config, srcId, v);
  }

  private onMatches(s: Sym, on: string | undefined, dflt: string): boolean {
    const want = on ?? dflt;
    if (want === 'any') return true;
    if (want === 'class') return TYPE_KINDS.has(s.kind);
    return s.kind === want;
  }

  /** (http, path) pairs for a method carrying one of the rules' mapping annotations */
  private mappings(methodId: number, rules: MethodRule[]): { http: string; path: string }[] {
    const out: { http: string; path: string }[] = [];
    for (const r of rules) {
      const m = this.anns.find(methodId, r.annotation);
      if (!m) continue;
      const paths = this.values(methodId, m.args, r.arg) ?? [''];
      const https = r.http ? [r.http.toUpperCase()] : r.http_from_arg ? httpMethods(m.args[r.http_from_arg] ?? null) : ['ANY'];
      for (const h of https) for (const p of paths) out.push({ http: h, path: p });
    }
    return out;
  }

  private prefixes(typeId: number): string[] {
    const cp = this.rule.endpoints?.class_prefix;
    if (!cp) return [''];
    const m = this.anns.find(typeId, cp.annotation);
    return m ? this.values(typeId, m.args, cp.arg) ?? [''] : [''];
  }

  endpoints(): void {
    const ep = this.rule.endpoints;
    if (!ep) return;
    const ctxPath = this.ctx.module.contextPath;
    const overridden = this.db.prepare(`SELECT t.id, t.parent_id FROM refs r JOIN symbols t ON t.id = r.target_id WHERE r.kind = 'overrides' AND r.src_id = ?`);
    for (const t of this.symbols) {
      if (!TYPE_KINDS.has(t.kind)) continue;
      if (ep.require_class && !ep.require_class.some((a) => this.anns.find(t.id, a))) continue;
      const prefixes = this.prefixes(t.id);
      // Spring: a type-level mapping on the controller wins over one declared on the interface
      const ownPrefix = ep.class_prefix ? this.anns.find(t.id, ep.class_prefix.annotation) !== null : false;
      for (const m of this.children.get(t.id) ?? []) {
        if (m.kind !== 'method') continue;
        let maps = this.mappings(m.id, ep.methods).map((x) => ({ ...x, prefixes }));
        if (maps.length === 0 && ep.inherit) {
          for (const o of overridden.all(m.id) as { id: number; parent_id: number | null }[]) {
            const om = this.mappings(o.id, ep.methods);
            if (om.length) maps = [...maps, ...om.map((x) => ({ ...x, prefixes: ownPrefix || o.parent_id === null ? prefixes : this.prefixes(o.parent_id) }))];
          }
        }
        for (const x of maps) {
          for (const pre of x.prefixes) {
            this.ctx.emit.endpoint({ symbolId: m.id, moduleId: this.ctx.module.id, httpMethod: x.http, path: joinPaths(ctxPath, pre, x.path) });
          }
        }
      }
    }
  }

  tags(): void {
    const extendsOf = this.db.prepare("SELECT target_name FROM refs WHERE src_id = ? AND kind IN ('extends', 'implements')");
    for (const r of this.rule.tags ?? []) {
      for (const s of this.symbols) {
        if (!this.onMatches(s, r.on, 'class')) continue;
        if (r.annotation && !this.anns.find(s.id, r.annotation)) continue;
        if (r.extends) {
          const sup = (extendsOf.all(s.id) as { target_name: string }[]).map((x) => last(x.target_name));
          if (!r.extends.some((e) => sup.includes(e))) continue;
        }
        this.ctx.emit.tag({ symbolId: s.id, key: r.key, value: r.value });
      }
    }
  }

  entities(): void {
    for (const r of this.rule.entities ?? []) {
      for (const s of this.symbols) {
        if (!TYPE_KINDS.has(s.kind) || !this.anns.find(s.id, r.annotation)) continue;
        let table: string | null = null;
        if (r.table) {
          const m = this.anns.find(s.id, r.table.annotation);
          const v = m ? this.values(s.id, m.args, r.table.arg ?? ['name']) : null;
          if (v && v.length === 1 && !v[0].includes(ANY_SEGMENT) && v[0] !== '') table = v[0];
        }
        this.ctx.emit.entity({ symbolId: s.id, tableName: table ?? (r.default === 'class_name' ? s.name : snake(s.name)) });
      }
    }
  }

  channels(): void {
    for (const r of this.rule.channels ?? []) {
      for (const s of this.symbols) {
        if (!this.onMatches(s, r.on, 'any')) continue;
        const m = this.anns.find(s.id, r.annotation);
        if (!m) continue;
        for (const name of this.values(s.id, m.args, r.arg) ?? []) {
          this.ctx.emit.channel({ symbolId: s.id, moduleId: this.ctx.module.id, broker: r.broker, direction: r.direction, name, line: s.line });
        }
      }
    }
  }

  remoteInterfaces(): void {
    for (const r of this.rule.remote_interfaces ?? []) {
      for (const t of this.symbols) {
        if (!TYPE_KINDS.has(t.kind)) continue;
        const cm = this.anns.find(t.id, r.class.annotation);
        if (!cm) continue;
        const known = (xs: string[] | null): string[] | null => {
          const k = (xs ?? []).filter((x) => x !== '' && !x.includes(ANY_SEGMENT));
          return k.length ? k : null;
        };
        const services = r.class.service_arg ? known(this.values(t.id, cm.args, r.class.service_arg)) : null;
        const rawUrls = r.class.url_arg ? this.values(t.id, cm.args, r.class.url_arg) : null;
        const urls = known(rawUrls);
        const prefixes = r.class.path_arg ? this.values(t.id, cm.args, r.class.path_arg) ?? [''] : [''];
        // a concrete URL decides the target (Feign ignores the name for discovery when url is set) …
        const bases: { service: string | null; path: string }[] = (urls ?? []).map((u) => {
          const p = parseUrl(u);
          return { service: serviceForUrl(this.db, p) ?? (p.host === null ? services?.[0] ?? null : null), path: p.path };
        });
        // … but when some profile has no usable url (empty / unresolved), discovery by name applies there
        if (!urls || urls.length < (rawUrls?.length ?? 0)) {
          for (const s of services ?? [null]) if (!bases.some((b) => b.service === s && b.path === '')) bases.push({ service: s, path: '' });
        }
        for (const m of this.children.get(t.id) ?? []) {
          if (m.kind !== 'method') continue;
          const byHttp = new Map<string, RemoteCallVariant[]>();
          for (const x of this.mappings(m.id, r.methods)) {
            const vs = byHttp.get(x.http) ?? [];
            for (const b of bases) for (const pre of prefixes) {
              const v = { targetService: b.service, path: joinPaths(b.path, pre, x.path) };
              if (!vs.some((y) => y.targetService === v.targetService && y.path === v.path)) vs.push(v);
            }
            byHttp.set(x.http, vs);
          }
          for (const [http, variants] of byHttp) {
            this.ctx.emit.remoteCall({ symbolId: m.id, moduleId: this.ctx.module.id, client: r.client, httpMethod: http, line: m.line, variants });
          }
        }
      }
    }
  }
}

function toPlugin(rule: Rule): FrameworkPlugin {
  return {
    id: rule.id,
    language: rule.language,
    detect: { dependency: rule.detect?.dependency, import: rule.detect?.import, config: rule.detect?.config },
    enrich(ctx) {
      const r = new Runner(ctx, rule);
      r.tags();
      r.entities();
      r.endpoints();
      r.channels();
      r.remoteInterfaces();
    },
  };
}

/** Parse a rules file (one or more YAML documents). Throws with `source` in the message on any error. */
export function pluginFromYaml(text: string, source: string): FrameworkPlugin[] {
  const docs = parseAllDocuments(text);
  const out: FrameworkPlugin[] = [];
  for (const d of Array.isArray(docs) ? docs : [docs]) {
    if (d.errors?.length) throw new Error(`${source}: ${d.errors[0].message}`);
    const js = d.toJS();
    if (js === null || js === undefined) continue;
    const parsed = ruleSchema.safeParse(js);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      throw new Error(`${source}: ${issue.path.join('.') || '(root)'}: ${issue.message}`);
    }
    out.push(toPlugin(parsed.data));
  }
  return out;
}
