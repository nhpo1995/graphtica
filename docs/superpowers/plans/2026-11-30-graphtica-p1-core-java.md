# Graphtica P1 — Core + Java Indexer + Basic MCP — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A working `graphtica` CLI + MCP server that indexes a plain Java workspace (one repo or a parent folder of repos) into SQLite and answers symbol/caller/callee/search queries, plus a basic `CODEMAP.md`.

**Architecture:** Three layers (spec §6): Core (walker, modules, store, indexer, rank, codemap, queries, MCP, CLI) knows nothing about Java; the Java language plugin extracts symbols/refs/comments with web-tree-sitter and resolves refs with a heuristic type resolver (spec §7.2, option A). Framework plugins, the cross-service linker, and Spring-aware tools come in P2.

**Tech Stack:** TypeScript (ESM), Node ≥ 22.13, `node:sqlite`, `web-tree-sitter@0.27.2`, `tree-sitter-java@0.23.5` (ships `tree-sitter-java.wasm`), `@modelcontextprotocol/sdk@^1.32`, `zod`, `commander`, `ignore`, `fast-xml-parser`, `vitest`.

**Spec:** `docs/superpowers/specs/2026-11-30-graphtica-design.md`

### Plan series (this is P1 of 4)

| Plan | Scope | Spec sections |
|---|---|---|
| **P1 (this)** | scaffold, store, walker/root/modules, Java extract + resolver, incremental indexer, rank, basic CODEMAP, queries, MCP (`find_symbol`, `symbol_context`, `callers`, `callees`, `search`, `status`), CLI | §3, §5, §6.1 (LanguagePlugin/Resolver), §7.1, §7.2, §7.4, §8, §9, §11 (part), §12 (part), §14 (part) |
| P2 | config reader, framework plugin engine (YAML + TS), Spring plugins, NestJS synthetic test, linker, `endpoint`/`service_map`/`impact`/`module_overview`, CODEMAP service sections | §6.1 (FrameworkPlugin), §7.3, §7.5, §10, §11 (rest), §12 |
| P3 | freshness (`fs.watch` + periodic scan), fingerprint staleness, Claude Code plugin, `setup claude|codex`, AGENTS.md markers, npm packaging | §13, §14 (rest), §15 |
| P4 | benchmark harness + runs | §17 |

## Global Constraints

- Node `>=22.13`; `"type": "module"`; no native build step at install time (WASM parser, `node:sqlite`).
- All data under `<root>/.graphtica/`; DB file `<root>/.graphtica/index.db`; `CODEMAP.md` at `<root>`.
- `<root>` = nearest ancestor (including cwd) containing `.graphtica/`; commands never create an index inside a child repo implicitly.
- Stored paths are relative to `<root>`, POSIX separators (`/`), even on Windows.
- Line numbers are 1-based everywhere (DB, outputs).
- Walker skips `.git/`, `target/`, `build/`, `.gradle/`, `node_modules/`, `.graphtica/` **except** `target/generated-sources/**` and `build/generated/**` (indexed with `generated = 1`); honors each repo's/directory's `.gitignore` for its own subtree.
- Method FQN format: `<package>.<Outer>.<Inner>#<name>(<ParamSimpleType>,...)`, generics stripped, varargs as `T...` → `T[]`; type FQN `<package>.<Outer>.<Inner>`.
- MCP output is plain text, one result per line with `path:line`, default max 30 result lines, trailing `… N more (use limit/offset)` when truncated, `~` prefix when confidence < 1.
- Never send code or data off the machine; no LLM/embedding calls.
- License MIT. Package name `graphtica`, bin `graphtica`.
- `SCHEMA_VERSION = 1`; on mismatch delete DB and fully reindex (no migrations).

## Review Focus

