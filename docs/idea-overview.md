# Graphtica — Bản đồ codebase cho AI agent

> Tài liệu ý tưởng (draft v2) — 2026-11-30
> Sơ đồ dùng **Mermaid**: xem được trên GitHub/GitLab, VS Code (extension *Markdown Preview Mermaid Support*), Obsidian, Typora.

**Tên:** `graphtica` — đã kiểm tra 2026-11-30: GitHub 0 repo trùng, npm và PyPI còn trống.

## 0. Quyết định đã chốt

| Chủ đề | Quyết định |
|---|---|
| Codebase mục tiêu (MVP) | **Java + Spring Boot** — cả monolith lẫn microservice |
| Mở rộng | Kiến trúc plugin theo ngôn ngữ / framework, tự detect — thêm ngôn ngữ sau |
| Người dùng | Cá nhân trước, **mã nguồn mở** để ai cũng cài được |
| Agent | **Claude Code** và **Codex** |
| Ngôn ngữ viết tool | **TypeScript / Node** — cài bằng `npx graphtica` |
| Chạy ở đâu | 100% local, không cloud |

---

## 1. Vấn đề: agent "đi lạc" trong codebase

```mermaid
sequenceDiagram
    autonumber
    participant U as User
    participant A as Agent
    participant FS as Codebase

    U->>A: "API tạo đơn hàng trả 500"
    rect rgb(255, 235, 235)
    note over A,FS: KHÔNG có bản đồ
    A->>FS: grep "createOrder"
    FS-->>A: 31 kết quả (có cả comment, test)
    A->>FS: đọc OrderController, OrderService...
    A->>FS: grep "UserClient" (gọi sang service khác?)
    A->>FS: đọc thêm ở user-service
    note over A: nhiều vòng grep + đọc<br/>dễ sót chỗ gọi xuyên service
    end
```

```mermaid
sequenceDiagram
    autonumber
    participant U as User
    participant A as Agent
    participant G as Graphtica
    participant FS as Codebase

    U->>A: "API tạo đơn hàng trả 500"
    rect rgb(230, 255, 235)
    note over A,FS: CÓ bản đồ
    A->>G: đọc CODEMAP.md
    A->>G: endpoint("POST /orders")
    G-->>A: OrderController.create → OrderServiceImpl.create<br/>→ UserClient (Feign) → user-service GET /users/{id}
    A->>FS: đọc đúng các đoạn code đó
    note over A: ít tool call, thấy cả luồng xuyên service
    end
```

> ⚠️ Chưa có số đo — đo thật là một phần của MVP (mục 9).

---

## 2. Nguồn cảm hứng: Grapuco (tóm tắt)

```mermaid
flowchart LR
    P1["1. Structure"] --> P2["2. Parsing<br/>Tree-sitter"] --> P3["3. Resolution<br/>import / call"] --> P4["4. Clustering"] --> P5["5. Processes<br/>luồng từ entry point"] --> P6["6. Search<br/>+ embedding"]
```

- Parse local, nhưng **graph + MCP nằm trên cloud**, một số truy vấn tính credit.
- Có truy vấn quan hệ tốt (callers, impact, blast radius) và skill dạy agent dùng tool.
- **Không có benchmark**; framework hỗ trợ đầy đủ chỉ NestJS / Laravel, Spring Boot ở mức "Partial".

→ Graphtica: local, miễn phí, **Spring Boot làm tốt từ đầu**, có benchmark.

---

## 3. Câu hỏi 1 — Hỗ trợ ngôn ngữ / framework nào? Mở rộng thế nào?

### 3.1 MVP: Java + Spring Boot

