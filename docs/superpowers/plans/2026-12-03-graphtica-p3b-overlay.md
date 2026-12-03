# Graphtica P3b — Worktree Overlay Index Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** An agent working in a linked git worktree W of a repo R gets answers from an overlay index: the main workspace with R's files replaced by W's. It never gets the main checkout's map and never sees the "worktree support is coming" message.

**Architecture:** A new value `Workspace` (`src/core/workspace.ts`) replaces the bare `root: string` wherever the code turns a stored path into a disk path, or picks where `index.db` / `CODEMAP.md` live. For the main index it behaves exactly as today. An overlay workspace keeps stored paths relative to the main root, maps the `mount` subtree to W on disk, and keeps its data in `<root>/.graphtica/worktrees/<key>/`. The walker, snapshot, watcher, indexer, framework config, search and output paths all go through it. The MCP server holds one refresher per workspace and stops idle ones.

**Tech Stack:** TypeScript, Node ≥ 22.13 (`node:sqlite`), vitest, web-tree-sitter, `@modelcontextprotocol/sdk`.

**Spec:** `docs/superpowers/specs/2026-12-01-graphtica-p3-design.md` §6, §8.2, §8.3 (P3 spec), on top of `docs/superpowers/specs/2026-11-30-graphtica-design.md`. Also read `docs/backlog.md` and `CLAUDE.md`.

## Global Constraints

- Anti-goal A1: a confident wrong edge is worse than a missing one. A session inside W never gets an answer computed from R's main checkout (spec §2 "Thất bại nếu").
- **Nothing is ever written inside W** (spec §6.3 step 4): no `.graphtica/`, no `CODEMAP.md`, no `.gitignore` edit.
- Stored paths stay relative to the **main root**, with `/` separators, also in overlays (spec §6.2). Line numbers are 1-based.
- Incremental must equal full. For overlays, "overlay = full" means the overlay DB equals a from-scratch index of a physically composed workspace (spec §8.2).
- Overlay key = `<basename(W)>-<first 6 hex chars of sha1(abs W)>`. W is normalised first: `path.resolve`, `/` separators, lower-cased on win32 (spec §6.3 step 3).
- Idle overlay refresher is stopped after `600_000` ms (10 min) without a tool call (spec §6.7).
- Output stays plain text, `path:line`, max 30 lines via `truncate()`, `~` when confidence < 1.
- No native modules, no git binary at runtime. Git metadata is read through `src/core/git.ts`.
- Sort with `byCodeUnit`. No backtracking-prone regexes (Sonar).
- Bump `SCHEMA_VERSION` only if `schema.sql` changes (this plan does not change it).
- Work on branch `feat/p3b-overlay`, one PR into `main`. Use conventional commit prefixes and end every commit with the `Co-Authored-By` trailer.

## Review Focus

1. **The same W reached through a different path spelling** (`D:\wt\x` vs `d:/wt/x/`, trailing slash, `cwd` relative to the start dir) must map to one overlay key, not two DBs. The test is in Task 2.
2. **Two processes opening the same new overlay at once** (CLI `index` in W while the MCP server starts there) must leave one valid DB, with no half-copied file and no error. The test is in Task 4.
3. **An edit in another service while an overlay is in use** must show up in the overlay's next answer. Each index keeps itself fresh (spec §6.4); the main index is never pushed into it. The test is in Task 5.
4. **A file deleted in W that still exists in R's main checkout**, and a file that exists only in W, must be absent from the overlay and present in it, respectively. W's own `.gitignore` decides what is ignored under the mount. These are covered by the "overlay = full" fixture in Task 4.
5. **W deleted (`git worktree remove`) while a server still points at it** must not crash. The next call gets the no-root hint, and the next run at the main root prunes the overlay. The test is in Task 8.

---

## File Structure

