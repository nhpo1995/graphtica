import type { FileRules } from './types.js';
import { allLanguages } from '../lang/registry.js';
import { frameworkConfigFiles } from '../framework/registry.js';

/** Union of what every language and framework plugin declares (P3 spec §5.10). Core never names files itself. */
export function fileRules(): FileRules {
  const extensions = new Set<string>();
  const buildFiles = new Set<string>();
  const buildDirs: Record<string, string> = {};
  for (const l of allLanguages) {
    for (const e of l.extensions) extensions.add(e.toLowerCase());
    for (const b of l.buildFiles ?? []) buildFiles.add(b);
    Object.assign(buildDirs, l.buildDirs ?? {});
  }
  return { extensions: [...extensions], buildFiles: [...buildFiles], buildDirs, configFiles: frameworkConfigFiles() };
}

export function isConfigFile(rules: FileRules, basename: string): boolean {
  return rules.configFiles.some((re) => re.test(basename));
}
