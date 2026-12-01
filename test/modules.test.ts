import { describe, it, expect } from 'vitest';
import { discoverModules, moduleForFile } from '../src/core/modules.js';
import { walk } from '../src/core/walker.js';
import { fileRules } from '../src/core/file-rules.js';
import { tmpDir, writeTree } from './helpers.js';

const pom = (artifactId: string, extra = '') =>
  `<?xml version="1.0"?><project><modelVersion>4.0.0</modelVersion><groupId>com.acme</groupId><artifactId>${artifactId}</artifactId>${extra}</project>`;

async function modulesOf(files: Record<string, string>) {
  const root = tmpDir();
  writeTree(root, files);
  const w = await walk(root, fileRules());
  return discoverModules(root, w.files);
}

describe('module discovery', () => {
  it('maven multi-module with inter-module dependency', async () => {
    const mods = await modulesOf({
      'pom.xml': pom('acme-parent', '<modules><module>common</module><module>app</module></modules>'),
      'common/pom.xml': pom('common'),
      'app/pom.xml': pom('app', '<dependencies><dependency><groupId>com.acme</groupId><artifactId>common</artifactId></dependency><dependency><groupId>org.springframework.boot</groupId><artifactId>spring-boot-starter-web</artifactId></dependency></dependencies>'),
    });
    expect(mods.map((m) => m.path).sort()).toEqual(['', 'app', 'common']);
    const app = mods.find((m) => m.path === 'app')!;
    expect(app.name).toBe('app');
    expect(app.buildTool).toBe('maven');
    expect(app.dependsOnPaths).toEqual(['common']);
    expect(app.parentPath).toBe('');
    expect(mods.find((m) => m.path === '')!.name).toBe('acme-parent');
  });

  it('gradle settings includes and project() dependencies', async () => {
    const mods = await modulesOf({
      'settings.gradle': "rootProject.name = 'shop'\ninclude 'order', 'shared:dto'\n",
      'build.gradle': '',
      'order/build.gradle': "dependencies {\n  implementation project(':shared:dto')\n}\n",
      'shared/dto/build.gradle': '',
    });
    const order = mods.find((m) => m.path === 'order')!;
    expect(order.buildTool).toBe('gradle');
    expect(order.dependsOnPaths).toEqual(['shared/dto']);
    expect(mods.find((m) => m.path === '')!.name).toBe('shop');
  });

  it('separate repos side by side have no parent', async () => {
    const mods = await modulesOf({ 'a/pom.xml': pom('a'), 'b/pom.xml': pom('b') });
    expect(mods).toHaveLength(2);
    expect(mods.every((m) => m.parentPath === null)).toBe(true);
  });

  it('moduleForFile picks the deepest module dir', async () => {
    const mods = await modulesOf({ 'pom.xml': pom('p'), 'app/pom.xml': pom('app') });
    expect(moduleForFile(mods, 'app/src/main/java/X.java')!.path).toBe('app');
    expect(moduleForFile(mods, 'other/Y.java')!.path).toBe('');
  });
});

describe('external deps (P2)', () => {
  const dep = (g: string, a: string) => `<dependency><groupId>${g}</groupId><artifactId>${a}</artifactId></dependency>`;
  it('maven externalDeps include parent POM deps', async () => {
    const mods = await modulesOf({
      'pom.xml': pom('parent', `<modules><module>svc</module></modules><dependencies>${dep('org.springframework.boot', 'spring-boot-starter-web')}</dependencies>`),
      'svc/pom.xml': pom('svc', `<dependencies>${dep('org.springframework.kafka', 'spring-kafka')}</dependencies>`),
    });
    expect(mods.find((m) => m.path === 'svc')!.externalDeps).toEqual([
      'org.springframework.boot:spring-boot-starter-web',
      'org.springframework.kafka:spring-kafka',
    ]);
  });
  it('gradle externalDeps from string notation', async () => {
    const mods = await modulesOf({
      'build.gradle': "dependencies {\n  implementation 'org.springframework.boot:spring-boot-starter-web'\n  implementation(\"org.springframework.cloud:spring-cloud-starter-openfeign:4.1.0\")\n}\n",
    });
    expect(mods[0].externalDeps).toEqual([
      'org.springframework.boot:spring-boot-starter-web',
      'org.springframework.cloud:spring-cloud-starter-openfeign',
    ]);
  });
  it('openApiGenerator flag', async () => {
    const mods = await modulesOf({
      'a/pom.xml': pom('a', '<build><plugins><plugin><groupId>org.openapitools</groupId><artifactId>openapi-generator-maven-plugin</artifactId></plugin></plugins></build>'),
      'b/pom.xml': pom('b'),
    });
    expect(mods.find((m) => m.path === 'a')!.openApiGenerator).toBe(true);
    expect(mods.find((m) => m.path === 'b')!.openApiGenerator).toBe(false);
  });
});