| File | Responsibility |
|---|---|
| `src/core/workspace.ts` (new) | `Workspace` / `Overlay` types, `mainWorkspace`, `overlayKey`, `indexDbPath`, `codemapPath`, `diskPath`, `storedPath`, `toWorkspace`, `PathView` / `pathView` |
| `src/core/root.ts` | `resolveWorkspace()` replaces `resolveRoot()`; `WorktreeError` is removed; `init` refuses inside a linked worktree |
| `src/core/overlay.ts` (new) | `ensureOverlay`, `readOverlayMeta`, `listOverlays`, `pruneOverlays` |
| `src/core/walker.ts`, `src/core/snapshot.ts` | walk / patch the composed tree (mount → W) |
| `src/core/indexer.ts`, `pending.ts`, `derived.ts`, `codemap.ts`, `modules.ts`, `framework.ts`, `src/framework/config.ts` | take `Workspace` and read through `diskPath`; DB and CODEMAP paths come from `indexDbPath` / `codemapPath` |
| `src/core/freshness/fs-source.ts`, `refresher.ts`, `source.ts` | watch the root and W; the refresher is keyed by workspace |
| `src/core/store/store.ts` | schema-version policy (Task 1); `Store.view: PathView` |
| `src/query/*.ts` | print stored paths through `store.view.show`; parse path inputs through `store.view.toStored` |
| `src/mcp/server.ts`, `src/mcp/session.ts`, `src/cli/main.ts` | pick main or overlay per call; idle stop; status header; CLI in W |
| `src/agent/guidance.ts` | worktree / status wording |
| `test/overlay-*.test.ts` (new), `test/helpers.ts` | overlay tests and `dumpIndexDb` |

---

### Task 1: Schema-version policy (backlog decision, needs the user's OK before you start)

The backlog says this must be decided before P3b: today `openStore` deletes the DB on any version mismatch, so two Graphtica versions delete each other's index. **Recommended policy** (confirm with the user):

- Stored version **older** than the code: delete the DB and rebuild, as today.
- Stored version **newer** than the code: throw `IndexVersionError`, with the message `Index at <path> was built by a newer Graphtica (schema N); upgrade graphtica or delete .graphtica/.` and leave the DB alone.

**Files:**
- Modify: `src/core/store/store.ts:22-37`
- Modify: `src/mcp/server.ts`, `src/cli/main.ts`: print the message as a hint, like `NoRootError`.
- Test: `test/store.test.ts`

**Interfaces:**
- Produces: `class IndexVersionError extends Error { readonly stored: number }`, exported from `store.ts`.

- [ ] **Step 1: Write the failing tests** `older schema is rebuilt` (set meta `schema_version` to `String(SCHEMA_VERSION - 1)`, then reopen: the tables are empty and the version is current) and `newer schema is refused, not deleted` (set it to `String(SCHEMA_VERSION + 1)`, then reopen: `IndexVersionError` is thrown, and the file still contains the row inserted before).
- [ ] **Step 2: Run** `npx vitest run test/store.test.ts` and check that the newer-schema test FAILS (today the DB is deleted).
- [ ] **Step 3: Implement** it in `openStore`: compare `Number(v)` with `SCHEMA_VERSION`. The MCP `rootOrHint` and the CLI catch `IndexVersionError` and print `e.message`.
- [ ] **Step 4: Run** `npx vitest run test/store.test.ts test/mcp.test.ts` and check that it passes.
- [ ] **Step 5: Remove** the `openStore` bullet from `docs/backlog.md` §1 "P3a leftovers", then commit `fix(store): refuse an index built by a newer schema instead of deleting it`.

### Task 2: `Workspace` and workspace resolution

**Files:**
- Create: `src/core/workspace.ts`
- Modify: `src/core/root.ts`: replace `resolveRoot` / `requireRoot` / `WorktreeError` with `resolveWorkspace`. Keep `findRoot`, `NoRootError`, `initRoot`, `dbPath`.
- Modify: `src/cli/main.ts` (`init`)
- Test: `test/workspace.test.ts` (new); update `test/root.test.ts` and `test/worktree.test.ts`, which assert the old message.