| Lớp | Graphtica hiểu được |
|---|---|
| Java (cú pháp) | package, import, class, interface, enum, record, method, field, constructor, annotation, javadoc |
| Java (quan hệ) | gọi method, kế thừa / implements, kiểu của field, inject qua constructor / field |
| Spring Boot | `@RestController` + `@GetMapping`… → **endpoint**; `@Service` / `@Repository` / `@Component` → **bean**; `@Entity` / `@Table` → **entity ↔ bảng DB**; interface → implementation (`UserService` → `UserServiceImpl`) |
| Microservice | `spring.application.name` → tên service; `@FeignClient`, `RestTemplate`, `WebClient` → **gọi xuyên service**; `@KafkaListener` / `KafkaTemplate`, `@RabbitListener` → **topic / queue** |
| Build | Maven (`pom.xml`, `<modules>`), Gradle (`settings.gradle`, `build.gradle(.kts)`) → module |

### 3.2 Kiến trúc plugin — mở rộng về sau

```mermaid
flowchart TB
    DET["Detector<br/>quét build file"] --> CORE

    subgraph CORE["Graphtica Core (không biết gì về ngôn ngữ)"]
        WALK["Walk + hash"] --> STORE[("SQLite")]
        STORE --> OUT["CODEMAP.md + MCP tools"]
    end

    subgraph LANG["Language plugins"]
        L1["java ✅ MVP"]
        L2["typescript"]
        L3["python"]
        L4["go …"]
    end

    subgraph FW["Framework plugins"]
        F1["spring-boot ✅ MVP"]
        F2["nestjs"]
        F3["fastapi / django"]
        F4["laravel …"]
    end

    CORE --> LANG
    LANG --> FW

    style L1 fill:#c8e6c9
    style F1 fill:#c8e6c9
```

- **Language plugin** = grammar Tree-sitter + file truy vấn (`.scm`) để trích symbol + bộ resolver nối các tham chiếu.
- **Framework plugin** = đọc annotation / decorator / config → sinh ra các **khái niệm chung**: endpoint, entity, kênh message, remote call. Spring, NestJS, Laravel đều quy về cùng các khái niệm này, nên MCP tool và CODEMAP không phải viết lại cho từng framework.

### 3.3 Tự detect

```mermaid
flowchart LR
    R[Repo] --> B{"Có pom.xml /<br/>build.gradle?"}
    B -->|Có| J["Bật plugin java"]
    J --> S{"Có dependency<br/>spring-boot-starter-*?"}
    S -->|Có| SB["Bật plugin spring-boot"]
    SB --> M{"Nhiều module có<br/>spring.application.name khác nhau?"}
    M -->|Có| MS["Chế độ microservice<br/>vẽ cả graph giữa các service"]
    M -->|Không| MONO["Chế độ monolith"]
    B -->|Không| O["Thử detector khác<br/>package.json, pyproject.toml…"]
```

### 3.4 Graph xuyên service — giá trị lớn nhất với microservice

```mermaid
flowchart LR
    subgraph order["order-service"]
        OC["OrderController<br/>POST /orders"] --> OS["OrderServiceImpl.create"]
        OS --> UC["UserClient<br/>@FeignClient(user-service)"]
        OS --> KP["KafkaTemplate<br/>topic: order-created"]
    end
    subgraph user["user-service"]
        UCtl["UserController<br/>GET /users/{id}"] --> US["UserServiceImpl.get"]
        US --> UR["UserRepository"] --> T[("users")]
    end
    subgraph notify["notification-service"]
        KL["@KafkaListener<br/>order-created"] --> NS["EmailSender"]
    end

    UC -. "HTTP GET /users/{id}" .-> UCtl
    KP -. "Kafka" .-> KL

    style UC fill:#ffe0b2
    style KP fill:#ffe0b2
    style KL fill:#ffe0b2
```

Grep rất khó lần ra các đường đứt nét này; Graphtica nối được bằng cách khớp tên service + path, và tên topic.

### 3.5 Mở rộng sang framework khác — chi tiết

#### a) Ba tầng, mỗi tầng chỉ biết tầng dưới

