# Graphtica P2 — Spring Framework Plugins + Cross-Service Linker — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Graphtica understands Spring: it emits endpoints, entities, Kafka channels, HTTP remote calls and stereotype tags from the P1 graph plus `application*.yml`, links calls across services, and answers `endpoint`, `service_map`, `impact`, `module_overview` over MCP, with service sections in `CODEMAP.md`.

**Architecture:** A new framework layer (spec §6 layer 3) sits on top of the P1 store. Core gains a generic framework runner (`src/core/framework.ts`) and a linker (`src/core/linker.ts`); neither knows Spring. Spring knowledge lives in `src/framework/`: a declarative YAML engine (annotation → concept), Spring YAML rule files, a few TS plugins for what YAML can't express (services from config, RestTemplate/WebClient/RestClient URLs, `KafkaTemplate.send`, gateway routes), and a Spring config reader. The runner recomputes **all** concept tables from the DB + config whenever anything changed (spec §13 / §19 allow this), so incremental == full holds by construction.

**Tech Stack:** unchanged from P1 (TypeScript ESM, Node ≥ 22.13, `node:sqlite`, web-tree-sitter, `yaml`, `zod`, vitest).

**Spec:** `docs/superpowers/specs/2026-11-30-graphtica-design.md` (binding). Read §6.1, §7.3, §7.4, §7.5, §10, §11, §12 before starting. Also read `CLAUDE.md` (project rules) and the P1 plan for conventions.

## Global Constraints

- Node `>=22.13`, ESM, no native modules, no JDK/Docker (anti-goal A2).
- **A1: a confident wrong edge is worse than a missing edge.** Unresolvable URL/topic parts never get guessed; ambiguous constants count as unknown; linking without a service name uses `confidence = 0.5`.
- Output is plain text, one result per line with `path:line`, default ≤ 30 lines via `truncate()`, `~` prefix when confidence < 1 (anti-goal A3).
- Stored paths relative to `<root>` with `/`; line numbers 1-based.
- Framework plugins never parse source — they read `symbols`, `annotations`, `refs` (`receiver_type`, `args_json`, `call_json`), `constants`, `file_context`, `modules` and config files (spec §6).
- Path normalization (spec §7.5): `{id}`, `{id:\d+}`, `:id`, `<int:id>` → `{*}`; drop trailing `/`; join context-path + class prefix + method path.
- Config: only `application.{yml,yaml,properties}` and `application-<profile>.*` per module; placeholders `${a.b:default}` resolved within those files; no config server, no env vars (spec §7.3).
- Profile rule (spec §7.3): base file = primary value; profile values = variants; linker tries all variants; `--profile <name>` makes that profile primary.
- Service = module containing a class annotated `@SpringBootApplication`; name = `spring.application.name`, else the module directory name (root module → root folder name) (spec §7.4).
- Out of scope (spec §2, §7.3): RabbitMQ, gRPC, GraphQL, Spring Cloud Stream, Kotlin, external npm plugins.
- Bump `SCHEMA_VERSION` to `2` (schema changes in Task 1).
- Every task that changes what gets stored adds an incremental-equals-full test (CLAUDE.md rule).
- Git: work on branch `feat/p2-spring`; conventional commits ending with the `Co-Authored-By` trailer; PR into `main` at the end.

## Review Focus

1. **Controller implements a generated OpenAPI interface** (mappings on `target/generated-sources/.../UsersApi`, controller method has no mapping annotation) → endpoint is emitted on the controller method with the interface's path/method. Test in Task 6.
2. **URL partly unknown** (`"http://user-service/users/" + id`, `baseUrl + "/x"` with unresolvable `baseUrl`, `uri(b -> ...)`) → unknown tail parts become `{*}`; unknown host means no `target_service`; fully unknown URL → remote_call with `path = NULL`, never linked. Test in Task 9.
3. **Same service name / same path in two services, or an external host** (`https://api.stripe.com/v1/charges`) → no link to a project endpoint unless the service name matches; external host shows as external in `service_map`. Test in Task 10.
4. **Config edits only** (change `server.servlet.context-path`, `spring.application.name`, a URL in `application-dev.yml`) with no Java change → the next `index`/MCP refresh recomputes endpoints/links. Test in Task 5.
5. **Annotation args that are constants or placeholders** (`@KafkaListener(topics = Topics.ORDERS)`, `topics = "${app.topic}"`, `@RequestMapping(ApiPaths.USERS)`) → resolved through `constants` / config; two different values for the same constant name → treated as unknown, not picked. Test in Task 8.

---

## File Structure

```
src/core/
  types.ts            + FrameworkPlugin, EnrichContext, Emit*, ConceptsDb types
  store/schema.sql    remote_calls.variants_json, endpoints.module_id, channels.module_id, remote_calls.module_id
  store/store.ts      SCHEMA_VERSION = 2
  walker.ts           also collects application*.{yml,yaml,properties}
  modules.ts          ModuleInfo.externalDeps, ModuleInfo.openApiGenerator
  paths.ts            NEW normalizePath, joinPaths, parseUrl
  framework.ts        NEW runFrameworks(): clear concept tables, detect, enrich, link
  linker.ts           NEW linkRemoteCalls()
  indexer.ts          call runFrameworks when sources/config/rules/profile changed
  codemap.ts          service sections
src/framework/
  config.ts           NEW Spring config reader (yml/properties, profiles, placeholders)
  values.ts           NEW resolveArg(): ArgValue → string variants via constants/@Value/config
  engine.ts           NEW YAML rule engine → FrameworkPlugin
  rules/*.yaml        NEW spring-core, spring-web, spring-data, openfeign, spring-http-interface, spring-kafka
  spring-core.ts      NEW services (name/port/context-path)
  http-clients.ts     NEW RestTemplate / WebClient / RestClient remote calls
  kafka-producer.ts   NEW KafkaTemplate.send channels
  gateway.ts          NEW spring.cloud.gateway routes
  registry.ts         NEW ordered plugin list + rules.yaml loading
src/lang/java/refs.ts type arguments of extends/implements → uses_type refs
src/query/
  endpoint.ts, service-map.ts, impact.ts, module-overview.ts   NEW
  find-symbol.ts      + service filter
  status.ts           + plugins, concept counts, OpenAPI warning
src/mcp/server.ts     + 4 tools
src/cli/main.ts       index/update/mcp: --profile
scripts/copy-assets.mjs  also copies src/framework/rules/*.yaml
test/fixtures/spring-monolith/       NEW (Task 7)
test/fixtures/spring-micro/          NEW (Task 8, extended in Task 9)
test/fixtures/framework/nestjs.yaml  NEW (Task 6, test only — spec §10)
```

---

### Task 1: Schema v2, config files in walker, module dependency info

**Files:**
- Modify: `src/core/store/schema.sql`, `src/core/store/store.ts`, `src/core/walker.ts`, `src/core/modules.ts`
- Test: `test/walker.test.ts`, `test/modules.test.ts`, `test/store.test.ts`

**Interfaces:**
- Produces:

```ts
// walker.ts
export const CONFIG_FILE = /^application(-[\w.-]+)?\.(ya?ml|properties)$/;   // basename test
// modules.ts
export interface ModuleInfo { /* P1 fields */ externalDeps: string[]; openApiGenerator: boolean }
// externalDeps: sorted, distinct "group:artifact" strings (group may be "" when unknown)
```

