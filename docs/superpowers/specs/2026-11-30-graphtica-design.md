# Graphtica — Thiết kế MVP

> Ngày: 2026-11-30 · Trạng thái: chờ duyệt (đã qua builder check, đã cập nhật câu trả lời của người dùng)
> Tài liệu ý tưởng kèm sơ đồ: [`docs/idea-overview.md`](../../idea-overview.md)
> Ký hiệu **[call]** = quyết định do người viết thiết kế đưa ra (không phải người dùng chốt), có thể đổi.

---

## 1. Mục đích

AI coding agent (Claude Code, Codex) mất nhiều token và nhiều vòng grep/đọc file để hiểu một codebase, và thường sót các quan hệ mà grep không thấy: ai gọi hàm này, endpoint nào bị ảnh hưởng, service này gọi sang service nào.

**Graphtica** là công cụ mã nguồn mở, chạy hoàn toàn trên máy, phân tích tĩnh codebase thành một graph lưu trong SQLite, rồi cung cấp cho agent:

1. `CODEMAP.md` — bản đồ tổng quan gọn (~2k token) để đọc đầu phiên.
2. MCP tools — truy vấn quan hệ khi cần, trả về `path:line` ngắn gọn.

Người dùng đầu tiên là chính tác giả (Java / Spring Boot developer, làm cả monolith lẫn microservice). Công cụ được công bố mã nguồn mở để người khác tự cài.

Lấy cảm hứng từ Grapuco (grapuco.com), khác ở: chạy local hoàn toàn, miễn phí, Spring Boot làm tốt từ đầu, có benchmark chứng minh hiệu quả.

## 2. Mục tiêu / Không làm / Thất bại nếu

**Mục tiêu (MVP)**
- G1. Index một repo Java/Spring Boot (monolith hoặc microservice, Maven hoặc Gradle) thành graph symbol + quan hệ.
- G2. Hiểu ngữ nghĩa Spring: endpoint, bean, injection, interface→implementation, entity, Feign/RestTemplate/WebClient, Kafka.
- G3. Nối quan hệ **xuyên service** (HTTP qua Feign/RestTemplate/WebClient, Kafka topic).
- G4. Sinh `CODEMAP.md` và chạy MCP server (stdio) dùng được cho Claude Code và Codex.
- G5. Bản đồ luôn mới: tự cập nhật phần đổi, không cần agent hỗ trợ hook.
- G6. Phân biệt comment / javadoc / code bị comment-out với code thật.
- G7. Kiến trúc plugin để thêm framework và ngôn ngữ sau mà không sửa core.
- G8. Có benchmark đo token / số tool call / độ đúng, có và không có Graphtica.

**Không làm (MVP)**
- Không cloud, không gửi code đi đâu, không gọi LLM / embedding khi index.
- Không ngôn ngữ nào ngoài Java (TypeScript/NestJS chỉ dùng để kiểm thử lớp khái niệm chung, xem §10).
- Không giao diện đồ họa / visualize graph.
- Không tool sửa code (rename, refactor).
- Không phân tích runtime, không thay thế grep.
- Không RabbitMQ, không gRPC, không GraphQL **[call]** — để giai đoạn sau.

**Thất bại nếu (anti-goals)** — dù chạy được
- A1. Bản đồ cũ trả lời sai mà agent không biết.
- A2. Cài đặt nặng: cần JDK, Docker, build native, hay build project Java.
- A3. Output tràn context agent (JSON khổng lồ, dump cả graph).
- A4. Không chứng minh được hiệu quả bằng số đo.

## 3. Ràng buộc

- Viết bằng **TypeScript / Node**, cài bằng `npx graphtica` hoặc `npm i -g graphtica`.
- Node **≥ 22.13** **[call]** (để dùng `node:sqlite` built-in, xem §5).
- Chạy được trên Windows, macOS, Linux — không phụ thuộc native build khi cài.
- Mọi dữ liệu nằm trong `<root>/.graphtica/`.
- Agent mục tiêu: Claude Code và Codex.
- License: MIT **[call]**.

## 4. Các phương án đã cân nhắc

### 4.1 Dạng sản phẩm

| Phương án | Đánh giá |
|---|---|
| Chỉ skill | Không có index lâu dài, mỗi lần phải dựng lại — loại |
| Chỉ MCP server | Agent hay quên gọi nếu không có hướng dẫn — thiếu |
| **CLI + MCP + skill/AGENTS.md + hook (plugin)** | **Chọn.** CLI dựng index, MCP truy vấn, skill dạy agent dùng, hook tăng tốc cập nhật |