```mermaid
flowchart TB
    subgraph T3["Tầng 3 — Framework plugin"]
        direction LR
        F1["spring-web"] --- F2["spring-data-jpa"] --- F3["spring-kafka"] --- F4["openfeign"] --- F5["nestjs"] --- F6["fastapi"] --- F7["laravel"]
    end
    subgraph T2["Tầng 2 — Language plugin"]
        direction LR
        L1["java"] --- L2["typescript"] --- L3["python"] --- L4["php"]
    end
    subgraph T1["Tầng 1 — Core"]
        direction LR
        C1["Walk + hash"] --- C2["SQLite"] --- C3["Linker xuyên service"] --- C4["CODEMAP + MCP"]
    end
    T3 -->|"đọc: symbol, annotation, ref<br/>ghi: endpoint, entity, channel, remote_call, tag"| T2
    T2 -->|"ghi: file, symbol, annotation, ref, comment"| T1
```

- **Core** không biết Java hay Spring là gì; nó chỉ biết các **khái niệm chung**.
- **Framework plugin** không tự parse code — nó đọc symbol + annotation mà language plugin đã trích, rồi sinh khái niệm chung.
- Hệ quả: MCP tool `endpoint("POST /orders")` chạy y hệt cho Spring, NestJS, FastAPI… mà không cần sửa core.

Spring cũng được **tách nhỏ** (`spring-web`, `spring-data-jpa`, `spring-kafka`, `openfeign`), mỗi phần tự detect theo dependency. Repo chỉ dùng Spring Web + JPA thì chỉ bật 2 plugin đó.

#### b) Khái niệm chung — mỗi framework map vào thế nào

| Khái niệm | Spring Boot | NestJS | Express | FastAPI | Django | Laravel | ASP.NET Core |
|---|---|---|---|---|---|---|---|
| **endpoint** | `@GetMapping` | `@Get()` | `app.get('/x', h)` | `@app.get('/x')` | `path()` trong `urls.py` | `Route::get()` | `[HttpGet]` |
| **bean / service** (tag) | `@Service` | `@Injectable()` | — | `Depends()` | — | service container | `AddScoped<>` |
| **entity** | `@Entity` | TypeORM `@Entity`, Prisma | Mongoose model | SQLAlchemy model | `models.Model` | Eloquent `Model` | EF `DbSet<>` |
| **remote_call** | Feign, RestTemplate, WebClient | `HttpService` | axios / fetch | httpx / requests | requests | `Http::` | `HttpClient` |
| **channel** | `@KafkaListener` | `@MessagePattern` | kafkajs | aiokafka | Celery task | Queue / Job | MassTransit |
| **guard / middleware** (tag) | `@PreAuthorize`, Filter | Guard, Interceptor | `app.use()` | `Depends()` | `MIDDLEWARE` | middleware | `[Authorize]` |

Nếu sau này cần khái niệm mới (vd: GraphQL resolver, gRPC method, scheduled job), thêm **một bảng chung** vào core — các plugin đã có không bị ảnh hưởng. Trước khi thêm, dùng bảng `tags` để thử nghiệm.

#### c) Hai cách viết framework plugin

**Cách 1 — Khai báo (YAML), không cần code.** Đủ cho framework dựa trên annotation / decorator — phần lớn các framework phổ biến.

```yaml
# plugins/spring-web.yaml
id: spring-web
language: java
detect:
  dependency: org.springframework.boot:spring-boot-starter-web
endpoints:
  class_prefix:  { annotation: RequestMapping, arg: [value, path] }
  methods:
    - { annotation: GetMapping,    http: GET,    arg: [value, path] }
    - { annotation: PostMapping,   http: POST,   arg: [value, path] }
    - { annotation: RequestMapping, http_from_arg: method, arg: [value, path] }
tags:
  - { annotation: RestController, key: stereotype, value: controller }
  - { annotation: Service,        key: stereotype, value: service }
```

```yaml
# plugins/nestjs.yaml — cùng cấu trúc, chỉ khác tên decorator
id: nestjs
language: typescript
detect:
  dependency: "@nestjs/core"
endpoints:
  class_prefix:  { decorator: Controller, arg: 0 }
  methods:
    - { decorator: Get,  http: GET,  arg: 0 }
    - { decorator: Post, http: POST, arg: 0 }
tags:
  - { decorator: Injectable, key: stereotype, value: service }
```

