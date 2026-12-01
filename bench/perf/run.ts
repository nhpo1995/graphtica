/**
 * P3 performance probe (spec §5.2): `npm run bench:perf`. Not part of `npm test`.
 * Prints a markdown table: scenario | median ms over 5 runs. Each "edit" scenario measures one
 * Refresher.beforeTool() — what an agent waits for on its first tool call after the edit.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { generateWorkspace } from './gen.js';
import { initRoot } from '../../src/core/root.js';
import { indexWorkspace } from '../../src/core/indexer.js';
import { Refresher } from '../../src/core/freshness/refresher.js';
import type { ChangeSink, ChangeSource, WatchState } from '../../src/core/freshness/source.js';
import type { RepoInfo } from '../../src/core/walker.js';

const SERVICES = Number(process.env.BENCH_SERVICES ?? 10);
const FILES = Number(process.env.BENCH_FILES ?? 500);
const RUNS = 5;

class ManualSource implements ChangeSource {
  sink: ChangeSink | null = null;
  async start(_root: string, _repos: RepoInfo[], sink: ChangeSink): Promise<void> {
    this.sink = sink;
  }
  updateRepos(): void {}
  stop(): void {}
  state(): WatchState {
    return { kind: 'ok' };
  }
}

const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];

async function main(): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'graphtica-bench-'));
  generateWorkspace(root, { services: SERVICES, filesPerService: FILES });
  initRoot(root);
  const rows: [string, number][] = [];

  let t = Date.now();
  await indexWorkspace(root);
  rows.push([`cold index (${SERVICES} services × ${FILES} files)`, Date.now() - t]);

  const source = new ManualSource();
  const r = new Refresher(root, { mode: 'auto', source });
  r.start();
  await r.beforeTool();

  const rel = (p: string) => p.split(path.sep).join('/');
  const svc0 = path.join(root, 'svc0', 'src', 'main', 'java', 'bench', 'svc0');
  const edit = (abs: string, i: number, fn: (s: string, i: number) => string) => {
    fs.writeFileSync(abs, fn(fs.readFileSync(abs, 'utf8'), i));
    source.sink!.path(rel(path.relative(root, abs)));
  };
  const measure = async (name: string, change: (i: number) => void) => {
    const times: number[] = [];
    for (let i = 0; i < RUNS; i++) {
      change(i);
      const t0 = performance.now();
      const lines = await r.beforeTool();
      times.push(performance.now() - t0);
      if (lines.length) throw new Error(`${name}: ${lines.join(' ')}`);
    }
    rows.push([name, Math.round(median(times))]);
  };
  const bodyEdit = (s: string, i: number) => s.replace(/return [^;]*;\n(\s*}\n\s*public String label)?/, (m) => m.replace('return ', `int x${i} = ${i};\n        return `));

  await measure('no-op beforeTool', () => {});
  await measure('**F3a** method-body edit in a @Service class', (i) => edit(path.join(svc0, 'service', 'Res0Service.java'), i, bodyEdit));
  await measure('method-body edit in a @RestController', (i) => edit(path.join(svc0, 'web', 'Res1Controller.java'), i, bodyEdit));
  await measure('method-body edit in a plain util class', (i) => edit(path.join(svc0, 'util', 'Util0.java'), i, bodyEdit));
  await measure('F3b add @PostMapping', (i) => edit(path.join(svc0, 'web', 'Res2Controller.java'), i,
    (s) => s.replace(/\n}\n$/, `\n    @PostMapping("/p${i}")\n    public String p${i}() {\n        return "";\n    }\n}\n`)));
  await measure('F3b edit application.yml', (i) => edit(path.join(root, 'svc0', 'src', 'main', 'resources', 'application.yml'), i,
    (s) => s.replace(/port: \d+/, `port: ${9000 + i}`)));
  await measure('branch switch (200 files rewritten)', (i) => {
    let n = 0;
    for (let s = 0; s < SERVICES && n < 200; s++) {
      const dir = path.join(root, `svc${s}`, 'src', 'main', 'java', 'bench', `svc${s}`, 'util');
      for (const f of fs.readdirSync(dir)) {
        if (n++ >= 200) break;
        fs.appendFileSync(path.join(dir, f), `// switch ${i}\n`);
      }
    }
    source.sink!.rescan('');
  });

  r.stop();
  console.log('| scenario | ms (median of 5) |\n|---|---|');
  for (const [name, ms] of rows) console.log(`| ${name} | ${ms} |`);
  fs.rmSync(root, { recursive: true, force: true });
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