### 4.2 Nơi chạy

| Phương án | Đánh giá |
|---|---|
| Hybrid cloud như Grapuco | Phụ thuộc mạng, chi phí, lo ngại bảo mật — loại |
| **100% local, SQLite** | **Chọn** |

### 4.3 Cách resolve quan hệ Java (ai gọi ai)

| Phương án | Trade-off |
|---|---|
| A. Tree-sitter + tự suy kiểu trong TS | Nhẹ, nhanh, cài dễ; đoán sai ở `var` phức tạp, lambda, chuỗi gọi dài, generic |
| B. JavaParser / JDT qua subprocess | Gần chính xác tuyệt đối; cần JDK, đóng gói `.jar`, chậm, có thể cần build project |
| **C. A trong MVP, resolver dạng thay thế được để thêm B sau** | **Người dùng chọn.** Giữ cài-là-chạy, vẫn có đường nâng độ chính xác (`--precise`) |

## 5. Công nghệ

| Thành phần | Lựa chọn | Ghi chú |
|---|---|---|
| Parser | `web-tree-sitter` (WASM) + grammar `tree-sitter-java` (.wasm) **[call]** | WASM để tránh build native trên Windows |
| DB | `node:sqlite` **[call]** | Builder kiểm tra FTS5 có sẵn; nếu không, chuyển `better-sqlite3` (có prebuilt) |
| MCP | `@modelcontextprotocol/sdk`, transport stdio | |
| YAML | `yaml` | đọc `application.yml` và plugin YAML |
| CLI | tùy builder | |

## 6. Kiến trúc

```
                ┌───────────────────────── Core ─────────────────────────┐
build files ──► │ Detector ─► Walker+hash ─► [Language plugin] ─► Store  │
source ───────► │                               │                 (SQLite)│
config yml ───► │                     [Framework plugins] ─────────► │    │
                │                                         Linker ◄───┘    │
                │                                         Ranker          │
                │                          CODEMAP writer   MCP server    │
                └─────────────────────────────────────────────────────────┘
```

Ba tầng, mỗi tầng chỉ phụ thuộc tầng dưới:

1. **Core** — không biết ngôn ngữ/framework. Walk file, hash, lưu trữ, linker xuyên service, xếp hạng, CODEMAP, MCP.
2. **Language plugin** — parse file, trích symbol / annotation / ref chưa resolve / comment; resolver nối ref.
3. **Framework plugin** — đọc symbol + annotation + config đã có, sinh **khái niệm chung**: `endpoint`, `entity`, `channel`, `remote_call`, `tag`.

### 6.1 Interface plugin

```ts
interface LanguagePlugin {
  id: string;                         // "java"
  extensions: string[];               // [".java"]
  grammarWasm: string;
  detect(ctx: ProjectContext): boolean;
  extract(file: SourceFile, tree: Tree): Extracted; // symbols, annotations, refs (unresolved), comments
  resolver: Resolver;
}

interface Resolver {
  // Nối refs chưa resolve của các file vừa đổi; có thể được gọi lại cho ref bị mất target.
  resolve(refs: UnresolvedRef[], index: SymbolIndex): ResolvedRef[]; // kèm confidence
}

interface FrameworkPlugin {
  id: string;                         // "spring-web"
  language: string;                   // "java"
  detect(ctx: ProjectContext): boolean;
  configFiles?: string[];             // glob, vd "**/application*.{yml,yaml,properties}"
  enrich(ctx: EnrichContext): void;   // đọc graph, gọi ctx.emit.endpoint/entity/channel/remoteCall/tag
}
```

Framework plugin viết theo 2 cách, dùng chung interface:
- **Khai báo (YAML)** cho mapping annotation → khái niệm. Core có một *engine* dịch YAML thành `FrameworkPlugin`.
- **Code (TS)** cho logic không khai báo được (đọc config, URL ghép chuỗi, Feign).

Ví dụ YAML (định dạng chính xác để builder chốt):

```yaml
id: spring-web
language: java
detect: { dependency: "org.springframework.boot:spring-boot-starter-web" }
endpoints:
  class_prefix: { annotation: RequestMapping, arg: [value, path] }
  methods:
    - { annotation: GetMapping,  http: GET,  arg: [value, path] }
    - { annotation: PostMapping, http: POST, arg: [value, path] }
    - { annotation: RequestMapping, http_from_arg: method, arg: [value, path] }
tags:
  - { annotation: RestController, key: stereotype, value: controller }
```