Schema: `endpoints`, `remote_calls`, `channels` each get `module_id INTEGER REFERENCES modules(id) ON DELETE CASCADE`; `remote_calls` gets `variants_json TEXT` (JSON `{targetService: string|null, path: string|null}[]`, primary first). `SCHEMA_VERSION = 2`.

Maven `externalDeps`: every `<dependency>` (groupId resolved like P1) **plus those of ancestor modules in the root** (inherited parent POMs). Gradle: every string matching `['"]([\w.-]+):([\w.-]+)(:[^'"]*)?['"]` inside the build file. `openApiGenerator`: build file text contains `openapi-generator` or `org.openapi.generator`. Include both in the module fingerprint string (`module_fp` in `indexer.ts`) so a dependency edit re-triggers framework detection.

- [ ] **Step 1: Write failing tests**
  - walker: `collects application config files but not other resources` — tree with `svc/src/main/resources/application.yml`, `application-dev.properties`, `logback.xml`, `bootstrap.yml` → only the two `application*` files are returned (plus build/java files).
  - modules: `maven externalDeps include parent POM deps` — root pom with `spring-boot-starter-web` (group `org.springframework.boot`), child `svc/pom.xml` with `spring-kafka` (group `org.springframework.kafka`) → child `externalDeps` equals `['org.springframework.boot:spring-boot-starter-web', 'org.springframework.kafka:spring-kafka']`.
  - modules: `gradle externalDeps from string notation` — `implementation 'org.springframework.boot:spring-boot-starter-web'` and `implementation("org.springframework.cloud:spring-cloud-starter-openfeign:4.1.0")` → both listed as `group:artifact`.
  - modules: `openApiGenerator flag` — pom containing `<artifactId>openapi-generator-maven-plugin</artifactId>` → `true`; plain pom → `false`.
  - store: `schema version is 2` → `getMeta('schema_version') === '2'`.
- [ ] **Step 2: Run** `npx vitest run test/walker.test.ts test/modules.test.ts test/store.test.ts` — Expected: the 5 new tests FAIL.
- [ ] **Step 3: Implement** the schema change, `CONFIG_FILE` collection (walker treats it like `BUILD_FILES`: collected regardless of extensions, still subject to `.gitignore` and to the `target`/`build` skip), `externalDeps`, `openApiGenerator`, module fingerprint.
- [ ] **Step 4: Run** `npm test` — Expected: all PASS (update the P1 `schema_version '1'` assertion to `'2'`).
- [ ] **Step 5: Commit** `feat(core): schema v2, config files and external module deps`.

---

### Task 2: Java — type arguments of supertypes become `uses_type` refs

Spring Data needs `interface UserRepository extends JpaRepository<User, Long>` → `uses_type` to `User` (spec §7.3 spring-data). Generics are stripped in P1, so the extractor must emit these refs.

**Files:**
- Modify: `src/lang/java/refs.ts`
- Test: `test/java-refs.test.ts`, `test/review-fixes.test.ts`

**Interfaces:**
- Produces: for each type in a type's `superclass` / `interfaces` / `extends_interfaces` clause, every class-like type argument (recursively, e.g. `Map<String, List<User>>`) emits `{ kind: 'uses_type', targetName: <simple or qualified name>, srcLocalId: <the type>, line: <line of the argument> }`. Primitives, wildcards `?` and type variables declared by the type itself are skipped. These refs resolve with the existing type-ref path; no resolver change.

- [ ] **Step 1: Write failing tests**
  - `supertype type arguments emit uses_type` — `interface UserRepository extends JpaRepository<User, Long> {}` → refs of the interface contain `uses_type User` and `uses_type Long`, and still `extends JpaRepository`.
  - `type variables of the declaring type are skipped` — `class Box<T> implements Supplier<T>` → no `uses_type T`.
  - `incremental equals full when entity file is added later` (use `incEqualsFull`): before = repository only; after = add `p/User.java` → resolved targets equal.
- [ ] **Step 2: Run** `npx vitest run test/java-refs.test.ts test/review-fixes.test.ts` — Expected: new tests FAIL.
- [ ] **Step 3: Implement** in `refs.ts` next to the existing `pushType` calls for supertypes.
- [ ] **Step 4: Run** `npm test` — Expected: all PASS (fixture ref counts in older tests may change; update expected counts only where the new `uses_type` rows explain the difference).
- [ ] **Step 5: Commit** `feat(java): uses_type refs for supertype type arguments`.

---

### Task 3: Path and URL utilities

**Files:**
- Create: `src/core/paths.ts`
- Test: `test/paths.test.ts`

**Interfaces:**
- Produces:

```ts
export const ANY_SEGMENT = '{*}';
/** spec §7.5 normalization; always starts with '/', no trailing '/', '//' collapsed, query string dropped. '' → '/' */
export function normalizePath(p: string): string;
/** joins parts with single '/', ignores empty/null parts; result normalized */
export function joinPaths(...parts: (string | null | undefined)[]): string;
export interface ParsedUrl { scheme: string | null; host: string | null; port: number | null; path: string }
/** 'lb://user-service/x' → {scheme:'lb', host:'user-service', port:null, path:'/x'}; '/x' → host null; '{*}' host → host null */
export function parseUrl(url: string): ParsedUrl;
```

- [ ] **Step 1: Write failing tests** (`test/paths.test.ts`), table-driven:
  - `normalizePath`: `/users/{id}` → `/users/{*}`; `/users/{id:\d+}/` → `/users/{*}`; `users/:id` → `/users/{*}`; `/a/<int:id>` → `/a/{*}`; `//a//b/` → `/a/b`; `/a?x=1` → `/a`; `''` → `/`; `/files/**` stays `/files/**`.
  - `joinPaths('/api', 'users/', '/{id}')` → `/api/users/{*}`; `joinPaths(null, '', '/x')` → `/x`.
  - `parseUrl`: `http://user-service/users/1` → host `user-service`, port null, path `/users/1`; `http://localhost:8082/api` → host `localhost`, port `8082`; `lb://order-service` → path `/`; `/only/path` → scheme null host null; `{*}/users` → host null, path `/users`.
- [ ] **Step 2: Run** `npx vitest run test/paths.test.ts` — Expected: FAIL (module missing).
- [ ] **Step 3: Implement** `src/core/paths.ts` (no URL class — placeholders like `{*}` must survive).
- [ ] **Step 4: Run** — Expected: PASS.
- [ ] **Step 5: Commit** `feat(core): path normalization and URL parsing`.

---

### Task 4: Spring config reader

**Files:**
- Create: `src/framework/config.ts`
- Test: `test/framework-config.test.ts`

**Interfaces:**
- Consumes: `CONFIG_FILE` (Task 1).
- Produces:

```ts
export interface ModuleConfig {
  /** primary value (base file, or the forced profile when set), placeholders resolved; null if absent */
  get(key: string): string | null;
  /** distinct values: primary first, then each profile's value, placeholders resolved */
  variants(key: string): string[];
  /** resolve every ${a.b:default} in text; one string per variant combination (primary first, max 8); unresolvable placeholder without default → kept as '{*}' */
  resolve(text: string): string[];
  /** keys under a prefix, e.g. 'spring.cloud.gateway.routes' → ['spring.cloud.gateway.routes[0].id', ...] (primary + profiles, distinct, sorted) */
  keys(prefix: string): string[];
}
export interface ConfigOptions { profile?: string }
/** files: config file paths relative to root that belong to the module (exclude any path containing '/src/test/') */
export function loadModuleConfig(root: string, files: string[], opts?: ConfigOptions): ModuleConfig;
```

