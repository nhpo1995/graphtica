# Backlog — deferred work and standing decisions

Read this before writing the plan for a new phase (P3, P4, …). Each item names where it came from and the phase it is expected to land in. When an item is done, delete it here in the same PR. When you defer something new, add it here, with its source.

Sources:
- PR #4 is P2. Review fixes are in `de468b4`; Sonar fixes are in `8ede5bb`.
- Rulings are the implementer's decisions, recorded in the PR #4 description and commit bodies.

## 1. Deferred work

### Performance — P3

The spec (§13) targets a one-file update in under 300 ms. Measured on a synthetic workspace of 5,040 files and 10 services, after the PR #4 fixes:

| Step | Time |
|---|---|
| `runFrameworks` | ~420 ms (was ~940 ms) |
| One-file `update` | ~1,200 ms |
| No-op refresh (walk only) | ~300 ms |

The rest of the update time is the P1 pipeline, which runs on every change: resolve, `recomputeOverrides`, a full PageRank (`src/core/rank.ts`) and a CODEMAP rewrite.

Ideas for P3, which brings `fs.watch` freshness anyway:
- Debounce refreshes.
- Skip PageRank and CODEMAP when only method bodies changed, or recompute them lazily (for example, when `status`/`map` runs or after N changes).
- Rerun only the framework plugins whose inputs changed.
- Remaining framework hot spots: `Runner` in `src/framework/engine.ts` rebuilds per plugin per module, and `resolveArg` walks the parent chain once per call site.

Probe scripts that reproduce the numbers were in the session scratchpad and are not in the repo. Recreate a benchmark under `bench/` if needed (P4).

### Minor review findings from PR #4 — P3 or later

1. **Host case.** `serviceForUrl` (`src/framework/values.ts`) and the linker compare the host case-sensitively against `spring.application.name`. The host is lower-cased but the name is not, so `name: USER-SERVICE` never matches. Eureka ids are case-insensitive. Normalize both sides.
2. **Test sources create fake concepts.** A `@SpringBootApplication` or `@RestController` under `src/test/java` creates a fake service or fake endpoints. Framework plugins should skip files whose path contains `/src/test/`. Root-module paths have no leading `/`: use `('/' + path).includes('/src/test/')`, as `config.ts` does.
3. **Partly unknown channel names are joined.** `orders-{*}` is still joined producer ↔ consumer at full confidence; only the exact `{*}` is excluded. Exclude any name containing `{*}` in `endpoint.ts`, `impact.ts` and `service-map.ts`, or show those matches with `~`.
4. **`.properties` vs `.yml` precedence.** In `src/framework/config.ts` it is alphabetical, so yml wins. In Spring Boot, `.properties` wins when both define a key.
5. **`module_overview` hides ambiguity.** With `module`, it silently picks the shortest path when several modules share a name or service name (`src/query/module-overview.ts`). List the candidates instead.
6. **CODEMAP fingerprint ignores config files.** `status` cannot report the map as stale after a config-only edit made outside an index run. Include config files (or `framework_fp`) in `fingerprint()` in `src/core/codemap.ts`.

### From the P3 overall review (2026-12-01) — later

Source: `docs/superpowers/reviews/2026-12-01-p3-overall-review.md`.

- **Build-system plugin — after MVP, or when a second language lands.** P3a moves file names into plugin-declared `FileRules` (P3 spec §5.10), but `src/core/modules.ts` still parses `pom.xml` / `build.gradle` itself. Move module discovery behind a plugin interface so Node (`package.json`), Python (`pyproject.toml`) or .NET (`*.csproj`) can add modules without touching core.
- **Nudge hook (optional) — decide after the P4 benchmark.** A Claude Code `PreToolUse` hook on `Grep`/`Read` that reminds the agent to use the Graphtica tools first. It is advisory only: capped per session, never blocks, and does not refresh the map, so it does not reopen the "no hooks" decision (P3 spec §4.2). The idea comes from graphify v8's `hook-guard`. Build it only if the benchmark shows agents skipping the tools.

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

- **Agent skills.** P3 ships an agent-facing skill (`plugin/skills/graphtica/SKILL.md`) that teaches Claude/Codex how to use the MCP tools. It is not a development skill for this repo.
- **Team files.** Never overwrite the team's `AGENTS.md` or `CLAUDE.md` in the user's workspace. Only edit between `<!-- graphtica:start -->` and `<!-- graphtica:end -->`, and only with consent (spec §15).
