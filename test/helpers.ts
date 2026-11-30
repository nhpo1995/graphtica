import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

export function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'graphtica-test-'));
}

export function copyFixture(name: string): string {
  const src = path.join(here, 'fixtures', name);
  if (!fs.existsSync(src)) throw new Error(`fixture not found: ${name}`);
  const dest = path.join(tmpDir(), name);
  fs.cpSync(src, dest, { recursive: true });
  return dest;
}

export function writeTree(root: string, files: Record<string, string | Buffer>): void {
  for (const [rel, content] of Object.entries(files)) {
    const p = path.join(root, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content);
  }
}