Rules: YAML flattened to dotted keys, list items as `key[i]`; multi-document YAML: a document with `spring.config.activate.on-profile: p` or `spring.profiles: p` is profile `p`; file `application-p.*` is profile `p`. `.properties`: `key=value` / `key: value`, `#`/`!` comments, line continuation `\`. Placeholder resolution: look up in the same variant first, then primary; recursion depth ≤ 5; cycles → `{*}`.

- [ ] **Step 1: Write failing tests**
  - `reads yml and properties` — `application.yml` with `spring.application.name: user-service`, `server.port: 8081` → `get('server.port') === '8081'`; `application.properties` with `server.servlet.context-path=/u` → `get('server.servlet.context-path') === '/u'`.
  - `profile file values are variants` — base `inventory.url: http://localhost:8083`, `application-prod.yml` `inventory.url: lb://inventory-service` → `variants('inventory.url')` equals `['http://localhost:8083', 'lb://inventory-service']`, `get` returns the base.
  - `multi-document on-profile` — second YAML document with `spring.config.activate.on-profile: docker` and `server.port: 9000` → `variants('server.port')` includes `'9000'`.
  - `forced profile becomes primary` — same as above with `{ profile: 'prod' }` → `get('inventory.url') === 'lb://inventory-service'`.
  - `placeholders with defaults and nesting` — `a: ${b}/x`, `b: ${c:http://h}` → `resolve('${a}/y')` equals `['http://h/x/y']`; `resolve('${missing}/y')` equals `['{*}/y']`.
  - `list keys` — gateway routes YAML list → `keys('spring.cloud.gateway.routes')` contains `spring.cloud.gateway.routes[0].uri` and `get` of it returns `lb://user-service`.
  - `test resources are ignored` — passing a `src/test/resources/application.yml` path has no effect.
- [ ] **Step 2: Run** `npx vitest run test/framework-config.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement** with the `yaml` package (`parseAllDocuments`).
- [ ] **Step 4: Run** — Expected: PASS.
- [ ] **Step 5: Commit** `feat(framework): spring config reader with profiles and placeholders`.

---

### Task 5: Framework runtime in core + indexer wiring

**Files:**
- Modify: `src/core/types.ts`, `src/core/indexer.ts`, `src/cli/main.ts`, `src/mcp/server.ts` (pass profile through)
- Create: `src/core/framework.ts`, `src/framework/registry.ts` (empty plugin list for now), `src/framework/values.ts`
- Test: `test/framework-runtime.test.ts`

**Interfaces:**
- Consumes: `loadModuleConfig` (Task 4), `normalizePath`/`joinPaths` (Task 3), `ModuleInfo.externalDeps` (Task 1).
- Produces (in `src/core/types.ts`):

```ts
export interface FrameworkModule { id: number; path: string; name: string; externalDeps: string[]; serviceName: string | null; contextPath: string | null; port: number | null }
export interface FrameworkDetect { dependency?: string[]; import?: string[]; config?: string[] }  // artifactId or group:artifact; import package prefix; config key prefix
export interface Emit {
  service(e: { moduleId: number; name: string; port: number | null; contextPath: string | null }): void;
  endpoint(e: { symbolId: number; moduleId: number; httpMethod: string; path: string }): void;          // httpMethod upper-case or 'ANY'; path = full (context-path included by caller)
  remoteCall(e: { symbolId: number; moduleId: number; client: string; httpMethod: string; line: number; variants: { targetService: string | null; path: string | null }[]; confidence?: number }): void;
  channel(e: { symbolId: number; moduleId: number; broker: string; direction: 'produce' | 'consume'; name: string; line: number }): void;
  entity(e: { symbolId: number; tableName: string }): void;
  tag(e: { symbolId: number; key: string; value: string }): void;
}
export interface EnrichContext {
  db: DatabaseSync;                         // read-only by convention
  module: FrameworkModule;                  // modules are enriched one at a time
  config: ModuleConfig;                     // from src/framework/config.ts (type-only import)
  emit: Emit;
}
export interface FrameworkPlugin { id: string; language: string; detect: FrameworkDetect; enrich(ctx: EnrichContext): void }
```

```ts
// src/core/framework.ts
export interface FrameworkRunOptions { profile?: string; plugins?: FrameworkPlugin[] }   // plugins defaults to registry
/** inside the caller's transaction: wipe tags/endpoints/remote_calls/channels/entities and modules.service_name/port/context_path,
 *  then for each plugin in order, for each module where detect matches, enrich; then linkRemoteCalls (Task 10; a no-op stub until then).
 *  Writes meta plugins_enabled = "id:N,..." (N = modules enabled), sorted by registry order. */
export function runFrameworks(store: Store, root: string, configFiles: string[], opts?: FrameworkRunOptions): void;
export function frameworkFingerprint(root: string, configFiles: WalkedFile[], profile: string | undefined): string;   // sha1 of config path|size|mtime, rules.yaml content, profile, GRAPHTICA_VERSION

// src/framework/values.ts — shared by YAML engine and TS plugins
/** ArgValue → candidate strings. string/number → [value]; name → constant lookup; concat → cartesian join (≤ 8);
 *  unknown parts → '{*}'; a 'name' with no single known value → ['{*}']. Placeholders in results resolved via config. */
export function resolveArg(db: DatabaseSync, config: ModuleConfig, srcSymbolId: number, v: ArgValue): string[];
```

Detect semantics: `dependency` entry matches if any `externalDeps` item equals it or ends with `:${entry}`; `import` matches if any file of the module has an import (single or wildcard, from `file_context.imports_json`) starting with the prefix; `config` matches if `config.keys(prefix)` is non-empty. A plugin with an empty detect object always matches. Any matching clause enables the plugin for the module (spec §7.3 fallback).

Constant lookup in `resolveArg` (A1): for `name` `N` → field `N` in the src symbol's enclosing types (walk `parent_id`); for `X.N` → fields whose fqn ends with `.X#N` or equals `X#N`, same-module first, else all; for a static import `a.b.X.N` in the file's context → fqn `a.b.X#N`. Value = `constants.value`, or `config.resolve(constants.value_expr)` when the field has `@Value`. More than one distinct value → `['{*}']`.

Indexer wiring: after the main resolve/overrides step **in the same transaction**, call `runFrameworks` when `anyChange || frameworkFingerprint changed || meta 'framework_fp' missing`; store the new fingerprint in meta `framework_fp`. `IndexOptions` gets `profile?: string`; CLI `index`, `update`, `mcp` get `--profile <name>`; `createMcpServer` takes `profile` in `McpOptions` and passes it to `indexWorkspace`.

