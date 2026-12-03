# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

Graphtica is a local code map for AI coding agents (Claude Code, Codex). It statically indexes a Java / Spring Boot workspace — one repo, or a **parent folder holding one repo per service** — into SQLite, writes a compact `CODEMAP.md`, and answers relationship queries over an MCP server (stdio). Everything runs on the user's machine: no cloud, no LLM/embedding calls.

The user is a Java/Spring developer and communicates in Vietnamese — reply in Vietnamese.

## Source of truth

- **Spec (binding):** `docs/superpowers/specs/2026-11-30-graphtica-design.md`. When code, plan and spec disagree, the spec wins. Items marked **[call]** are designer decisions that may be revisited; the rest were chosen by the user.
- **Plans:** `docs/superpowers/plans/`. The MVP is split into P1–P4: P1 (core + Java indexer + basic MCP) and P2 (Spring framework plugins + cross-service linker + `endpoint`/`service_map`/`impact`/`module_overview` tools) are done; P3 is split: P3a (freshness, worktree guard, plugin, `setup claude|codex`, npm packaging — spec `2026-12-01-graphtica-p3-design.md`) and P3b (overlay index per git worktree, same spec §6) are done; P4 = benchmark.
- **Backlog:** `docs/backlog.md` — deferred work (with source PR/commit and target phase) and standing behaviour decisions. **Read it before writing the plan for a new phase**, and update it in the same PR when you finish or defer something.
- Diagrams and rationale: `docs/idea-overview.md`.

## Commands

```bash
npm install
npm test                                   # vitest, all tests (test/**/*.test.ts)
npx vitest run test/indexer.test.ts        # one file
npx vitest run test/query.test.ts -t "callers"   # one test by name
npx tsc --noEmit                           # typecheck (no linter configured)
npm run build                              # tsc → dist/ + copies src/core/store/schema.sql
node dist/cli/index.js <init|index|update|map|status|mcp> [dir]   # built CLI
node --import tsx src/cli/index.ts status  # run CLI from source
```

Try changes against a copy of `test/fixtures/java-basic` outside the repo (e.g. the scratchpad): `graphtica init` → `index` → `status` → `map --stdout`. Never run `init` inside the in-repo fixture.

## Architecture

Three layers; each depends only on the one below (spec §6):

1. **Core** (`src/core/`) — knows nothing about Java/Spring. Walker → module discovery → store → incremental indexer → resolve loop → rank → CODEMAP; plus queries (`src/query/`), MCP (`src/mcp/`), CLI (`src/cli/`).
2. **Language plugins** (`src/lang/<lang>/`, registered in `src/lang/registry.ts`) — implement `LanguagePlugin` from `src/core/types.ts`: `extract()` returns symbols, annotations, unresolved refs (with `CallSite` receiver/arg info), comments, constants; `createResolver()` returns a `Resolver`. Java is the only one so far (web-tree-sitter WASM + `tree-sitter-java`).
3. **Framework plugins** (`src/framework/`) — implement `FrameworkPlugin` (`src/core/types.ts`): read symbols/annotations/refs (`receiver_type`, `args_json`, `call_json`)/constants/config and emit the shared concepts `endpoint`, `entity`, `channel`, `remote_call`, `tag` and services through `ctx.emit`. Never parse source themselves. Two kinds: declarative YAML rules (`src/framework/rules/*.yaml`, format = zod schema in `engine.ts`; users add `<root>/.graphtica/rules.yaml` in the same format) and TS plugins (`spring-core.ts` services, `http-clients.ts`, `kafka-producer.ts`, `gateway.ts`). Order lives in `src/framework/registry.ts` — earlier emits are visible to later plugins (services/context paths/ports must come first). Shared helpers: `config.ts` (Spring `application*.yml/properties`, profiles as variants, `${a:b}` placeholders), `values.ts` (`resolveArg`: literal/constant/`@Value`/config → candidate strings, unknown parts `{*}`; `serviceForUrl`).

Key flows that span files:

- **Root discovery** (`src/core/root.ts`): `<root>` = nearest ancestor containing `.graphtica/`. Every command and MCP call walks up; nothing ever creates an index inside a child repo implicitly.
- **Indexing** (`src/core/indexer.ts`): walk → diff by size/mtime then sha1 → in one transaction: delete changed/removed files (FK cascades clear symbols/refs/comments; incoming refs become `target_id = NULL`) → extract + insert → compute the **re-resolve set** → `resolveSites()` (`src/core/resolve.ts`) → recompute `overrides` refs → after the transaction: PageRank (`rank.ts`) and `CODEMAP.md` (`codemap.ts`) if anything changed. A module-graph change (pom/gradle edit) triggers a full re-resolve.
- **Re-resolve set** (the subtle part): refs from new/changed files; every site of any source symbol that had a ref into a deleted/changed file (covers chained calls); call sites whose stored `receiver_type` is a type defined in a changed file or one of its subtypes; refs naming a newly defined type (covers shadowing); NULL-target refs whose name matches an inserted symbol.
- **Refs table**: one row per call site *per target*. `site_id` groups rows of the same site; ambiguous resolutions produce several rows with confidence `1/n`. `resolved = 1` means "resolution attempted", not "found". `receiver_type` records the receiver FQN even for library types (P2 framework plugins rely on it, e.g. `KafkaTemplate.send`).
- **Resolution order** in `resolveSites`: type refs (import/extends/implements/uses_type/injects) first, then `index.reloadSupertypes()`, then calls.
- **Java resolver** (`src/lang/java/resolver.ts`): type lookup = enclosing/nested types → single imports → same package → wildcard imports → `java.lang`. Same-FQN candidates in several modules are narrowed by module preference (same module → declared module deps → all). Methods are collected across each candidate type's whole hierarchy (overriders shadow same-signature ancestors), then filtered by argument types: `exact` / `unknown` / `mismatch` — only JDK value types and `String` can be a definite mismatch.
- **Extraction** (`src/lang/java/extract.ts`, `refs.ts`, `comments.ts`): FQN format `pkg.Outer.Inner#method(ParamSimpleType,...)`. Locals are scoped while walking bodies; a local/lambda param whose type is unknown becomes receiver `unknown` (never falls back to a same-named field). Anonymous class bodies are skipped. Comments never produce refs; they are classified `doc | todo | commented_code | line | block` with 1-based UTF-16 columns (match JS string indices, used by `search` scope filtering).
- **Framework stage** (`src/core/framework.ts`): inside the index transaction, when sources, modules, config files, `rules.yaml` or `--profile` changed (meta `framework_fp`), wipe every concept table + module service columns, run detect/enrich per plugin × module (detect = dependency OR import prefix OR config key), then `linkRemoteCalls` (`src/core/linker.ts`, spec §7.5: try variants in order; named service → exact service; no service → unique match elsewhere at confidence 0.5). Kafka produce/consume are joined at query time by broker + name. Paths are normalized with `src/core/paths.ts` (`{id}`, `:id`, `<int:id>` → `{*}`).
- **MCP server** (`src/mcp/server.ts`): per call, picks the agent's folder (`cwd` arg → MCP roots → start dir, `src/mcp/session.ts`), resolves it with `resolveWorkspace` (a linked worktree → its overlay, never the main index), then asks that workspace's `Refresher` (one per index, stopped after 10 min idle) for warning lines before answering. Sends short `instructions` (from `src/agent/guidance.ts`) at the handshake.
- **Freshness** (`src/core/freshness/`): `FsChangeSource` (recursive watch on macOS/Windows, one watch per walked dir on Linux, plus `HEAD`/`index` watchers in each gitdir) only records paths / repos to rescan. `Refresher.beforeTool()` settles events (≥ 20 ms), swaps the sets, waits for `index.lock`, patches the in-memory `WorkspaceSnapshot` (`src/core/snapshot.ts`, invariant: equals a fresh `walk()`), then runs `indexWorkspace({ walked, derived: 'lazy' })` (`auto`) or reports `diffAgainstIndex` (`src/core/pending.ts`, `manual`). Lazy runs skip PageRank/CODEMAP and set meta `derived_dirty`; `refreshDerived` (`src/core/derived.ts`) catches up on server start, the `status` tool and CLI `map`/`status`. No background work without a tool call.
- **Worktree overlays** (`src/core/workspace.ts`, `src/core/overlay.ts`): `resolveWorkspace` turns a folder into a `Workspace` = main root + optional overlay (linked worktree W of repo R, `mount` = R's main checkout as a stored path, data in `.graphtica/worktrees/<key>/`). Stored paths stay root-relative; `diskPath`/`storedPath` map them to disk (W under the mount, except checkouts nested in R). `ensureOverlay` copies the main DB with `VACUUM INTO`, then a normal incremental run indexes W. The walker swaps W in at the mount; queries print file paths through the SQL function `show_path()` backed by `Store.view` (`pathView`). Nothing is ever written in W. Test: "overlay = full" (`test/overlay-index.test.ts`, `dumpIndexDb`).
- **File rules** (`src/core/file-rules.ts`): which extensions, build files, build dirs and config files matter comes from the language plugins and the framework registry; core names no Java/Spring files except in `modules.ts` (a test guards this).

## Rules that keep the project stable

- **Anti-goal A1: a confident wrong edge is worse than a missing edge.** When the resolver can't be sure, return no target, or several targets with split confidence (shown with `~`). Never pick one candidate by iteration order.
- **Incremental must equal full.** Any change to extraction, resolution, overrides or the re-resolve set needs an "incremental equals full" test (pattern: `incEqualsFull` in `test/review-fixes.test.ts`, `expectIncrementalEqualsFull` in `test/indexer.test.ts`). The framework stage is recomputed fully on every change, so it is incremental-safe by construction — keep it that way, or add incremental-equals-full tests over `dumpConcepts()` (`test/helpers.ts`) for concept tables. Spring fixtures: `test/fixtures/spring-monolith`, `test/fixtures/spring-micro` (4 services: Feign, RestTemplate, Kafka, gateway routes, HTTP interface, duplicate FQN; WebClient/RestClient are covered by inline workspaces in `test/spring-clients.test.ts`).
- **TDD:** write the failing test first and watch it fail. Most behaviour is tested end-to-end on small workspaces built with `writeTree()` (`test/helpers.ts`) or on `copyFixture('java-basic')`. Inline Java sources in tests are fine.
- **Schema:** edit `src/core/store/schema.sql`; bump `SCHEMA_VERSION` in `src/core/store/store.ts` when the schema changes — an older DB is deleted and rebuilt (no migrations), a newer one is refused with `IndexVersionError`. Keep `ON DELETE CASCADE / SET NULL` semantics; the indexer depends on them.
- **Stored data conventions:** paths relative to `<root>` with `/` separators (also on Windows); line numbers 1-based everywhere.
- **MCP/CLI output:** plain text, not JSON; one result per line with `path:line`; default max 30 lines via `truncate()` (`src/core/format.ts`) ending in `… N more (use limit/offset)`; `~` prefix when confidence < 1. Keep it compact — output floods agent context otherwise (anti-goal A3).
- **No heavy install (anti-goal A2):** no native modules, no JDK/Docker requirement. Node ≥ 22.13, `node:sqlite`, WASM grammars.
- **Transactions:** `Store.tx()` is reentrant and uses `BEGIN IMMEDIATE`; `busy_timeout` is 5000 ms because the CLI and the MCP server may write concurrently.
- **CLI entry:** `src/cli/index.ts` is a bootstrap that installs the warning filter (`warnings.ts`) and then dynamically imports `main.ts` — keep it free of imports that load `node:sqlite`.
- **Git workflow:** one branch per change, PR into `main` (repo: github.com/nhpo1995/graphtica). Don't commit on `main` directly. Commit messages use conventional prefixes (`feat(scope):`, `fix:`, `docs:`, `chore:`) and end with the `Co-Authored-By` trailer.
- Plugin files (`plugin/`, `.claude-plugin/marketplace.json`) and `plugin/skills/graphtica/SKILL.md` are generated by `npm run build` from `src/agent/guidance.ts`; edit the source, then build. Perf probe: `npm run bench:perf` (not part of `npm test`).
- `.superpowers/`, `.graphtica/`, `dist/` are gitignored. `test/fixtures/java-basic/app/target/` is committed on purpose (walker/generated-sources tests).