Người dùng thêm rule riêng cho annotation nội bộ trong `<root>/.graphtica/rules.yaml` (cùng cú pháp). Annotation tự định nghĩa trong repo có meta-annotation (vd `@MyGetMapping` gắn `@GetMapping`) được hiểu tự động.

MVP: plugin nằm sẵn trong package. Plugin npm bên ngoài (`graphtica-plugin-*`) là giai đoạn sau, nhưng loader nên nhận danh sách plugin từ một registry nội bộ để dễ mở ra.

## 7. Phạm vi Java + Spring trong MVP

### 7.1 Java language plugin — trích xuất

- Symbol: package, class, interface, enum, record, annotation type, method, constructor, field; class lồng nhau.
- Mỗi symbol: `name`, `fqn`, `kind`, `signature`, `modifiers`, `line_start/end`, câu đầu javadoc (`doc`), `parent`.
- `fqn` method gồm kiểu tham số (tên đơn giản sau khi strip generic): `com.shop.order.OrderService#create(OrderDto)`.
- Annotation trên class / method / field / parameter, kèm đối số dạng JSON (giá trị literal; hằng số tham chiếu giữ nguyên dạng tên).
- Ref chưa resolve: `import`, `extends`, `implements`, `call`, `uses_type` (kiểu field / tham số / return), `injects`.
- Comment: xem §9.

### 7.2 Java resolver (phương án A)

Thứ tự tra một tên kiểu: class lồng / chính file → import cụ thể → cùng package → import wildcard → `java.lang` → không resolve được (giữ `target_name`, `target_id = NULL`).

Suy kiểu của receiver trong `x.m(...)`:
- biến cục bộ có kiểu khai báo; `var x = new X(...)`; tham số; field (kể cả field kế thừa);
- `this.m()` / gọi không qua receiver → class hiện tại rồi lên class cha;
- `X.m()` với `X` là tên kiểu → static;
- chuỗi `a.b().c()` → kiểu trả về của method đã resolve; dừng khi không chắc.

Chọn method: theo tên + số tham số. Nhiều ứng viên → tạo ref tới từng ứng viên với `confidence` chia đều.

Quan hệ bổ sung:
- `overrides`: method của class → method cùng chữ ký ở interface / class cha.
- `callers(implMethod)` trả cả lời gọi qua method interface mà nó override (đánh dấu là gián tiếp).
- Injection: field `@Autowired`, tham số constructor (class có 1 constructor hoặc `@Autowired`), và **Lombok** `@RequiredArgsConstructor` / `@AllArgsConstructor` + field `final`.

Re-resolve khi file đổi: xóa file → cascade xóa symbol của nó → ref từ file khác trỏ vào đó thành `target_id = NULL` → resolver chạy lại cho các ref có `target_name` khớp tên symbol mới.

### 7.3 Spring framework plugins

| Plugin | Detect (dependency chứa) | Sinh ra |
|---|---|---|
| `spring-core` | `spring-boot` | service = module có class `@SpringBootApplication`; tag `stereotype` cho `@Component/@Service/@Repository/@Controller/@RestController/@Configuration`; bean từ method `@Bean` |
| `spring-web` | `spring-boot-starter-web` hoặc `-webflux` | `endpoint` từ `@RequestMapping` (class prefix) + `@Get/Post/Put/Delete/PatchMapping`; cộng `server.servlet.context-path` |
| `spring-data` | `spring-boot-starter-data-jpa` | `entity` từ `@Entity` (+`@Table(name)`, mặc định snake_case tên class); repository `extends JpaRepository<E, ID>` → ref `uses_type` tới entity |
| `openfeign` | `spring-cloud-starter-openfeign` | `remote_call` từ interface `@FeignClient(name/value, url, path)` + mapping trên method |
| `spring-http-clients` | (luôn khi có spring-web) | `remote_call` từ `RestTemplate` / `WebClient` khi URL là literal hoặc tra được từ config; `lb://x`, `http://x/...` → `target_service = x` |
| `spring-http-interface` | `spring-web` ≥ 6 | `remote_call` từ interface `@HttpExchange` / `@GetExchange`… và `RestClient` (URL literal/config) **[call]** |
| `spring-kafka` | `spring-kafka` | `channel` consume từ `@KafkaListener(topics)`; produce từ `KafkaTemplate.send("topic", …)` với topic literal/hằng/config |
| `spring-cloud-gateway` | `spring-cloud-starter-gateway` | route trong `spring.cloud.gateway.routes` → tag trên service gateway, dùng cho `service_map` |

