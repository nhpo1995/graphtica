# Graphtica P3a — Freshness, Worktree Guard, Agent Integration, Packaging — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every MCP answer reflects the code on disk without the agent doing anything (lazy `auto` mode, optional `manual` mode with a warning line), linked git worktrees can never pollute or be answered from the main index, and Graphtica installs with `npx graphtica` / a Claude Code plugin / `graphtica setup claude|codex` without any install script.

**Architecture:** The MCP server gets one `Refresher` per root. A `ChangeSource` (fs watcher + git `HEAD`/`index` watcher) only *records* changed paths and repos to rescan; before each tool call the refresher settles events, snapshots the sets, waits for `index.lock`, patches an in-memory `WorkspaceSnapshot` (stat only, no full walk) and runs `indexWorkspace` with that snapshot and `derived: 'lazy'` (no PageRank / CODEMAP). PageRank + CODEMAP run only on server start, the `status` tool, and CLI `index`/`map`. The walker learns git: it skips linked worktrees and reports repos for watching, locks and branch display. On every tool call the server works out the agent's folder (`cwd` argument → MCP roots → server start dir) and answers with the worktree message instead of the main checkout's map when that folder is a linked worktree. Which file names matter (source extensions, build files, build dirs, config files) comes from the plugins through one `FileRules` value, so core holds no Java/Spring file names outside `modules.ts`.

**Tech Stack:** unchanged (TypeScript ESM, Node ≥ 22.13, `node:sqlite`, web-tree-sitter WASM, `@modelcontextprotocol/sdk`, vitest). No new runtime dependency.

**Spec:** `docs/superpowers/specs/2026-12-01-graphtica-p3-design.md` §1–§5, §7–§9, §11 (binding for P3a; §6 is P3b, out of scope here). Base spec: `docs/superpowers/specs/2026-11-30-graphtica-design.md`. Also read `CLAUDE.md` and `docs/backlog.md`.

## Global Constraints

- Node `>=22.13`, ESM, no native modules, no install scripts anywhere in the published dependency tree (A2).
- A1: never answer from a stale index silently — either update first or print the warning line.
- Graphtica never modifies source files. It writes only `<root>/.graphtica/**`, `<root>/CODEMAP.md`, and (with consent) the block between `<!-- graphtica:start -->` / `<!-- graphtica:end -->`.
- No background indexing: with no tool call, no DB write happens (watchers only record).
- Default freshness `auto`; `manual` optional via `graphtica mcp --freshness manual` or `<root>/.graphtica/config.json` `{"freshness":"manual"}` (flag wins) **[call: config location]**.
- No hooks in the plugin. No MCP `refresh` tool.
- Exact output strings:
  - `⚠ index is updating (N files pending) — results may be outdated`
  - `⚠ N files changed since last index (<repo>, …) — run \`graphtica index\``
  - `freshness: auto|manual   watch: ok|off|degraded (<reason>)`
  - `This folder is a git worktree of <repo>; the index at <root> describes another checkout. Graphtica support for worktrees is coming (P3b).`
  - `session folder: <dir> (cwd|roots|server start)` — and when the client has no roots capability: `session folder: <dir> (client did not report roots)` (spec §6.7)
