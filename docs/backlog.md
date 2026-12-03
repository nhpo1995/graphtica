# Backlog — deferred work and standing decisions

Read this before writing the plan for a new phase (P3, P4, …). Each item names where it came from and the phase it is expected to land in. When an item is done, delete it here in the same PR. When you defer something new, add it here, with its source.

Sources:
- PR #4 is P2. Review fixes are in `de468b4`; Sonar fixes are in `8ede5bb`.
- Rulings are the implementer's decisions, recorded in the PR #4 description and commit bodies.

## 1. Deferred work

### Performance — after P3a

Source: P3a PR (`bench/perf`, `npm run bench:perf`). Synthetic workspace of 5,000 files / 10 services, Windows, median of 5 tool calls:

| Scenario | Before P3a | After P3a |
|---|---|---|
| Cold index | 4,493 ms | 4,416 ms |
| No-op tool call | — | 20 ms |
| Method-body edit in a `@Service` class (F3a, target < 300 ms) | 511 ms | 280 ms |
| Method-body edit in a plain util class | 582 ms | 341 ms |
| Add `@PostMapping` (F3b, target < 800 ms) | 517 ms | 275 ms |
| Edit `application.yml` (F3b) | 406 ms | 207 ms |
| Branch switch, 200 files | 1,040 ms | 801 ms |

F3a meets its target with a thin margin. Next levers, in order:
- **Skip the framework stage** when no touched file (old or new version) has framework inputs. The condition must cover everything plugins read: annotations, constants, `extends`/`implements` names (tags), imports outside `java.*` (plugin detection), calls whose receiver is a library type, and calls named `uri` on any receiver (WebClient/RestClient chains). Needs incremental-equals-full tests over `dumpConcepts()`.
- **Re-point concept rows** to the new symbol ids by FQN and shift their `line` when a changed file's framework inputs are unchanged, instead of rerunning the stage. This helps `@Service` / `@RestController` body edits.
- `resolveArg` memoizes the enclosing-type chain per call site (not needed so far).
- A util class with many callers costs more (341 ms) because every caller is re-resolved.
- Content-addressed parse cache keyed by sha1 (P3 spec §4.3 C): only if branch switches get slow (> 3 s).

### P3a leftovers

- **Windows: plugin MCP command.** `plugin/.mcp.json` runs `npx -y graphtica@<version> mcp`. Claude Code docs do not say whether `npx` needs `cmd /c` on Windows, and it could not be tried before `npm publish`. After publishing, install the plugin on Windows and call `status`; if the server does not start, switch to a `node ${CLAUDE_PLUGIN_ROOT}/…` launcher.
- **Claude Code and worktrees.** Claude Code answers MCP `roots/list` with the launch dir and `--add-dir` dirs; entering a worktree does not change them. A subagent with `isolation: worktree` therefore has to pass `cwd`, which the skill and the MCP instructions tell it to do. Check in a real session that subagents do.
- **Codex:** check whether Codex shows the MCP `instructions` to the model.

### From the P3 overall review (2026-12-01) — later

Source: `docs/superpowers/reviews/2026-12-01-p3-overall-review.md`.

- **Build-system plugin — after MVP, or when a second language lands.** P3a moves file names into plugin-declared `FileRules` (P3 spec §5.10), but `src/core/modules.ts` still parses `pom.xml` / `build.gradle` itself. Move module discovery behind a plugin interface so Node (`package.json`), Python (`pyproject.toml`) or .NET (`*.csproj`) can add modules without touching core.
- **Nudge hook (optional) — decide after the P4 benchmark.** A Claude Code `PreToolUse` hook on `Grep`/`Read` that reminds the agent to use the Graphtica tools first. It is advisory only: capped per session, never blocks, and does not refresh the map, so it does not reopen the "no hooks" decision (P3 spec §4.2). The idea comes from graphify v8's `hook-guard`. Build it only if the benchmark shows agents skipping the tools.

### Worktrees — later

- **Bare repo with several checkouts under the root:** none is indexed (P3a) and none gets an overlay (P3b needs a main checkout to mount). A session in one of them gets answers without that repo. Source: P3b plan Task 2.
- **Overlay for a task spanning several repos:** an overlay replaces one repo (its mount). A session that edits worktrees of two repos at once gets each overlay separately, never both combined (P3 spec §2 "Không làm").
- **Deleted worktree inside the root:** a `cwd` pointing at a removed worktree folder under the root resolves to the main index (the folder is just missing). Only a removed worktree outside any root gets the no-root hint. Source: P3b Task 8 ruling.
- **Module and service directories in overlay output** (`service_map`, module lines) stay root-relative; only file `path:line` is shown relative to the worktree. Source: P3b Task 6 ruling.
- **Double run for a new overlay in the CLI:** `graphtica index` in a worktree whose overlay is new indexes it in `workspaceOf`, then again for the command (the second run parses nothing). Source: P3b final review, Minor 2.
- **Plain `Error` messages in the CLI:** errors other than `NoRootError` / `IndexVersionError` (e.g. "No index yet" from `ensureOverlay`) reach the top-level handler as generic errors. Source: P3b final review, Minor 4.
- **Checkouts-mode walk below the mount:** to keep repos nested in R's main checkout, the walker also walks R's main disk under the mount looking only for nested checkouts; on a large main checkout this is a second directory traversal per full walk and per rescan below the mount. Measured no regression on the perf probe. Source: P3b final review, Minor 5.
- **Ignore rules before `.git` (pre-existing, P1):** `decideDir` applies ignore rules to a folder before checking whether it is a nested checkout, so an ignored folder that is a repo is skipped as a whole. Source: P3b final review.