**Interfaces:**
- Produces:
  ```ts
  export interface Overlay {
    key: string;          // overlayKey(worktree)
    worktree: string;     // absolute W
    repo: string;         // absolute main checkout of R
    mount: string;        // stored path of R's main checkout, '' = the root itself
    dir: string;          // absolute <root>/.graphtica/worktrees/<key>
  }
  export interface Workspace { root: string; overlay: Overlay | null }
  export function mainWorkspace(root: string): Workspace;
  export function overlayKey(worktreeAbs: string): string;
  export function indexDbPath(ws: Workspace): string;   // main: dbPath(root); overlay: <dir>/index.db
  export function codemapPath(ws: Workspace): string;   // main: <root>/CODEMAP.md; overlay: <dir>/CODEMAP.md
  export function toWorkspace(x: string | Workspace): Workspace;
  // root.ts
  export function resolveWorkspace(startDir: string): Workspace; // throws NoRootError
  ```
- `resolveWorkspace` walks up from `startDir`:
  - A dir with `.graphtica/` gives the main workspace.
  - A linked worktree with `mainWorktree !== null` gives an overlay: `root = findRoot(mainWorktree)`, `mount = relative(root, mainWorktree)` with `/`. If there is no root, it throws `NoRootError`.
  - A worktree of a **bare** repo (`mainWorktree === null`) is walked past like a plain dir, so the P3a rule holds: the single checkout under the root is part of the main index. Bare repos with several checkouts get no overlay; add a backlog line saying so.
- `init` inside a linked worktree with a main checkout exits 1 with `This folder is a git worktree of <repo>; run graphtica in <root> — worktrees get their own overlay index automatically.` (nothing is written in W).

- [ ] **Step 1: Write the failing tests** in `test/workspace.test.ts`, using fake `.git` trees as in `test/worktree.test.ts` `parentWorkspace()`:
  - `worktree inside the parent → overlay`: `ws.overlay.mount === 'order-service'`, `ws.root === parent`, `ws.overlay.dir === <parent>/.graphtica/worktrees/<key>`.
  - `worktree outside the parent` (`<tmp>/wt/order-task1` whose gitdir points into `parent/order-service/.git/worktrees/...`) gives the same root and the same mount.
  - `monolith`: the root itself is the repo, and its worktree is elsewhere, so `mount === ''`.
  - `.claude/worktrees/x` of the parent repo gives `mount === ''`.
  - `start dir deep inside W` (`W/src/main/java`) gives the same workspace as W.
  - `overlayKey` is equal for `D:\\wt\\X`, `d:/wt/X/` on win32 (use `it.runIf(process.platform === 'win32')`). On every platform it matches `/^X-[0-9a-f]{6}$/`.
  - `bare repo, one checkout under the root` gives the main workspace.
  - `no .graphtica above R's main checkout` throws `NoRootError`.
- [ ] **Step 2: Run** `npx vitest run test/workspace.test.ts` and check that it FAILS (module missing).
- [ ] **Step 3: Implement** `workspace.ts` and `resolveWorkspace`. Update the existing callers of `resolveRoot` / `requireRoot` to `resolveWorkspace(...).root` **for now**: the main-only behaviour stays until Task 7. Where an overlay is returned before Task 7, keep printing the old P3a worktree message, built from the overlay fields, so nothing answers from the main index in the meantime (A1).
- [ ] **Step 4: Run** `npm test` and `npx tsc --noEmit` and check that both pass. Update the assertions in `root.test.ts` / `worktree.test.ts` only where the message text moved.
- [ ] **Step 5: Commit** `feat(core): Workspace value and overlay resolution for git worktrees`.

### Task 3: Walk the composed tree

**Files:**
- Modify: `src/core/workspace.ts` (add `diskPath`, `storedPath`)
- Modify: `src/core/walker.ts`: `walk(ws: string | Workspace, rules, opts)`, `startState(ws, relDir, rules)`
- Modify: `src/core/snapshot.ts`: `WorkspaceSnapshot.create(ws, rules)`; every `path.join(this.root, p)` becomes `diskPath(this.ws, p)`
- Test: `test/overlay-walk.test.ts` (new)