**Config:** đọc `application.yml/yaml/properties` và `application-<profile>.*` của từng module: `spring.application.name`, `server.port`, `server.servlet.context-path`, gateway routes, và giải placeholder `${a.b:default}` trong phạm vi các file này. Không đọc config server / biến môi trường.

**Profile [call]:** giá trị của file gốc (không profile) là giá trị chính, dùng cho hiển thị. Giá trị theo profile được giữ thành *biến thể*; linker thử khớp với mọi biến thể (vd base URL `localhost:8082` ở dev và `lb://user-service` ở prod đều được dùng để tìm `target_service`). Tùy chọn `--profile <tên>` để ép một profile là chính.

**Detect khi dependency không thấy được [call]:** nếu starter nằm trong parent POM / BOM ngoài root, detect theo dependency thất bại → fallback detect theo import trong code (vd có `import org.springframework.web.bind.annotation.*` → bật `spring-web`).

**Code sinh tự động [call]:** walker bỏ qua `target/`, `build/` **trừ** `target/generated-sources/**` và `build/generated/**` (code sinh từ OpenAPI, MapStruct…) — các file này được index, gắn cờ `generated` và xếp hạng thấp trong CODEMAP. Nếu chưa build thì các file này không tồn tại; `status` cảnh báo khi phát hiện plugin OpenAPI generator trong build file mà chưa có code sinh.

**Ngoài phạm vi MVP:** Kotlin, Spring Cloud Stream, wrapper HTTP/Kafka nội bộ (người dùng có thể khai báo qua `rules.yaml` ở mức annotation).

### 7.4 Module và service

- Module = Maven module (`<modules>`) hoặc Gradle subproject (`settings.gradle(.kts)`); bảng `module_deps` từ dependency giữa các module trong cùng root.
- Service = module có class `@SpringBootApplication`; tên = `spring.application.name`, nếu không có thì tên thư mục.
- **Quy ước workspace (người dùng chốt):** mỗi service là một repo riêng, nằm trong một **repo cha / thư mục cha**; agent luôn được mở ở thư mục cha, nơi có `AGENTS.md` / `CLAUDE.md` của team. Graphtica **luôn chạy ở thư mục cha**: `<root>` = thư mục cha, `.graphtica/` và `CODEMAP.md` nằm ở đó. Repo đơn (monolith) là trường hợp đặc biệt: `<root>` = chính repo đó.
- **Xác định root:** `<root>` = thư mục chứa `.graphtica/` (tạo bằng `graphtica init`). Mọi lệnh (`index`, `update`, `mcp`, hook) chạy ở thư mục con sẽ đi ngược lên để tìm `.graphtica/`; không tìm thấy → báo lỗi gợi ý chạy `graphtica init` ở thư mục cha, **không** tự tạo index trong repo con.
- **Repo lồng nhau:** walker đi vào các repo con (kể cả khi repo cha gitignore chúng hoặc dùng submodule) và áp dụng `.gitignore` của từng repo cho phần của repo đó. `files.path` tương đối với `<root>`, nên luôn bắt đầu bằng thư mục repo con (vd `order-service/src/main/java/...`).
- Resolver ưu tiên symbol cùng module, rồi module mà nó phụ thuộc, rồi phần còn lại (giảm nhầm khi 2 service có class trùng FQN).
- **Git worktree (P3, xem [P3 spec §5.4](2026-12-01-graphtica-p3-design.md)):** linked worktree (`.git` là file trỏ `…/.git/worktrees/<tên>`, kể cả `.claude/worktrees/*`) không bao giờ được index; submodule (`.git` trỏ `…/.git/modules/…`) vẫn được index. Bare repo: một checkout dưới root → index checkout đó; nhiều checkout → không index checkout nào và `status` cảnh báo. Lệnh / tool chạy trong một worktree nhận thông báo worktree thay vì câu trả lời của checkout khác.

### 7.5 Linker xuyên service

Chạy sau framework plugins:
1. Chuẩn hóa path: `{id}`, `{id:\d+}`, `:id`, `<int:id>` → `{*}`; bỏ `/` cuối; gộp context-path.
2. `remote_call(target_service, method, path)` khớp `endpoint` thuộc service có tên đó, cùng HTTP method, path chuẩn hóa bằng nhau → set `endpoint_id`. Không có `target_service` (URL tuyệt đối không rõ host) → khớp theo path trên mọi service, `confidence` 0.5.
3. Channel: produce và consume cùng `broker` + `name` được nối.