**Cách 2 — Code TypeScript.** Cho framework định nghĩa route bằng lời gọi hàm hoặc file config: Express (`app.get(...)`), Django (`urls.py`), Laravel (`routes/web.php`), Spring Cloud Gateway (`application.yml`).

```ts
export interface FrameworkPlugin {
  id: string;                       // "express"
  language: string;                 // "typescript"
  detect(ctx: ProjectContext): boolean;
  configFiles?: string[];           // file config cần đọc thêm, vd "application.yml"
  enrich(ctx: EnrichContext): void; // đọc symbol/annotation/ref, gọi ctx.emit.*
}

interface EnrichContext {
  query: GraphReader;               // symbols, annotations, refs, AST (tree-sitter query)
  config: ConfigReader;             // đọc yml / properties / json đã parse
  emit: {
    endpoint(e: EndpointFact): void;
    entity(e: EntityFact): void;
    channel(c: ChannelFact): void;
    remoteCall(r: RemoteCallFact): void;
    tag(symbolId: number, key: string, value: string): void;
  };
}
```

Plugin YAML thực chất được core dịch thành một `FrameworkPlugin` — hai cách dùng chung một interface.

#### d) Microservice đa ngôn ngữ

Vì mọi framework đều sinh ra `endpoint` và `remote_call` cùng định dạng, **Linker** trong core nối được service Java gọi sang service Node hay Python:

```mermaid
flowchart LR
    subgraph J["order-service (Java / Spring)"]
        FC["@FeignClient(user-service)<br/>GET /users/{id}"]
    end
    subgraph N["user-service (TypeScript / NestJS)"]
        EP["@Get('users/:id')"]
    end
    subgraph P["report-service (Python / FastAPI)"]
        RQ["httpx.get(f'{ORDER_URL}/orders/{oid}')"]
    end
    subgraph J2["order-service"]
        EP2["@GetMapping('/orders/{id}')"]
    end

    FC -. "khớp: /users/{*}" .-> EP
    RQ -. "khớp: /orders/{*}<br/>confidence 0.7" .-> EP2
```

Linker làm 2 việc:
1. **Chuẩn hóa path:** `{id}`, `:id`, `<int:id>`, `{id:int}` → `/users/{*}`.
2. **Xác định tên service:** từ `spring.application.name`, `name` trong `package.json`, tên service trong `docker-compose.yml` / Kubernetes, route của API gateway. URL ghép từ biến môi trường hoặc config thì cố gắng tra trong file config; không chắc thì hạ `confidence`.

#### e) Tùy biến cho annotation nội bộ

Công ty hay có annotation riêng (vd: `@InternalApi`, hoặc `@MyGetMapping` bọc lại `@GetMapping`). Hai cách hỗ trợ:
- **Tự động:** nếu `@MyGetMapping` được khai báo trong repo và có gắn `@GetMapping`, plugin tự hiểu nó là endpoint (meta-annotation).
- **Thủ công:** người dùng thêm rule vào `.graphtica/rules.yaml` trong repo của họ — cùng cú pháp YAML ở trên.

#### f) Phân phối và kiểm thử plugin

| Giai đoạn | Cách phân phối |
|---|---|
| MVP | Plugin nằm sẵn trong package `graphtica` |
| Sau này | Plugin cộng đồng: npm `graphtica-plugin-<tên>`, khai báo trong `.graphtica/config.json` |
| Riêng từng repo | `.graphtica/rules.yaml` |

Mỗi plugin kèm **fixture**: một project mẫu nhỏ + file JSON kết quả mong đợi (golden test). Người muốn đóng góp framework mới chỉ cần viết YAML + fixture.

#### g) Giới hạn cần biết

