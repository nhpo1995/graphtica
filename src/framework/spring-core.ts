import path from 'node:path';
import type { FrameworkPlugin } from '../core/types.js';

/** Service = module holding a @SpringBootApplication class (spec §7.4); name/port/context-path from config. */
export const springCoreServices: FrameworkPlugin = {
  id: 'spring-core-services',
  language: 'java',
  detect: { dependency: ['spring-boot', 'spring-boot-starter'], import: ['org.springframework.boot'] },
  enrich(ctx) {
    const app = ctx.db.prepare(`SELECT 1 FROM annotations a JOIN symbols s ON s.id = a.symbol_id JOIN files f ON f.id = s.file_id
      WHERE f.module_id = ? AND ('/' || f.path) NOT LIKE '%/src/test/%' AND a.name IN ('SpringBootApplication', 'org.springframework.boot.autoconfigure.SpringBootApplication') LIMIT 1`).get(ctx.module.id);
    if (!app) return;
    const rootName = ctx.db.prepare("SELECT value FROM meta WHERE key = 'root_name'").get() as { value: string } | undefined;
    const dirName = ctx.module.path === '' ? rootName?.value ?? ctx.module.name : path.posix.basename(ctx.module.path);
    // values that still contain an unresolved placeholder (env vars, config server) are unknown, not names
    const known = (v: string | null): string | null => (v && !v.includes('{*}') ? v : null);
    const port = Number(ctx.config.get('server.port'));
    ctx.emit.service({
      moduleId: ctx.module.id,
      name: known(ctx.config.get('spring.application.name')) ?? dirName,
      port: Number.isInteger(port) && port > 0 ? port : null,
      contextPath: known(ctx.config.get('server.servlet.context-path')) ?? known(ctx.config.get('spring.webflux.base-path')),
    });
  },
};