- [ ] **Step 1: Write failing tests** (`test/framework-runtime.test.ts`), using a fake plugin passed via `opts.plugins` (call `runFrameworks` directly after `indexWorkspace`, and also through `indexWorkspace` by temporarily registering it — expose `setFrameworkPluginsForTest(plugins)` in `registry.ts`):
  - `detect by dependency, import or config` — 3 modules: one with `spring-kafka` dep, one importing `org.springframework.kafka.annotation.KafkaListener`, one with neither → fake plugin with `detect: { dependency: ['spring-kafka'], import: ['org.springframework.kafka'] }` enriches exactly the first two (record `ctx.module.path`).
  - `rerun wipes previous concepts` — fake plugin emits a tag on every class; after deleting a class file and reindexing, its tag is gone and no duplicates exist.
  - `config-only change reruns frameworks` (Review Focus 4) — fake plugin emits a tag with `ctx.config.get('x')`; edit only `application.yml` (`x: 1` → `x: 2`), `indexWorkspace` → tag value `2`.
  - `resolveArg` cases: literal; `concat("http://h/users/", name id)` → `['http://h/users/{*}']`; static final constant in the same class; `@Value("${u}")` field with `u` in config → resolved; constant name defined with two different values in two classes of the same simple name → `['{*}']`.
  - `plugins_enabled meta` — equals `fake:2`.
- [ ] **Step 2: Run** `npx vitest run test/framework-runtime.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement** `framework.ts`, `values.ts`, `registry.ts` (exports `frameworkPlugins(): FrameworkPlugin[]`), indexer and CLI/MCP wiring. Module rows for `FrameworkModule.externalDeps` come from the `ModuleInfo` list already computed in `syncModules` (pass it into `runFrameworks` via the indexer; add an optional `modules?: ModuleInfo[]` to `FrameworkRunOptions`; when absent, re-discover from the walk).
- [ ] **Step 4: Run** `npm test` — Expected: all PASS.
- [ ] **Step 5: Commit** `feat(core): framework plugin runtime and indexer wiring`.

---

### Task 6: Declarative YAML engine + rules.yaml + NestJS synthetic test

**Files:**
- Create: `src/framework/engine.ts`, `test/fixtures/framework/nestjs.yaml`
- Modify: `src/framework/registry.ts` (load `<root>/.graphtica/rules.yaml`), `scripts/copy-assets.mjs`, `package.json` `files` (add `src/framework/rules`)
- Test: `test/framework-engine.test.ts`

**Interfaces:**
- Consumes: Task 5 types, `resolveArg`, `joinPaths`.
- Produces:

```ts
export function pluginFromYaml(text: string, source: string): FrameworkPlugin[];   // a file may hold several YAML documents; zod-validated, error message names `source`
```

YAML format (the builder's choice per spec §19; keep it exactly so rules files and `rules.yaml` share it):

```yaml
id: spring-web
language: java
detect: { dependency: [spring-boot-starter-web, spring-boot-starter-webflux], import: [org.springframework.web.bind.annotation] }
endpoints:
  require_class: [RestController, Controller]       # optional; class must carry one (meta-annotations count)
  class_prefix: { annotation: RequestMapping, arg: [value, path] }
  inherit: true                                     # method without mapping inherits from the method it overrides (overrides refs)
  methods:
    - { annotation: GetMapping, http: GET, arg: [value, path] }
    - { annotation: RequestMapping, http_from_arg: method, arg: [value, path] }   # RequestMethod.GET → GET; absent → ANY
tags:
  - { annotation: RestController, key: stereotype, value: controller, on: class }   # on: class|method|field (default class)
entities:
  - { annotation: Entity, table: { annotation: Table, arg: name }, default: snake_case }
channels:
  - { annotation: KafkaListener, broker: kafka, direction: consume, arg: [topics, value], on: method }
remote_interfaces:
  - client: feign
    class: { annotation: FeignClient, service_arg: [name, value], url_arg: url, path_arg: path }
    methods: [ { annotation: GetMapping, http: GET, arg: [value, path] } ]       # same shape as endpoints.methods