1. **Java file that fails to parse cleanly** (syntax errors, newer syntax the grammar doesn't know) → file stored with `parse_ok = 0`, whatever symbols tree-sitter recovered are kept, indexing continues. Test in Task 9.
2. **Huge files** (> 2 MB, e.g. generated blobs) → skipped by the walker and counted in `status` as `skipped_large`. Test in Task 3.
3. **CRLF line endings / Windows paths** → line numbers identical to LF version, stored paths use `/`. Test in Task 5.
4. **Same FQN in two modules** (copied DTO in two services) → resolver prefers same module, then modules it depends on. Test in Task 8.
5. **Command run from a child repo / no index** → walks up to find `.graphtica/`; if none, exits non-zero with message containing `graphtica init`. MCP tools return the same hint instead of throwing. Test in Tasks 3 and 12.

---

## File Structure

```
package.json, tsconfig.json, vitest.config.ts, .gitignore, LICENSE, README.md
src/
  core/
    types.ts            shared types + LanguagePlugin/Resolver/SymbolIndex interfaces
    root.ts             findRoot, initRoot
    walker.ts           walk workspace → WalkedFile[]
    modules.ts          Maven/Gradle module discovery
    store/schema.sql    DDL (full spec schema incl. P2 tables)
    store/store.ts      openStore + typed DAO methods
    symbol-index.ts     SymbolIndex implementation over Store
    indexer.ts          incremental pipeline
    rank.ts             PageRank
    codemap.ts          CODEMAP.md renderer + fingerprint
    format.ts           shared text-output helpers (truncate, loc)
  lang/java/
    parser.ts           load web-tree-sitter + Java grammar
    extract.ts          symbols, annotations, context, constants
    refs.ts             refs + call sites
    comments.ts         comment classification
    resolver.ts         JavaResolver
    index.ts            javaPlugin: LanguagePlugin
  lang/registry.ts      language plugin registry
  query/
    find-symbol.ts, symbol-context.ts, call-graph.ts, search.ts, status.ts
  mcp/server.ts
  cli/index.ts
test/
  fixtures/java-basic/  (multi-module Maven fixture, Task 5)
  helpers.ts            copyFixture(), tmp workspace helpers
  *.test.ts
```

---

### Task 1: Project scaffold + shared types

**Files:**
- Create: `package.json`, `tsconfig.json`, `vitest.config.ts`, `.gitignore`, `LICENSE` (MIT, copyright "Graphtica contributors"), `README.md` (one paragraph + "WIP"), `src/core/types.ts`, `test/helpers.ts`, `test/smoke.test.ts`

**Interfaces:**
- Produces (in `src/core/types.ts`, exact):

```ts
export type SymbolKind = 'class'|'interface'|'enum'|'record'|'annotation'|'method'|'constructor'|'field';
export type RefKind = 'import'|'extends'|'implements'|'overrides'|'call'|'uses_type'|'injects';
export type CommentKind = 'line'|'block'|'doc'|'commented_code'|'todo';

export type ArgValue =
  | { kind: 'string'; value: string } | { kind: 'number'; value: number } | { kind: 'bool'; value: boolean }
  | { kind: 'name'; name: string }                 // identifier or Qualified.NAME
  | { kind: 'concat'; parts: ArgValue[] }          // "a" + X + "b"
  | { kind: 'array'; items: ArgValue[] }
  | { kind: 'class'; typeName: string }            // Foo.class
  | { kind: 'unknown' };

export type Receiver =
  | { kind: 'none' } | { kind: 'this' } | { kind: 'super' }
  | { kind: 'var'; name: string; declaredType: string | null } // local/param/field; type as written, generics stripped
  | { kind: 'type'; typeName: string }                         // static call on a type name
  | { kind: 'call'; call: CallSite }                           // chained a.b().c()
  | { kind: 'new'; typeName: string }                          // new X().m()
  | { kind: 'unknown' };

export interface CallSite { name: string; argCount: number; argTypes: (string | null)[]; receiver: Receiver }

export interface ExtractedSymbol {
  localId: number; parentLocalId: number | null; kind: SymbolKind; name: string; fqn: string;
  signature: string; modifiers: string[]; lineStart: number; lineEnd: number; doc: string | null;
  typeRef: string | null;        // field type / method return type, simple name as written, generics stripped
  paramTypes: string[] | null;   // methods/ctors only
}
export interface ExtractedAnnotation { symbolLocalId: number; name: string; args: Record<string, ArgValue> } // single unnamed arg → key "value"
export interface ExtractedRef { srcLocalId: number; kind: RefKind; targetName: string; line: number; call?: CallSite; args?: ArgValue[] }
export interface ExtractedComment { lineStart: number; colStart: number; lineEnd: number; colEnd: number; kind: CommentKind }
export interface ExtractedConstant { symbolLocalId: number; value: string | null; valueExpr: string | null }
export interface FileContext { packageName: string; singleImports: Record<string, string>; wildcardImports: string[]; staticImports: string[] }
export interface Extracted {
  context: FileContext; symbols: ExtractedSymbol[]; annotations: ExtractedAnnotation[];
  refs: ExtractedRef[]; comments: ExtractedComment[]; constants: ExtractedConstant[]; parseOk: boolean;
}

export interface IndexedSymbol {
  id: number; kind: SymbolKind; name: string; fqn: string; typeRef: string | null;
  paramTypes: string[] | null; parentId: number | null; fileId: number; moduleId: number | null;
}
export interface SymbolIndex {
  byId(id: number): IndexedSymbol | undefined;
  typesByFqn(fqn: string): IndexedSymbol[];
  typesInPackage(pkg: string, simpleName: string): IndexedSymbol[];
  members(typeId: number, name: string): IndexedSymbol[];      // direct members only
  supertypes(typeId: number): number[];                        // resolved extends/implements targets
  contextOf(fileId: number): FileContext;
  moduleDeps(moduleId: number): number[];
}
export interface ResolveInput { refId: number; kind: RefKind; targetName: string; call: CallSite | null; src: IndexedSymbol; context: FileContext }
export interface ResolveOutput { refId: number; targets: { symbolId: number; confidence: number }[]; receiverType: string | null }
export interface Resolver { resolve(input: ResolveInput): ResolveOutput }

export interface LanguagePlugin {
  id: string; extensions: string[];
  init(): Promise<void>;
  extract(relPath: string, source: string): Extracted;
  createResolver(index: SymbolIndex): Resolver;
}
```

- Produces (in `test/helpers.ts`): `copyFixture(name: string): string` (copies `test/fixtures/<name>` to a fresh temp dir, returns abs path), `tmpDir(): string`, `writeTree(root: string, files: Record<string, string>): void`.

- [ ] **Step 1: Create `package.json`** — name `graphtica`, version `0.1.0`, `"type":"module"`, `"bin": {"graphtica": "dist/cli/index.js"}`, `"engines": {"node": ">=22.13"}`, `"files": ["dist","src/core/store/schema.sql"]`, scripts `build: tsc && node scripts/copy-assets.mjs` (copies `schema.sql` into `dist/core/store/`), `test: vitest run`, `typecheck: tsc --noEmit`. Dependencies at the versions in Tech Stack; dev: `typescript`, `vitest`, `@types/node`.
- [ ] **Step 2: Create `tsconfig.json`** — `target ES2023`, `module NodeNext`, `moduleResolution NodeNext`, `strict true`, `outDir dist`, `rootDir src`, `resolveJsonModule true`.
- [ ] **Step 3: Write `test/smoke.test.ts`** asserting `copyFixture` throws for a missing fixture name and `writeTree` creates nested files.
- [ ] **Step 4: Run** `npm install && npx vitest run test/smoke.test.ts` — Expected: FAIL (helpers missing).
- [ ] **Step 5: Implement `src/core/types.ts` and `test/helpers.ts`**.
- [ ] **Step 6: Run** `npx vitest run && npx tsc --noEmit` — Expected: PASS, no type errors.
- [ ] **Step 7: Commit** `chore: scaffold graphtica package and shared types`.

---

### Task 2: SQLite store

**Files:**
- Create: `src/core/store/schema.sql`, `src/core/store/store.ts`, `scripts/copy-assets.mjs`
- Test: `test/store.test.ts`

**Interfaces:**
- Consumes: types from Task 1.
- Produces: `export const SCHEMA_VERSION = 1;` and

```ts
export function openStore(dbPath: string): Store;   // creates/recreates schema; ':memory:' allowed
export class Store {
  db: DatabaseSync;
  close(): void;
  tx<T>(fn: () => T): T;                               // BEGIN/COMMIT/ROLLBACK
  getMeta(key: string): string | null; setMeta(key: string, value: string): void;
  upsertModule(m: { name: string; path: string; buildTool: string | null; parentPath: string | null }): number;
  setModuleDeps(moduleId: number, dependsOn: number[]): void;
  listModules(): { id: number; name: string; path: string; buildTool: string | null; parentId: number | null }[];
  listFiles(): { id: number; path: string; hash: string; mtime: number; size: number }[];
  deleteFile(path: string): void;                      // cascades
  insertFile(f: { moduleId: number | null; path: string; lang: string; hash: string; mtime: number; size: number; loc: number; parseOk: boolean; generated: boolean }): number;
  insertExtracted(fileId: number, x: Extracted): { localToId: Map<number, number>; insertedNames: Set<string> };
}
```

Schema = spec §8 verbatim **plus** these P1 extensions (spec §8 allows extension):
- `files.generated INTEGER DEFAULT 0`
- `symbols.type_ref TEXT`, `symbols.param_types TEXT` (JSON array or NULL)
- `refs.site_id INTEGER` (id of the first row for this call site; equals own id for single-target), `refs.receiver_type TEXT`, `refs.args_json TEXT`, `refs.call_json TEXT` (serialized `CallSite`), `refs.resolved INTEGER DEFAULT 0` (0 = pending, 1 = done incl. "unresolvable")
- `comments.col_start INTEGER`, `comments.col_end INTEGER`
- `CREATE TABLE file_context (file_id INTEGER PRIMARY KEY REFERENCES files(id) ON DELETE CASCADE, package TEXT, imports_json TEXT)`
- `constants` table exactly as spec §8 "Dữ liệu tại điểm gọi".
- FTS5 `symbols_fts` kept in sync by triggers on `symbols` (insert/delete).
- `PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL;` on open.

- [ ] **Step 1: Write failing tests** in `test/store.test.ts`:
  - `opens empty in-memory store with schema version` → `getMeta('schema_version') === '1'`.
  - `recreates DB when schema_version differs` → write file DB, set meta to `'0'`, reopen, file table empty and version `'1'`.
  - `deleteFile cascades` → insert file + `insertExtracted` with 1 class, 1 method, 1 ref, 1 comment, 1 annotation; `deleteFile`; all those tables have 0 rows.
  - `ref target SET NULL when target symbol's file deleted` → file A ref targets symbol in file B (set target_id manually); delete B; ref row exists with `target_id IS NULL`.
  - `fts finds symbol by name prefix` → `SELECT rowid FROM symbols_fts WHERE symbols_fts MATCH 'User*'` returns the inserted symbol id.
- [ ] **Step 2: Run** `npx vitest run test/store.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement `schema.sql`, `store.ts`, `copy-assets.mjs`** (schema loaded via `fs.readFileSync(new URL('./schema.sql', import.meta.url))`).
- [ ] **Step 4: Run** tests — Expected: PASS.
- [ ] **Step 5: Commit** `feat(store): sqlite schema and store`.

---

### Task 3: Root discovery + walker

**Files:**
- Create: `src/core/root.ts`, `src/core/walker.ts`
- Test: `test/root.test.ts`, `test/walker.test.ts`

**Interfaces:**
- Produces:

```ts
// root.ts
export const GRAPHTICA_DIR = '.graphtica';
export function findRoot(startDir: string): string | null;   // nearest ancestor (incl. startDir) containing .graphtica/
export class NoRootError extends Error {}                    // message: "No Graphtica index found from <dir>. Run `graphtica init` in your workspace root (the parent folder of your repos)."
export function requireRoot(startDir: string): string;       // throws NoRootError
export function initRoot(dir: string): { root: string; created: boolean };
export function dbPath(root: string): string;                // <root>/.graphtica/index.db

// walker.ts
export const MAX_FILE_BYTES = 2 * 1024 * 1024;
export interface WalkedFile { path: string; absPath: string; size: number; mtimeMs: number; generated: boolean }
export interface WalkResult { files: WalkedFile[]; skippedLarge: string[] }
export function walk(root: string, extensions: string[]): Promise<WalkResult>;
```

Walker rule: maintain a stack of `ignore` matchers; when entering a directory that has `.gitignore`, push a matcher whose patterns apply relative to that directory. Default-skipped dir names per Global Constraints, with the generated-sources exception (a path is `generated` iff it contains `/target/generated-sources/` or `/build/generated/`). Also always collect `pom.xml`, `build.gradle`, `build.gradle.kts`, `settings.gradle`, `settings.gradle.kts` regardless of `extensions` (needed by Task 4). Sort output by path.

- [ ] **Step 1: Write failing tests**:
  - root: `findRoot` from `<tmp>/ws/order-service/src` returns `<tmp>/ws` when `<tmp>/ws/.graphtica` exists; returns `null` when absent; `requireRoot` error message contains `graphtica init`.
  - walker (use `writeTree`): workspace with `.gitignore` at root ignoring `secret/`, child repo `svc/` with its own `.gitignore` ignoring `*.tmp.java`; files `svc/src/A.java`, `svc/src/B.tmp.java`, `secret/C.java`, `svc/target/classes/D.java`, `svc/target/generated-sources/openapi/E.java`, `svc/node_modules/x/F.java`, `svc/pom.xml`, and a 3 MB `svc/src/Big.java`. Expect files exactly `svc/pom.xml`, `svc/src/A.java`, `svc/target/generated-sources/openapi/E.java` (E has `generated: true`), `skippedLarge = ['svc/src/Big.java']`.
  - paths contain no `\`.
- [ ] **Step 2: Run** — Expected: FAIL.
- [ ] **Step 3: Implement**.
- [ ] **Step 4: Run** — Expected: PASS.
- [ ] **Step 5: Commit** `feat(core): root discovery and gitignore-aware walker`.

---

### Task 4: Maven/Gradle module discovery

**Files:**
- Create: `src/core/modules.ts`
- Test: `test/modules.test.ts`

**Interfaces:**
- Consumes: `WalkedFile` (Task 3).
- Produces:

```ts
export interface ModuleInfo { name: string; path: string /* dir rel to root, '' for root */; buildTool: 'maven' | 'gradle'; parentPath: string | null; dependsOnPaths: string[] }
export function discoverModules(root: string, files: WalkedFile[]): ModuleInfo[];
export function moduleForFile(modules: ModuleInfo[], filePath: string): ModuleInfo | null; // deepest module dir that prefixes filePath
```

Rules: every directory with `pom.xml` or `build.gradle(.kts)` is a module. Maven name = `<artifactId>`; parent = nearest ancestor module dir; `dependsOnPaths` = modules (anywhere in the workspace) whose `artifactId` appears in `<dependencies><dependency><artifactId>` (parse with `fast-xml-parser`). Gradle name = directory name (or `rootProject.name` from settings for the settings dir); deps from `project(':a:b')` occurrences in `build.gradle(.kts)` mapped via `settings.gradle` `include` entries (`:a:b` → `a/b`).

- [ ] **Step 1: Write failing tests**:
  - Maven: root `pom.xml` (artifactId `acme-parent`, modules common, app), `common/pom.xml` (`common`), `app/pom.xml` depending on `common` and on `spring-boot-starter-web` → 3 modules; `app.dependsOnPaths = ['common']`; `app.parentPath = ''`.
  - Gradle: `settings.gradle` with `rootProject.name = 'shop'` and `include 'order', 'shared:dto'`; `order/build.gradle` containing `implementation project(':shared:dto')` → module `order` depends on `shared/dto`.
  - Two separate repos side by side (`a/pom.xml`, `b/pom.xml`, no parent pom at root) → 2 modules with `parentPath = null`.
  - `moduleForFile(mods, 'app/src/main/java/X.java').path === 'app'`.
- [ ] **Step 2: Run** — Expected: FAIL.
- [ ] **Step 3: Implement**.
- [ ] **Step 4: Run** — Expected: PASS.
- [ ] **Step 5: Commit** `feat(core): maven and gradle module discovery`.

---

### Task 5: Java parser + symbol/annotation/context extraction (+ fixture)

**Files:**
- Create: `src/lang/java/parser.ts`, `src/lang/java/extract.ts`, `test/fixtures/java-basic/**`
- Test: `test/java-extract.test.ts`

**Interfaces:**
- Produces:

```ts
// parser.ts
export async function initJavaParser(): Promise<void>;  // idempotent; loads wasm via createRequire(import.meta.url).resolve('tree-sitter-java/tree-sitter-java.wasm')
export function parseJava(source: string): Tree;
// extract.ts
export function extractJavaSymbols(relPath: string, source: string, tree: Tree): Omit<Extracted, 'refs' | 'comments'>;
```

Fixture `test/fixtures/java-basic/` (used by Tasks 5–12; content is decided here):

| File | Content that tests rely on |
|---|---|
| `pom.xml` | artifactId `acme-parent`, modules `common`, `app` |
| `common/pom.xml` | artifactId `common` |
| `common/src/main/java/com/acme/common/BaseEntity.java` | `public abstract class BaseEntity { protected Long id; public Long getId() { return id; } }` |
| `common/src/main/java/com/acme/common/Constants.java` | `public final class Constants { public static final String USERS_TOPIC = "users"; public static final String PREFIX = "/api" + "/v1"; }` |
| `app/pom.xml` | artifactId `app`, dependency `common` |
| `app/src/main/java/com/acme/app/User.java` | `public class User extends BaseEntity { /** Display name. */ public String getName() {…} }` |
| `app/src/main/java/com/acme/app/UserService.java` | interface with `User find(Long id);` and `User find(String email);` |
| `app/src/main/java/com/acme/app/UserRepository.java` | class with `User findById(Long id)` and `User findByEmail(String email)` |
| `app/src/main/java/com/acme/app/UserServiceImpl.java` | `@Service @RequiredArgsConstructor public class UserServiceImpl implements UserService { private final UserRepository repo; public User find(Long id) { return repo.findById(id); } public User find(String email) { // repo.deleteAll();\n // TODO cache\n return repo.findByEmail(email); } }` |
| `app/src/main/java/com/acme/app/UserController.java` | `@RestController @RequestMapping("/users") public class UserController { private final UserService userService; public UserController(UserService userService) {…} @GetMapping("/{id}") public String get(@PathVariable Long id) { User u = userService.find(id); Long x = u.getId(); return userService.find(id).getName(); } static class Inner { void ping() {} } }` |
| `app/target/classes/Ignored.java` | any class (must be ignored) |
| `app/target/generated-sources/openapi/com/acme/api/UsersApi.java` | interface `UsersApi` with one method |

- [ ] **Step 1: Create the fixture files** per the table (complete compilable-looking Java; Lombok/Spring annotations without imports of real jars is fine, but include the `import` lines a real project would have, e.g. `import org.springframework.stereotype.Service;`).
- [ ] **Step 2: Write failing tests** in `test/java-extract.test.ts`:
  - `UserService.java` → symbols include `com.acme.app.UserService` (kind `interface`), `com.acme.app.UserService#find(Long)` and `#find(String)` with `typeRef === 'User'`, `paramTypes` `['Long']` / `['String']`.
  - `UserController.java` → nested class fqn `com.acme.app.UserController.Inner`, method `com.acme.app.UserController.Inner#ping()`; constructor fqn `com.acme.app.UserController#UserController(UserService)` kind `constructor`; field `userService` kind `field`, `typeRef 'UserService'`, modifiers include `private`,`final`.
  - annotations: class `UserController` has `RequestMapping` with `args.value = {kind:'string', value:'/users'}`; method `get` has `GetMapping` value `'/{id}'`.
  - `User.java` method `getName` has `doc === 'Display name.'`.
  - context of `UserServiceImpl.java`: `packageName 'com.acme.app'`, `singleImports.Service === 'org.springframework.stereotype.Service'`.
  - `Constants.java` constants: `USERS_TOPIC` value `'users'`; `PREFIX` value `'/api/v1'` (concat of literals folded).
  - CRLF: extracting `User.java` with `\n` replaced by `\r\n` yields identical `lineStart`/`lineEnd` for all symbols.
  - `parseOk === true` for all fixture files.
- [ ] **Step 3: Run** — Expected: FAIL.
- [ ] **Step 4: Implement** — walk the tree-sitter tree (node types seen in grammar: `class_declaration`, `interface_declaration`, `enum_declaration`, `record_declaration`, `annotation_type_declaration`, `method_declaration`, `constructor_declaration`, `field_declaration`, `modifiers`, `marker_annotation`, `annotation`, `block_comment` preceding a declaration for javadoc). `parseOk = !tree.rootNode.hasError`. Javadoc → first sentence (up to first `.` followed by space/end, `*` prefixes stripped). Constants: `static final` fields with literal/concat-of-literal initializers get `value`; fields annotated `@Value("${x}")` get `valueExpr = "${x}"`.
- [ ] **Step 5: Run** — Expected: PASS.
- [ ] **Step 6: Commit** `feat(java): parser and symbol extraction with fixture`.

---

### Task 6: Java refs + call sites

**Files:**
- Create: `src/lang/java/refs.ts`
- Test: `test/java-refs.test.ts`

**Interfaces:**
- Consumes: `ExtractedSymbol` local ids from Task 5 (refs attach to the innermost enclosing symbol: method/ctor for calls, class for extends/implements/injects/import refs attach to the top-level type of the file).
- Produces: `export function extractJavaRefs(tree: Tree, symbols: ExtractedSymbol[], annotations: ExtractedAnnotation[]): ExtractedRef[];`

Rules:
- `import` refs: one per single import, `targetName` = FQN.
- `extends` / `implements`: `targetName` = simple type name as written (generics stripped).
- `uses_type`: field types, method return types, param types (not primitives, not `void`).
- `injects` (attached to the class): non-static `final` fields when class has `@RequiredArgsConstructor`; all non-static fields when `@AllArgsConstructor`; fields with `@Autowired`/`@Inject`; params of the constructor when the class has exactly one constructor or the constructor has `@Autowired`. `targetName` = type simple name.
- `call`: every `method_invocation` and `object_creation_expression` (as call to constructor, `name` = type simple name) inside method/ctor/field-initializer bodies; `call.receiver` per `Receiver` type. `declaredType` for `var` receivers is looked up in: method locals declared before the call (incl. `var x = new X()` → `X`; `var x = <other>` → `null`), method params, enclosing class fields (incl. outer classes). `argTypes`: string literal → `String`, integer literal → `int`, `long` literal → `long`, boolean → `boolean`, identifier with a known declared type → that type, else `null`. `args` = `ArgValue[]` for every argument.
- Nothing is extracted from comment nodes.

- [ ] **Step 1: Write failing tests** (on fixture files):
  - `UserController.get`: a call ref `name 'find'`, receiver `{kind:'var', name:'userService', declaredType:'UserService'}`, `argTypes ['Long']`; a call `getName` whose receiver is `{kind:'call', call:{name:'find',…}}`; a call `getId` with receiver var `u` declared `User`.
  - `UserServiceImpl` class has `injects` ref `UserRepository` (Lombok) and `implements` ref `UserService`; **no** call ref named `deleteAll`.
  - `UserController` class has `injects UserService` (single constructor).
  - `User` class has `extends BaseEntity`.
  - Inline test: `kafkaTemplate.send(Constants.USERS_TOPIC, "x" + id)` → `args[0] = {kind:'name', name:'Constants.USERS_TOPIC'}`, `args[1].kind === 'concat'`.
  - Inline test: `Foo.bar()` where `Foo` is not a local/field → receiver `{kind:'type', typeName:'Foo'}`; `list.stream().map(x -> x.go())` → the `go` call has receiver `{kind:'var', name:'x', declaredType:null}`.
- [ ] **Step 2: Run** — Expected: FAIL.
- [ ] **Step 3: Implement**.
- [ ] **Step 4: Run** — Expected: PASS.
- [ ] **Step 5: Commit** `feat(java): reference and call-site extraction`.

---

### Task 7: Comment classification + Java plugin assembly

**Files:**
- Create: `src/lang/java/comments.ts`, `src/lang/java/index.ts`, `src/lang/registry.ts`
- Test: `test/java-comments.test.ts`

**Interfaces:**
- Produces:

```ts
// comments.ts
export function classifyComment(text: string): CommentKind;
export function extractJavaComments(tree: Tree): ExtractedComment[];
// index.ts
export const javaPlugin: LanguagePlugin;   // id 'java', extensions ['.java']; extract = symbols + refs + comments
// registry.ts
export function languageFor(path: string): LanguagePlugin | null;
export const allLanguages: LanguagePlugin[];
```

Classification order: starts with `/**` → `doc`; contains `TODO|FIXME|HACK|XXX` (word boundary) → `todo`; body (markers `//`, `/*`, `*/`, leading `*` stripped) parses with the Java grammar wrapped as `class __G { void __m() { <body> } }` **or** `class __G { <body> }` with no `ERROR`/`MISSING` nodes **and** contains `;` or `{` **and** length ≥ 8 → `commented_code`; else `line`/`block` by node type.

- [ ] **Step 1: Write failing tests**:
  - `classifyComment('/** Display name. */') === 'doc'`; `'// TODO cache' → 'todo'`; `'// repo.deleteAll();' → 'commented_code'`; `'// this is a note; really' → 'line'` (does not parse as code); `'/* old: if (x) { y(); } */' → 'commented_code'`; `'/* license header */' → 'block'`.
  - `javaPlugin.extract` on `UserServiceImpl.java`: comments include one `commented_code` at the `repo.deleteAll()` line and one `todo`; each comment has `colStart`/`colEnd`.
  - `languageFor('a/B.java') === javaPlugin`; `languageFor('pom.xml') === null`.
- [ ] **Step 2: Run** — Expected: FAIL.
- [ ] **Step 3: Implement**.
- [ ] **Step 4: Run** — Expected: PASS.
- [ ] **Step 5: Commit** `feat(java): comment classification and plugin assembly`.

---

### Task 8: SymbolIndex + JavaResolver

**Files:**
- Create: `src/core/symbol-index.ts`, `src/lang/java/resolver.ts`
- Test: `test/java-resolver.test.ts`

**Interfaces:**
- Consumes: `Store` (Task 2), types (Task 1).
- Produces: `export function createSymbolIndex(store: Store): SymbolIndex;` (loads types, members, supertypes, contexts, module deps into memory once) and `export class JavaResolver implements Resolver` (constructed via `javaPlugin.createResolver(index)`).

Algorithm (spec §7.2):
- **Type name → FQN** in a file context: nested types of the enclosing type chain → `singleImports` → same package → `wildcardImports` → `java.lang.<Name>` → unresolved. A qualified name `A.B` resolves `A` first then member type `B`. Candidate types filtered by module preference: same module as `src` → modules in `moduleDeps(src.moduleId)` → any; take the first non-empty tier. External (no project symbol) but determinable FQN (via import/`java.lang`) → no target, `receiverType = fqn`.
- **Receiver type**: `this`/`none` → enclosing type (for `none`, search enclosing type, its supertypes transitively, then outer types, then `staticImports` members); `super` → supertypes; `var` with `declaredType` → resolve it; `var` without → look up field `name` in enclosing type + supertypes and use its `typeRef` (resolved in **that** field's file context); `type` → resolve type name; `new` → resolve type; `call` → resolve inner call, use the target method's `typeRef` resolved in the target's file context (only if the inner resolved to exactly one target); `unknown` → no targets.
- **Method choice** on the receiver type and its supertypes (transitively, nearest first): members with `name` and `paramTypes.length === argCount` (varargs `X[]` last param matches ≥ argCount-1); if >1 candidate, drop candidates where a known `argTypes[i]` mismatches `paramTypes[i]` (match = equal simple name, or boxing pairs `int/Integer`, `long/Long`, `boolean/Boolean`, `double/Double`); remaining N → each with confidence `1/N`.
- Constructor calls (`new X(...)`) target the matching `constructor` member of `X` or, if none declared, the type `X` itself (confidence 1).
- Type refs (`extends`, `implements`, `uses_type`, `injects`, `import`) target the resolved type (import: by FQN).

- [ ] **Step 1: Write failing tests** — index the `java-basic` fixture with a small test-local helper (`extract` every file → `insertExtracted` into an in-memory store; the real indexer comes in Task 9), then resolve all refs:
  - `UserController#get` → `find` call resolves to exactly `com.acme.app.UserService#find(Long)` with confidence 1 (arg type `Long` disambiguates).
  - chained `getName` → `com.acme.app.User#getName()`.
  - `u.getId()` → `com.acme.common.BaseEntity#getId()` (inherited, cross-module).
  - `UserServiceImpl#find(Long)` `repo.findById` → `com.acme.app.UserRepository#findById(Long)`.
  - `injects` from `UserServiceImpl` → `com.acme.app.UserRepository`.
  - a call on a lambda param (inline source) → `targets.length === 0`.
  - a call `template.send(...)` where `template` is a field of type `KafkaTemplate` imported from `org.springframework.kafka.core.KafkaTemplate` → `targets []`, `receiverType === 'org.springframework.kafka.core.KafkaTemplate'`.
  - **Same FQN in two modules**: inline workspace with modules `svc-a`, `svc-b` both defining `com.x.Dto`, and `svc-a` class calling `new Dto().m()` → target is the `svc-a` copy.
  - Ambiguous overload with unknown arg type (inline: `find(o)` with `o` untyped lambda param on known receiver) → 2 targets, each confidence `0.5`.
- [ ] **Step 2: Run** — Expected: FAIL.
- [ ] **Step 3: Implement**.
- [ ] **Step 4: Run** — Expected: PASS.
- [ ] **Step 5: Commit** `feat(java): heuristic type resolver and symbol index`.

---

### Task 9: Incremental indexer

**Files:**
- Create: `src/core/indexer.ts`
- Test: `test/indexer.test.ts`

**Interfaces:**
- Consumes: `walk`, `discoverModules`, `moduleForFile`, `openStore`, `languageFor`, `createSymbolIndex`.
- Produces:

```ts
export interface IndexStats { added: number; changed: number; removed: number; unchanged: number; parseErrors: number; skippedLarge: number; refsTotal: number; refsResolved: number; ms: number }
export async function indexWorkspace(root: string, opts?: { onlyPaths?: string[]; full?: boolean }): Promise<IndexStats>;
```

Pipeline:
1. `walk` → `discoverModules` → upsert modules + deps (replace all module rows each run; files keep `module_id` by re-lookup).
2. Diff against `listFiles()`: unchanged if `size` and `mtime` equal, else hash (sha1 of bytes) and compare. `onlyPaths` limits the diff to those paths (others treated unchanged; missing ones treated removed). `full` → delete DB contents first.
3. In one transaction: `deleteFile` for removed+changed; for added+changed `extract` → `insertFile` + `insertExtracted` (refs inserted with `resolved = 0`). A thrown extractor error → store the file with `parse_ok = 0` and no symbols.
4. Before step 3's deletes, collect the ids of refs (outside the files being deleted) whose `target_id` points to a symbol in a file being deleted. Re-resolve set = refs from added/changed files ∪ those collected ids ∪ refs with `target_id IS NULL AND target_name IN insertedNames`. For each site: delete extra rows (`site_id = X AND id != X`), run resolver, write first target into row X and insert extra rows for further targets with same `site_id`, set `receiver_type`, `resolved = 1`.
5. Recompute `overrides` refs for methods of types in changed/added files and of types whose supertypes are in those files: delete their existing `overrides` rows, insert one per supertype method with the same name and `paramTypes`.
6. Write `meta`: `indexed_at`, `graphtica_version`.

- [ ] **Step 1: Write failing tests** (on `copyFixture('java-basic')` + `initRoot`):
  - first run: `added === 8` (only files with a language plugin are stored: 2 in `common`, 5 in `app/src`, 1 generated `UsersApi.java`; build files feed module discovery only), `parseErrors === 0`, `refsResolved / refsTotal > 0` and the `find` call from Task 8 is resolved in the DB.
  - second run with no changes: `unchanged` equals first `added`, `added === changed === removed === 0`.
  - `overrides`: `UserServiceImpl#find(Long)` → `UserService#find(Long)` row exists.
  - **incremental equals full** for each scenario — (a) edit `UserRepository.java` body only, (b) rename `findById` → `getById` in `UserRepository.java` (caller becomes unresolved), (c) delete `User.java`, (d) add new file `app/.../AuditService.java` that calls `repo.findById` — after each, dump `(src fqn, kind, target fqn, confidence)` sorted from an incremental run and from `indexWorkspace(root, {full:true})` on a copy; they must be equal.
  - broken file: add `app/.../Broken.java` with `class Broken { void m( { }` → `parseErrors === 1`, `files.parse_ok = 0` for it, other files indexed.
  - `onlyPaths: ['app/src/main/java/com/acme/app/UserRepository.java']` after editing it → `changed === 1`.
- [ ] **Step 2: Run** — Expected: FAIL.
- [ ] **Step 3: Implement**.
- [ ] **Step 4: Run** — Expected: PASS.
- [ ] **Step 5: Commit** `feat(core): incremental indexer`.

---

### Task 10: Rank + basic CODEMAP

**Files:**
- Create: `src/core/rank.ts`, `src/core/codemap.ts`, `src/core/format.ts`
- Modify: `src/core/indexer.ts` (call `computeRanks` and `writeCodemap` at the end when anything changed)
- Test: `test/codemap.test.ts`

**Interfaces:**
- Produces:

```ts
// rank.ts
export function computeRanks(store: Store): void;  // PageRank over resolved refs except 'import' (edge src→target, weight=confidence), damping 0.85, 30 iterations; symbols.rank set; files.rank = sum of its symbols' ranks
// codemap.ts
export const DEFAULT_BUDGET_TOKENS = 2000;
export function fingerprint(store: Store): string;                 // sha1 of sorted "path\thash" lines, first 12 hex chars
export function renderCodemap(store: Store, opts?: { budgetTokens?: number }): string;
export function writeCodemap(root: string, store: Store, opts?: { budgetTokens?: number }): void;
// format.ts
export function loc(path: string, line: number): string;          // "path:line"
export function truncate(lines: string[], limit: number, offset?: number): string[]; // appends "… N more (use limit/offset)"
export const estimateTokens: (s: string) => number;               // Math.ceil(chars / 4)
```

CODEMAP layout (P1; P2 inserts service/endpoint sections after the header):

```
<!-- graphtica v<version> fingerprint:<fp> -->
# CODEMAP — <root dir name> (<n> files, <m> modules)
> Generated by Graphtica. If this looks stale, call the `status` tool or run `graphtica index`. Use the MCP tools (find_symbol, symbol_context, callers, callees, search) to dig deeper.

## Modules
<module path or "(root)">  <file count> files  → depends on <paths>

## Key types                                   ← = incoming references
<path>                                         ← <n>
  <kind> <Name> [extends X] [implements Y]
    <method signature>  (top methods by rank, max 5)
```

Types ordered by rank desc, ties by path; sections filled until `estimateTokens` would exceed the budget; the Modules section is always complete. Generated files are listed only if budget remains after all non-generated types. Output is byte-identical across runs with no changes (no timestamps).

- [ ] **Step 1: Write failing tests** (indexed `java-basic`):
  - `UserService` or `User` appears before `UserController` in Key types (more incoming refs).
  - starts with `<!-- graphtica v` and contains `fingerprint:`; contains `## Modules` with `app` → depends on `common`.
  - `estimateTokens(renderCodemap(store, {budgetTokens: 300})) <= 300 + 60` (one entry of slack) and Modules section still complete.
  - re-render without changes → identical string; edit a file + reindex → fingerprint differs.
  - `UsersApi` (generated) absent at budget 300.
- [ ] **Step 2: Run** — Expected: FAIL.
- [ ] **Step 3: Implement**.
- [ ] **Step 4: Run** — Expected: PASS.
- [ ] **Step 5: Commit** `feat(core): pagerank and codemap`.

---

### Task 11: Query functions

**Files:**
- Create: `src/query/find-symbol.ts`, `src/query/symbol-context.ts`, `src/query/call-graph.ts`, `src/query/search.ts`, `src/query/status.ts`
- Test: `test/query.test.ts`

**Interfaces:**
- Consumes: `Store`, `format.ts`, `fingerprint`.
- Produces (all return the final text block):

```ts
export function findSymbol(store: Store, q: { query: string; kind?: SymbolKind; module?: string; limit?: number; offset?: number }): string;
export function symbolContext(store: Store, q: { symbol: string }): string;
export function callers(store: Store, q: { symbol: string; depth?: number; limit?: number }): string;   // depth default 1, max 3
export function callees(store: Store, q: { symbol: string; depth?: number; limit?: number }): string;
export function search(root: string, store: Store, q: { query: string; regex?: boolean; scope?: 'code' | 'comment' | 'all'; glob?: string; limit?: number; offset?: number }): string;
export function status(root: string, store: Store): string;
export function resolveSymbolArg(store: Store, symbol: string): IndexedSymbol[];  // exact fqn → exact name → fqn suffix match
```

Output formats (exact):
- `findSymbol` line: `<kind> <fqn>  <path:line>  <signature>`; FTS prefix match on name/fqn, ordered by rank desc.
- `symbolContext`: sections `Definition`, `Doc` (if any), `Annotations`, `Overrides`/`Implemented by`, `Callers` (≤10), `Callees` (≤10); when `resolveSymbolArg` returns >1 → list candidates (`findSymbol` format) and the line `Ambiguous: pass a fully-qualified name.`
- `callers`/`callees` tree: each level indented 2 spaces: `[~]<fqn>  <path:line>`; `callers` of a method also includes callers of the methods it `overrides`, marked ` (via <interface fqn>)`.
- `search` line: `<path:line>  [code|doc|comment|commented_code|todo]  <trimmed line text>`; literal case-sensitive unless `regex`; scope `code` drops matches whose column lies inside a comment range, `comment` keeps only those; default scope `code`; reads files from disk, only files present in `files`.
- `status`: lines `root`, `files`, `modules`, `symbols`, `refs resolved: <r>/<t> (<pct>%)`, `parse errors`, `skipped large`, `indexed at`, `codemap: fresh|stale|missing` (stale = fingerprint in CODEMAP header ≠ `fingerprint(store)`).
- Every function given an unknown symbol returns `No symbol matches "<x>". Try find_symbol.`

- [ ] **Step 1: Write failing tests** (indexed `java-basic`):
  - `findSymbol(store,{query:'UserServ'})` first line starts with `interface com.acme.app.UserService` or `class com.acme.app.UserServiceImpl` and contains `app/src/main/java/com/acme/app/`.
  - `callers(store,{symbol:'com.acme.app.UserServiceImpl#find(Long)'})` contains `com.acme.app.UserController#get(Long)` and ` (via com.acme.app.UserService#find(Long))`.
  - `callees(store,{symbol:'com.acme.app.UserController#get(Long)'})` contains `com.acme.app.User#getName()`.
  - `symbolContext(store,{symbol:'find'})` contains `Ambiguous: pass a fully-qualified name.`
  - `search(root, store, {query:'deleteAll', scope:'code'})` → no result lines; `scope:'all'` → one line tagged `[commented_code]`; `search(... {query:'Display name', scope:'comment'})` → tagged `[doc]`.
  - truncation: `findSymbol(store,{query:'find', limit:2})` (matches ≥ 6 methods) has 2 result lines and ends with a line matching `/^… \d+ more \(use limit\/offset\)$/`.
  - `status` contains `refs resolved:` and `codemap: fresh`; after editing a file + reindex without writing codemap → `codemap: stale`.
- [ ] **Step 2: Run** — Expected: FAIL.
- [ ] **Step 3: Implement**.
- [ ] **Step 4: Run** — Expected: PASS.
- [ ] **Step 5: Commit** `feat(query): symbol, call-graph, search and status queries`.

---

### Task 12: MCP server + CLI

**Files:**
- Create: `src/mcp/server.ts`, `src/cli/index.ts`
- Test: `test/mcp.test.ts`, `test/cli.test.ts`

**Interfaces:**
- Consumes: everything above.
- Produces:

```ts
export function createMcpServer(startDir: string): McpServer;   // tools registered; root resolved lazily per call
export async function runMcpStdio(startDir: string): Promise<void>;
```

MCP tools (names exact; zod input schemas mirror Task 11 query params): `find_symbol`, `symbol_context`, `callers`, `callees`, `search`, `status`. Each call: `findRoot(startDir)`; none → return text `NoRootError` message (not an MCP error). Root found but DB missing → `No index yet. Run \`graphtica index\` in <root>.` Before each call, run `indexWorkspace(root)` (incremental) if the last run was > 2 s ago — P3 replaces this with `fs.watch`. Tool descriptions (one sentence each) say when to use the tool (e.g. `search`: "Search text in indexed source files; scope=code ignores comments and commented-out code.").

CLI (`commander`), all commands accept `[dir]` defaulting to `process.cwd()`:
- `graphtica init [dir]` → `initRoot`; if `dir` is a git repo (has `.git`) and `.gitignore` lacks `.graphtica/`: TTY → ask `Add .graphtica/ to .gitignore? [y/N]`; non-TTY → only with `--gitignore`. Prints next step `graphtica index`.
- `graphtica index [dir] [--full]` → `requireRoot` → `indexWorkspace` → prints stats one line + `CODEMAP.md written`.
- `graphtica update <files...>` → paths made relative to root → `indexWorkspace(root, {onlyPaths})`.
- `graphtica map [dir] [--budget N] [--stdout]`.
- `graphtica status [dir]` → `status()` text.
- `graphtica mcp [dir]` → `runMcpStdio`.
- `NoRootError` → stderr message, exit code 1.

- [ ] **Step 1: Write failing tests**:
  - MCP (use SDK `Client` + `InMemoryTransport.createLinkedPair()`): `listTools` returns exactly the 6 names; `callTool('find_symbol',{query:'UserRepository'})` text contains `UserRepository.java:`; on a temp dir without `.graphtica`, `callTool('status',{})` text contains `graphtica init`.
  - MCP freshness: edit `UserRepository.java` to add method `countAll()`, wait 2.1 s, `find_symbol {query:'countAll'}` finds it.
  - CLI (spawn `node --import tsx src/cli/index.ts`; add `tsx` to devDependencies): `index` in fixture prints `added` and creates `CODEMAP.md`; `status` from `app/src` subfolder works (root discovery); `status` in an empty temp dir exits 1 with stderr containing `graphtica init`; `init --gitignore` in a dir with `.git/` appends `.graphtica/` to `.gitignore` once (run twice, appears once).
- [ ] **Step 2: Run** — Expected: FAIL.
- [ ] **Step 3: Implement**.
- [ ] **Step 4: Run** `npm run build && npx vitest run && npx tsc --noEmit` — Expected: all PASS.
- [ ] **Step 5: Manual smoke**: `node dist/cli/index.js init test/fixtures/java-basic --gitignore` is NOT run on the fixture in-repo; instead copy the fixture to the scratchpad, run `init`, `index`, `status`, `map --stdout` and check output looks right.
- [ ] **Step 6: Commit** `feat: MCP server and CLI`.

---

## Spec coverage (P1)

| Spec | Task |
|---|---|
| §3 constraints (Node, no native, `.graphtica/`) | 1, 2, 3 |
| §5 tech | 1, 2, 5, 12 |
| §6.1 LanguagePlugin / Resolver | 1, 7, 8 |
| §7.1 Java extraction | 5, 6 |
| §7.2 resolver, overrides, injection, Lombok, re-resolve | 6, 8, 9 |
| §7.3 generated-sources exception (walker part) | 3 |
| §7.4 workspace convention, root discovery, nested repos, module preference | 3, 4, 8 |
| §8 schema + extensions, schema version reset | 2 |
| §9 comments | 7, 11 |
| §11 tools `find_symbol`, `symbol_context`, `callers`, `callees`, `search`, `status` | 11, 12 |
| §12 CODEMAP (header, fingerprint, budget, stable output, rank) | 10 |
| §13 freshness | 12 (interim 2 s check; P3 replaces) |
| §14 CLI `init`, `index`, `update`, `map`, `status`, `mcp` | 12 |
| §16 golden fixture, incremental test | 5, 9 |
| §7.3 Spring, §7.5 linker, §10, other §11 tools, §15, §17 | P2–P4 |
