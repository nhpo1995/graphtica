import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { Command } from 'commander';
import { dbPath, findRoot, initRoot, NoRootError, requireRoot, GRAPHTICA_DIR, WorktreeError } from '../core/root.js';
import { readGitInfo } from '../core/git.js';
import { indexWorkspace, type IndexStats } from '../core/indexer.js';
import { IndexVersionError, openStore } from '../core/store/store.js';
import { renderCodemap, writeCodemap, DEFAULT_BUDGET_TOKENS } from '../core/codemap.js';
import { status } from '../query/status.js';
import { refreshDerived } from '../core/derived.js';
import { runMcpStdio } from '../mcp/server.js';
import { walk } from '../core/walker.js';
import { fileRules } from '../core/file-rules.js';
import { diffAgainstIndex } from '../core/pending.js';
import type { Freshness } from '../core/freshness/config.js';
import { setupText, upsertMarkedBlock } from './setup.js';
import { agentsBlock } from '../agent/guidance.js';
import { GRAPHTICA_VERSION } from '../core/version.js';

/** CLI writes wait this long for a running MCP server update to finish (it holds the write lock) */
const CLI_BUSY_WAIT_MS = 120_000;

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
    const git = readGitInfo(path.resolve(dir));
    if (git?.kind === 'worktree' && git.mainWorktree !== null) {
      // a worktree gets an overlay of the main index; never write .graphtica/ into it (P3 spec §6.3)
      const root = findRoot(git.mainWorktree) ?? git.mainWorktree;
      process.stderr.write(`This folder is a git worktree of ${git.mainWorktree}; run graphtica in ${root} — worktrees get their own overlay index automatically.\n`);
      process.exit(1);
    }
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
    console.log(fmt(await indexWorkspace(root, { full: !!o.full, profile: o.profile, deadline: Date.now() + CLI_BUSY_WAIT_MS })));
    console.log(`CODEMAP.md written to ${root}`);
  });

program.command('update').argument('<files...>', 'files to reindex')
  .option('--profile <name>', 'Spring profile whose config values are primary')
  .action(async (files: string[], o: { profile?: string }) => {
    const root = requireRoot(process.cwd());
    const rel = files.map((f) => path.relative(root, path.resolve(f)).split(path.sep).join('/'));
    console.log(fmt(await indexWorkspace(root, { onlyPaths: rel, profile: o.profile, deadline: Date.now() + CLI_BUSY_WAIT_MS })));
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
  .action(async (dir: string) => {
    const root = requireRoot(dir);
    const w = await walk(root, fileRules());
    const store = openStore(dbPath(root));
    try {
      refreshDerived(root, store);
      const pendingByRepo = new Map<string, number>();
      for (const c of diffAgainstIndex(root, store, w)) pendingByRepo.set(c.repo, (pendingByRepo.get(c.repo) ?? 0) + 1);
      console.log(status(root, store, { pendingByRepo, repos: w.repos }));
    } finally {
      store.close();
    }
  });

program.command('setup').argument('<agent>', 'claude or codex').argument('[dir]', 'any folder inside the workspace', '.')
  .description('print how to connect an agent; --write inserts the guidance block into CLAUDE.md / AGENTS.md')
  .option('--write', 'insert or update the block between the graphtica markers (asks first)')
  .option('--yes', 'with --write: do not ask')
  .action(async (agent: string, dir: string, o: { write?: boolean; yes?: boolean }) => {
    if (agent !== 'claude' && agent !== 'codex') throw new Error(`setup: agent must be claude or codex, got ${agent}`);
    const root = requireRoot(dir);
    console.log(setupText(agent, root));
    if (!o.write) return;
    const file = path.join(root, agent === 'claude' ? 'CLAUDE.md' : 'AGENTS.md');
    const existing = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
    let ok = !!o.yes;
    if (!ok && process.stdin.isTTY) {
      const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
      const q = existing === null ? `${file} does not exist. Create it with the Graphtica block? [y/N] ` : `Insert/update the Graphtica block in ${file}? Text outside the markers stays as it is. [y/N] `;
      ok = /^y(es)?$/i.test((await rl.question(q)).trim());
      rl.close();
    }
    if (!ok) {
      console.log(`\nNot written. Rerun with --write --yes to update ${file} without a prompt.`);
      return;
    }
    let next: string;
    try {
      next = upsertMarkedBlock(existing, agentsBlock());
    } catch (e) {
      process.stderr.write(`graphtica: ${file}: ${(e as Error).message}\n`);
      process.exitCode = 1;
      return;
    }
    fs.writeFileSync(file, next);
    console.log(`\nUpdated ${file} (only the part between the graphtica markers).`);
  });

program.command('mcp').argument('[dir]', 'any folder inside the workspace', '.')
  .description('run the MCP server over stdio')
  .option('--profile <name>', 'Spring profile whose config values are primary')
  .option('--freshness <mode>', 'auto (update before each tool call) or manual (warn only); default from .graphtica/config.json, else auto')
  .option('--no-watch', 'no file watchers: check the whole workspace before every tool call')
  .action(async (dir: string, o: { profile?: string; freshness?: string; watch: boolean }) => {
    if (o.freshness !== undefined && o.freshness !== 'auto' && o.freshness !== 'manual') {
      throw new Error(`--freshness must be auto or manual, got ${o.freshness}`);
    }
    await runMcpStdio(path.resolve(dir), { profile: o.profile, freshness: o.freshness as Freshness | undefined, watch: o.watch });
  });

program.parseAsync(process.argv).catch((e: unknown) => {
  if (e instanceof NoRootError || e instanceof WorktreeError || e instanceof IndexVersionError) {
    process.stderr.write(`${e.message}\n`);
    process.exit(1);
  }
  process.stderr.write(`graphtica: ${(e as Error).stack ?? String(e)}\n`);
  process.exit(2);
});