```

Engine rules:
- Annotation match by last name segment; **meta-annotations**: an `annotation`-kind symbol in the repo whose own annotations include `X` (transitively, depth ≤ 3) matches `X`; args are read from the usage site, falling back to the meta-annotation's args.
- Arg values go through `resolveArg`; arrays yield one result per item; `path` defaults to `''` when absent.
- Endpoint path = `joinPaths(module.contextPath, classPrefix, methodPath)`; one endpoint per (prefix × path × http method) combination.
- `inherit`: a method of a `require_class` class with no mapping annotation, overriding (via `overrides` refs) a method that has one → endpoint on the overriding method using the overridden method's mapping and the overridden type's class prefix.
- Entities: `default: snake_case` → `UserAccount` → `user_account`.
- Remote interfaces: one `remoteCall` per method: `targetService` = resolved service arg; if `url_arg` resolves, add variants from `parseUrl` of each url value (host → service name, path → prefix); path = `joinPaths(urlPath, pathArg, methodPath)`; `line` = method line.
- `registry.ts`: built-in `src/framework/rules/*.yaml` (loaded via `new URL('./rules/', import.meta.url)`), then TS plugins, then `<root>/.graphtica/rules.yaml` if present (user rules run last; a parse error is reported to stderr and the file is skipped — never aborts indexing).

- [ ] **Step 1: Write failing tests** (`test/framework-engine.test.ts`). Build input without Java: open an in-memory store, insert files/symbols/annotations directly (helper `synth(store, {...})` in the test file) — this is the NestJS synthetic test from spec §10.
  - `nestjs controller via yaml` — `nestjs.yaml` (`@Controller` class prefix arg `value`, `@Get`/`@Post` methods, tag `stereotype=controller`); class `UsersController` `@Controller('users')`, method `findOne` `@Get(':id')` → endpoint `GET /users/{*}` (`path_norm`), tag `stereotype=controller`.
  - `request mapping method from arg and ANY` — `@RequestMapping(value="/a", method=RequestMethod.POST)` → `POST /a`; `@RequestMapping("/b")` → `ANY /b`.
  - `meta-annotation` — annotation type `AdminGet` annotated `@GetMapping`, used as `@AdminGet("/admin")` → `GET /admin`.
  - `inherit from generated interface` (Review Focus 1) — interface `UsersApi` (file `generated=1`) method `list()` with `@GetMapping("/users")` and class `@RequestMapping("/api")`; class `UsersController @RestController implements UsersApi` with `list()` and an `overrides` ref → endpoint `GET /api/users` on `UsersController#list()`, none on the interface (it lacks `require_class`).
  - `rules.yaml user rule` — `<root>/.graphtica/rules.yaml` with a tag rule for `@DomainService` → tag emitted; a malformed `rules.yaml` → indexing completes, stderr mentions `rules.yaml`.
  - `zod error names the source` — `pluginFromYaml('id: 1', 'x.yaml')` throws a message containing `x.yaml`.
- [ ] **Step 2: Run** `npx vitest run test/framework-engine.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement** engine, registry loading, asset copying.
- [ ] **Step 4: Run** `npm test` and `npm run build && node -e "import('./dist/framework/registry.js').then(m=>console.log(m.frameworkPlugins().length))"` — Expected: tests PASS; build prints `0` or more without throwing (rules dir copied).
- [ ] **Step 5: Commit** `feat(framework): declarative yaml engine, user rules, nestjs synthetic test`.

---

### Task 7: spring-core, spring-web, spring-data on a monolith fixture

**Files:**
- Create: `src/framework/rules/spring-core.yaml`, `spring-web.yaml`, `spring-data.yaml`, `src/framework/spring-core.ts`, `test/fixtures/spring-monolith/**`
- Modify: `src/framework/registry.ts`
- Test: `test/spring-monolith.test.ts`

**Interfaces:**
- Produces: plugin ids `spring-core` (YAML tags + TS services, registered as two plugins: `spring-core` YAML then `spring-core-services` TS), `spring-web`, `spring-data`. Order in registry: `spring-core-services`, `spring-core`, `spring-web`, `spring-data`, then (later tasks) `openfeign`, `spring-http-interface`, `spring-kafka`, `spring-http-clients`, `spring-kafka-producer`, `spring-cloud-gateway`.

Contents:
- `spring-core-services` (TS, detect `{ dependency: [spring-boot], import: [org.springframework.boot] }`): if the module has a class with `@SpringBootApplication`, `emit.service({ name: config.get('spring.application.name') ?? <module dir name or root name>, port: Number(config.get('server.port')) || null, contextPath: config.get('server.servlet.context-path') ?? config.get('spring.webflux.base-path') })`. The runner must apply service rows before later plugins run so `ctx.module.contextPath` is set for spring-web.
- `spring-core.yaml`: tags `stereotype` = `component|service|repository|controller|controller|configuration` for `@Component/@Service/@Repository/@Controller/@RestController/@Configuration`; tag `bean` (value `bean`) on methods with `@Bean`.
- `spring-web.yaml`: as in the Task 6 example, all five `*Mapping` annotations + `RequestMapping`, `require_class: [RestController, Controller]`, `inherit: true`.
- `spring-data.yaml` (detect `spring-boot-starter-data-jpa`, `spring-data-jpa`, import `jakarta.persistence`, `javax.persistence`): entities from `@Entity` with `@Table(name)` / snake_case; tag `stereotype=repository` on interfaces that extend `JpaRepository|CrudRepository|PagingAndSortingRepository|ListCrudRepository|Repository` — express as a YAML `tags` rule with `extends: [...]` instead of `annotation` (add `extends` matching to the engine: the type has an `extends`/`implements` ref whose `target_name` last segment is in the list).

Fixture `test/fixtures/spring-monolith` (single Maven module `shop`, pom with `spring-boot-starter-web`, `spring-boot-starter-data-jpa`; `src/main/resources/application.yml`: `spring.application.name: shop`, `server.port: 8080`, `server.servlet.context-path: /shop`):
- `com.shop.ShopApplication` `@SpringBootApplication` with `main(String[])`.
- `com.shop.web.OrderController` `@RestController @RequestMapping("/orders")`: `@GetMapping("/{id}") get(Long)`, `@PostMapping create(OrderRequest)`, `@RequestMapping(value="/search", method=RequestMethod.GET) search(String)`, `@AdminGet("/stats") stats()`; constructor-injects `OrderService`.
- `com.shop.web.AdminGet` annotation type meta-annotated `@GetMapping`.
- `com.shop.service.OrderService` interface + `OrderServiceImpl @Service` calling `orderRepository.findById(id)` and `save(...)`.
- `com.shop.repo.OrderRepository extends JpaRepository<Order, Long>`.
- `com.shop.domain.Order @Entity @Table(name="orders")`, `com.shop.domain.OrderLine @Entity` (no `@Table`).
- `target/generated-sources/openapi/com/shop/api/CustomersApi.java` interface `@RequestMapping("/api")` with `@GetMapping("/customers") list()`; `com.shop.web.CustomersController @RestController implements CustomersApi` overriding `list()` without annotations.

- [ ] **Step 1: Write failing tests** (`test/spring-monolith.test.ts`, `copyFixture('spring-monolith')`, `initRoot`, `indexWorkspace`), assert sorted rows:
  - services: `modules` row `''` → `service_name='shop'`, `port=8080`, `context_path='/shop'`.
  - endpoints (`http_method path_norm handler-fqn`): `GET /shop/orders/{*} com.shop.web.OrderController#get(Long)`, `POST /shop/orders com.shop.web.OrderController#create(OrderRequest)`, `GET /shop/orders/search com.shop.web.OrderController#search(String)`, `GET /shop/orders/stats com.shop.web.OrderController#stats()`, `GET /shop/api/customers com.shop.web.CustomersController#list()` — exactly these 5.
  - entities: `com.shop.domain.Order orders`, `com.shop.domain.OrderLine order_line`.
  - tags: `OrderController stereotype=controller`, `OrderServiceImpl stereotype=service`, `OrderRepository stereotype=repository`.
  - `OrderRepository` has a resolved `uses_type` ref to `com.shop.domain.Order` (Task 2).
  - meta `plugins_enabled` starts with `spring-core-services:1,spring-core:1,spring-web:1,spring-data:1`.
  - incremental equals full: change `context-path` to `/v2` in `application.yml` and remove `stats()` → concept dump (`endpoints`, `entities`, `tags`, service columns) equals a `--full` index of the same tree. Put a reusable `dumpConcepts(root): string[]` in `test/helpers.ts`.
- [ ] **Step 2: Run** `npx vitest run test/spring-monolith.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement** rule files, `spring-core.ts`, engine `extends` matching, registry order.
- [ ] **Step 4: Run** `npm test` — Expected: all PASS.
- [ ] **Step 5: Commit** `feat(spring): core, web and data plugins`.

---

### Task 8: OpenFeign, HTTP interface, Kafka listener on a microservices fixture

**Files:**
- Create: `src/framework/rules/openfeign.yaml`, `spring-http-interface.yaml`, `spring-kafka.yaml`, `test/fixtures/spring-micro/**`
- Test: `test/spring-micro.test.ts`

**Interfaces:**
- Consumes: Task 6 `remote_interfaces` and `channels` rules.
- Produces: plugins `openfeign` (detect `spring-cloud-starter-openfeign`, import `org.springframework.cloud.openfeign`), `spring-http-interface` (detect import `org.springframework.web.service.annotation`; class `@HttpExchange(url|value)`, methods `@GetExchange/@PostExchange/@PutExchange/@DeleteExchange/@PatchExchange` and `@HttpExchange(method=...)`, client `http_interface`, service from URL host only), `spring-kafka` (detect `spring-kafka`, import `org.springframework.kafka`; channel consume from `@KafkaListener(topics|value)`, on method; also `@KafkaListener` on a class applies to the class symbol).

Fixture `test/fixtures/spring-micro` — parent folder holding three repos (each its own Maven project, no root pom), plus a gateway:
- `gateway/` — pom with `spring-cloud-starter-gateway`; `GatewayApplication @SpringBootApplication`; `application.yml`: `spring.application.name: gateway`, `server.port: 8080`, routes `[ {id: users, uri: lb://user-service, predicates: [Path=/users/**]}, {id: orders, uri: lb://order-service, predicates: [Path=/orders/**]} ]`.
- `user-service/` — pom with web, data-jpa, kafka; `application.yml` name `user-service`, port `8081`; `UserController @RestController @RequestMapping("/users")` with `@GetMapping("/{id}") get(Long)` and `@DeleteMapping("/{id}") delete(Long)`; `UserService` interface + `UserServiceImpl` (Lombok `@RequiredArgsConstructor`, `private final UserRepository repo`); `UserRepository extends JpaRepository<User, Long>`; `User @Entity`; `OrderEventsListener` with `@KafkaListener(topics = Topics.ORDER_CREATED)` where `Topics.ORDER_CREATED = "order-created"`; class `com.shop.common.Money` (duplicate FQN, also in order-service).
- `order-service/` — pom with web, openfeign, kafka; `application.yml` name `order-service`, port `8082`, `inventory.url: http://localhost:8083`, `app.audit-topic: audit`; `application-prod.yml` `inventory.url: lb://inventory-service`; `OrderController @RestController @RequestMapping("/orders")` `@PostMapping create(OrderRequest)` and `@GetMapping("/{id}") get(Long)` with two overloads of `OrderService#create`; `UserClient @FeignClient(name = "user-service")` with `@GetMapping("/users/{id}") UserDto get(@PathVariable Long id)`; `OrderServiceImpl` calls `userClient.get(...)`, `kafkaTemplate.send("order-created", event)`, `kafkaTemplate.send(auditTopic, e)` with `@Value("${app.audit-topic}") String auditTopic`, `restTemplate.getForObject(inventoryUrl + "/inventory/api/stock/" + sku, Stock.class)` with `@Value("${inventory.url}") String inventoryUrl`, and `restTemplate.postForObject("https://api.stripe.com/v1/charges", req, Charge.class)`; a commented-out line `// userClient.delete(id);`; `com.shop.common.Money`.
- `inventory-service/` — pom with webflux; `application.yml` name `inventory-service`, port `8083`, `server.servlet.context-path: /inventory`; `StockController @RestController @RequestMapping("/api/stock")` `@GetMapping("/{sku}") get(String)`; `InventoryHttp @HttpExchange("http://user-service")` interface with `@GetExchange("/users/{id}") get(Long)`.

- [ ] **Step 1: Write failing tests** (`test/spring-micro.test.ts`):
  - services: `gateway 8080`, `inventory-service 8083 /inventory`, `order-service 8082`, `user-service 8081` (by module path).
  - feign remote_call: symbol `com.shop.order.UserClient#get(Long)`, client `feign`, `GET`, variants `[{targetService:'user-service', path:'/users/{*}'}]`.
  - http-interface remote_call: `com.shop.inventory.InventoryHttp#get(Long)`, client `http_interface`, `GET`, variants `[{targetService:'user-service', path:'/users/{*}'}]`.
  - kafka consume channel: `com.shop.user.OrderEventsListener#on(OrderEvent)` → `kafka consume order-created` (constant resolved — Review Focus 5).
  - `ambiguous constant is unknown` — add (in a `writeTree` workspace, not the fixture) two classes `a.Topics` and `b.Topics` with `ORDER_CREATED` = different values, listener uses `Topics.ORDER_CREATED` without an import that disambiguates → channel name `{*}`.
  - `placeholder topic` — `@KafkaListener(topics = "${app.topic}")` with `app.topic: t1` → channel `t1`.
  - commented-out `userClient.delete` produces no call ref (regression guard).
- [ ] **Step 2: Run** `npx vitest run test/spring-micro.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement** the three rule files (engine features already exist; extend the engine only if a test shows a gap, and say so in the commit body).
- [ ] **Step 4: Run** `npm test` — Expected: all PASS.
- [ ] **Step 5: Commit** `feat(spring): openfeign, http interface and kafka listener plugins`.

---

### Task 9: TS plugins — HTTP clients, Kafka producer, gateway routes

**Files:**
- Create: `src/framework/http-clients.ts`, `src/framework/kafka-producer.ts`, `src/framework/gateway.ts`
- Modify: `src/framework/registry.ts`
- Test: `test/spring-clients.test.ts`

**Interfaces:**
- Consumes: `resolveArg`, `parseUrl`, `joinPaths`, refs columns `receiver_type`, `args_json`, `call_json`.
- Produces: plugins `spring-http-clients` (detect: dependency `spring-web`, `spring-boot-starter-web`, `spring-boot-starter-webflux`, import `org.springframework.web`), `spring-kafka-producer` (detect as `spring-kafka`), `spring-cloud-gateway` (detect dependency `spring-cloud-starter-gateway`, config `spring.cloud.gateway`).

Algorithms:
- **RestTemplate** (`receiver_type = org.springframework.web.client.RestTemplate`): method → HTTP: `getForObject|getForEntity` GET, `postForObject|postForEntity|postForLocation` POST, `put` PUT, `delete` DELETE, `patchForObject` PATCH, `exchange` from arg 1 (`HttpMethod.X` name → X; else `ANY`). URL = `resolveArg(args[0])`.
- **WebClient / RestClient** (`org.springframework.web.reactive.function.client.WebClient`, `org.springframework.web.client.RestClient`): find sites on the same `(src_id, line)` — a chain shares the start line of its outermost invocation — where one ref has that `receiver_type` and name in `get|post|put|delete|patch` (HTTP = name upper-cased) or `method` (HTTP from arg 0), and another ref named `uri` whose `call_json.receiver` is a `call` to that method; URL = `resolveArg(uri.args[0])`; a lambda/unknown first arg → URL unknown.
- URL → variants: for each resolved string, `parseUrl`; `targetService` = host when host is a name (not `localhost`/`127.0.0.1`/IP); for localhost/IP with a port, the service whose `port` equals it (look up across all modules' `service_name/port`, which spring-core-services emitted earlier in the run); host null or unknown (`{*}`) → `targetService = null`. `path` = parsed path, or `null` when the whole URL is unknown (`'{*}'`). Emit one `remoteCall` per site with all distinct variants (primary first), client `rest_template | web_client | rest_client`, `line` = ref line, `symbolId` = ref `src_id`.
- **KafkaTemplate.send** (`receiver_type` starting `org.springframework.kafka.core.KafkaTemplate`, name `send`): topic = `resolveArg(args[0])`, one `channel` produce per distinct value, `{*}` kept as is.
- **Gateway**: for each `spring.cloud.gateway.routes[i]` (also `spring.cloud.gateway.server.webflux.routes[i]`), `uri` → service via the same URL→service rule, each `predicates[j]` starting `Path=` → `emit.tag({ symbolId: <the @SpringBootApplication class>, key: 'gateway_route', value: '<Path pattern> -> <service or uri>' })`.

- [ ] **Step 1: Write failing tests** (`test/spring-clients.test.ts`, on `copyFixture('spring-micro')` unless stated):
  - RestTemplate with `@Value` + concat (Review Focus 2): site in `OrderServiceImpl` → client `rest_template`, `GET`, variants `[{targetService:'inventory-service', path:'/inventory/api/stock/{*}'}]` — primary via `localhost:8083` port match, prod variant via `lb://inventory-service` collapses to the same entry (distinct).
  - external host: `postForObject("https://api.stripe.com/v1/charges", …)` → `POST`, variants `[{targetService:'api.stripe.com', path:'/v1/charges'}]`.
  - WebClient chain in a `writeTree` workspace: `webClient.get().uri("/users/{id}", id).retrieve()` with field `WebClient webClient` → `GET`, variants `[{targetService:null, path:'/users/{*}'}]`; `webClient.post().uri(b -> b.path("/x").build())` → `POST`, variants `[{targetService:null, path:null}]`.
  - RestTemplate `exchange(url, HttpMethod.PUT, …)` → `PUT`.
  - Kafka produce: `OrderServiceImpl#…` channels `kafka produce order-created` and `kafka produce audit`.
  - Gateway tags on `com.shop.gateway.GatewayApplication`: `gateway_route=/users/** -> user-service`, `gateway_route=/orders/** -> order-service`.
  - incremental equals full: change `inventory.url` in `application.yml` to `http://localhost:9999` → concept dump equals a full index; the primary variant now has `targetService: null` (no service on port 9999), the prod variant still names `inventory-service`.
- [ ] **Step 2: Run** `npx vitest run test/spring-clients.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement** the three plugins.
- [ ] **Step 4: Run** `npm test` — Expected: all PASS.
- [ ] **Step 5: Commit** `feat(spring): http client, kafka producer and gateway plugins`.

---

### Task 10: Cross-service linker + golden test

**Files:**
- Create: `src/core/linker.ts`
- Modify: `src/core/framework.ts` (call linker after plugins)
- Test: `test/linker.test.ts`, `test/spring-micro.test.ts`

**Interfaces:**
- Produces:

```ts
/** spec §7.5: for each remote_call, try variants in order; first match wins. Sets remote_calls.endpoint_id, confidence, and target_service/path/path_norm of the matching variant (primary variant when none match). */
export function linkRemoteCalls(store: Store): void;
```

Matching for one variant `{targetService, path}` (`path` null → skip):
1. `targetService` non-null: endpoints of modules whose `service_name = targetService`, same HTTP method (either side `ANY` matches), `path_norm = normalizePath(path)`. Exactly one → link, confidence 1. Several (overloaded mappings) → link the first by endpoint id with confidence `1/n`. Service name exists but no endpoint matches → no link. No module has that service name → external, no link.
2. `targetService` null: same match over all services' endpoints, excluding the caller's own module; exactly one → link with confidence `0.5`; several → no link (A1).

Channels need no stored link: queries join `channels` on `broker` + `name` with opposite `direction` (spec §7.5 step 3); `{*}` names never join.

- [ ] **Step 1: Write failing tests**
  - `test/linker.test.ts` (synthetic rows in an in-memory store): service match; `ANY` endpoint matches `GET`; null service → 0.5; null service with two candidate endpoints → no link; unknown service name → no link; variants: first variant fails, second matches → linked and row shows the second variant's service/path.
  - `test/spring-micro.test.ts` golden: a `dumpLinks(root)` listing `caller-fqn client METHOD path_norm -> service handler-fqn confidence` equals exactly:
    - `com.shop.order.UserClient#get(Long) feign GET /users/{*} -> user-service com.shop.user.UserController#get(Long) 1`
    - `com.shop.inventory.InventoryHttp#get(Long) http_interface GET /users/{*} -> user-service com.shop.user.UserController#get(Long) 1`
    - `com.shop.order.OrderServiceImpl#… rest_template GET /inventory/api/stock/{*} -> inventory-service com.shop.inventory.StockController#get(String) 1` (use the real method fqn)
    - `com.shop.order.OrderServiceImpl#… rest_template POST /v1/charges -> (none)`
  - channel join: `kafka order-created`: producer `order-service` `OrderServiceImpl#…` ↔ consumer `user-service` `OrderEventsListener#on(OrderEvent)` (query with SQL in the test).
  - incremental equals full on the micro fixture: delete `user-service/.../UserController.java` → `dumpLinks` shows the Feign call unlinked in both incremental and full; restore it → linked again.
