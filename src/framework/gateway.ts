import type { FrameworkPlugin } from '../core/types.js';
import { parseUrl } from '../core/paths.js';
import { serviceForUrl } from './values.js';

const ROUTE_PREFIXES = ['spring.cloud.gateway.routes', 'spring.cloud.gateway.server.webflux.routes'];

/** Spring Cloud Gateway routes from config → `gateway_route` tags on the gateway's application class (spec §7.3). */
export const springCloudGateway: FrameworkPlugin = {
  id: 'spring-cloud-gateway',
  language: 'java',
  detect: { dependency: ['spring-cloud-starter-gateway', 'spring-cloud-starter-gateway-server-webflux'], config: ['spring.cloud.gateway'] },
  enrich(ctx) {
    const app = ctx.db.prepare(`SELECT s.id FROM annotations a JOIN symbols s ON s.id = a.symbol_id JOIN files f ON f.id = s.file_id
      WHERE f.module_id = ? AND a.name IN ('SpringBootApplication', 'org.springframework.boot.autoconfigure.SpringBootApplication') ORDER BY s.id LIMIT 1`)
      .get(ctx.module.id) as { id: number } | undefined;
    if (!app) return;
    for (const prefix of ROUTE_PREFIXES) {
      const indices = new Set<number>();
      for (const k of ctx.config.keys(prefix)) {
        const m = k.slice(prefix.length).match(/^\[(\d+)\]/);
        if (m) indices.add(Number(m[1]));
      }
      for (const i of [...indices].sort((a, b) => a - b)) {
        const uri = ctx.config.get(`${prefix}[${i}].uri`);
        if (!uri) continue;
        const target = serviceForUrl(ctx.db, parseUrl(uri)) ?? uri;
        for (let j = 0; ; j++) {
          const p = ctx.config.get(`${prefix}[${i}].predicates[${j}]`);
          if (p === null) break;
          const eq = p.indexOf('=');
          if (eq < 0 || p.slice(0, eq).trim() !== 'Path') continue;
          for (const pattern of p.slice(eq + 1).split(',').map((x) => x.trim()).filter(Boolean)) {
            ctx.emit.tag({ symbolId: app.id, key: 'gateway_route', value: `${pattern} -> ${target}` });
          }
        }
      }
    }
  },
};