- Route sinh lúc chạy (vòng lặp đăng ký route, reflection) → không thấy được bằng phân tích tĩnh.
- URL ghép chuỗi phức tạp hoặc lấy từ biến môi trường lúc deploy → khớp được một phần, đánh dấu `confidence` thấp.
- Mỗi language plugin mới tốn công hơn framework plugin nhiều (phải viết resolver), nên thứ tự mở rộng hợp lý: **thêm framework cho ngôn ngữ đã có trước, thêm ngôn ngữ sau.**

---

## 4. Câu hỏi 2 — Thiết kế bảng SQLite

### 4.1 Bản cũ còn thiếu gì

| Vấn đề ở bản v1 | Sửa ở v2 |
|---|---|
| Không có cấp **module / service** | Thêm bảng `modules` (Maven/Gradle module, tên service) |
| Quan hệ nhúng thẳng vào symbol | Tách bảng `refs` riêng: có loại quan hệ, dòng, độ tin cậy |
| Không lưu được tham chiếu **chưa resolve** (thư viện ngoài, gọi qua reflection) | `refs.target_name` luôn có, `target_id` có thể NULL |
| Method overload bị trùng tên | Thêm `fqn` gồm cả kiểu tham số: `com.shop.OrderService#create(OrderDto)` |
| Không có annotation — mà Spring sống nhờ annotation | Thêm bảng `annotations` |
| Không có khái niệm framework | Thêm `endpoints`, `entities`, `channels`, `remote_calls` (khái niệm chung, dùng được cho mọi framework) + `tags` cho phần riêng |
| Không phân biệt comment | Thêm bảng `comments` (xem mục 5) |
| Không tìm kiếm nhanh được | Thêm FTS5 trên tên / fqn / javadoc |
| Không biết index thuộc phiên bản nào | Thêm bảng `meta` |

### 4.2 Sơ đồ quan hệ

```mermaid
erDiagram
    MODULES ||--o{ FILES : "chứa"
    FILES ||--o{ SYMBOLS : "định nghĩa"
    FILES ||--o{ COMMENTS : "có"
    SYMBOLS ||--o{ SYMBOLS : "parent (class → method)"
    SYMBOLS ||--o{ ANNOTATIONS : "được gắn"
    SYMBOLS ||--o{ REFS : "nguồn"
    SYMBOLS |o--o{ REFS : "đích (có thể NULL)"
    SYMBOLS ||--o{ TAGS : "có"
    SYMBOLS ||--o| ENDPOINTS : "là handler của"
    SYMBOLS ||--o| ENTITIES : "map tới bảng"
    SYMBOLS ||--o{ CHANNELS : "produce / consume"
    SYMBOLS ||--o{ REMOTE_CALLS : "gọi sang"
    REMOTE_CALLS }o--o| ENDPOINTS : "khớp với"

    MODULES {
        int id PK
        string name
        string path
        string build_tool "maven|gradle"
        string service_name "spring.application.name"
        int parent_id FK
    }
    FILES {
        int id PK
        int module_id FK
        string path UK
        string lang
        string hash
        int mtime
        int loc
        float rank
        int parse_ok
    }
    SYMBOLS {
        int id PK
        int file_id FK
        int parent_id FK
        string kind "class|interface|enum|record|method|field|ctor"
        string name
        string fqn UK
        string signature
        string modifiers
        int line_start
        int line_end
        string doc "câu đầu javadoc"
        float rank
    }
    REFS {
        int id PK
        int src_id FK
        string kind "call|import|extends|implements|injects|uses_type"
        string target_name
        int target_id FK "NULL nếu chưa resolve"
        int line
        float confidence
    }
    ANNOTATIONS {
        int symbol_id FK
        string name
        string args_json
    }
    ENDPOINTS {
        int id PK
        int symbol_id FK
        string http_method
        string path
    }
    REMOTE_CALLS {
        int symbol_id FK
        string client "feign|resttemplate|webclient"
        string target_service
        string http_method
        string path
        int endpoint_id FK "NULL nếu chưa khớp"
    }
    CHANNELS {
        int symbol_id FK
        string broker "kafka|rabbit"
        string direction "produce|consume"
        string name "topic / queue"
    }
    ENTITIES {
        int symbol_id FK
        string table_name
    }
    TAGS {
        int symbol_id FK
        string key "vd: spring.stereotype"
        string value "vd: service"
    }
    COMMENTS {
        int file_id FK
        int line_start
        int line_end
        string kind "line|block|doc|commented_code|todo"
    }
```

