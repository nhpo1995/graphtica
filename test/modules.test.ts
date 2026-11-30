import { describe, it, expect } from 'vitest';
import { discoverModules, moduleForFile } from '../src/core/modules.js';
import { walk } from '../src/core/walker.js';
import { tmpDir, writeTree } from './helpers.js';

const pom = (artifactId: string, extra = '') =>
  `<?xml version="1.0"?><project><modelVersion>4.0.0</modelVersion><groupId>com.acme</groupId><artifactId>${artifactId}</artifactId>${extra}</project>`;

async function modulesOf(files: Record<string, string>) {
  const root = tmpDir();
  writeTree(root, files);
  const w = await walk(root, ['.java']);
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
