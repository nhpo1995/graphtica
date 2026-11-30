import { describe, it, expect, beforeAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { indexWorkspace } from '../src/core/indexer.js';
import { initRoot, dbPath } from '../src/core/root.js';
import { openStore } from '../src/core/store/store.js';
import { renderCodemap, fingerprint } from '../src/core/codemap.js';
import { estimateTokens, truncate, loc, compactSignature } from '../src/core/format.js';
import { javaPlugin } from '../src/lang/java/index.js';
import { copyFixture } from './helpers.js';

const APP = 'app/src/main/java/com/acme/app';

async function indexed(): Promise<string> {
  const root = copyFixture('java-basic');
  initRoot(root);
  await indexWorkspace(root);
  return root;
}

beforeAll(async () => {
  await javaPlugin.init();
});

describe('format helpers', () => {
  it('loc and truncate', () => {
    expect(loc('a/B.java', 3)).toBe('a/B.java:3');
    expect(truncate(['a', 'b', 'c'], 2)).toEqual(['a', 'b', '… 1 more (use limit/offset)']);
    expect(truncate(['a', 'b', 'c'], 2, 2)).toEqual(['c']);
    expect(estimateTokens('abcdefgh')).toBe(2);
    expect(compactSignature('public String get(@PathVariable("id") Long id)')).toBe('String get(Long id)');
  });
});

describe('codemap', () => {
  it('ranks heavily referenced types above leaf types and lists modules', async () => {
    const root = await indexed();
    const s = openStore(dbPath(root));
    const md = renderCodemap(s);
    s.close();
    expect(md.startsWith('<!-- graphtica v')).toBe(true);
    expect(md).toContain('fingerprint:');
    expect(md).toContain('## Modules');
    expect(md).toMatch(/^app\s.*→ depends on common$/m);
    const svc = md.indexOf('interface UserService');
    const ctl = md.indexOf('class UserController');
    expect(svc).toBeGreaterThan(-1);
    expect(ctl).toBeGreaterThan(-1);
    expect(svc).toBeLessThan(ctl);
  });

  it('respects the token budget but keeps all modules', async () => {
    const root = await indexed();
    const s = openStore(dbPath(root));
    const md = renderCodemap(s, { budgetTokens: 300 });
    s.close();
    expect(estimateTokens(md)).toBeLessThanOrEqual(360);
    for (const m of ['(root)', 'app', 'common']) expect(md).toMatch(new RegExp(`^${m.replace(/[()]/g, '\\$&')}\\s`, 'm'));
    expect(md).not.toContain('UsersApi');
  });

  it('is stable across runs and the fingerprint tracks content', async () => {
    const root = await indexed();
    let s = openStore(dbPath(root));
    const a = renderCodemap(s);
    const fp1 = fingerprint(s);
    expect(renderCodemap(s)).toBe(a);
    s.close();
    const p = path.join(root, `${APP}/User.java`);
    fs.writeFileSync(p, fs.readFileSync(p, 'utf8') + '\n// tail\n');
    const t = new Date(Date.now() + 5000);
    fs.utimesSync(p, t, t);
    await indexWorkspace(root);
    s = openStore(dbPath(root));
    expect(fingerprint(s)).not.toBe(fp1);
    s.close();
  });

  it('indexWorkspace writes CODEMAP.md at the root', async () => {
    const root = await indexed();
    const md = fs.readFileSync(path.join(root, 'CODEMAP.md'), 'utf8');
    expect(md).toContain('# CODEMAP — java-basic');
  });
});