**Interfaces:**
- Consumes: `Workspace`, `Overlay` (Task 2).
- Produces:
  ```ts
  /** Stored path → absolute disk path. Under the mount it is W, except inside a checkout nested in R's
   *  main checkout (a dir with `.git`, checked on disk in the main root, cached per call site). */
  export function diskPath(ws: Workspace, rel: string): string;
  /** Absolute path → stored path, or null if it is outside the workspace or in R's replaced main checkout. */
  export function storedPath(ws: Workspace, abs: string): string | null;
  ```
- The walk algorithm for an overlay, when `visit` reaches `relDir === mount`:
  1. Visit **W** with base disk dir W, in *replacement* mode. W's own `.git` file is recorded as `RepoInfo { path: mount, gitDir: <W's gitdir>, kind: 'worktree' }`, also when `mount === ''`. Inside replacement mode, any dir holding `.git` is skipped.
  2. Visit **R's main checkout** in *checkouts-only* mode, using the same `decideDir` / `.gitignore` rules. It collects no files, and on reaching a dir holding `.git` it switches back to normal mode for that subtree.
  3. The rest of the root is walked as today. R's main checkout itself is never recorded as a repo.
- `startState` follows the same swap. Each ancestor's `.gitignore` is read from `diskPath(ws, ancestor)`.

- [ ] **Step 1: Write the failing tests** in `test/overlay-walk.test.ts`:
  - `overlay walk equals the walk of the composed tree`: build the main tree with `writeTree` (parent + `order-service` with `A.java`, `B.java` + `user-service`) and W (`order-service-task1`: `A.java` changed, `B.java` deleted, `C.java` new, a `.gitignore` ignoring `gen/`, plus `gen/G.java`). Build a second, physical "composed" tree (the parent with `order-service/` holding W's content). Expect `walk(overlayWs).files.map(f => [f.path, f.size])` to equal the same for the composed tree, `absPath` of `order-service/src/.../A.java` to be under W, and `repos` to contain `{path: 'order-service', kind: 'worktree'}`.
  - `parent-repo worktree keeps nested service repos`: with `mount = ''` (`.claude/worktrees/x` of the parent repo), files of `order-service/` (a nested repo) come from the main checkout, and files tracked by the parent come from W.
  - `snapshot of an overlay equals walk after applyPaths`: edit `W/.../A.java`, add `W/.../D.java`, then `applyPaths(['order-service/src/.../A.java', 'order-service/src/.../D.java'])`. Expect `result()` to equal `walk(overlayWs)`.
  - `diskPath` / `storedPath` round-trip for a file in W, in `user-service`, and in a nested checkout under `mount = ''`. `storedPath(<R main checkout>/x)` is `null`.
- [ ] **Step 2: Run** `npx vitest run test/overlay-walk.test.ts` and check that it FAILS.
- [ ] **Step 3: Implement** the walk swap, `startState`, the snapshot changes, `diskPath` and `storedPath`.
- [ ] **Step 4: Run** `npx vitest run test/overlay-walk.test.ts test/walker.test.ts test/snapshot.test.ts test/worktree.test.ts` and check that all pass.
- [ ] **Step 5: Commit** `feat(walker): walk an overlay workspace with the worktree mounted`.

### Task 4: Index an overlay (`ensureOverlay`, overlay = full)

**Files:**
- Create: `src/core/overlay.ts`
- Modify: `src/core/indexer.ts` (`indexWorkspace(ws: string | Workspace, opts)`: DB from `indexDbPath`, CODEMAP from `codemapPath`; `auxFiles` stats through `diskPath`, but `.graphtica/rules.yaml` is always read from the main root)
- Modify: `src/core/modules.ts` (`discoverModules(ws, files)`: read build files from `WalkedFile.absPath`)
- Modify: `src/core/framework.ts`, `src/framework/config.ts` (`runFrameworks(store, ws, …)`, `loadModuleConfig(ws, …)`, `frameworkFingerprint(ws, …)` read config through `diskPath`)
- Modify: `src/core/pending.ts`, `src/core/derived.ts`, `src/core/codemap.ts` (`writeCodemap(ws, store)`), `src/query/status.ts` (`codemapState(ws, store)`)
- Modify: `test/helpers.ts`: add `dumpIndexDb(dbFile: string): Promise<string[]>` (files, symbols `fqn path:line`, refs `src → kind → target confidence`, and every row of `dumpConcepts`); make `dumpConcepts(root)` use it.
- Test: `test/overlay-index.test.ts` (new), plus a guard in `test/file-rules.test.ts`

**Interfaces:**
- Consumes: `Workspace`, `diskPath`, `indexDbPath`, `codemapPath` (Tasks 2–3).
- Produces:
  ```ts
  export interface OverlayMeta { worktree: string; repo: string; mount: string; root: string; createdAt: string }
  /** Create the overlay DB if missing (VACUUM INTO from the main DB, via a unique temp file + rename),
   *  write meta.json, then return. Throws Error('No index yet. Run `graphtica index` in <root>.')
   *  if the main index has no completed run. Never writes inside W. */
  export function ensureOverlay(ws: Workspace): void;
  export function readOverlayMeta(dir: string): OverlayMeta | null;
  ```
- If the target `index.db` already exists after the copy (another process won), the temp file is deleted. An overlay DB whose schema version differs from `SCHEMA_VERSION` is deleted and copied again (spec §6.8).
- Guard: no file in `src/` outside `workspace.ts`, `root.ts` and `overlay.ts` calls `path.join(root, …)` with a stored path. In practice: a test greps `src/**/*.ts` for `path.join(root, rel)` / `path.join(root, f.path)` / `path.join(this.root, p)` and expects no match.

- [ ] **Step 1: Write the failing tests** in `test/overlay-index.test.ts`, using a Spring workspace built with `writeTree`: `order-service` (Feign client → `user-service`, `@RestController`), `user-service` (`GET /users/{id}`), each with `application.yml`. W changes an order-service controller method body, deletes one class, adds one class with a new `@PostMapping`, and changes `server.port` in its `application.yml`.
  - `overlay equals a full index of the composed workspace`: `indexWorkspace(main)`, then `ensureOverlay(ws)` and `indexWorkspace(ws)`. Expect `dumpIndexDb(indexDbPath(ws))` to equal `dumpIndexDb` of a from-scratch index of the physically composed tree.
  - `cross-service links both ways`: in the overlay, the Feign call from W's order-service links to user-service's endpoint, and a `user-service` call to order-service's new `@PostMapping` (added only in W) is linked. In the main DB that call stays unlinked.
  - `main index untouched`: `dumpIndexDb(dbPath(root))` is unchanged before and after the overlay run.
  - `nothing written in W`: list W recursively before and after; the lists are equal.
  - `two overlays of two repos do not interfere`: a worktree of order-service and one of user-service each equal their own composed full index.
  - `concurrent ensureOverlay`: `await Promise.all([run(), run()])`, where `run = async () => { ensureOverlay(ws); await indexWorkspace(ws) }`. Exactly one `index.db` exists, no `*.tmp*` is left in `ws.overlay.dir`, and the dump equals the composed full index.
  - `no main index yet` throws with the `No index yet` text.
  - `stale schema overlay is recreated`: set the overlay meta `schema_version` to `'0'`, run `ensureOverlay`, and check that the overlay is valid and the version is current.
- [ ] **Step 2: Run** `npx vitest run test/overlay-index.test.ts` and check that it FAILS.
- [ ] **Step 3: Implement** `overlay.ts` and thread `Workspace` through the files listed. Public entry points accept `string | Workspace` via `toWorkspace`, so the existing tests that pass a root string keep working.
- [ ] **Step 4: Run** `npm test` and `npx tsc --noEmit` and check that both pass.
- [ ] **Step 5: Commit** `feat(core): overlay index per worktree, created from the main index`.

### Task 5: Freshness for an overlay

**Files:**
- Modify: `src/core/freshness/source.ts`: `start(ws: Workspace, repos, sink)`
- Modify: `src/core/freshness/fs-source.ts`
- Modify: `src/core/freshness/refresher.ts`: `new Refresher(ws: string | Workspace, opts)`, using `indexDbPath(ws)` and the snapshot from `WorkspaceSnapshot.create(ws, …)`. The boot of an overlay calls `ensureOverlay(ws)` first.
- Modify: `test/freshness-helpers.ts` (`FakeSource.start` signature)
- Test: `test/overlay-freshness.test.ts` (new), `test/fs-source.test.ts`

**Interfaces:**
- Consumes: `Workspace`, `storedPath`, `ensureOverlay`.
- `FsChangeSource` for an overlay watches the main root **and** W:
  - win32/darwin: one recursive watcher each.
  - linux: per-dir watchers on the composed tree, via the Task 3 `startState`.
- Events are converted with `storedPath(ws, abs)`, and a `null` result is dropped. This drops events in R's main checkout (except nested checkouts). For an event without a file name, the rescan dir is computed the same way.

- [ ] **Step 1: Write the failing tests:**
  - `fs-source.test.ts` (injected `watchFn`, as the existing tests do): an event `W/src/main/java/a/A.java` gives `sink.path('order-service/src/main/java/a/A.java')`. An event under `<root>/order-service/src/...` (R's main checkout) gives no sink call. An event under `<root>/user-service/...` gives the stored path.
  - `overlay-freshness.test.ts` (`FakeSource`, auto mode):
    - `edit in W is answered from the overlay`: add a method in W, push the path into the sink, run `beforeTool()`, and check that `findSymbol` on the overlay store finds it while the main store does not.
    - `edit in another service reaches the overlay` (Review Focus 3): edit `user-service`, push the path, run `beforeTool()` on the overlay refresher, and check that the overlay sees it.
    - `manual mode warns per overlay`: the `⚠ N files changed` line counts W's change under repo `order-service`.
- [ ] **Step 2: Run** `npx vitest run test/overlay-freshness.test.ts test/fs-source.test.ts` and check that they FAIL.
- [ ] **Step 3: Implement** the changes.
- [ ] **Step 4: Run** `npm test` and check that it passes.
- [ ] **Step 5: Commit** `feat(freshness): overlay refresher watches the worktree and the other repos`.

### Task 6: Paths in output and input (spec §6.5)

**Files:**
- Modify: `src/core/workspace.ts`: add `PathView` and `pathView(ws)`
- Modify: `src/core/store/store.ts`: `Store.view: PathView`, identity by default
- Modify: every printed stored path in `src/query/*.ts` (`common.ts` `symLine`, `call-graph.ts`, `symbol-context.ts`, `endpoint.ts`, `impact.ts`, `module-overview.ts`, `search.ts`, `service-map.ts` module dirs, `find-symbol.ts`) and `src/core/codemap.ts`: use `store.view.show(p)`.
- Modify: path inputs: `impact` `file`, `module_overview` `path`, `search` `glob`; `search` reads files through `diskPath`.
- Test: `test/overlay-paths.test.ts` (new)

**Interfaces:**
- Produces:
  ```ts
  export interface PathView {
    /** stored → shown. Main: identity. Overlay: relative to W for files on W's disk; for other files
     *  relative to W if W lies inside dirname(root), else absolute; always '/' separators. */
    show(stored: string): string;
    /** user input (W-relative, root-relative, '../x' from W, or absolute) → candidate stored paths, deduplicated, in that order. */
    toStored(input: string): string[];
  }
  export function pathView(ws: Workspace): PathView;
  ```
- `search` with `glob` matches if the glob matches `f.path` **or** `view.show(f.path)`.
- The CODEMAP of an overlay is rendered with the overlay's view, so its paths match the tool output (decision for this plan; the fingerprint is unchanged).

- [ ] **Step 1: Write the failing tests** on the Task 4 workspace (overlay of `order-service-task1` inside the parent):
  - `find_symbol` shows `src/main/java/.../OrderController.java:<line>` for a W file and `../user-service/src/main/java/.../UserController.java:<line>` for another service.
  - With W outside the parent (`<tmp>/elsewhere/wt`), the other service is shown as an absolute `/`-path.
  - `impact file=src/main/java/.../OrderService.java` (W-relative) and `file=order-service/src/main/java/.../OrderService.java` (root-relative) give the same output.
  - `module_overview path=src/main/java/com/acme/order` works.
  - `search query=<text only in W's version>` finds it; `search query=<text only in R main's version>` finds nothing; `glob=src/**/*.java` matches W files.
  - The main index output is byte-identical to before: run the existing `test/query.test.ts` and `test/query-spring.test.ts` unchanged.
- [ ] **Step 2: Run** `npx vitest run test/overlay-paths.test.ts` and check that it FAILS.
- [ ] **Step 3: Implement** the changes.
- [ ] **Step 4: Run** `npm test` and check that it passes.
- [ ] **Step 5: Commit** `feat(query): worktree-relative paths in overlay answers`.

### Task 7: MCP server and CLI choose main or overlay per call

**Files:**
- Modify: `src/mcp/server.ts`
  - `rootOrHint` becomes `workspaceOrHint(dir): { ws: Workspace } | { hint: string }`.
  - Refreshers are keyed by `ws.overlay?.dir ?? ws.root`.
  - Each store is opened with `indexDbPath(ws)` and `view = pathView(ws)`.
  - Idle stop: a refresher not used for `IDLE_MS = 600_000` is `stop()`ped and removed from the map on the next tool call. A later call creates a new one, whose boot rescans.
  - Remove the P3a worktree message.
- Modify: `src/mcp/session.ts`: add `allRoots(): string[]`.
- Modify: `src/query/status.ts`: the first line is the index line.
  - Main: `index: main  <root>`.
  - Overlay: `worktree: <W> (branch <b>) overlay of <root>, mount <mount || '(root)'>`, then `codemap: <codemapPath(ws)>`.
  - With several client roots, add `roots:` lines, each `<dir> → main|overlay <key>|no index`.
- Modify: `src/cli/main.ts`: `index`, `update`, `status` and `map` work in W on the overlay (`ensureOverlay` first). `map` writes `codemapPath(ws)`.
- Modify: `src/agent/guidance.ts`: in "Git worktrees and subagents", say that answers then come from the worktree's own map and that `status` names the CODEMAP to read. In "Start of a session" step 2, change "read `CODEMAP.md` at the workspace root" to "read the CODEMAP that `status` names". Keep the MCP instructions ≤ 600 characters, then run `npm run build` to regenerate `plugin/`.
- Test: `test/overlay-mcp.test.ts` (new), using `InMemoryTransport` as in `test/worktree.test.ts`

**Interfaces:**
- Consumes: everything above; `McpOptions` gains `now?: () => number` (tests, for the idle stop).

- [ ] **Step 1: Write the failing tests:**
  - `cwd = W` on a server started at the main root: `find_symbol` returns W's version (W-relative path); without `cwd`, the main version.
  - `roots then list_changed to W`: a client with roots, then a `notifications/roots/list_changed` with W as the first root. The next call answers from the overlay, and `status` line 1 starts with `worktree: <W>`.
  - `server started inside W` answers from the overlay, and `.graphtica/worktrees/<key>/index.db` exists under the main root.
  - `client without roots`: `status` contains `(client did not report roots)` (P3a behaviour kept).
  - `idle overlay refresher is stopped`: use `FakeSource` + `now`. After `IDLE_MS + 1` and a call on the main index, the overlay's `FakeSource.stop` was called; a later call on W answers correctly.
  - `two roots`: `status` lists both, each with its index kind.
  - CLI: `node --import tsx src/cli/index.ts status` run with cwd = W prints the `worktree:` line, and W stays unchanged.
- [ ] **Step 2: Run** `npx vitest run test/overlay-mcp.test.ts` and check that it FAILS.
- [ ] **Step 3: Implement** the changes, then run `npm run build`.
- [ ] **Step 4: Run** `npm test` and `npx tsc --noEmit` and check that both pass. `test/package.test.ts` / the guidance tests still pass.
- [ ] **Step 5: Commit** `feat(mcp): answer from the worktree overlay; status names the index in use`.

### Task 8: Overlay lifecycle (spec §6.8)

**Files:**
- Modify: `src/core/overlay.ts`
  - `listOverlays(root): { key: string; meta: OverlayMeta | null; bytes: number }[]`
  - `pruneOverlays(root): string[]` (removed keys). An overlay is removed when `meta.json` is missing or unreadable, `meta.worktree` no longer exists, or `readGitInfo(meta.worktree)` is no longer a linked worktree of `meta.repo`.
- Modify: `src/cli/main.ts` (every command run at the main root), and `src/mcp/server.ts` (`oninitialized`, when the start workspace is the main one): call `pruneOverlays`.
- Modify: `src/query/status.ts`: for the main index, add `worktree overlays:` lines with `<key>  <W>  <size MB, 1 decimal>`.
- Test: `test/overlay-lifecycle.test.ts` (new)

- [ ] **Step 1: Write the failing tests:**
  - `removed worktree is pruned`: create an overlay, delete W, run `pruneOverlays(root)`; it returns `[key]` and the dir is gone. The overlay of a live W is kept.
  - `W deleted while the server runs` (Review Focus 5): a call with `cwd = W` returns the `NoRootError` hint text with no exception, and the next server start at the main root prunes the overlay.
  - `status at the main root lists overlays` with a size.
- [ ] **Step 2: Run** `npx vitest run test/overlay-lifecycle.test.ts` and check that it FAILS.
- [ ] **Step 3: Implement** the changes.
- [ ] **Step 4: Run** `npm test` and check that it passes.
- [ ] **Step 5: Commit** `feat(core): prune overlays of removed worktrees; list them in status`.

### Task 9: End-to-end check, docs, backlog (spec §8.3)

**Files:**
- Test: `test/p3-e2e.test.ts` (new). Skip with `it.skipIf(!hasGit)` when `git --version` fails; this runs git in the **test only**, never in `src/`.
- Modify: `docs/backlog.md`
  - Delete the "P3b" section.
  - Add "bare repo with several checkouts: no overlay" (Task 2).
  - Add "overlay for a task spanning several repos" (spec §2 "Không làm").
  - Add any idle or perf numbers you measured.
- Modify: `CLAUDE.md` / `AGENTS.md` (Plans line: P3b done; Key flows: one bullet on overlays), `README` (worktree support; roots limits found below), `docs/superpowers/specs/2026-12-01-graphtica-p3-design.md` (status line).

- [ ] **Step 1: Write the e2e test** on a copy of `test/fixtures/spring-micro` with real `git init`, a commit, and `git worktree add ../<svc>-task1 -b task1` for one service. Start `createMcpServer` over `InMemoryTransport`, then:
  1. Edit a file in the main checkout; the tool sees it.
  2. `git checkout -b other` plus an edit; the tool sees it.
  3. Call with `cwd` = the worktree after editing a controller there; you get the worktree's answer, and the main answer is unchanged.
  4. Run two servers (main and worktree) in parallel; both answer correctly.
- [ ] **Step 2: Run** `npx vitest run test/p3-e2e.test.ts` and check that it passes (it should pass on the code from Tasks 1–8; fix anything it finds in the owning file, with a unit test).
- [ ] **Step 3: Check by hand and write it in the PR description:** run `npm pack`, install the tarball in a temp dir, run `npx graphtica status` inside a real worktree, and check whether Claude Code sends `roots/list_changed` when a session enters a worktree. Also check whether a subagent with `isolation: worktree` passes `cwd`. Write the results in the PR and in the backlog (the existing "Claude Code and worktrees" item).
- [ ] **Step 4: Run** `npm test`, `npx tsc --noEmit` and `npm run bench:perf`. Paste the perf table into the PR and check that the main-index numbers did not regress by more than 10 %.
- [ ] **Step 5: Commit** `docs: P3b overlay index — backlog, CLAUDE.md, README` and open the PR into `main`.
