import type { FrameworkPlugin } from '../core/types.js';

let override: FrameworkPlugin[] | null = null;

/** Test hook: replace the plugin list (null restores the built-ins). */
export function setFrameworkPluginsForTest(plugins: FrameworkPlugin[] | null): void {
  override = plugins;
}

/** Ordered: earlier plugins' emits (e.g. services) are visible to later ones. */
export function frameworkPlugins(_root?: string): FrameworkPlugin[] {
  if (override) return override;
  return [];
}
