import { describe, it, expect, beforeAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { diffAgainstIndex } from '../src/core/pending.js';
import { walk } from '../src/core/walker.js';
import { fileRules } from '../src/core/file-rules.js';
import { indexWorkspace } from '../src/core/indexer.js';
import { initRoot, dbPath } from '../src/core/root.js';
import { openStore } from '../src/core/store/store.js';
import { javaPlugin } from '../src/lang/java/index.js';
import { copyFixture, writeTree } from './helpers.js';

const APP = 'app/src/main/java/com/acme/app';

async function indexed(): Promise<string> {
  const root = copyFixture('java-basic');
  initRoot(root);
  await indexWorkspace(root);
  return root;
}

async function pending(root: string, candidates?: string[]): Promise<string[]> {
  const s = openStore(dbPath(root));
  try {
    return diffAgainstIndex(root, s, await walk(root, fileRules()), candidates).map((p) => `${p.repo}|${p.path}`);
  } finally {
    s.close();
  }
}

const later = (root: string, rel: string) => {
  const t = new Date(Date.now() + 5000);
  fs.utimesSync(path.join(root, rel), t, t);
};

beforeAll(async () => {
  await javaPlugin.init();
});

describe('diffAgainstIndex', () => {
  it('nothing pending right after indexing', async () => {
    expect(await pending(await indexed())).toEqual([]);
  });

  it('a touched file (same content, new mtime) is not pending', async () => {
    const root = await indexed();
    later(root, `${APP}/User.java`);
    expect(await pending(root)).toEqual([]);
  });

  it('edited, deleted and new files are pending', async () => {
    const root = await indexed();
    fs.appendFileSync(path.join(root, `${APP}/User.java`), '\n// edit\n');
    later(root, `${APP}/User.java`);
    fs.rmSync(path.join(root, `${APP}/UserService.java`));
    writeTree(root, { [`${APP}/New.java`]: 'package com.acme.app; class New {}' });
    expect(await pending(root)).toEqual([`|${APP}/New.java`, `|${APP}/User.java`, `|${APP}/UserService.java`]);
  });

  it('a new application.yml and an edited pom.xml are pending', async () => {
    const root = await indexed();
    writeTree(root, { 'app/src/main/resources/application.yml': 'server:\n  port: 8081\n' });
    fs.appendFileSync(path.join(root, 'app/pom.xml'), '\n');
    expect(await pending(root)).toEqual(['|app/pom.xml', '|app/src/main/resources/application.yml']);
  });

  it('a new .graphtica/rules.yaml is pending', async () => {
    const root = await indexed();
    writeTree(root, { '.graphtica/rules.yaml': 'rules: []\n' });
    expect(await pending(root)).toEqual(['|.graphtica/rules.yaml']);
  });

  it('a same-size edit with an unchanged mtime at or after the index start is pending (racy clean)', async () => {
    const root = await indexed();
    const rel = `${APP}/User.java`;
    const s = openStore(dbPath(root));
    const row = s.listFiles().find((f) => f.path === rel)!;
    s.setMeta('index_started_at', String(row.mtime));
    s.close();
    const p = path.join(root, rel);
    const text = fs.readFileSync(p, 'utf8');
    fs.writeFileSync(p, text.replace('class', 'CLASS'));
    fs.utimesSync(p, new Date(row.mtime), new Date(row.mtime));
    expect(await pending(root)).toEqual([`|${rel}`]);
  });

  it('candidates limit the check', async () => {
    const root = await indexed();
    fs.appendFileSync(path.join(root, `${APP}/User.java`), '\n// edit\n');
    fs.appendFileSync(path.join(root, `${APP}/UserService.java`), '\n// edit\n');
    expect(await pending(root, [`${APP}/User.java`])).toEqual([`|${APP}/User.java`]);
  });

  it('groups files by the owning repo in a two-repo parent', async () => {
    const root = await indexed();
    writeTree(root, { 'app/.git/HEAD': 'ref: refs/heads/main\n', 'common/.git/HEAD': 'ref: refs/heads/dev\n' });
    fs.appendFileSync(path.join(root, `${APP}/User.java`), '\n// edit\n');
    fs.appendFileSync(path.join(root, 'common/src/main/java/com/acme/common/Constants.java'), '\n// edit\n');
    fs.appendFileSync(path.join(root, 'pom.xml'), '\n');
    expect(await pending(root)).toEqual([`app|${APP}/User.java`, 'common|common/src/main/java/com/acme/common/Constants.java', '|pom.xml']);
  });
});

describe('diffAgainstIndex candidates', () => {
  it('a directory candidate covers the files under it, including deleted ones', async () => {
    const root = await indexed();
    fs.appendFileSync(path.join(root, `${APP}/User.java`), '\n// edit\n');
    fs.rmSync(path.join(root, `${APP}/UserService.java`));
    fs.appendFileSync(path.join(root, 'common/src/main/java/com/acme/common/Constants.java'), '\n// edit\n');
    expect(await pending(root, ['app'])).toEqual([`|${APP}/User.java`, `|${APP}/UserService.java`]);
  });
});