- Every tool accepts an optional `cwd` argument (absolute path of the folder the agent works in).
- MCP `instructions` stay ≤ 600 characters (A3: they are sent to the agent every session).
- Timings: lock/busy wait ≤ 10 000 ms; event settle ≤ 200 ms total (defaults: 20 ms quiet window on linux/win32, 100 ms on darwin) **[call]**.
- Perf targets on the synthetic 5,000-file / 10-service workspace: F3a (method-body edit **in a `@Service` class**, the common real edit) < 300 ms, F3b (framework-affecting edit) < 800 ms; report real numbers in the PR either way.
- Output stays plain text, `path:line`, ≤ 30 lines via `truncate()`; stored paths relative to root with `/`.
- Incremental must equal full: any change to what is stored gets an incremental-equals-full test (`incEqualsFull` in `test/review-fixes.test.ts`, `dumpConcepts()` in `test/helpers.ts`).
- Package version `0.3.0` (`package.json` and `src/core/version.ts`). Never run `npm publish`.
- Git: branch `feat/p3a-freshness`, conventional commits ending with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`, one PR into `main` (spec §3: one PR for P3a).

## Review Focus

1. **`.gitignore` edited while the server runs** (un-ignoring or ignoring a folder) → files appear/disappear on the next tool call. A changed `.gitignore` marks its directory for rescan. Test in Task 6.
2. **Directory renamed or moved** (IDE package rename) → old paths removed, new paths added; result equals a full index. Test in Task 6 and Task 8.
3. **Watcher paths on Windows / macOS** (backslashes, absolute vs relative `filename`, `filename === null`, case-only rename) → normalized to root-relative `/` paths or a rescan; never dropped silently. Test in Task 8.
4. **Build output churn** (`mvn compile` rewrites `target/classes/**`, `target/generated-sources/**` regenerated) → `target/classes` ignored, generated sources indexed with `generated = 1`. Test in Task 6.
5. **Server started before the first `graphtica index`** (no `index.db`) → tools return the "run graphtica index" hint; after the CLI creates the index the next tool call works without restarting the server. Test in Task 9.

---

## File Structure

```
src/core/
  git.ts            NEW  .git dir/file parsing: repo kind, gitDir, commonDir, branch, lock path
  file-rules.ts     NEW  fileRules(): FileRules assembled from language + framework registries
  session.ts        NEW  SessionFolder: per-call folder from cwd arg → MCP roots → start dir
  walker.ts         MOD  shared dir/file decision fns; skip linked worktrees; WalkResult.repos; walk subtree; takes FileRules
  snapshot.ts       NEW  WorkspaceSnapshot: in-memory WalkResult patched by paths / subtree rescans
  pending.ts        NEW  diffAgainstIndex(): which candidate paths differ from the index (size/mtime → sha1; aux files)
  root.ts           MOD  resolveRoot(): WorktreeError when the start dir is inside a linked worktree
  indexer.ts        MOD  IndexOptions.walked / derived; hash compare inside tx; busy retry; meta aux_files, branches_at_index, index_started_at
  derived.ts        NEW  refreshDerived(): PageRank + CODEMAP when meta derived_dirty = 1
  freshness/
    refresher.ts    NEW  Refresher (auto/manual, settle, snapshot swap, lock wait, warning lines)
    source.ts       NEW  ChangeSource / ChangeSink / WatchState types + NoWatchSource
    fs-source.ts    NEW  FsChangeSource: fs.watch (recursive on darwin/win32, per-dir on linux) + gitDir watchers
    config.ts       NEW  readFreshnessConfig(root)
src/query/
  status.ts         MOD  freshness/watch header + repos table
  find-symbol.ts    MOD  exact-name matches first
src/mcp/server.ts   MOD  per-root Refresher, warning prefix, status tool does full check + derived refresh
src/cli/main.ts     MOD  mcp --freshness/--no-watch, setup command, status repos table
src/cli/setup.ts    NEW  setup texts + marker upsert
src/agent/guidance.ts NEW single source of the agent guidance (SKILL.md + AGENTS.md block)
src/lang/java/parser.ts MOD load wasm from dist/grammars when present
plugin/             NEW  .claude-plugin/plugin.json, .mcp.json, skills/graphtica/SKILL.md (generated)
.claude-plugin/marketplace.json NEW
scripts/copy-assets.mjs MOD copy grammar wasm + license; scripts/gen-agent-files.mjs NEW
bench/perf/         NEW  gen.ts, run.ts
test/               NEW  git.test.ts, worktree.test.ts, file-rules.test.ts, snapshot.test.ts, pending.test.ts, refresher.test.ts,
                         fs-source.test.ts, freshness-mcp.test.ts, session.test.ts, setup.test.ts, package.test.ts, backlog-p3.test.ts
```

---

### Task 1: Git metadata helpers

**Files:**
- Create: `src/core/git.ts`
- Test: `test/git.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export type RepoKind = 'main' | 'worktree' | 'submodule';
  export interface GitInfo { kind: RepoKind; gitDir: string; commonDir: string; mainWorktree: string | null } // abs paths; mainWorktree null for a bare common dir
  export function readGitInfo(absDir: string): GitInfo | null;   // null when absDir has no .git entry
  export function readBranch(gitDir: string): string | null;     // 'main', or 7-char sha when detached, null if unreadable
  export function lockPath(gitDir: string): string;              // <gitDir>/index.lock
  ```
- Rules: `.git` directory → `main` (gitDir = commonDir = `<dir>/.git`). `.git` file `gitdir: X` → resolve X relative to absDir; X contains `/worktrees/` segment → `worktree`, commonDir from `<X>/commondir` (relative to X); else (`/modules/`) → `submodule`, commonDir = X. `mainWorktree` = `dirname(commonDir)` when `basename(commonDir) === '.git'`, else `null` (bare).

- [ ] **Step 1: Write failing tests** — build fake layouts with `writeTree` (no git binary needed):
  - `readGitInfo` on dir with `.git/HEAD` → `{kind:'main'}`, gitDir ends with `/.git`.
  - worktree: `wt/.git` = `gitdir: ../repo/.git/worktrees/wt`, `repo/.git/worktrees/wt/commondir` = `../..` → `kind:'worktree'`, `mainWorktree` = abs `repo`.
  - bare: commondir pointing at `repo.git` → `mainWorktree === null`.
  - submodule: `gitdir: ../.git/modules/sub` → `kind:'submodule'`.
  - `readBranch`: `ref: refs/heads/feat-x\n` → `'feat-x'`; `ref: refs/heads/feature/a/b` → `'feature/a/b'`; 40-hex → first 7 chars.
  - No `.git` → `null`; malformed `.git` file → `null`.
- [ ] **Step 2:** `npx vitest run test/git.test.ts` → FAIL (module not found).
- [ ] **Step 3:** Implement `src/core/git.ts` with `node:fs` only (no git binary, spec §5.9).
- [ ] **Step 4:** `npx vitest run test/git.test.ts` → PASS.
- [ ] **Step 5:** Commit `feat(core): read git metadata without the git binary`.

### Task 2: File rules from plugins, worktree guard in the walker and root resolution

**Files:**
- Create: `src/core/file-rules.ts`
- Modify: `src/core/types.ts` (`FileRules`, `LanguagePlugin`), `src/lang/java/index.ts`, `src/framework/config.ts`, `src/framework/registry.ts`, `src/core/walker.ts`, `src/core/indexer.ts:15,129,319`, `src/core/root.ts`, `src/mcp/server.ts:33-40`, `src/cli/main.ts` (error handling at the bottom)
- Test: `test/file-rules.test.ts`, `test/worktree.test.ts`

**Interfaces:**
- Consumes: `readGitInfo` (Task 1).
- Produces:
  ```ts
  // types.ts
  export interface FileRules {
    extensions: string[];               // source extensions, lower-case, with dot
    buildFiles: string[];               // basenames, e.g. pom.xml
    buildDirs: Record<string, string>;  // build output dir → the only child descended into (generated sources)
    configFiles: RegExp[];              // basenames of framework config files
  }
  export interface LanguagePlugin { /* existing fields */ buildFiles?: string[]; buildDirs?: Record<string, string> }
  // framework/config.ts — moved out of walker.ts, Spring-specific
  export const SPRING_CONFIG_FILE: RegExp;   // /^application(-[\w.-]+)?\.(ya?ml|properties)$/
  // framework/registry.ts
  export function frameworkConfigFiles(): RegExp[]; // [SPRING_CONFIG_FILE]
  // file-rules.ts
  export function fileRules(): FileRules;   // union over allLanguages + frameworkConfigFiles()
  export function isConfigFile(rules: FileRules, basename: string): boolean;
  // walker.ts
  export interface RepoInfo { path: string; gitDir: string; kind: RepoKind } // path relative to root, '' for root
  export interface WalkResult { files: WalkedFile[]; skippedLarge: string[]; repos: RepoInfo[]; skippedWorktrees: string[]; bareConflicts: string[] }
  export async function walk(root: string, rules: FileRules, opts?: { under?: string }): Promise<WalkResult>;
  // root.ts
  export class WorktreeError extends Error { constructor(worktree: string, repo: string, root: string) }
  export function resolveRoot(startDir: string): string; // throws NoRootError | WorktreeError
  ```
- Walker rule (spec §5.4): when a directory contains `.git` and `readGitInfo` says `worktree`: if its `mainWorktree` is non-null → skip it (`skippedWorktrees`). If `mainWorktree` is null (bare): collect all such checkouts per `commonDir` first; exactly one under root → index it as the main checkout; several → skip all and add the commonDir to `bareConflicts` (A1: never pick by iteration order). Submodules and main repos are descended and listed in `repos`.
- File rules (review S4: core must not grow more Java/Spring file names): `walker.ts` loses `CONFIG_FILE`, `BUILD_FILES` and `BUILD_DIRS`; the Java plugin declares `buildFiles: ['pom.xml', 'build.gradle', 'build.gradle.kts', 'settings.gradle', 'settings.gradle.kts']` and `buildDirs: { target: 'generated-sources', build: 'generated' }`; `framework/config.ts` owns `SPRING_CONFIG_FILE` and uses it where it used `CONFIG_FILE`; the indexer's framework fingerprint uses `isConfigFile(fileRules(), …)`. Every consumer (walker, snapshot in Task 6, watcher in Task 8, pending in Task 5) takes the same `FileRules`; none compares file names itself. `discoverModules` (pom/gradle parsing in `modules.ts`) stays — moving it into a build-system plugin is a backlog item.
- `resolveRoot`: walk up from `startDir`; on the first directory whose `.git` says `worktree`, look up the root from that worktree's `mainWorktree` (or commonDir's parent for bare) with `findRoot`: found → `WorktreeError` with the exact message from Global Constraints (`<repo>` = `mainWorktree` or commonDir); not found → `NoRootError`. This covers worktrees inside the root (`.claude/worktrees/x`) and outside it (`~/wt/x`), so the agent is never told to run `graphtica init` inside a worktree of an indexed repo. With no worktree on the way up → `findRoot` as today. `requireRoot` keeps its name and now delegates to `resolveRoot`; `findRoot` is unchanged.
- Bare-conflict warning in `status`: `warning: several checkouts of <commonDir> under the root — none indexed; keep one checkout or open the session in it`. Persist via meta `bare_conflicts` written by the indexer.

- [ ] **Step 1: Write failing tests** (fake `.git` layouts via `writeTree`, Java files in each checkout):
  - `test/file-rules.test.ts`: `fileRules()` contains `.java`, `pom.xml`, `target`, and a regex matching `application-dev.yml`; `walk(root, customRules)` with `{extensions: ['.ts'], buildFiles: ['package.json'], buildDirs: {dist: 'generated'}, configFiles: [/^\.env$/]}` collects `package.json`, `.env`, `src/a.ts`, `dist/generated/g.ts` and skips `pom.xml`, `application.yml`, `dist/x.ts` (proves core has no built-in names); guard test: no file under `src/core/` except `modules.ts` contains `pom.xml`, `build.gradle`, `settings.gradle`, `generated-sources` or `application(` (read the sources as text).
  - `resolveRoot(~tmp/wt-outside/src)` for a worktree outside the root whose main checkout is under an indexed root → `WorktreeError` naming that root.
  - `walk` skips `parent/order-service-task1/` (worktree of `parent/order-service`) and `parent/.claude/worktrees/x/` (worktree of the parent repo); `skippedWorktrees` lists both; files from `parent/order-service/` are present.
  - submodule `parent/lib/` (`.git` file → `.git/modules/lib`) is indexed and appears in `repos` with `kind:'submodule'`.
  - bare: one checkout → indexed; two checkouts of the same bare → neither indexed, `bareConflicts` has one entry.
  - `resolveRoot(parent/order-service-task1/src)` throws `WorktreeError` whose message equals the exact string; `resolveRoot(parent/order-service/src)` → `parent`.
  - MCP: `createMcpServer(worktreeDir)` → `status` returns the WorktreeError message as text (not a throw).
  - Incremental equals full after adding a worktree dir to an indexed workspace (worktree files never enter `files`).
- [ ] **Step 2:** `npx vitest run test/worktree.test.ts` → FAIL.
- [ ] **Step 3:** Implement. Extract the per-entry decisions of `visit()` into exported pure helpers `decideDir(relDir, name, matchers, generated)` / `decideFile(...)` so Task 6 can reuse them. Server and CLI catch `WorktreeError` exactly like `NoRootError`.
- [ ] **Step 4:** `npm test` → PASS (the `walk` signature change touches the indexer and framework config).
- [ ] **Step 5:** Commit `fix(core): plugin-declared file rules; never index or answer from linked git worktrees`.

### Task 3: Indexer — snapshot input, lazy derived data, concurrency-safe diff

**Files:**
- Modify: `src/core/indexer.ts`, `src/core/codemap.ts`, `src/cli/main.ts` (map/status call `refreshDerived` first)
- Create: `src/core/derived.ts`
- Test: `test/indexer.test.ts` (new `describe('P3 indexer options')`)

**Interfaces:**
- Consumes: `WalkResult` with `repos` (Task 2), `readBranch` (Task 1).
- Produces:
  ```ts
  export interface IndexOptions { onlyPaths?: string[]; full?: boolean; profile?: string;
    walked?: WalkResult;              // use instead of walking (refresher)
    derived?: 'eager' | 'lazy';       // default 'eager'; 'lazy' → no PageRank/CODEMAP, sets meta derived_dirty = '1' when anything changed
    deadline?: number }               // ms epoch; busy retries stop here and throw IndexBusyError
  // derived.ts
  export function refreshDerived(root: string, store: Store): boolean; // runs computeRanks + writeCodemap if derived_dirty = '1' or CODEMAP.md missing; clears the flag; returns whether it ran
  ```
- New meta written inside the index transaction: `index_started_at` (ms epoch, taken **before** reading any file), `aux_files` (JSON `{path: "size|mtime"}` of every walked config/build file and `.graphtica/rules.yaml`), `branches_at_index` (JSON `{repoPath: branch}`), `bare_conflicts`.
- Move the size/mtime → sha1 comparison and the file reads **into** `store.tx()` (today `indexer.ts:144-171` runs before the tx at `:179`) so a second process sees the first one's hashes and parses nothing.
- Busy handling: if `BEGIN IMMEDIATE` fails with `SQLITE_BUSY` after `busy_timeout`, retry until an optional `opts.deadline` (ms epoch); past it, throw `IndexBusyError` (exported) for the refresher to turn into the ⚠ line.

- [ ] **Step 1: Write failing tests:**
  - `derived:'lazy'` after a change: `CODEMAP.md` bytes unchanged, meta `derived_dirty = '1'`; `refreshDerived` then rewrites it and the CODEMAP fingerprint equals `fingerprint(store)`.
  - `walked` given: no `fs.readdir` of the root happens (spy on `walk` via a stub `WalkResult` that omits a file → that file is removed), result equals a normal run when `walked` is a fresh `walk()`.
  - Two `indexWorkspace` calls racing on the same root after one edit (`Promise.all`): total parsed files across both stats = 1 (`added+changed` summed), final dump equals full.
  - `aux_files`, `branches_at_index`, `index_started_at` present after indexing a workspace with a fake `.git` (`ref: refs/heads/main`).
  - Incremental equals full with `derived:'lazy'` (`expectIncrementalEqualsFull`).
- [ ] **Step 2:** `npx vitest run test/indexer.test.ts -t "P3 indexer options"` → FAIL.
- [ ] **Step 3:** Implement. CLI `index` keeps `derived:'eager'`; CLI `map` and `status` call `refreshDerived` before rendering.
- [ ] **Step 4:** `npm test` → PASS (whole suite: indexer changes touch everything).
- [ ] **Step 5:** Commit `feat(core): lazy rank/codemap and race-safe incremental diff`.

### Task 4: `find_symbol` — exact name first

**Files:**
- Modify: `src/query/find-symbol.ts:29-37`
- Test: `test/query.test.ts`

- [ ] **Step 1: Failing test:** workspace with 40 classes named `RefundXxx` (rank > 0 after an eager index) and a new class `Refund` added with `derived:'lazy'` (rank 0). `findSymbol(store, {query:'Refund'})` first line contains `.Refund ` (exact name); with `query:'com.x.Refund'` the exact FQN is first.
- [ ] **Step 2:** `npx vitest run test/query.test.ts -t "exact name first"` → FAIL.
- [ ] **Step 3:** Order rows: exact `name` or `fqn` match (case-sensitive) first, then the current order (`rank DESC, fqn`). Keep ties sorted with `byCodeUnit`.
- [ ] **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit `fix(query): list exact name matches before rank`.

### Task 5: Pending diff against the index

**Files:**
- Create: `src/core/pending.ts`
- Test: `test/pending.test.ts`

**Interfaces:**
- Consumes: meta `aux_files` (Task 3), `WalkResult` (Task 2).
- Produces:
  ```ts
  export interface PendingChange { path: string; repo: string } // repo = RepoInfo.path owning the file ('' root), '(root)' displayed
  export function diffAgainstIndex(store: Store, walked: WalkResult, candidates?: Iterable<string>): PendingChange[];
  ```
  Sources: missing in DB / gone from disk / size|mtime differ **and** sha1 differs → pending (touched-only files are not). Config/build/rules files: compare with `aux_files`. `candidates` limits the check (manual mode); absent → whole snapshot.

- [ ] **Step 1: Failing tests:** touched file (same content, new mtime) → not pending; edited → pending; deleted → pending; new `application.yml` → pending; edited during a simulated index (mtime after `index_started_at`) → pending; files grouped to the right repo in a two-repo parent.
- [ ] **Step 2:** `npx vitest run test/pending.test.ts` → FAIL.
- [ ] **Step 3:** Implement (read-only; no DB writes).
- [ ] **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit `feat(core): compute changes since last index without writing`.

### Task 6: WorkspaceSnapshot

**Files:**
- Create: `src/core/snapshot.ts`
- Test: `test/snapshot.test.ts`

**Interfaces:**
- Consumes: `walk(root, rules, {under})`, `FileRules` / `fileRules()`, `decideDir` / `decideFile` (Task 2).
- Produces:
  ```ts
  export class WorkspaceSnapshot {
    static async create(root: string, rules: FileRules): Promise<WorkspaceSnapshot>;
    applyPaths(paths: string[]): Promise<void>;  // stat each path; file → upsert/remove by walker rules; dir → rescan(dir); missing dir → drop prefix
    rescan(dirRel: string): Promise<void>;       // re-walk the subtree ('' = everything), replacing its entries and repos
    result(): WalkResult;                        // sorted like walk()
  }
  ```
- Ignore decisions for a single path come from `decideDir`/`decideFile` applied along its ancestor chain with `.gitignore` matchers cached per directory. A path named `.gitignore` → `rescan(dirname)` and drop the cached matchers under it (Review Focus 1). Files over `MAX_FILE_BYTES` go to `skippedLarge`.

- [ ] **Step 1: Failing tests** — invariant: after any sequence, `snapshot.result()` deep-equals a fresh `walk()` (ignoring `mtimeMs` rounding):
  - edit / add / delete a `.java` file; add a file in a new nested directory; delete a directory;
  - rename a package directory (Review Focus 2);
  - add `generated/` to `.gitignore`, then remove it (Review Focus 1);
  - write `app/target/classes/X.class` and `app/target/generated-sources/a/G.java` (Review Focus 4): only the latter appears, `generated: true`;
  - add a linked worktree dir → not included;
  - 3 MB `.java` → `skippedLarge`.
- [ ] **Step 2:** `npx vitest run test/snapshot.test.ts` → FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit `feat(core): incremental in-memory workspace snapshot`.

### Task 7: Refresher (event-source independent)

**Files:**
- Create: `src/core/freshness/source.ts`, `src/core/freshness/refresher.ts`, `src/core/freshness/config.ts`
- Test: `test/refresher.test.ts`

**Interfaces:**
- Consumes: `WorkspaceSnapshot` (Task 6), `indexWorkspace({walked, derived:'lazy', deadline})`, `IndexBusyError`, `refreshDerived` (Task 3), `diffAgainstIndex` (Task 5), `lockPath` (Task 1).
- Produces:
  ```ts
  // source.ts
  export type WatchState = { kind: 'ok' } | { kind: 'off' } | { kind: 'degraded'; reason: string };
  export interface ChangeSink { path(rel: string): void; rescan(dirRel: string): void }
  export interface ChangeSource { start(root: string, repos: RepoInfo[], sink: ChangeSink): Promise<void>; updateRepos(repos: RepoInfo[]): void; stop(): void; state(): WatchState }
  export class NoWatchSource implements ChangeSource {}           // state 'off'
  // config.ts
  export type Freshness = 'auto' | 'manual';
  export function readFreshnessConfig(root: string): Freshness | null; // <root>/.graphtica/config.json {"freshness": ...}; invalid → null
  // refresher.ts
  export interface RefresherOptions { mode: Freshness; profile?: string; source: ChangeSource;
    quietMs?: number; maxSettleMs?: number /*200*/; maxWaitMs?: number /*10000*/;
    now?: () => number; sleep?: (ms: number) => Promise<void> }
  export class Refresher {
    constructor(root: string, opts: RefresherOptions);
    start(): void;                         // async init in background: snapshot + (auto) indexWorkspace derived:'eager'; (manual) nothing written
    beforeTool(): Promise<string[]>;       // warning lines to prefix the answer ([] = fresh)
    fullCheck(): Promise<void>;            // snapshot.rescan('') then beforeTool semantics (used by status and when source state ≠ ok)
    header(): string;                      // 'freshness: auto   watch: ok'
    pendingByRepo(): Map<string, number>;
    stop(): void;
  }
  ```
- `beforeTool` algorithm (spec §5.1 step 3):
  1. Await the start promise (bounded by `maxWaitMs`).
  2. Settle: yield once (`setImmediate`), then wait until no event for `quietMs`, total ≤ `maxSettleMs`.
  3. If source state ≠ `ok` → `snapshot.rescan('')` for every call (spec step 4).
  4. **auto:** swap out `{paths, rescans}` for fresh empty sets; if both empty → `[]`. Wait while any touched repo's `lockPath(gitDir)` exists (poll 50 ms). Apply to snapshot, `indexWorkspace(root, {walked: snapshot.result(), derived:'lazy', profile, deadline})`. On timeout / `IndexBusyError` / error: merge the taken sets back and return `[⚠ index is updating (N files pending) — results may be outdated]`.
  5. **manual:** apply candidate paths/rescans to the snapshot (stat only), `pending = diffAgainstIndex(store, snapshot.result(), candidates)`; keep only those as the new pending set; non-empty → `[⚠ N files changed since last index (<repo>, …) — run \`graphtica index\`]` (repos sorted, at most 3 then `…`).

- [ ] **Step 1: Failing tests** with a fake `ChangeSource` (test pushes events) and injected `now`/`sleep`:
  - auto: edit file + push event → `beforeTool()` returns `[]` and `find_symbol` sees the new method.
  - auto: event pushed *during* the settle window (after `beforeTool` starts) is included.
  - auto: event pushed while `indexWorkspace` runs is processed on the next call, not lost.
  - auto: `index.lock` present → waits; removed after 100 ms → updates; never removed → returns the exact ⚠ updating line after `maxWaitMs`, and the next call (lock gone) updates.
  - auto: no tool call for a burst of 50 events → `indexed_at` unchanged and `CODEMAP.md` unchanged (no background work).
  - manual: edit → exact ⚠ line naming the repo; touch only → no line; CLI-style `indexWorkspace(root)` run → line gone; edit during that run (mtime after `index_started_at`) → line stays.
  - `NoWatchSource` → header `freshness: auto   watch: off`; an edit with no event is still seen (rescan per call).
  - `readFreshnessConfig` reads `manual`; garbage JSON → `null`.
- [ ] **Step 2:** `npx vitest run test/refresher.test.ts` → FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit `feat(core): lazy refresher with auto and manual freshness`.

### Task 8: FsChangeSource (real watchers)

**Files:**
- Create: `src/core/freshness/fs-source.ts`
- Test: `test/fs-source.test.ts` (integration; `{ timeout: 20000 }`)

**Interfaces:**
- Consumes: `ChangeSource`/`ChangeSink` (Task 7), `RepoInfo`, `FileRules`, `decideDir` / `decideFile` (Task 2).
- Produces: `export class FsChangeSource implements ChangeSource { constructor(opts?: { platform?: NodeJS.Platform }) }` and the pure helper `export function normalizeEvent(root: string, watchedDir: string, filename: string | Buffer | null): { path: string } | { rescan: string }`.
- Rules (spec §5.1 step 2, "[call] watcher requirement"):
  - darwin/win32: one `fs.watch(root, {recursive: true})`; drop events under ignored dirs via the snapshot's decisions; drop `/.git/` paths (handled by git watchers).
  - linux: one non-recursive `fs.watch` per directory the walker enters (never in `target/` except generated-sources, `node_modules/`, `.git/`, ignored dirs); a new directory event → `rescan(dir)` + start watching it.
  - git watchers: non-recursive `fs.watch(gitDir)` per repo (watch the directory, not the files — git replaces `index` by rename); filenames `HEAD`, `index` → `rescan(repo.path)`.
  - `filename === null` or watcher `error` event (overflow) → `rescan(<repo of watchedDir>)`; inability to create watchers (EMFILE/ENOSPC/network drive) → state `degraded` with the error code as reason, keep running.
  - `normalizeEvent`: backslashes → `/`, absolute → relative, case-only renames handled by rescan of the parent dir (Review Focus 3).

- [ ] **Step 1: Failing tests:**
  - `normalizeEvent` table: `('C:\\ws', 'C:\\ws', 'svc\\src\\A.java')` → `{path:'svc/src/A.java'}`; `null` → `{rescan: <repo>}`.
  - Real watcher on a tmp workspace: modify / add / delete a file, create a new dir with a file, delete a dir → sink receives each (poll up to 5 s).
  - Writes in `node_modules/x.java`, `app/target/classes/A.java`, a gitignored file → no sink call within 500 ms.
  - Writing `<repo>/.git/HEAD` → `rescan(repoPath)`.
  - linux only (`it.runIf(process.platform === 'linux')`): no watcher handle is created for `node_modules` (inspect an injectable `watchFn` spy).
- [ ] **Step 2:** `npx vitest run test/fs-source.test.ts` → FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run → PASS (run twice to catch flakiness).
- [ ] **Step 5:** Commit `feat(core): fs and git watchers that only record changes`.

### Task 9: MCP server and CLI wiring, status table

**Files:**
- Modify: `src/mcp/server.ts`, `src/cli/main.ts`, `src/query/status.ts`
- Test: `test/freshness-mcp.test.ts`, update `test/mcp.test.ts` (remove the `minRefreshIntervalMs` test)

**Interfaces:**
- Consumes: `Refresher`, `FsChangeSource`, `NoWatchSource`, `readFreshnessConfig` (Tasks 7–8), `resolveRoot` (Task 2), `refreshDerived` (Task 3), `readBranch` (Task 1).
- Produces:
  ```ts
  export interface McpOptions { profile?: string; freshness?: Freshness; watch?: boolean /* default true */; source?: () => ChangeSource /* tests */ }
  export function status(root: string, store: Store, extra?: { header?: string; pendingByRepo?: Map<string, number> }): string;
  ```
- Server: `Map<root, Refresher>`. The refresher for the start dir's root is created and `start()`ed right after `server.connect()` returns (spec §5.1 step 1 — the startup incremental index runs without blocking the handshake); other roots get one lazily on their first tool call. Every tool: `lines = await refresher.beforeTool()`, answer = `[...lines, toolText].join('\n')`. `status` tool: `await refresher.fullCheck()` then `refreshDerived` then `status(...)` with `header` + pending. No index.db → hint text; once it exists, the next call creates the refresher (Review Focus 5).
- CLI: `graphtica mcp [dir] --freshness <auto|manual> --no-watch`; `graphtica status` computes `diffAgainstIndex(store, await walk(...))` for the repos table.
- Status repos table (spec §5.9), appended after the existing lines:
  ```
  freshness: auto   watch: ok
  repos:
    order-service   feat-x   3 files changed since last index
    user-service    main     up to date
    (root)          -        up to date
  ```
  Branch from `readBranch(repo.gitDir)`; non-git root → `-`; if `branches_at_index[repo]` differs → append `(indexed on <branch>)`. CLI omits the `freshness` line.

- [ ] **Step 1: Failing tests** (InMemoryTransport like `test/mcp.test.ts`, fake source via `opts.source`):
  - edit a file, push the event, call `find_symbol` immediately → new method present; no `⚠` line.
  - `freshness:'manual'` → answer starts with the exact manual ⚠ line; after `indexWorkspace(root)` → gone.
  - `status` tool output contains `freshness: auto   watch: ok`, `repos:`, and a `feat-x` branch line for a fake `.git`; after switching `HEAD` to `main` with no index run in manual mode → `(indexed on feat-x)`.
  - `status` rewrites a stale CODEMAP (codemap line `fresh` afterwards); other tools never touch `CODEMAP.md`.
  - server started on a root with `.graphtica/` but no `index.db` → hint; `indexWorkspace(root)`; next call answers (Review Focus 5).
  - Real git (`it.skipIf(!hasGit)`): copy `spring-micro`, `git init`/commit, create branch with an edited controller, `git checkout` it with the real `FsChangeSource` → `endpoint` reflects the branch; `git checkout -` → back; `dumpConcepts` equals a full index each time.
  - CLI `status` prints the repos table (`test/cli.test.ts`).
- [ ] **Step 2:** `npx vitest run test/freshness-mcp.test.ts` → FAIL.
- [ ] **Step 3:** Implement; delete `minRefreshIntervalMs`.
- [ ] **Step 4:** `npm test` → PASS.
- [ ] **Step 5:** Commit `feat(mcp): answer from a fresh index on every tool call`.

### Task 9a: Session folder per tool call (`cwd` argument, MCP roots)

Review S1 (`docs/superpowers/reviews/2026-12-01-p3-overall-review.md`): a subagent with `isolation: worktree`, or a session moved into a worktree, shares the server started at the main checkout. Without this task it gets the main checkout's map with no warning. P3a only **detects** this and answers with the worktree message; P3b (spec §6.7) answers from an overlay index instead.

**Files:**
- Create: `src/core/session.ts`
- Modify: `src/mcp/server.ts` (every tool schema + `withStore`), `src/query/status.ts` (session line)
- Test: `test/session.test.ts`, `test/freshness-mcp.test.ts`

**Interfaces:**
- Consumes: `resolveRoot`, `WorktreeError` (Task 2); `Map<root, Refresher>` (Task 9).
- Produces:
  ```ts
  export type FolderSource = 'cwd' | 'roots' | 'server start';
  export interface SessionFolder { dir: string; source: FolderSource; rootsSupported: boolean }
  export class SessionTracker {
    constructor(startDir: string, server: Server);   // Server = McpServer.server (low-level SDK server)
    attach(): void;                                  // after connect: if the client declared `roots`, call listRoots() and subscribe to notifications/roots/list_changed
    folder(cwdArg?: string): SessionFolder;          // cwd arg (relative → resolved against startDir) → first file:// root → startDir
  }
  export function sessionLine(f: SessionFolder): string; // exact strings from Global Constraints
  ```
- Every tool input schema gets `cwd: z.string().optional().describe('Absolute path of the folder you work in. Pass it when you work inside a git worktree, e.g. as a subagent.')`. `withStore` uses `resolveRoot(tracker.folder(args.cwd).dir)`: `WorktreeError` / `NoRootError` → message text (no refresher created); a different root than the start root → its refresher from the `Map` (created lazily as in Task 9).
- Roots are cached; `list_changed` refreshes the cache asynchronously, and a tool call that arrives during the refresh awaits it (bounded by 2 s, then the old value is used). Several roots → the first one (spec §6.7).
- `status` output starts with `sessionLine(...)`.

- [ ] **Step 1: Failing tests** (InMemoryTransport; client created with `capabilities: { roots: { listChanged: true } }` and a `ListRootsRequestSchema` handler; fake `.git` layouts as in Task 2):
  - server started at the root, client root = `file://<root>/order-service` → `find_symbol` answers normally; `status` first line `session folder: <…>/order-service (roots)`.
  - client changes its root to the worktree `parent/order-service-task1` and sends `notifications/roots/list_changed` → the next `find_symbol` returns exactly the `WorktreeError` message.
  - client without roots capability: `find_symbol` with `cwd` = the worktree → `WorktreeError` message; without `cwd` → normal answer; `status` line ends with `(client did not report roots)`.
  - `cwd` wins over roots; relative `cwd` resolves against the start dir.
  - `listTools()`: every tool's input schema has an optional `cwd` property.
- [ ] **Step 2:** `npx vitest run test/session.test.ts test/freshness-mcp.test.ts` → FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** `npm test` → PASS. Manually in Claude Code on this machine: start a subagent with `isolation: worktree` that calls `find_symbol` with and without `cwd`; note whether Claude Code sends roots / `list_changed`, and the result, in the PR (spec §6.7 asks for this).
- [ ] **Step 5:** Commit `feat(mcp): detect a worktree session folder on every tool call`.

### Task 10: Perf harness and framework-stage cost

**Files:**
- Create: `bench/perf/gen.ts`, `bench/perf/run.ts`; `package.json` script `"bench:perf": "node --import tsx bench/perf/run.ts"`
- Modify: `src/framework/engine.ts` (Runner), `src/framework/values.ts` (`resolveArg`), `src/core/indexer.ts` (framework skip)
- Test: `test/review-fixes.test.ts` (new incremental-equals-full cases), `test/framework-runtime.test.ts`

**Interfaces:**
- Produces: `generateWorkspace(dir: string, o: { services: number; filesPerService: number }): void` (Spring services with controllers, Feign clients, Kafka, plain DTO/util classes; deterministic); `run.ts` prints a markdown table: scenario | ms (median of 5) for: cold index, no-op `beforeTool`, method-body edit in a `@Service` class (**F3a**, the number compared with the target), method-body edit in a `@RestController` (informational), method-body edit in a plain util class (informational, shows the lever-3 skip), add `@PostMapping` (F3b), edit `application.yml` (F3b), branch switch simulated by rewriting 200 files. Review S2: most edited Spring files carry annotations, so the plain-class number alone would overstate F3a.
- Framework-stage levers, in order; measure after each and stop when F3a/F3b are met:
  1. `Runner` built once per plugin per run, not per plugin × module.
  2. `resolveArg` memoizes the enclosing-type chain per `srcSymbolId` within one `runFrameworks` call.
  3. Skip `runFrameworks` when **all** of: module graph unchanged, `framework_fp` unchanged, every deleted/changed file had **no** row in `endpoints`/`remote_calls`/`channels`/`entities`/`tags` and no `@SpringBootApplication`, and every added/changed file's new data has no annotations, no constants, and no refs with `receiver_type` outside `java.*`. (Cascades would otherwise lose concept rows; re-pointing rows is out of scope → backlog if targets are missed.)

- [ ] **Step 1:** Write `gen.ts` + `run.ts`; run `npm run bench:perf` and paste the baseline table into the PR description draft.
- [ ] **Step 2: Failing tests** for lever 3: incremental-equals-full over `dumpConcepts()` for (a) body edit of a plain util class (skip taken — assert via a `runFrameworks` call counter), (b) body edit of a `@Service` class (not skipped), (c) adding a `KafkaTemplate.send` call to a plain class (not skipped), (d) deleting a controller.
- [ ] **Step 3:** `npx vitest run test/review-fixes.test.ts` → FAIL (counter assertion).
- [ ] **Step 4:** Implement levers 1–3.
- [ ] **Step 5:** `npm test` → PASS; `npm run bench:perf` → record the final table. Then, with the numbers:
  - `@Service` body edit ≥ 300 ms → backlog item "lever 4: when a changed file's framework projection (annotations, constants, refs with non-`java.*` `receiver_type` / `args_json`, keyed by FQN) is unchanged, re-point concept rows to the new symbol ids by FQN and shift their `line` instead of rerunning the framework stage; needs incremental-equals-full over `dumpConcepts()`".
  - F3b missed → backlog item with the numbers.
  - branch switch > 3 000 ms → backlog item "content-addressed parse cache keyed by sha1 (P3 spec §4.3 C)".
- [ ] **Step 6:** Commit `perf: faster framework stage and skip it when inputs are unchanged`.

### Task 11: npm packaging without install scripts

**Files:**
- Modify: `package.json`, `src/core/version.ts`, `src/lang/java/parser.ts:8-13`, `scripts/copy-assets.mjs`
- Create: `README.md` sections (install, init/index, setup, freshness modes, worktree limitation), `LICENSE` if missing
- Test: `test/package.test.ts`

**Interfaces:**
- `package.json`: `version` `0.3.0`; `tree-sitter-java` → `devDependencies`; `files`: `["dist", "README.md", "LICENSE"]`; `scripts.prepublishOnly`: `"npm run build && npm test"`.
- Build copies `node_modules/tree-sitter-java/tree-sitter-java.wasm` and its `LICENSE` to `dist/grammars/` (`tree-sitter-java.wasm`, `tree-sitter-java.LICENSE`).
- `parser.ts`: load `new URL('../../grammars/tree-sitter-java.wasm', import.meta.url)` when that file exists (dist), else `require.resolve('tree-sitter-java/tree-sitter-java.wasm')` (source/tests).

- [ ] **Step 1: Failing tests:**
  - `GRAPHTICA_VERSION === pkg.version === '0.3.0'`.
  - No package in `dependencies` (transitively, via `npm ls --omit=dev --all --json` + each `package.json`) has `scripts.install|preinstall|postinstall`.
  - After `npm run build`: `dist/grammars/tree-sitter-java.wasm` exists; `npm pack --dry-run --json` file list contains it and `dist/cli/index.js`, no `test/`.
  - `it.runIf(process.env.GRAPHTICA_E2E)`: `npm pack` → install the tarball into a tmp dir with and without `--ignore-scripts` → `node_modules/.bin/graphtica init/index/status` on a copy of `java-basic` succeeds.
- [ ] **Step 2:** `npx vitest run test/package.test.ts` → FAIL.
- [ ] **Step 3:** Implement; write README sections.
- [ ] **Step 4:** `npm run build && npx vitest run test/package.test.ts` and `GRAPHTICA_E2E=1 npx vitest run test/package.test.ts` → PASS.
- [ ] **Step 5:** Commit `build: ship the Java grammar wasm and drop install-script deps`.

### Task 12: Agent guidance, Claude Code plugin

**Files:**
- Create: `src/agent/guidance.ts`, `scripts/gen-agent-files.mjs`, `plugin/.claude-plugin/plugin.json`, `plugin/.mcp.json`, `plugin/skills/graphtica/SKILL.md` (generated, committed), `.claude-plugin/marketplace.json`
- Modify: `src/mcp/server.ts` (pass `instructions`)
- Test: `test/setup.test.ts` (drift section), `test/mcp.test.ts` (instructions)

**Interfaces:**
- Produces:
  ```ts
  export const GUIDANCE_BODY: string;            // markdown, the single source (spec §5.6)
  export function skillMarkdown(): string;        // frontmatter (name: graphtica, description) + GUIDANCE_BODY
  export function agentsBlock(): string;          // '<!-- graphtica:start -->\n' + short body + '\n<!-- graphtica:end -->'
  export function serverInstructions(): string;   // ≤ 600 chars plain text, sent as MCP `instructions` at handshake
  ```
- `createMcpServer` passes `{ instructions: serverInstructions() }` as the `McpServer` options (review S3): an agent connected with only `claude mcp add` or a Codex `config.toml` entry — no plugin, no skill, no AGENTS.md block — still learns how to use the tools. Content, in this order: call `status` first, then read `CODEMAP.md`; use `find_symbol` / `endpoint` / `symbol_context` / `callers` before grep or reading files; `impact` after editing; pass `cwd` when working in a git worktree; a `⚠` first line means the answer may be outdated (manual mode: run `graphtica index`).
- Guidance content (spec §5.5, §15): call `status` once at session start, **then** read `CODEMAP.md` (status refreshes it; never `@`-import `CODEMAP.md` from `CLAUDE.md` / `AGENTS.md`, since an import is read before the server has refreshed it); use `endpoint` / `symbol_context` / `find_symbol` before reading files; `search scope=code` instead of grep for code; `impact` after editing; grep stays for text/config; Graphtica only reads code; in `auto` nothing to do to refresh; on a `⚠ … run graphtica index` line run `graphtica index` (or `npx graphtica@0.3.0 index`); a `⚠ index is updating` line means retry shortly; when working in a git worktree pass `cwd` (Task 9a); when handing code work to a subagent, put the Graphtica rule in its prompt ("use the graphtica tools before grep/reading files; pass `cwd` if you work in a worktree") — idea taken from graphify's always-on block, review §6.3; optional: delegate broad multi-tool exploration to a subagent.
- `.mcp.json`: `{"mcpServers":{"graphtica":{"command":"npx","args":["-y","graphtica@0.3.0","mcp"]}}}`. **Verify on Windows native** whether Claude Code needs `cmd /c` for `npx` (spec §5.5); if yes, pick a cross-platform form (e.g. `command: "node"` with a launcher in the plugin, or require a global install) and record the reason in the PR.
- Manifests: follow the current Claude Code plugin/marketplace docs (check them; fields not invented). No `hooks/`.

- [ ] **Step 1: Failing tests:** `plugin/skills/graphtica/SKILL.md` equals `skillMarkdown()` byte-for-byte (drift test); `.mcp.json` version equals `package.json` version; `plugin/hooks` does not exist; guidance contains `status`, `CODEMAP.md`, `search scope=code`, `impact`, `graphtica index`, `cwd`, `subagent`; in `GUIDANCE_BODY` and `serverInstructions()` the first `status` comes before the first `CODEMAP.md`; `agentsBlock()` does not contain `@CODEMAP`; `serverInstructions().length <= 600`; in `test/mcp.test.ts`, `client.getInstructions()` equals `serverInstructions()`.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement; `scripts/gen-agent-files.mjs` writes SKILL.md from the built `dist/agent/guidance.js` (run in `npm run build`).
- [ ] **Step 4:** Run → PASS. Manually: `claude plugin` install from the local marketplace on this Windows machine, open a session in a copy of `spring-micro`, call `status`; note the result in the PR. If Codex is available, check whether it shows the MCP `instructions` to the model and note it in the PR.
- [ ] **Step 5:** Commit `feat(plugin): Claude Code plugin with the Graphtica skill`.

### Task 13: `graphtica setup claude|codex`

**Files:**
- Create: `src/cli/setup.ts`
- Modify: `src/cli/main.ts`
- Test: `test/setup.test.ts`

**Interfaces:**
- Consumes: `agentsBlock()` (Task 12).
- Produces:
  ```ts
  export function setupText(agent: 'claude' | 'codex', root: string): string;
  export function upsertMarkedBlock(existing: string | null, block: string): string; // replaces between markers or appends with one blank line; never touches bytes outside
  ```
- `setup claude` prints: plugin install commands, the `claude mcp add graphtica -- npx -y graphtica@0.3.0 mcp` alternative, and the block for `CLAUDE.md`. `setup codex` prints a `[mcp_servers.graphtica]` TOML snippet for `~/.codex/config.toml` and the block for `AGENTS.md`. Default: print only. `--write` (+ `--yes` to skip the prompt): upsert into `<root>/AGENTS.md` (codex) or `<root>/CLAUDE.md` (claude); a missing file is created only after confirmation; non-TTY without `--yes` → print and write nothing. No `codex/` directory (spec §5.6, builder choice: `setup codex` is enough).

- [ ] **Step 1: Failing tests:** `upsertMarkedBlock(null, b)` → `b + '\n'`; existing text without markers → original bytes unchanged + `\n` + block; with markers (CRLF file) → only the inside replaced, everything else byte-identical; two runs idempotent. CLI `setup codex` without `--write` leaves the dir unchanged; `--write --yes` writes `AGENTS.md`.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit `feat(cli): setup claude|codex with marker-bounded guidance`.

### Task 14: Backlog fixes — framework

**Files:**
- Modify: `src/framework/values.ts` (`serviceForUrl`), `src/core/linker.ts`, framework plugins / `src/core/framework.ts` (test-source skip), `src/query/endpoint.ts`, `src/query/impact.ts`, `src/query/service-map.ts`, `src/framework/config.ts`
- Test: `test/backlog-p3.test.ts`

One failing test per item (backlog §1 "Minor review findings" 1–4), then the fix:
- [ ] **Step 1:** Tests:
  1. `spring.application.name: USER-SERVICE` + Feign `name = "user-service"` → linked (case-insensitive on both sides).
  2. `@RestController` under `svc/src/test/java/...` and root-module `src/test/java/...` → no endpoint, no service (`('/' + path).includes('/src/test/')`).
  3. producer `orders-{*}` and consumer `orders-{*}` → not joined at full confidence in `endpoint`, `impact`, `service_map` (shown with `~` or not joined; pick `~`, matching the `~` convention).
  4. same key in `application.yml` and `application.properties` → `.properties` value wins.
  Plus incremental-equals-full over `dumpConcepts()` for 1, 2 and 4.
- [ ] **Step 2:** `npx vitest run test/backlog-p3.test.ts` → FAIL (4 tests).
- [ ] **Step 3:** Implement the four fixes.
- [ ] **Step 4:** `npm test` → PASS.
- [ ] **Step 5:** Commit `fix(framework): host case, test sources, partial channel names, properties precedence`.

### Task 15: Backlog fixes — queries and CODEMAP

**Files:**
- Modify: `src/query/module-overview.ts`, `src/core/codemap.ts` (`fingerprint`)
- Test: `test/backlog-p3.test.ts`

- [ ] **Step 1:** Tests: (5) two modules named `common` → `module_overview module=common` lists both candidate paths and asks to pass `path`; (6) edit only `application.yml` without indexing → `codemapState` is `stale` (fingerprint includes `aux_files`/`framework_fp`).
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** `npm test` → PASS.
- [ ] **Step 5:** Commit `fix(query): show module ambiguity; codemap fingerprint covers config`.

### Task 16: Docs, spec edits, final verification

**Files:**
- Modify: `docs/superpowers/specs/2026-11-30-graphtica-design.md` (§7.4, §13, §15 per P3 spec §9), `docs/backlog.md`, `CLAUDE.md` (MCP server line → refresher; P3a done), `README.md`

- [ ] **Step 1:** Edit the base spec: §13 two modes + git watcher + no hooks + F3a/F3b, worktree → P3 spec; §15 plugin has no hooks; §7.4 linked-worktree rule.
- [ ] **Step 2:** Backlog: delete the six "Minor review findings" and the "Performance — P3" section (replace with measured numbers and any leftover item from Task 10); add P3b items still open (overlay index; answering from the overlay when `cwd` / roots point at a worktree — detection already ships in Task 9a).
- [ ] **Step 3:** Run the whole suite and build: `npx tsc --noEmit && npm test && npm run build` → all PASS.
- [ ] **Step 4:** Manual end-to-end (spec §8.3, P3a part) on a scratch copy of `spring-micro` with `node dist/cli/index.js`: init → index → `mcp` via the plugin in Claude Code; edit a file and ask for `callers` → fresh; `git checkout` another branch → fresh; open a second session on the same root → no errors; create a worktree → worktree message, both when a session opens in it and when a subagent with `isolation: worktree` calls a tool. Record results in the PR.
- [ ] **Step 5:** Commit `docs: P3a spec, backlog and README updates`; push `feat/p3a-freshness`; open the PR with the perf table and the Windows/plugin findings.
