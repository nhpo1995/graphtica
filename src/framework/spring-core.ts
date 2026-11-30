import path from 'node:path';
import type { FrameworkPlugin } from '../core/types.js';

/** Service = module holding a @SpringBootApplication class (spec §7.4); name/port/context-path from config. */
export const springCoreServices: FrameworkPlugin = {
  id: 'spring-core-services',
  language: 'java',
  detect: { dependency: ['spring-boot', 'spring-boot-starter'], import: ['org.springframework.boot'] },
  enrich(ctx) {
    const app = ctx.db.prepare(`SELECT 1 FROM annotations a JOIN symbols s ON s.id = a.symbol_id JOIN files f ON f.id = s.file_id
      WHERE f.module_id = ? AND a.name IN ('SpringBootApplication', 'org.springframework.boot.autoconfigure.SpringBootApplication') LIMIT 1`).get(ctx.module.id);
    if (!app) return;
    const rootName = ctx.db.prepare("SELECT value FROM meta WHERE key = 'root_name'").get() as { value: string } | undefined;
    const dirName = ctx.module.path === '' ? rootName?.value ?? ctx.module.name : path.posix.basename(ctx.module.path);
    const port = Number(ctx.config.get('server.port'));
    ctx.emit.service({
      moduleId: ctx.module.id,
      name: ctx.config.get('spring.application.name') || dirName,
      port: Number.isInteger(port) && port > 0 ? port : null,
      contextPath: ctx.config.get('server.servlet.context-path') ?? ctx.config.get('spring.webflux.base-path'),
    });
  },
};