- [ ] **Step 2: Run** `npx vitest run test/linker.test.ts test/spring-micro.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement** `linker.ts` and the call in `runFrameworks`.
- [ ] **Step 4: Run** `npm test` — Expected: all PASS.
- [ ] **Step 5: Commit** `feat(core): cross-service linker`.

---

### Task 11: `endpoint` tool

**Files:**
- Create: `src/query/endpoint.ts`
- Modify: `src/mcp/server.ts`
- Test: `test/query-spring.test.ts`

**Interfaces:**
- Consumes: `directCallees` (`src/query/call-graph.ts`), `symById`, `resolveSymbolArg`, `truncate`, `normalizePath`.
- Produces:

```ts
export function endpoint(store: Store, q: { query: string; limit?: number }): string;
/** shared with impact/module_overview */
export function endpointsOf(store: Store, symbolId: number): { id: number; http_method: string; path: string; service: string | null }[];
```

Query parsing: optional leading HTTP method (`POST /orders`), then a path (normalized, matched against `path_norm` exactly, else `path_norm LIKE '%' || q || '%'`), else a handler name via `resolveSymbolArg`. More than 10 matching endpoints → list them (`METHOD path  service  handler  path:line`) and stop.

Output for each matched endpoint (spec §11): header line `METHOD path  service  handler-fqn  path:line`, then a callee tree, depth ≤ 4, using `directCallees`, with these rules:
- a callee that is overridden (has incoming `overrides` refs) expands to its implementations (`(impl of X)`; `~` when > 1);
- unresolved call sites whose `receiver_type` is a type tagged `stereotype=repository` → leaf `[repo] <receiver simple name>.<method>  path:line` (line of the call site);
- a symbol with `remote_calls` rows → line `→ HTTP METHOD service path` and, if linked, `⇒ service handler-fqn  path:line`, then continue the tree from that handler (the hop consumes one depth level);
- a symbol with produce `channels` → `→ kafka produce name`, then one `⇒ consumed by service handler  path:line` per consumer (no further expansion).
- Indent two spaces per level; cycles printed once; `truncate()` applies.

Register MCP tool `endpoint` (description: "Find an HTTP endpoint (e.g. `POST /orders`, `/orders`, or handler name) and show its handler and call chain down to repositories, remote calls (across services) and Kafka topics.").

- [ ] **Step 1: Write failing tests** (`test/query-spring.test.ts`, micro fixture indexed once in `beforeAll`):
  - `endpoint POST /orders` output contains, in order: header with `POST /orders  order-service  com.shop.order.OrderController#create(OrderRequest)`; a line with `OrderServiceImpl#create` and `(impl of`; `→ HTTP GET user-service /users/{*}`; `⇒ user-service com.shop.user.UserController#get(Long)`; a deeper line containing `[repo] UserRepository.findById`; `→ kafka produce order-created`; `⇒ consumed by user-service com.shop.user.OrderEventsListener#on(OrderEvent)`.
  - `endpoint by handler name` — `query: 'StockController#get'` → header `GET /inventory/api/stock/{*}  inventory-service`.
  - `no match` → `No endpoint matches "/nope".`
  - `limit` respected: `limit: 3` → 3 lines + `… N more (use limit/offset)`.
  - MCP: the tool is listed and returns text (extend `test/mcp.test.ts`).
