import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { Command } from 'commander';
import { dbPath, initRoot, NoRootError, requireRoot, GRAPHTICA_DIR, WorktreeError } from '../core/root.js';
import { indexWorkspace, type IndexStats } from '../core/indexer.js';
import { openStore } from '../core/store/store.js';
import { renderCodemap, writeCodemap, DEFAULT_BUDGET_TOKENS } from '../core/codemap.js';
import { status } from '../query/status.js';
import { refreshDerived } from '../core/derived.js';
import { runMcpStdio } from '../mcp/server.js';
import { GRAPHTICA_VERSION } from '../core/version.js';

const fmt = (s: IndexStats): string =>
  `added ${s.added}, changed ${s.changed}, removed ${s.removed}, unchanged ${s.unchanged}, parse errors ${s.parseErrors}, refs resolved ${s.refsResolved}/${s.refsTotal} (${s.ms} ms)`;

async function addToGitignore(dir: string, force: boolean): Promise<void> {
  if (!fs.existsSync(path.join(dir, '.git'))) return;
  const gi = path.join(dir, '.gitignore');
  const current = fs.existsSync(gi) ? fs.readFileSync(gi, 'utf8') : '';
  if (/^\/?\.graphtica\/?$/m.test(current)) return;
  let ok = force;
  if (!ok && process.stdin.isTTY) {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    ok = /^y(es)?$/i.test((await rl.question(`Add ${GRAPHTICA_DIR}/ to .gitignore? [y/N] `)).trim());
    rl.close();
  }
  if (!ok) {
    console.log(`Tip: add "${GRAPHTICA_DIR}/" to .gitignore (or rerun with --gitignore).`);
    return;
  }
  const sep = current === '' || current.endsWith('\n') ? '' : '\n';
  fs.writeFileSync(gi, `${current}${sep}${GRAPHTICA_DIR}/\n`);
  console.log(`Added ${GRAPHTICA_DIR}/ to .gitignore`);
}

const program = new Command();
program.name('graphtica').description('Local code map for AI coding agents').version(GRAPHTICA_VERSION);

program.command('init').argument('[dir]', 'workspace root (the parent folder of your repos)', '.')
  .option('--gitignore', 'add .graphtica/ to .gitignore without asking')
  .action(async (dir: string, o: { gitignore?: boolean }) => {
    const r = initRoot(dir);
    console.log(r.created ? `Initialized Graphtica in ${r.root}` : `Graphtica already initialized in ${r.root}`);
    await addToGitignore(r.root, !!o.gitignore);
    console.log('Next: graphtica index');
  });

program.command('index').argument('[dir]', 'any folder inside the workspace', '.')
  .option('--full', 'rebuild the index from scratch')
  .option('--profile <name>', 'Spring profile whose config values are primary')
  .action(async (dir: string, o: { full?: boolean; profile?: string }) => {
    const root = requireRoot(dir);
    console.log(fmt(await indexWorkspace(root, { full: !!o.full, profile: o.profile })));
    console.log(`CODEMAP.md written to ${root}`);
  });

program.command('update').argument('<files...>', 'files to reindex')
  .option('--profile <name>', 'Spring profile whose config values are primary')
  .action(async (files: string[], o: { profile?: string }) => {
    const root = requireRoot(process.cwd());
    const rel = files.map((f) => path.relative(root, path.resolve(f)).split(path.sep).join('/'));
    console.log(fmt(await indexWorkspace(root, { onlyPaths: rel, profile: o.profile })));
  });

program.command('map').argument('[dir]', 'any folder inside the workspace', '.')
  .option('--budget <tokens>', 'token budget', String(DEFAULT_BUDGET_TOKENS))
  .option('--stdout', 'print instead of writing CODEMAP.md')
  .action((dir: string, o: { budget: string; stdout?: boolean }) => {
    const root = requireRoot(dir);
    const store = openStore(dbPath(root));
    try {
      refreshDerived(root, store);
      const budgetTokens = Number(o.budget);
      if (o.stdout) process.stdout.write(renderCodemap(store, { budgetTokens }));
      else {
        writeCodemap(root, store, { budgetTokens });
        console.log(`CODEMAP.md written to ${root}`);
      }
    } finally {
      store.close();
    }
  });

program.command('status').argument('[dir]', 'any folder inside the workspace', '.')
  .action((dir: string) => {
    const root = requireRoot(dir);
    const store = openStore(dbPath(root));
    try {
      refreshDerived(root, store);
      console.log(status(root, store));
    } finally {
      store.close();
    }
  });

program.command('mcp').argument('[dir]', 'any folder inside the workspace', '.')
  .description('run the MCP server over stdio')
  .option('--profile <name>', 'Spring profile whose config values are primary')
  .action(async (dir: string, o: { profile?: string }) => {
    await runMcpStdio(path.resolve(dir), { profile: o.profile });
  });

program.parseAsync(process.argv).catch((e: unknown) => {
  if (e instanceof NoRootError || e instanceof WorktreeError) {
    process.stderr.write(`${e.message}\n`);
    process.exit(1);
  }
  process.stderr.write(`graphtica: ${(e as Error).stack ?? String(e)}\n`);
  process.exit(2);
});
