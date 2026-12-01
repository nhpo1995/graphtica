import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FrameworkPlugin } from '../core/types.js';
import { pluginFromYaml } from './engine.js';
import { springCoreServices } from './spring-core.js';
import { springHttpClients } from './http-clients.js';
import { springKafkaProducer } from './kafka-producer.js';
import { springCloudGateway } from './gateway.js';
import { SPRING_CONFIG_FILE } from './config.js';

/** Ordered built-ins: a string is a rule file in ./rules/, otherwise a TS plugin. Earlier emits are visible to later plugins. */
const BUILTINS: (string | FrameworkPlugin)[] = [
  springCoreServices,
  'spring-core.yaml',
  'spring-web.yaml',
  'spring-data.yaml',
  'openfeign.yaml',
  'spring-http-interface.yaml',
  'spring-kafka.yaml',
  springHttpClients,
  springKafkaProducer,
  springCloudGateway,
];

let override: FrameworkPlugin[] | null = null;
let builtinCache: FrameworkPlugin[] | null = null;

/** Test hook: replace the plugin list (null restores the built-ins). */
export function setFrameworkPluginsForTest(plugins: FrameworkPlugin[] | null): void {
  override = plugins;
}

const RULES_DIR = fileURLToPath(new URL('./rules/', import.meta.url));

function builtins(): FrameworkPlugin[] {
  if (builtinCache) return builtinCache;
  const out: FrameworkPlugin[] = [];
  for (const b of BUILTINS) {
    if (typeof b !== 'string') {
      out.push(b);
      continue;
    }
    out.push(...pluginFromYaml(fs.readFileSync(path.join(RULES_DIR, b), 'utf8'), b));
  }
  return (builtinCache = out);
}

/** User rules from `<root>/.graphtica/rules.yaml`; a broken file is reported and skipped, never fatal. */
function userRules(root: string): FrameworkPlugin[] {
  const p = path.join(root, '.graphtica', 'rules.yaml');
  let text: string;
  try {
    text = fs.readFileSync(p, 'utf8');
  } catch {
    return [];
  }
  try {
    return pluginFromYaml(text, 'rules.yaml');
  } catch (e) {
    process.stderr.write(`graphtica: skipping ${p}: ${(e as Error).message}\n`);
    return [];
  }
}

export function frameworkPlugins(root?: string): FrameworkPlugin[] {
  if (override) return override;
  return [...builtins(), ...(root ? userRules(root) : [])];
}

/** Config file basenames the framework layer reads; the walker and watcher collect them (P3 spec §5.10). */
export function frameworkConfigFiles(): RegExp[] {
  return [SPRING_CONFIG_FILE];
}