- [ ] **Step 2: Run** — Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `npm test` — Expected: PASS.
- [ ] **Step 5: Commit** `feat(query): endpoint tool`.

---

### Task 12: `service_map` and `module_overview` tools

**Files:**
- Create: `src/query/service-map.ts`, `src/query/module-overview.ts`
- Modify: `src/mcp/server.ts`, `src/query/find-symbol.ts` (+ `service` filter: `m.service_name = ?`; MCP `find_symbol` gets `service?`)
- Test: `test/query-spring.test.ts`

**Interfaces:**
- Produces:

```ts
export function serviceMap(store: Store): string;
export function moduleOverview(store: Store, q: { module?: string; path?: string; limit?: number }): string;
```

`service_map` output, one block per service sorted by name:

```
order-service  :8082  order-service/  2 endpoints
  → HTTP user-service (1), inventory-service (1), external api.stripe.com (1)
  → kafka produce order-created → user-service; audit (no consumer)
user-service  :8081  user-service/  2 endpoints
  ← kafka consume order-created ← order-service
gateway  :8080  gateway/  0 endpoints
  routes /users/** -> user-service; /orders/** -> order-service
```

Unlinked calls with a service name that is not a project service are `external <name>`; calls with no service and no link are counted as `unknown (n)`. Modules that are not services are not listed; when no service exists print `No Spring services found (N modules). Use module_overview.`