## 8. Lưu trữ

`<root>/.graphtica/index.db` (gitignore của repo cha). `CODEMAP.md` ở `<root>` (thư mục cha, cạnh `AGENTS.md`), commit vào repo cha hay không tùy người dùng.

```sql
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
-- schema_version, graphtica_version, indexed_at, plugins_enabled

CREATE TABLE modules (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, path TEXT NOT NULL UNIQUE,
  build_tool TEXT, service_name TEXT, port INTEGER, context_path TEXT,
  parent_id INTEGER REFERENCES modules(id)
);
CREATE TABLE module_deps (module_id INTEGER REFERENCES modules(id) ON DELETE CASCADE,
                          depends_on_id INTEGER REFERENCES modules(id) ON DELETE CASCADE);

CREATE TABLE files (
  id INTEGER PRIMARY KEY, module_id INTEGER REFERENCES modules(id),
  path TEXT UNIQUE NOT NULL,            -- tương đối với root, dấu '/'
  lang TEXT, hash TEXT, mtime INTEGER, size INTEGER, loc INTEGER,
  rank REAL DEFAULT 0, parse_ok INTEGER DEFAULT 1
);

CREATE TABLE symbols (
  id INTEGER PRIMARY KEY,
  file_id INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  parent_id INTEGER REFERENCES symbols(id) ON DELETE CASCADE,
  kind TEXT NOT NULL, name TEXT NOT NULL, fqn TEXT NOT NULL,
  signature TEXT, modifiers TEXT, line_start INTEGER, line_end INTEGER,
  doc TEXT, rank REAL DEFAULT 0
);
CREATE INDEX idx_symbols_name ON symbols(name);
CREATE INDEX idx_symbols_fqn ON symbols(fqn);    -- không UNIQUE: 2 service có thể trùng FQN

CREATE TABLE refs (
  id INTEGER PRIMARY KEY,
  src_id INTEGER NOT NULL REFERENCES symbols(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,      -- import|extends|implements|overrides|call|uses_type|injects
  target_name TEXT NOT NULL,
  target_id INTEGER REFERENCES symbols(id) ON DELETE SET NULL,
  line INTEGER, confidence REAL DEFAULT 1.0
);
CREATE INDEX idx_refs_src ON refs(src_id);
CREATE INDEX idx_refs_target ON refs(target_id);
CREATE INDEX idx_refs_tname ON refs(target_name);

CREATE TABLE annotations (symbol_id INTEGER REFERENCES symbols(id) ON DELETE CASCADE, name TEXT, args_json TEXT);
CREATE TABLE tags        (symbol_id INTEGER REFERENCES symbols(id) ON DELETE CASCADE, key TEXT, value TEXT);

CREATE TABLE endpoints (
  id INTEGER PRIMARY KEY, symbol_id INTEGER REFERENCES symbols(id) ON DELETE CASCADE,
  http_method TEXT, path TEXT, path_norm TEXT
);
CREATE TABLE remote_calls (
  id INTEGER PRIMARY KEY, symbol_id INTEGER REFERENCES symbols(id) ON DELETE CASCADE,
  client TEXT, target_service TEXT, http_method TEXT, path TEXT, path_norm TEXT,
  endpoint_id INTEGER REFERENCES endpoints(id) ON DELETE SET NULL,
  line INTEGER, confidence REAL DEFAULT 1.0
);
CREATE TABLE channels (
  id INTEGER PRIMARY KEY, symbol_id INTEGER REFERENCES symbols(id) ON DELETE CASCADE,
  broker TEXT, direction TEXT, name TEXT, line INTEGER
);
CREATE TABLE entities (symbol_id INTEGER REFERENCES symbols(id) ON DELETE CASCADE, table_name TEXT);

CREATE TABLE comments (
  file_id INTEGER REFERENCES files(id) ON DELETE CASCADE,
  line_start INTEGER, line_end INTEGER,
  kind TEXT                -- line|block|doc|commented_code|todo
);

CREATE VIRTUAL TABLE symbols_fts USING fts5(name, fqn, doc, content='symbols', content_rowid='id');
```

**Dữ liệu tại điểm gọi [call]:** framework plugin cần đối số của lời gọi (`KafkaTemplate.send("topic", …)`, `restTemplate.getForObject(url, …)`) và kiểu receiver kể cả khi là class thư viện, mà không được parse lại source (để giữ mục tiêu 300 ms). Vì vậy language plugin lưu thêm:

