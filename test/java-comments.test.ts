import { describe, it, expect, beforeAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { classifyComment } from '../src/lang/java/comments.js';
import { javaPlugin } from '../src/lang/java/index.js';
import { languageFor } from '../src/lang/registry.js';

const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'java-basic');

beforeAll(async () => {
  await javaPlugin.init();
});

describe('comment classification', () => {
  it('classifies doc, todo, commented code, line and block comments', () => {
    expect(classifyComment('/** Display name. */')).toBe('doc');
    expect(classifyComment('// TODO cache')).toBe('todo');
    expect(classifyComment('// repo.deleteAll();')).toBe('commented_code');
    expect(classifyComment('// this is a note; really')).toBe('line');
    expect(classifyComment('/* old: if (x) { y(); } */')).toBe('commented_code');
    expect(classifyComment('/* license header */')).toBe('block');
  });

  it('javaPlugin.extract returns comments with positions', () => {
    const rel = 'app/src/main/java/com/acme/app/UserServiceImpl.java';
    const src = fs.readFileSync(path.join(FIX, rel), 'utf8');
    const x = javaPlugin.extract(rel, src);
    const lines = src.split('\n');
    const cc = x.comments.filter((c) => c.kind === 'commented_code');
    expect(cc).toHaveLength(1);
    expect(lines[cc[0].lineStart - 1]).toContain('repo.deleteAll()');
    expect(x.comments.filter((c) => c.kind === 'todo')).toHaveLength(1);
    for (const c of x.comments) {
      expect(c.colStart).toBeGreaterThanOrEqual(1);
      expect(c.colEnd).toBeGreaterThan(c.colStart);
    }
    expect(x.symbols.length).toBeGreaterThan(0);
    expect(x.refs.length).toBeGreaterThan(0);
  });

  it('registry maps extensions to language plugins', () => {
    expect(languageFor('a/B.java')).toBe(javaPlugin);
    expect(languageFor('pom.xml')).toBeNull();
  });
});