### 4.3 SQL (bản nháp)

```sql
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
-- schema_version, graphtica_version, indexed_at, git_head

CREATE TABLE modules (
  id INTEGER PRIMARY KEY, name TEXT, path TEXT, build_tool TEXT,
  service_name TEXT, parent_id INTEGER REFERENCES modules(id)
);

CREATE TABLE files (
  id INTEGER PRIMARY KEY, module_id INTEGER REFERENCES modules(id),
  path TEXT UNIQUE NOT NULL, lang TEXT, hash TEXT, mtime INTEGER,
  loc INTEGER, rank REAL DEFAULT 0, parse_ok INTEGER DEFAULT 1
);

CREATE TABLE symbols (
  id INTEGER PRIMARY KEY,
  file_id INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  parent_id INTEGER REFERENCES symbols(id),
  kind TEXT NOT NULL, name TEXT NOT NULL, fqn TEXT UNIQUE,
  signature TEXT, modifiers TEXT,
  line_start INTEGER, line_end INTEGER, doc TEXT, rank REAL DEFAULT 0
);
CREATE INDEX idx_symbols_name ON symbols(name);

CREATE TABLE refs (
  id INTEGER PRIMARY KEY,
  src_id INTEGER NOT NULL REFERENCES symbols(id) ON DELETE CASCADE,
  kind TEXT NOT NULL, target_name TEXT NOT NULL,
  target_id INTEGER REFERENCES symbols(id) ON DELETE SET NULL,
  line INTEGER, confidence REAL DEFAULT 1.0
);
CREATE INDEX idx_refs_src ON refs(src_id);
CREATE INDEX idx_refs_target ON refs(target_id);   -- cho "ai gọi X"
CREATE INDEX idx_refs_tname ON refs(target_name);  -- resolve lại khi file đổi

CREATE TABLE annotations (symbol_id INTEGER REFERENCES symbols(id) ON DELETE CASCADE, name TEXT, args_json TEXT);
CREATE TABLE tags        (symbol_id INTEGER REFERENCES symbols(id) ON DELETE CASCADE, key TEXT, value TEXT);

-- Khái niệm chung cho mọi framework
CREATE TABLE endpoints    (id INTEGER PRIMARY KEY, symbol_id INTEGER REFERENCES symbols(id) ON DELETE CASCADE, http_method TEXT, path TEXT);
CREATE TABLE remote_calls (symbol_id INTEGER REFERENCES symbols(id) ON DELETE CASCADE, client TEXT, target_service TEXT, http_method TEXT, path TEXT, endpoint_id INTEGER REFERENCES endpoints(id) ON DELETE SET NULL);
CREATE TABLE channels     (symbol_id INTEGER REFERENCES symbols(id) ON DELETE CASCADE, broker TEXT, direction TEXT, name TEXT);
CREATE TABLE entities     (symbol_id INTEGER REFERENCES symbols(id) ON DELETE CASCADE, table_name TEXT);

CREATE TABLE comments (file_id INTEGER REFERENCES files(id) ON DELETE CASCADE, line_start INTEGER, line_end INTEGER, kind TEXT);

CREATE VIRTUAL TABLE symbols_fts USING fts5(name, fqn, doc, content='symbols', content_rowid='id');
```

**Ghi chú thiết kế:**
- `ON DELETE CASCADE` → khi file đổi chỉ cần xóa bản ghi `files` của nó rồi parse lại; symbol / ref / comment tự dọn.
- `confidence` < 1 khi resolver phải đoán (vd: gọi qua interface có 2 implementation).
- Muốn đảm bảo `fqn` không trùng tuyệt đối (2 module cùng package), có thể đổi UNIQUE thành `(module_id, fqn)` — để builder quyết.