```sql
-- refs có thêm cột:
--   receiver_type TEXT   -- FQN kiểu receiver đã suy được, kể cả class thư viện (org.springframework.kafka.core.KafkaTemplate)
--   args_json     TEXT   -- đối số dạng: literal | tên hằng | tên field | biểu thức nối chuỗi (giữ cấu trúc) | "?" nếu phức tạp
CREATE TABLE constants (                -- static final và field có @Value
  symbol_id INTEGER REFERENCES symbols(id) ON DELETE CASCADE,
  value TEXT,                           -- literal đã tính được, hoặc NULL
  value_expr TEXT                       -- biểu thức / placeholder "${user.service.url}" nếu chưa tính được
);
```

Schema trong tài liệu này là điểm khởi đầu: builder được thêm cột/bảng khi cần, miễn giữ ba tầng và khái niệm chung.

Khái niệm chung mới (gRPC, GraphQL, scheduled job) sau này = thêm bảng mới; thử nghiệm trước bằng `tags`.

**Schema version:** khác `schema_version` trong `meta` → xóa và index lại toàn bộ (không migrate) **[call]**.

## 9. Comment và code

Tree-sitter tách comment thành node riêng, nên:
- Chỉ node code sinh ref → code bị comment-out không tạo quan hệ giả.
- Mỗi comment ghi vào bảng `comments`: `doc` (`/** */`), `todo` (chứa `TODO|FIXME|HACK|XXX`), `commented_code` (nội dung sau khi bỏ `//`, `/*` parse thử bằng grammar Java ít lỗi và có `;` hoặc `{` — ngưỡng để builder tinh chỉnh), còn lại `line` / `block`.
- Câu đầu javadoc lưu vào `symbols.doc`.
- Tool `search` có `scope` và gắn nhãn từng dòng (§11).

Giới hạn: `Read` / `grep` gốc của agent vẫn trả nguyên văn.

## 10. Kiểm chứng lớp khái niệm chung

Để tránh thiết kế vô tình dính chặt Spring: viết sẵn `nestjs.yaml` và test engine YAML bằng **input tổng hợp** (symbol + decorator giả lập một NestJS controller, không cần language plugin TypeScript), kiểm tra sinh đúng `endpoint` / `tag`. Đây là test, không phải tính năng.

## 11. MCP tools

Nguyên tắc output: **văn bản gọn, không JSON**, mỗi dòng có `path:line`, mặc định tối đa 30 dòng kết quả, có dòng cuối "… N kết quả nữa, dùng `limit`/`offset`" khi bị cắt. Đánh dấu kết quả không chắc chắn bằng `~` (confidence < 1).

| Tool | Input | Trả về |
|---|---|---|
| `find_symbol` | `query` (tên, fqn, hoặc một phần; dùng FTS), `kind?`, `service?`, `limit?` | danh sách `kind fqn  path:line  signature` |
| `symbol_context` | `symbol` (fqn hoặc tên duy nhất) | định nghĩa, doc, annotation, tag, override/implementations, callers (≤10), callees (≤10), endpoint nếu là handler |
| `callers` / `callees` | `symbol`, `depth` (mặc định 1, tối đa 3), `limit?` | cây lời gọi theo chiều tương ứng |
| `endpoint` | `query` (vd `POST /orders`, `/orders`, tên handler) | handler + chuỗi gọi tới repository / remote_call / channel (độ sâu ≤ 4), kể cả bước nhảy sang service khác |
| `service_map` | — | các service: port, số endpoint, gọi tới service nào (HTTP / Kafka), gateway routes |
| `impact` | `file` hoặc `symbol` | ngược dòng caller tới khi gặp endpoint / listener / main; nhóm theo service |
| `module_overview` | `module` hoặc `path` | các class hạng cao, endpoint, entity trong module / thư mục đó |
| `search` | `query` (text hoặc regex), `scope` = `code\|comment\|all` (mặc định `code`), `glob?`, `limit?` | các dòng khớp kèm nhãn `[code] [doc] [comment] [commented_code]` |

Thêm tool `status`: trạng thái index, CODEMAP còn mới hay đã cũ, tỉ lệ ref resolve được, plugin đã bật.

`search` quét các file đã index (không phụ thuộc ripgrep đã cài) **[call]**.

Mọi tool trả lỗi thân thiện khi chưa có index: hướng dẫn chạy `graphtica index`.

## 12. CODEMAP.md