`module_overview`: `module` matches `modules.path` or `modules.name` or `service_name`; `path` is a directory prefix of `files.path`. Output sections (each ≤ 10 lines, `… N more`): `Key types` (by file+member rank, `kind fqn  path:line  ← incoming`), `Endpoints` (`METHOD path  handler  path:line`), `Entities` (`fqn  table  path:line`), `Remote calls` and `Channels` when present.

- [ ] **Step 1: Write failing tests**
  - `service_map` on the micro fixture equals an expected multi-line string (write it in the test from the fixture facts; sorted service names: `gateway`, `inventory-service`, `order-service`, `user-service`).
  - `service_map` on `java-basic` → starts with `No Spring services found`.
  - `module_overview module=user-service` contains `Endpoints`, `GET /users/{*}`, `Entities`, `com.shop.user.User  user`.
  - `module_overview path=order-service/src/main/java/com/shop/order` contains `UserClient`.
  - `find_symbol` with `service: 'user-service', query: 'Money'` returns only the user-service `com.shop.common.Money`.
- [ ] **Step 2: Run** — Expected: FAIL.
- [ ] **Step 3: Implement** and register both MCP tools.
- [ ] **Step 4: Run** `npm test` — Expected: PASS.
- [ ] **Step 5: Commit** `feat(query): service_map and module_overview tools`.

---

### Task 13: `impact` tool

**Files:**
- Create: `src/query/impact.ts`
- Modify: `src/mcp/server.ts`
- Test: `test/query-spring.test.ts`

**Interfaces:**
- Consumes: `directCallers`, `endpointsOf` (Task 11).
- Produces:

```ts
export function impact(store: Store, q: { file?: string; symbol?: string; limit?: number }): string;
```

Start set: all method/constructor symbols in `file` (path relative to root or a unique suffix), or the one `symbol` (a type expands to its methods). Walk upward with `directCallers` (already includes calls through overridden interface methods), max 8 levels, max 500 visited symbols. A visited symbol is an **entry point** when it is an endpoint handler, a consume-channel symbol, or a method named `main` with one `String[]` param. Cross-service: when an entry endpoint is the `endpoint_id` of some `remote_calls`, continue upward from those remote-call symbols (in the caller's service). When a reached symbol is a Kafka consumer, add one line per producer of that topic (`triggered by kafka <topic> ← <service> <producer-fqn>`), no further expansion.

Output grouped by service (module service name, else module path), entries sorted by hop count then fqn:

```
Impact of user-service/src/main/java/com/shop/user/UserServiceImpl.java (3 methods)
user-service
  GET /users/{*}  com.shop.user.UserController#get(Long)  path:line  (1 hop)
order-service
  POST /orders  com.shop.order.OrderController#create(OrderRequest)  path:line  (4 hops, via HTTP GET /users/{*})
```

No entry reached → `No endpoint, listener or main method reaches <target> (checked N callers).`

- [ ] **Step 1: Write failing tests**
  - `impact file=UserServiceImpl.java` contains `user-service`, `GET /users/{*}  com.shop.user.UserController#get(Long)`, then `order-service` and `POST /orders` with `via HTTP GET /users/{*}`, and also `inventory-service` is absent unless reached (InventoryHttp has no callers in the fixture → it does not appear).
  - `impact symbol=com.shop.user.OrderEventsListener#on(OrderEvent)` → the listener itself as entry and a `triggered by kafka order-created ← order-service` line.
  - `impact` of an unused method → the `No endpoint, listener or main method` message.
  - `impact file` not indexed → `No indexed file matches "<file>".`
- [ ] **Step 2: Run** — Expected: FAIL.
- [ ] **Step 3: Implement** and register the MCP tool (description: "What breaks if this file/symbol changes: walks callers up to endpoints, Kafka listeners and main methods, across services, grouped by service. Run after editing.").
- [ ] **Step 4: Run** `npm test` — Expected: PASS.
- [ ] **Step 5: Commit** `feat(query): impact tool`.

---

### Task 14: CODEMAP service sections, status additions, docs

**Files:**
- Modify: `src/core/codemap.ts`, `src/query/status.ts`, `CLAUDE.md`
- Test: `test/codemap.test.ts`, `test/query.test.ts` (status), `test/cli.test.ts`

**Interfaces:**
- Consumes: concept tables, `serviceMap` building blocks (share helpers via `src/query/service-map.ts` exports if useful).

CODEMAP order (spec §12): header (root name, number of services/modules/files) → `## Services` table (`| service | port | path | endpoints | calls |`, **always complete regardless of budget**) → per service `## <service>`: up to 15 endpoints (`METHOD path → Handler#method  path:line`), key types (existing `typeEntries` filtered to that service's modules), entities (one line, comma-separated `Entity(table)`) → `## Other modules` one line each (existing `moduleSection` rows for non-service modules) → `## Key types` for non-service modules. Budget: render header + services table first, then fill service sections round-robin by rank (one entry per service per round) until the budget is hit, so one big service cannot starve the others. When no services exist, output stays as in P1 (keep the P1 codemap tests passing). Footer line mentions `endpoint`, `service_map`, `impact` tools.

`status` gains: `plugins: <plugins_enabled meta or none>`, `services: N`, `endpoints: N`, `remote calls linked: x/y`, `channels: N`, and `warning: <module> uses openapi-generator but no generated sources are indexed — build the project to index them` per module with `openApiGenerator` and no `generated=1` file (store the module paths in meta `openapi_missing` during `syncModules`).

`CLAUDE.md`: update "Framework plugins" in Architecture (now built: runner, YAML engine format pointer, registry order, linker), the source-of-truth line (P2 done), and the rule "framework stage is recomputed fully on any change — keep it that way or add incremental-equals-full tests for concept tables".

- [ ] **Step 1: Write failing tests**
  - codemap on micro fixture: contains `## Services`, a row for each of the 4 services, `## order-service`, `POST /orders → OrderController#create`; with `budgetTokens: 300` the services table still lists all 4 services; output is byte-identical across two renders (stability).
  - status on micro fixture contains `plugins: spring-core-services:4`, `services: 4`, `remote calls linked: 3/4`.
  - status warning: workspace whose pom contains `openapi-generator-maven-plugin` and no `target/generated-sources` → line starting `warning:` naming the module.
  - CLI smoke: `graphtica index` on a copy of the micro fixture exits 0 and `CODEMAP.md` contains `## Services`; `graphtica index --profile prod` exits 0.
- [ ] **Step 2: Run** `npx vitest run test/codemap.test.ts test/query.test.ts test/cli.test.ts` — Expected: new tests FAIL.
- [ ] **Step 3: Implement**, then update `CLAUDE.md`.
- [ ] **Step 4: Run** `npm test && npx tsc --noEmit && npm run build` — Expected: all PASS, build succeeds; then smoke the built CLI on a scratchpad copy of `test/fixtures/spring-micro`: `init` → `index` → `status` → `map --stdout`, and read the output.
- [ ] **Step 5: Commit** `feat(codemap): service sections; status shows framework health` and push the branch; open the PR into `main`.