### 4.4 Cái gì commit, cái gì không

```text
your-project/
├── CODEMAP.md          ← tùy chọn commit (output sắp xếp ổn định → diff ít)
└── .graphtica/         ← .gitignore
    └── index.db        ← binary, phụ thuộc máy, tự dựng lại được
```

> "Mã nguồn mở" là **tool Graphtica** mở; người khác cài tool rồi chạy trên repo của họ. Commit `CODEMAP.md` trong repo của bạn là lựa chọn riêng — có lợi (agent đọc ngay, kể cả agent không cài Graphtica) nhưng có thể cũ nếu không regenerate.

---

## 5. Câu hỏi 3 — Agent phân biệt được comment và code không?

**Có.** Tree-sitter parse comment thành node riêng (`line_comment`, `block_comment`; javadoc là `block_comment` bắt đầu bằng `/**`), nên Graphtica **biết chính xác** đoạn nào là comment.

```mermaid
flowchart TB
    SRC["Source Java"] --> TS["Tree-sitter parse"]
    TS --> CODE["Node code<br/>class / method / call…"]
    TS --> CMT["Node comment"]
    CMT --> DOC["/** javadoc */<br/>→ symbols.doc"]
    CMT --> TODO["// TODO, FIXME<br/>→ comments.kind = todo"]
    CMT --> DEAD["// orderService.cancel(id);<br/>parse thử thấy là code Java<br/>→ commented_code"]
    CMT --> NORMAL["comment thường<br/>→ comments.kind = line/block"]
    CODE --> REFS["Chỉ code mới sinh refs<br/>(call, import…)"]

    style DEAD fill:#ffcdd2
    style REFS fill:#c8e6c9
```

Áp dụng ở 3 chỗ:

| Chỗ | Cách làm | Lợi ích |
|---|---|---|
| **Khi dựng index** | Chỉ trích call / reference từ node code | Code bị comment-out **không** tạo quan hệ giả trong graph |
| **Khi tìm kiếm** | Tool `search(query, scope)` với `scope = code \| comment \| all`: chạy ripgrep rồi lọc theo vùng comment trong bảng `comments` | Agent tìm "createOrder" chỉ trong code, khỏi lẫn comment |
| **Khi trả snippet** | Tool trả code kèm đánh dấu dòng comment, hoặc tùy chọn `strip_comments` | Agent đọc ít token hơn, không nhầm code chết là code chạy |

Ví dụ kết quả `search("cancel", scope="all")`:

```text
OrderServiceImpl.java:88   [code]            orderRepo.cancel(id);
OrderServiceImpl.java:120  [commented_code]  // paymentClient.cancel(id);
OrderServiceImpl.java:15   [doc]             * Hủy đơn và hoàn tiền (cancel flow)
```

> Giới hạn: tool `Read` / `grep` gốc của agent vẫn trả nguyên văn — Graphtica không can thiệp được. Phân biệt chỉ có khi agent đi qua tool của Graphtica; skill sẽ hướng dẫn agent ưu tiên dùng.

---

## 6. Hỗ trợ Claude Code và Codex

```mermaid
flowchart TB
    subgraph Shared["Dùng chung"]
        CLI["npx graphtica index / map"]
        MCP["MCP server<br/>(stdio, local)"]
        MAP["CODEMAP.md"]
    end

    subgraph Claude["Claude Code"]
        CP["Plugin: MCP + Skill + Hook"]
    end
    subgraph Codex["Codex"]
        CX["~/.codex/config.toml (MCP)<br/>+ AGENTS.md hướng dẫn"]
    end

    MCP --> CP
    MCP --> CX
    MAP --> CP
    MAP --> CX
```