### Not covered by the reviewer (spec items left open) — later

- Receivers `RestOperations`, `KafkaOperations` and `ReplyingKafkaTemplate` are not detected. These are missing edges, not wrong ones.
- Gradle version catalogs (`libs.spring…`) are not read as dependencies. The import fallback still enables plugins.
- An `application.yml` in a parent aggregator module, or under `./config/`, is not read for child modules.
- A call with a literal segment (`/users/1`) never matches a `{*}` template; the spec requires equal normalized paths.

## 2. Standing decisions (keep unless the user decides otherwise)

These shape behaviour; a new plan should not silently undo them.

- **No guessing (A1).**
  - The linker links only when exactly one endpoint matches, preferring an exact HTTP method over `ANY`. Several matches means no link, at any confidence.
  - With no service name, a link is made only to a unique endpoint in another module, at confidence 0.5 (spec §7.5).
  - A constant with several distinct values is unknown.
  - A call argument bound to a local variable or parameter is unknown, never the value of a same-named field.
  - A Kafka join through a name with an unknown part (`orders-{*}`) is shown with `~`. The exact name `{*}` is never joined.
  - `module_overview` with a name shared by several modules lists the candidates instead of picking one.
- **Service names** compare case-insensitively when linking (Eureka ids are case-insensitive). Stored names keep their case.
- **Test sources** (`/src/test/`) never create services, endpoints, remote calls, channels, entities or tags. The filter sits in the emit layer, so user rules get it too.
- **Config precedence.** Within one profile, `.properties` wins over `.yml` (Spring Boot order).
- **Freshness (P3a).**
  - No background indexing. Watchers only record changes; the update runs before a tool call (`auto`) or never (`manual`, with a `⚠` line).
  - PageRank and CODEMAP run only on server start, on the `status` tool and with CLI `index` / `map`.
  - The CODEMAP fingerprint covers file hashes, `framework_fp` and `module_fp`.
  - A linked git worktree is never indexed and never answered from the main index (worktree message instead).
- **Service ownership.**
  - Concepts in a library module belong to the single service that depends on it, transitively through `module_deps`. If two or more services depend on it, they stay on the library module with no service.
  - A library without its own config reads the owning service's config.
  - Files outside any module (no pom or gradle file) are never enriched.
- **Unresolved config.** A `spring.application.name` or context path that still contains `{*}` (env vars, config server) falls back to the directory name or to no context path.
- **Feign.** A concrete `url` decides the target. When some profile has no usable url, the `name`-based target is added as another variant.
- **Endpoints.** An inherited mapping (a controller implementing an interface) uses the controller's own class-level `@RequestMapping` if it has one, else the interface's.
- **Recompute, don't patch.** The framework stage recomputes every concept table on any change (sources, modules, config, `rules.yaml`, `--profile`). Keep it, or add incremental-equals-full tests over `dumpConcepts()`.
- **Stored paths.** Remote-call variant paths are stored normalized (`{*}`).
- **Output shape.**
  - `endpoint` chains expand only method callees; constructors and `new Dto()` are dropped as noise.
  - Annotation lines (`[repo]`, `→ HTTP`, `→ kafka`) print even past depth 4.
  - `impact` stops at entry points (endpoint, Kafka listener, `main`). It continues only into callers of a linked endpoint in other services.
- **Determinism.**
  - Sort with `byCodeUnit` (`src/core/format.ts`), never `localeCompare`. CODEMAP must be byte-identical across machines.
  - Avoid backtracking-prone regexes; Sonar's quality gate rejects them.

## 3. P3 reminders from the spec

- **Agent skills.** P3 ships an agent-facing skill (`plugin/skills/graphtica/SKILL.md`) that teaches Claude/Codex how to use the MCP tools. It is not a development skill for this repo. It is generated from `src/agent/guidance.ts` (with the AGENTS.md block and the MCP instructions); edit that file, not SKILL.md.
- **Team files.** Never overwrite the team's `AGENTS.md` or `CLAUDE.md` in the user's workspace. Only edit between `<!-- graphtica:start -->` and `<!-- graphtica:end -->`, and only with consent (spec §15).
