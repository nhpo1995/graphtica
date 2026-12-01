import fs from 'node:fs';
import path from 'node:path';
import { GRAPHTICA_DIR } from '../root.js';

export type Freshness = 'auto' | 'manual';

/** `<root>/.graphtica/config.json` → `{"freshness": "auto" | "manual"}`; anything else → null. */
export function readFreshnessConfig(root: string): Freshness | null {
  try {
    const v = JSON.parse(fs.readFileSync(path.join(root, GRAPHTICA_DIR, 'config.json'), 'utf8'))?.freshness;
    return v === 'auto' || v === 'manual' ? v : null;
  } catch {
    return null;
  }
}