- Một file ở `<root>`, ngân sách mặc định ~2.000 token, chỉnh bằng `--budget` **[call]**.
- Thứ tự: tiêu đề (tên root, số service/file) → bảng service (port, gọi tới đâu) → mỗi service: endpoint, class hạng cao kèm số chỗ tham chiếu và method chính, entity → các module còn lại dạng một dòng.
- Cắt theo rank khi vượt ngân sách; luôn giữ đủ danh sách service.
- Output **ổn định** (sắp xếp xác định, không timestamp trong thân) để diff git nhỏ. Dòng đầu có comment HTML ghi phiên bản graphtica và **fingerprint** (hash của danh sách path+hash các file đã index) **[call]**.
- Chống cũ: header ghi một dòng "Nếu nghi bản đồ cũ, gọi tool `status` hoặc chạy `graphtica index`". Tool MCP `status` (thêm vào §11) so fingerprint trong CODEMAP với hiện trạng và báo cũ/mới; skill / AGENTS.md hướng dẫn agent gọi nó một lần đầu phiên.
- Có câu cuối hướng dẫn agent dùng MCP tools để đào sâu.

Ví dụ: xem `docs/idea-overview.md` §8.

**Rank:** PageRank trên graph symbol theo ref đã resolve (bỏ `import`), cộng dồn lên file **[call]**.

## 13. Giữ bản đồ mới

- **Sửa ở P3 (xem [P3 spec §4–§5](2026-12-01-graphtica-p3-design.md)):** MCP server có hai chế độ. `auto` (mặc định): watcher file và watcher git (`HEAD` / `index` trong gitdir của từng repo) **chỉ ghi nhớ** file / repo đổi; trước mỗi lời gọi tool server cập nhật đúng phần đổi rồi mới trả lời; không chạy nền, không quét định kỳ. `manual`: không tự cập nhật, câu trả lời có dòng `⚠ N files changed since last index … run graphtica index`. PageRank và CODEMAP chỉ chạy khi server khởi động, khi gọi `status`, và với CLI `index` / `map`. Không phụ thuộc agent → Codex cũng luôn mới.
- **Không có hook Claude Code** (người dùng chốt 2026-12-01, P3 spec §4.2).
- Git worktree: xem §7.4 và P3 spec §5.4 / §6.
- Walker tôn trọng `.gitignore` và bỏ qua `target/`, `build/`, `.gradle/`, `node_modules/`, `.graphtica/`.

**Mục tiêu hiệu năng [call]:** index lạnh repo ~5.000 file Java < 60 s; cập nhật 1 file: sửa thân method (không đổi dữ liệu framework) < 300 ms, thay đổi ảnh hưởng framework < 800 ms (P3 spec F3a / F3b); tool MCP thường < 200 ms.

## 14. CLI

| Lệnh | Việc |
|---|---|
| `graphtica index [root]` | index (incremental nếu đã có), ghi CODEMAP.md |
| `graphtica update <file…>` | reindex các file chỉ định |
| `graphtica map [--budget N] [--stdout]` | sinh lại CODEMAP |
| `graphtica mcp [root]` | chạy MCP server stdio |
| `graphtica status` | số file / symbol / ref, tỉ lệ ref resolve được, plugin đã bật, lần index cuối |
| `graphtica setup claude\|codex` | in hướng dẫn / cấu hình MCP cho agent tương ứng (không tự sửa file của người dùng nếu chưa hỏi) |
| `graphtica init` | tạo `.graphtica/`, thêm vào `.gitignore` (hỏi trước) |

`status` hiển thị **tỉ lệ ref resolve được** — chỉ số sức khỏe chính của resolver.

## 15. Tích hợp agent

**Claude Code** — plugin trong cùng repo (`plugin/`):
- `.mcp.json` khai báo server `graphtica mcp`.
- `skills/graphtica/SKILL.md`: đọc CODEMAP đầu phiên; dùng `endpoint`/`symbol_context` trước khi đọc file; dùng `search scope=code` thay grep khi tìm trong code; chạy `impact` sau khi sửa; grep vẫn dùng cho text/config.
- Không có `hooks/` (P3 spec §4.2). MCP server gửi thêm `instructions` ngắn lúc handshake (P3 spec §5.5).
- Marketplace manifest để cài bằng `/plugin`.

**File hướng dẫn có sẵn của team:** thư mục cha đã có `AGENTS.md` và `CLAUDE.md` do team viết. Graphtica **không ghi đè** các file này. `graphtica setup` in ra một đoạn ngắn (trỏ tới `CODEMAP.md` + cách dùng MCP tools), bọc giữa hai marker `<!-- graphtica:start -->` / `<!-- graphtica:end -->`; chỉ chèn vào file khi người dùng đồng ý, và lần sau chỉ cập nhật phần giữa marker **[call]**.

