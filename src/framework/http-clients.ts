import type { DatabaseSync } from 'node:sqlite';
import type { ArgValue, CallSite, EnrichContext, FrameworkPlugin, RemoteCallVariant } from '../core/types.js';
import { ANY_SEGMENT, normalizePath, parseUrl } from '../core/paths.js';
import { resolveArg, serviceForUrl } from './values.js';

const REST_TEMPLATE = 'org.springframework.web.client.RestTemplate';
const FLUENT: Record<string, string> = {
  'org.springframework.web.reactive.function.client.WebClient': 'web_client',
  'org.springframework.web.client.RestClient': 'rest_client',
};
const REST_TEMPLATE_METHODS: Record<string, string> = {
  getForObject: 'GET', getForEntity: 'GET',
  postForObject: 'POST', postForEntity: 'POST', postForLocation: 'POST',
  put: 'PUT', delete: 'DELETE', patchForObject: 'PATCH', exchange: '', execute: '',
};
const FLUENT_VERBS = new Set(['get', 'post', 'put', 'delete', 'patch', 'head', 'options', 'method']);

interface CallRow { src_id: number; target_name: string; line: number; receiver_type: string | null; args_json: string | null; call_json: string | null }

const last = (n: string): string => n.slice(n.lastIndexOf('.') + 1);

function httpFromArg(v: ArgValue | undefined): string {
  if (v?.kind === 'name') return last(v.name).toUpperCase();
  if (v?.kind === 'string') return v.value.toUpperCase();
  return 'ANY';
}

/** Resolved URL strings → distinct variants. A fully unknown URL has no path (never linked). */
export function urlVariants(db: DatabaseSync, urls: string[]): RemoteCallVariant[] {
  const out: RemoteCallVariant[] = [];
  for (const u of urls) {
    let v: RemoteCallVariant;
    if (u === ANY_SEGMENT || u === '') {
      v = { targetService: null, path: null };
    } else {
      const p = parseUrl(u);
      v = { targetService: serviceForUrl(db, p), path: normalizePath(p.path) };
    }
    if (!out.some((x) => x.targetService === v.targetService && x.path === v.path)) out.push(v);
  }
  return out.length ? out : [{ targetService: null, path: null }];
}

function sitesOf(ctx: EnrichContext): CallRow[] {
  return ctx.db.prepare(`SELECT r.src_id, r.target_name, r.line, r.receiver_type, r.args_json, r.call_json FROM refs r
    JOIN symbols s ON s.id = r.src_id JOIN files f ON f.id = s.file_id
    WHERE f.module_id = ? AND r.kind = 'call' AND r.id = r.site_id AND (r.receiver_type IN (?, ?, ?) OR r.target_name = 'uri')
    ORDER BY r.src_id, r.line, r.id`).all(ctx.module.id, REST_TEMPLATE, ...Object.keys(FLUENT)) as unknown as CallRow[];
}

const args = (r: CallRow): ArgValue[] => (r.args_json ? JSON.parse(r.args_json) : []);

export const springHttpClients: FrameworkPlugin = {
  id: 'spring-http-clients',
  language: 'java',
  detect: { dependency: ['spring-web', 'spring-boot-starter-web', 'spring-boot-starter-webflux'], import: ['org.springframework.web'] },
  enrich(ctx) {
    const rows = sitesOf(ctx);
    const url = (srcId: number, v: ArgValue | undefined) => urlVariants(ctx.db, v === undefined ? [ANY_SEGMENT] : resolveArg(ctx.db, ctx.config, srcId, v));

    for (const r of rows) {
      if (r.receiver_type === REST_TEMPLATE && r.target_name in REST_TEMPLATE_METHODS) {
        const a = args(r);
        const fixed = REST_TEMPLATE_METHODS[r.target_name];
        const http = fixed || httpFromArg(a[1]);
        ctx.emit.remoteCall({ symbolId: r.src_id, moduleId: ctx.module.id, client: 'rest_template', httpMethod: http, line: r.line, variants: url(r.src_id, a[0]) });
        continue;
      }
      const client = r.receiver_type ? FLUENT[r.receiver_type] : undefined;
      if (!client || !FLUENT_VERBS.has(r.target_name) || r.call_json === null) continue;
      const http = r.target_name === 'method' ? httpFromArg(args(r)[0]) : r.target_name.toUpperCase();
      // the chain shares the start line of its outermost invocation; `.uri(...)` has this verb call as its receiver
      const uri = rows.find((u) => u.src_id === r.src_id && u.line === r.line && u.target_name === 'uri' && u.call_json !== null
        && (() => {
          const c = JSON.parse(u.call_json!) as CallSite;
          return c.receiver.kind === 'call' && JSON.stringify(c.receiver.call) === r.call_json;
        })());
      const variants = uri ? url(r.src_id, args(uri)[0]) : [{ targetService: null, path: null }];
      ctx.emit.remoteCall({ symbolId: r.src_id, moduleId: ctx.module.id, client, httpMethod: http, line: r.line, variants });
    }
  },
};