**Giữ bản đồ luôn mới — không phụ thuộc agent:** mỗi lần MCP tool được gọi, Graphtica kiểm tra nhanh `mtime` các file và reindex phần đổi trước khi trả lời. Hook sau Edit/Write của Claude chỉ là phần thêm cho nhanh hơn. Nhờ vậy Codex cũng luôn có dữ liệu đúng dù không có hook.

---

## 7. Agent dùng Graphtica thế nào

```mermaid
flowchart TD
    START([Agent nhận task]) --> READMAP["Đọc CODEMAP.md"]
    READMAP --> KNOW{"Đã biết<br/>chỗ cần sửa?"}
    KNOW -->|Chưa| FIND["find_symbol / endpoint / search scope=code"]
    KNOW -->|Rồi| CTX
    FIND --> CTX["callers / callees<br/>+ luồng xuyên service"]
    CTX --> READ["Read đúng path:line"]
    READ --> EDIT["Edit code"]
    EDIT --> IMPACT["impact(file)<br/>endpoint / service nào bị ảnh hưởng"]
    IMPACT --> DONE([Hoàn thành])

    style READMAP fill:#fff9c4
    style CTX fill:#e1f5fe
    style IMPACT fill:#e1f5fe
```

**MCP tools dự kiến (MVP):** `find_symbol`, `callers`, `callees`, `endpoint`, `service_map`, `impact`, `search` (có `scope`).

---

## 8. Ví dụ `CODEMAP.md` cho Spring Boot microservice

```text
# CODEMAP — shop-platform (Spring Boot, 4 services, 612 files)

## Services
order-service         :8081  → user-service (Feign), kafka:order-created
user-service          :8082
notification-service  :8083  ← kafka:order-created
gateway               :8080  → routes /api/orders/**, /api/users/**

## order-service
### Endpoints
POST   /orders          OrderController.create
GET    /orders/{id}     OrderController.get
### Core                                          ← = số chỗ tham chiếu
OrderServiceImpl  implements OrderService          ← 9
  create(OrderDto): Order        → UserClient.getUser, KafkaTemplate
UserClient        @FeignClient(user-service)       ← 4
  getUser(Long): UserDto         → GET /users/{id}
### Entities
Order → orders    OrderItem → order_items
```

---

## 9. Lộ trình

```mermaid
flowchart LR
    subgraph M1["MVP — Java / Spring Boot"]
        A1["Tree-sitter Java<br/>+ SQLite"] --> A2["Resolver<br/>call / inject / impl"]
        A2 --> A3["Spring plugin<br/>endpoint, bean, entity"]
        A3 --> A4["Microservice<br/>Feign, Kafka"]
        A4 --> A5["CODEMAP + MCP<br/>+ Skill / AGENTS.md"]
        A5 --> A6["📊 Benchmark"]
    end
    subgraph M2["Giai đoạn 2"]
        B1["impact từ git diff"]
        B2["Gom cụm module"]
        B3["Plugin TS / NestJS"]
    end
    subgraph M3["Giai đoạn 3"]
        C1["Thêm ngôn ngữ"]
        C2["Embedding<br/>(nếu benchmark cần)"]
    end
    M1 --> M2 --> M3
```

```mermaid
flowchart LR
    T["Bộ task mẫu trên<br/>repo Spring Boot thật"] --> RA["Agent KHÔNG Graphtica"]
    T --> RB["Agent CÓ Graphtica"]
    RA --> CMP{"So sánh"}
    RB --> CMP
    CMP --> X1["Tổng token"]
    CMP --> X2["Số tool call"]
    CMP --> X3["Tỉ lệ task đúng"]
```

---

## 10. Còn mở

1. ~~Cách resolve quan hệ Java~~ → **Đã chốt phương án C**: MVP tự suy kiểu bằng Tree-sitter trong TypeScript; resolver thiết kế dạng thay thế được để sau thêm chế độ `--precise` dùng JavaParser/JDT.
2. Repo Spring Boot nào dùng làm bộ test / benchmark (repo thật của bạn hay repo mã nguồn mở như *spring-petclinic*, *piggymetrics*)?