**Codex** — `graphtica setup codex` in đoạn cấu hình MCP cho `~/.codex/config.toml` và đoạn hướng dẫn (nội dung tương đương SKILL.md) để dán vào `AGENTS.md`. Nếu phiên bản Codex hỗ trợ skill thì dùng chung SKILL.md.

## 16. Kiểm thử

- **Fixture golden:** `test/fixtures/spring-monolith`, `test/fixtures/spring-microservices` (≥3 service: Feign, RestTemplate, Kafka, gateway, Lombok, interface/impl, overload, class trùng FQN giữa 2 service, code bị comment-out). Mỗi fixture có file kết quả mong đợi (symbol, ref, endpoint, remote_call đã khớp, channel). So sánh tự động.
- **Unit test** resolver theo từng quy tắc §7.2, chuẩn hóa path §7.5, phân loại comment §9.
- **Test engine YAML** với input NestJS tổng hợp (§10).
- **Test MCP:** gọi từng tool trên fixture, kiểm tra output và giới hạn dòng.
- **Test incremental:** sửa / xóa / thêm file → kết quả bằng với index lại từ đầu.

## 17. Benchmark

- Repo: `spring-petclinic-microservices`, `piggymetrics` (mã nguồn mở) **[call]**; thêm repo của tác giả nếu muốn.
- Bộ ~15–20 task mỗi repo, gồm: định vị (endpoint X xử lý ở đâu), quan hệ (ai gọi Y, service nào phụ thuộc Z), impact (đổi file F ảnh hưởng endpoint nào), và vài sửa lỗi nhỏ có test kiểm tra.
- Chạy Claude Code headless (`claude -p --output-format json`) với và không với Graphtica; ghi tổng token, số tool call, thời gian, đúng/sai (task định vị/quan hệ chấm bằng đáp án mong đợi; task sửa lỗi chấm bằng test).
- MVP benchmark trên Claude Code; Codex (`codex exec --json`) là bước sau **[call]**.
- Kết quả xuất ra bảng markdown trong `bench/results/`.
- **Tiêu chí thành công (người dùng chốt):** tổng token **giảm** và độ đúng **không giảm** — mong muốn là tăng. Mức giảm cụ thể (%) sẽ bàn sau khi có kết quả đầu tiên.
- Số lần lặp mỗi task và model chạy benchmark là tham số cấu hình; mặc định 1 lần/task để chạy thử rẻ, tăng lên 3 khi chốt số liệu **[call]**.
- Ngoài repo mã nguồn mở, có thể chạy thêm trên workspace thật của tác giả (repo cha + các repo service) ngay trên máy; kết quả benchmark của repo này không commit.

## 18. Cấu trúc repo đề xuất [call]

```
graphtica/
├── src/
│   ├── core/          walker, store (schema.sql), linker, ranker, codemap, freshness
│   ├── plugins/
│   │   ├── lang/java/        queries/*.scm, extract.ts, resolver.ts
│   │   └── framework/        engine.ts, spring-*.yaml|ts, nestjs.yaml (chỉ test)
│   ├── mcp/           server + từng tool
│   └── cli/
├── plugin/            Claude Code plugin (.mcp.json, skills/, hooks/)
├── codex/             đoạn AGENTS.md + config mẫu
├── test/fixtures/
├── bench/
└── docs/
```

## 19. Để builder quyết định

- Cách tổ chức code trong từng thư mục, thư viện CLI, logger.
- Định dạng YAML plugin chi tiết (giữ tinh thần §6.1).
- Ngưỡng phát hiện `commented_code`.
- Thuật toán incremental cho framework plugins/linker (MVP chạy lại toàn bộ là chấp nhận được nếu đạt mục tiêu hiệu năng).
- Chi tiết format từng dòng output MCP (giữ nguyên tắc §11).
- Chế độ `--precise` (JavaParser/JDT) — **không** nằm trong MVP, chỉ cần interface `Resolver` cho phép thay thế.

## 20. Lộ trình sau MVP

1. `impact` từ `git diff`; gom cụm module.
2. Benchmark trên Codex.
3. Resolver `--precise`.
4. Language plugin TypeScript + framework NestJS / Express; plugin npm bên ngoài.
5. RabbitMQ, gRPC, scheduled job; các ngôn ngữ khác.
6. Embedding — chỉ khi benchmark cho thấy cần.
