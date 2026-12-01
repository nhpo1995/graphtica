import { describe, it, expect } from 'vitest';
import { walk } from '../src/core/walker.js';
import { fileRules } from '../src/core/file-rules.js';
import { tmpDir, writeTree } from './helpers.js';

describe('walker', () => {
  it('honors nested .gitignore, default ignores, generated exception and size limit', async () => {
    const root = tmpDir();
    writeTree(root, {
      '.gitignore': 'secret/\n',
      'svc/.gitignore': '*.tmp.java\n',
      'svc/src/A.java': 'class A {}',
      'svc/src/B.tmp.java': 'class B {}',
      'secret/C.java': 'class C {}',
      'svc/target/classes/D.java': 'class D {}',
      'svc/target/generated-sources/openapi/E.java': 'class E {}',
      'svc/node_modules/x/F.java': 'class F {}',
      'svc/.git/G.java': 'class G {}',
      'svc/pom.xml': '<project/>',
      'svc/README.md': '# readme',
      'svc/src/Big.java': Buffer.alloc(3 * 1024 * 1024, 'a'),
    });
    const r = await walk(root, fileRules());
    expect(r.files.map((f) => f.path)).toEqual([
      'svc/pom.xml',
      'svc/src/A.java',
      'svc/target/generated-sources/openapi/E.java',
    ]);
    expect(r.files.find((f) => f.path.endsWith('E.java'))!.generated).toBe(true);
    expect(r.files.find((f) => f.path.endsWith('A.java'))!.generated).toBe(false);
    expect(r.skippedLarge).toEqual(['svc/src/Big.java']);
    for (const f of r.files) expect(f.path).not.toContain('\\');
  });

  it('collects gradle build files regardless of extensions', async () => {
    const root = tmpDir();
    writeTree(root, { 'settings.gradle': '', 'a/build.gradle.kts': '', 'a/src/X.kt': '' });
    const r = await walk(root, fileRules());
    expect(r.files.map((f) => f.path)).toEqual(['a/build.gradle.kts', 'settings.gradle']);
  });
});

describe('walker config files (P2)', () => {
  it('collects application config files but not other resources', async () => {
    const root = tmpDir();
    writeTree(root, {
      'svc/src/main/resources/application.yml': 'a: 1',
      'svc/src/main/resources/application-dev.properties': 'a=2',
      'svc/src/main/resources/logback.xml': '<x/>',
      'svc/src/main/resources/bootstrap.yml': 'b: 1',
      'svc/src/main/java/A.java': 'class A {}',
    });
    const r = await walk(root, fileRules());
    expect(r.files.map((f) => f.path)).toEqual([
      'svc/src/main/java/A.java',
      'svc/src/main/resources/application-dev.properties',
      'svc/src/main/resources/application.yml',
    ]);
  });
});
