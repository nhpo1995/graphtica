# Review tổng thể phương án Graphtica sau P3

> Ngày: 2026-12-01. Phạm vi review: spec gốc `2026-11-30-graphtica-design.md`, spec P3 `2026-12-01-graphtica-p3-design.md`, plan `2026-12-01-graphtica-p3a-freshness.md`, cùng code hiện tại (`src/core/walker.ts`, `modules.ts`, `types.ts`, `framework/registry.ts`, `mcp/server.ts`).

## Kết luận

**Có, phương án ổn.** Nên sửa thêm 4 điểm nhỏ vào plan P3a trước khi bắt đầu code (mục 3). Không điểm nào đòi đổi kiến trúc. Cả 4 điểm đã được áp dụng vào spec P3 và plan P3a (mục 5). Phần so sánh với graphify ở mục 6.

| # | Tiêu chí | Kết quả | Tóm tắt |
|---|---|---|---|
| 1 | Agent luôn thấy map đúng với code hiện tại trước khi code | ✅ Đạt, còn 1 lỗ hổng | Map được cập nhật trước mọi tool call, kể cả sau `git checkout` / `pull`. Lỗ hổng: subagent làm việc trong worktree ở P3a nhận câu trả lời của checkout chính mà không được báo (A1). Sửa: **S1** |
| 2 | Không index liên tục khi agent đang code, chỉ index khi cần | ✅ Đạt | Watcher chỉ ghi nhớ tên file. Chỉ cập nhật khi có tool call, và chỉ các file đã đổi. CODEMAP không bị ghi lại giữa chừng. Rủi ro hiệu năng: **S2** |
| 3 | Tiết kiệm token, agent code chính xác hơn | 🟡 Đúng hướng, chưa đo | Index tốn 0 token, output gọn, chính sách "không đoán" (A1). Chưa có số đo; P4 benchmark sẽ đo. Có cách rẻ để agent dùng tool đều hơn: **S3** |
| 4 | Dễ cài và dễ dùng | ✅ Đạt, còn 2 rủi ro | Một plugin, hoặc một lệnh `claude mcp add`, cộng với `graphtica init`. Không cần native build. Rủi ro: `npx` trên Windows, và yêu cầu Node ≥ 22.13 |
| 5 | Dễ mở rộng cho nhiều framework | 🟡 Đạt một phần | Thêm framework Java mới (Micronaut, Quarkus…) dễ, chỉ cần YAML rule hoặc TS plugin. Thêm ngôn ngữ hay hệ build khác (Node, Python, .NET) phải sửa core, vì core đang ghi cứng tên file của Java/Spring. Sửa: **S4** |

---

## 1. Luồng chạy của tool (bằng lời)

**Lúc cài (một lần):** cài plugin Claude Code (hoặc `claude mcp add`, hoặc `graphtica setup codex`), rồi chạy `graphtica init` ở thư mục gốc workspace. Lệnh này tạo `.graphtica/`, và lần index đầu tạo `.graphtica/index.db` cùng `CODEMAP.md`.

**Khi mở phiên agent:**
1. Agent khởi động MCP server `graphtica mcp`. Server trả lời handshake ngay, rồi index incremental **một lần** để bắt các thay đổi xảy ra lúc server tắt (`git pull`, sửa trong IDE). Xong thì tính PageRank và ghi lại `CODEMAP.md` nếu cần.
2. Server bật hai watcher. Watcher file theo dõi file nguồn, config, build file. Watcher git theo dõi `HEAD` và `index` của từng repo. **Hai watcher chỉ ghi nhớ** tên file đã đổi và repo cần quét lại. Chúng không đọc file, không ghi DB.
3. Theo skill, agent gọi `status` (server chờ lần index khởi động xong), rồi đọc `CODEMAP.md`. Tới đây agent có bản đồ đúng với code trên đĩa.

**Trong lúc agent code:**
4. Agent sửa file. Watcher ghi nhớ tên file. **Không có gì được index.**
5. Agent gọi một tool, ví dụ `impact`. Server:
   1. chờ sự kiện lắng (tối đa ~200 ms);
   2. lấy tập file đã đổi;
   3. nếu git đang giữ `index.lock` thì chờ;
   4. cập nhật **chỉ các file đổi thật**: lọc theo size/mtime rồi sha1, parse lại, nối lại quan hệ bị ảnh hưởng, chạy framework stage nếu cần;
   5. mới trả lời.
   
   Câu trả lời phản ánh cả code agent vừa viết.
6. Không ghi lại CODEMAP, không tính lại PageRank trong lúc code. Hai việc này chỉ chạy khi gọi `status`, khi chạy `graphtica index` / `map`, hoặc khi server khởi động lại.

**Khi đổi branch / pull:** watcher git thấy `HEAD` / `index` đổi và đánh dấu repo cần quét lại. Tool call kế tiếp quét repo đó, chỉ parse lại các file có nội dung khác. Đổi 200 file mất vài giây.

**Chế độ `manual` (tuỳ chọn):** bước 5 không cập nhật. Thay vào đó, dòng đầu câu trả lời là `⚠ N files changed since last index — run graphtica index`.

**Token:** mọi việc index chạy trong tiến trình Node của server, tốn **0 token**. Token chỉ tốn cho schema tool, skill, CODEMAP (~2k) và output của tool.

## 2. Sơ đồ

### 2.1 Thành phần

```mermaid
flowchart LR
  subgraph Agent["Agent (Claude Code / Codex)"]
    A1["Skill / AGENTS.md block"]
    A2["MCP client"]
  end
  subgraph Server["graphtica mcp (tiến trình Node, chạy khi phiên mở)"]
    R["Refresher: tập file đã đổi + repo cần quét lại"]
    W1["Watcher file"]
    W2["Watcher git: HEAD, index, index.lock"]
    I["Indexer: lọc, parse, resolve, framework"]
    Q["Query tools: find_symbol, callers, impact, endpoint, ..."]
  end
  subgraph Disk["Đĩa"]
    SRC["Code nguồn, config, pom/gradle"]
    GIT[".git"]
    DB[".graphtica/index.db"]
    CM["CODEMAP.md"]
  end
  W1 -- "chỉ ghi tên" --> R
  W2 -- "đánh dấu repo" --> R
  SRC -. "sự kiện" .-> W1
  GIT -. "sự kiện" .-> W2
  A2 -- "tool call" --> R
  R -- "nếu có thay đổi" --> I
  I -- "đọc" --> SRC
  I -- "ghi" --> DB
  R --> Q
  Q -- "đọc" --> DB
  Q -- "text gọn" --> A2
  I -. "chỉ khi start / status / index" .-> CM
  A1 -. "đọc đầu phiên" .-> CM
```

### 2.2 Một phiên làm việc

```mermaid
sequenceDiagram
  participant U as Người dùng
  participant AG as Agent
  participant S as graphtica mcp
  participant D as Đĩa
  AG->>S: khởi động + handshake
  S-->>AG: sẵn sàng
  S->>D: index incremental 1 lần, ghi CODEMAP nếu đổi
  AG->>S: status
  S-->>AG: repos, branch, up to date
  AG->>D: đọc CODEMAP.md
  Note over AG: Bản đồ đúng trước khi code
  AG->>D: sửa OrderService.java
  D-->>S: sự kiện file, chỉ ghi nhớ tên
  AG->>D: sửa OrderController.java
  D-->>S: sự kiện file, chỉ ghi nhớ tên
  AG->>S: impact OrderService
  S->>D: cập nhật 2 file đã đổi
  S-->>AG: kết quả gồm cả code vừa viết
  U->>D: git checkout feature-x
  D-->>S: HEAD đổi, đánh dấu repo quét lại
  AG->>S: find_symbol X
  S->>D: quét repo, parse lại file khác nội dung
  S-->>AG: kết quả theo branch mới
```

### 2.3 Cập nhật trước một tool call

```mermaid
flowchart TD
  T["Tool call"] --> S["Chờ sự kiện lắng, tối đa 200 ms"]
  S --> E{"Có file đổi hoặc repo cần quét?"}
  E -- "Không" --> ANS["Trả lời"]
  E -- "Có, mode manual" --> WARN["Trả lời + dòng ⚠ N files changed"]
  E -- "Có, mode auto" --> L{"git đang giữ index.lock?"}
  L -- "Có" --> WAIT["Chờ, tối đa 10 s"] --> F
  L -- "Không" --> F["Lọc: size/mtime rồi sha1"]
  F --> C{"Nội dung đổi thật?"}
  C -- "Không, chỉ touch" --> ANS
  C -- "Có" --> P["Parse lại file đổi + nối lại quan hệ bị ảnh hưởng"]
  P --> B{"pom/gradle đổi?"}
  B -- "Có" --> FULL["Re-resolve toàn bộ"] --> FW
  B -- "Không" --> FW{"Dữ liệu framework có thể đổi?"}
  FW -- "Có" --> RUN["Chạy lại framework stage + linker"] --> ANS
  FW -- "Không" --> ANS
  WAIT -. "quá 10 s" .-> BUSY["Trả lời + dòng ⚠ index is updating"]
```

### 2.4 Lớp plugin (khả năng mở rộng)

```mermaid
flowchart TB
  subgraph Core["Core (không biết Java/Spring)"]
    WK["Walker, watcher, refresher"]
    ST["Store SQLite, resolve loop, rank, CODEMAP"]
    QY["Query + MCP tools"]
  end
  subgraph Lang["Language plugins"]
    JV["Java: extract + resolver (WASM)"]
    NX["Kotlin / TS / ... (sau này)"]
  end
  subgraph FW["Framework plugins"]
    Y["YAML rules: spring-web, data, feign, kafka"]
    TS["TS plugins: services, http clients, gateway"]
    UR[".graphtica/rules.yaml của người dùng"]
  end
  Lang --> Core
  FW --> Core
  FW -- "emit: service, endpoint, remote_call, channel, entity, tag" --> ST
  LEAK["⚠ Đang ghi cứng trong core: application*.yml, pom.xml, build.gradle, target/, build/"] -.-> WK
```

## 3. Bốn điểm nên sửa trong plan P3a

### S1. Subagent trong worktree nhận câu trả lời sai mà không được báo (tiêu chí 1, mức quan trọng: cao)

**Tình huống:** phiên chính mở ở checkout chính. Agent tạo subagent `isolation: worktree`, hoặc phiên được chuyển vào worktree giữa chừng. Subagent sửa code trong `.claude/worktrees/x`, nhưng dùng chung MCP server với phiên chính:
- Theo Task 2, walker của index chính bỏ qua worktree, nên những gì subagent sửa không bao giờ vào map.
- `WorktreeError` của P3a chỉ bắt trường hợp **server khởi động** trong worktree.

Kết quả là subagent nhận câu trả lời theo checkout chính mà không có cảnh báo. Đây đúng là điều "Thất bại nếu" của spec. Hiện cách sửa (tham số `cwd`, MCP roots) đang nằm ở P3b.

**Đề xuất:** đưa **phần nhận diện** vào P3a. Mọi tool nhận thêm tham số tuỳ chọn `cwd`, và server đọc MCP roots. Nếu `cwd` hoặc root nằm trong linked worktree thì trả `WorktreeError`, không trả kết quả. P3b chỉ thay lỗi đó bằng index phủ. Chi phí: khoảng một task nhỏ, và skill thêm một dòng "truyền `cwd` khi làm việc trong worktree".

### S2. F3a (< 300 ms) có thể không đạt với phần lớn sửa đổi thật (tiêu chí 2, mức: trung bình)

Lever 3 của Task 10 chỉ bỏ qua framework stage khi file đổi **không có annotation nào**. Trong code Spring, hầu hết file hay sửa đều có annotation: `@Service`, `@RestController`, `@Component`. Vì vậy sửa thân một method trong `OrderService` vẫn chạy toàn bộ framework stage (~420 ms trước khi tối ưu).

Không bỏ qua được dễ dàng hơn vì hai lẽ:
- symbol bị xoá rồi tạo lại với id mới, nên các dòng concept bị cascade xoá theo;
- số dòng (`line`) của channel / remote_call có thể dịch đi.

Đây không phải lỗi đúng/sai; câu trả lời vẫn đúng, chỉ chậm hơn.

**Đề xuất:**
- Thêm kịch bản "sửa thân method trong class `@Service`" vào `bench/perf`. Hiện plan chỉ có lớp util không annotation, nên số đo F3a sẽ đẹp hơn thực tế.
- Nếu kịch bản này vượt 300 ms, thêm lever 4 vào backlog: khi phần dữ liệu framework của file không đổi, **gắn lại** các dòng concept sang symbol id mới theo FQN và cập nhật số dòng, thay vì chạy lại cả stage.

### S3. Dùng `instructions` của MCP server để hướng dẫn agent (tiêu chí 3–4, mức: thấp, lợi nhiều)

Giao thức MCP cho phép server gửi một đoạn `instructions` lúc handshake. Claude Code đưa đoạn này vào system prompt. Codex có đọc hay không thì builder cần kiểm tra. Hiện `src/mcp/server.ts` chưa dùng.

**Đề xuất:** ở Task 12, lấy 4–5 dòng từ `guidance.ts` làm `instructions`:
- gọi `status` trước;
- dùng `find_symbol` / `endpoint` / `symbol_context` trước khi đọc file;
- chạy `impact` sau khi sửa;
- thấy dòng ⚠ thì xử lý thế nào.

Lợi ích: agent nhận hướng dẫn **kể cả khi** người dùng chỉ chạy `claude mcp add` mà không cài plugin/skill, hoặc không chèn block vào AGENTS.md. Cài đặt bớt một bước, và agent dùng tool đều hơn, đó là chỗ tiết kiệm token thật. Chi phí token: khoảng 100 token mỗi phiên.

Kèm theo, guidance nên nói rõ thứ tự **"gọi `status` trước, rồi mới đọc `CODEMAP.md`"**. Block trong AGENTS.md/CLAUDE.md không nên `@import` CODEMAP. Lý do: file import được nạp lúc mở phiên, trước khi server kịp cập nhật sau một lần `git pull`.

### S4. Core đang ghi cứng tên file của Java/Spring (tiêu chí 5, mức: trung bình, nhưng nên chặn từ bây giờ)

Hiện core chứa các thứ chỉ đúng với Java/Spring:
- `walker.ts`: `CONFIG_FILE` (`application*.yml|properties`), `BUILD_FILES` (`pom.xml`, `build.gradle*`), `BUILD_DIRS` (`target`, `build`);
- `modules.ts`: parse pom/gradle;
- `indexer.ts`: dùng `CONFIG_FILE` cho framework fingerprint.

P3a thêm watcher và refresher, tức là thêm nơi dùng các hằng số này.

Muốn hỗ trợ NestJS (`package.json`, `.env`), Django (`pyproject.toml`, `settings.py`) hay .NET (`*.csproj`, `appsettings.json`) thì sẽ phải sửa core ở nhiều chỗ.

**Đề xuất cho P3a (nhỏ):**
- Gom quyết định "file này có liên quan không" về **một hàm** dùng chung cho walker và watcher. Task 2 đã có `decideFile`, chỉ cần đảm bảo watcher không tự so tên file.
- Lấy danh sách tên file từ registry: `LanguagePlugin` khai báo `buildFiles` / `buildDirs`, `FrameworkPlugin` khai báo `configFiles`.

**Ghi backlog (sau MVP):** tách module discovery (pom/gradle) thành "build-system plugin". Ngoài phần này, kiến trúc mở rộng đã tốt:
- concept chung (`endpoint`, `remote_call`, `channel`, `entity`, `tag`, service) không gắn với Spring, nên query, linker và CODEMAP dùng lại được cho framework khác;
- thêm framework trong cùng ngôn ngữ chỉ cần một file YAML.

## 4. Các rủi ro còn lại, chấp nhận được

| Rủi ro | Vì sao chấp nhận | Lưới an toàn |
|---|---|---|
| Watcher rơi sự kiện của một file đơn lẻ, không kèm tín hiệu git | Hiếm; xảy ra khi tràn buffer hoặc ổ mạng | Sự kiện không rõ tên file → quét lại repo; `status` luôn walk toàn bộ |
| CODEMAP trong context của agent cũ dần trong một phiên dài | CODEMAP chỉ là tổng quan; các tool luôn trả theo code mới | `status` ghi lại CODEMAP và báo `codemap: stale` |
| Lần `npx -y` đầu tải gói chậm, vượt timeout khởi động MCP | Chỉ xảy ra lần đầu | README hướng dẫn cài trước; Task 12 kiểm tra trên Windows |
| Node ≥ 22.13 (vì `node:sqlite`) có thể cao hơn máy của dev Java | Đổi lại là không có native build (A2) | `graphtica` báo rõ phiên bản Node khi thấp |
| Lợi ích token chưa có số đo | Đó là việc của P4 | P4 benchmark: tiêu chí là token giảm và độ đúng không giảm |
| Worktree chưa có map ở P3a | Có lộ trình P3b; P3a báo lỗi rõ thay vì trả sai (sau khi sửa S1) | `WorktreeError` |

## 5. Đã áp dụng (người dùng duyệt 2026-12-01)

| Điểm | Nơi sửa |
|---|---|
| S1 | Plan: Task 9a mới (tham số `cwd` + MCP roots → `WorktreeError` ở mỗi tool call). Spec P3 §5.4, §6.7 |
| S2 | Plan: Task 10 thêm kịch bản sửa thân method trong `@Service` / `@RestController`; F3a đo theo kịch bản này; trượt thì ghi backlog lever 4. Spec P3 §5.2 |
| S3 | Plan: Task 12 thêm `serverInstructions()` → `instructions` của MCP server; thứ tự "status trước, CODEMAP sau"; quy tắc chép vào prompt subagent. Spec P3 §5.5 |
| S4 | Plan: Task 2 thêm `FileRules` do plugin khai báo, core không còn ghi cứng tên file Spring (trừ `modules.ts`). Backlog: build-system plugin. Spec P3 §5.10 |
| graphify | Backlog: hook nhắc agent dùng tool (chờ số đo P4); cache parse theo hash nội dung nếu đổi nhánh chậm |

Bước tiếp theo: bắt đầu thực thi P3a trên branch `feat/p3a-freshness`.

## 6. So sánh với graphify v8 (github.com/graphify-labs/graphify, nhánh `v8`)

Câu hỏi của người dùng: graphify có giải quyết được vấn đề của Graphtica không? **Không.** Hai bên giải hai bài toán khác nhau:
- graphify là đồ thị kiến thức tổng quát cho khoảng 40 ngôn ngữ, cộng tài liệu, PDF và video;
- Graphtica là bản đồ chính xác cho Java/Spring microservice, luôn khớp với code trên đĩa.

Nguồn đã đọc: README, ARCHITECTURE, `docs/how-it-works.md`, các file `skills/graphify/references/{update,hooks,add-watch}.md`, `hooks/hooks.json`, `graphify/serve.py`, `watch.py`, `hooks.py`, `cross_repo_calls.py`, cộng tìm kiếm trong code.

### 6.1 Theo 5 tiêu chí

| Tiêu chí | graphify v8 | Graphtica (sau P3a) |
|---|---|---|
| 1. Map đúng trước khi agent code | ❌ Không tự cập nhật khi được hỏi. Map chỉ mới nếu có một trong ba thứ: git hook (`post-commit`, `post-checkout`, `post-merge`, `post-rewrite`), tiến trình `graphify watch` chạy riêng, hoặc agent tự chạy `graphify update .` sau khi sửa (quy tắc trong khối CLAUDE.md của nó). MCP server chỉ so commit HEAD với commit lúc build (`graph may be stale`), nên sửa chưa commit thì không biết map đã cũ | ✅ Cập nhật trước mọi tool call, kể cả code chưa commit |
| 2. Không index liên tục khi đang code | ❌ `watch` build lại sau mỗi đợt sửa (chờ 3 s): parse lại file đổi, dựng lại toàn đồ thị, chạy lại phân cụm. Đây là phương án A mà Graphtica đã loại | ✅ Lười: chỉ cập nhật khi có tool call |
| 3. Token và độ chính xác | ⚠️ Query có giới hạn ngân sách (mặc định 2.000 token), tốt. Nhưng `SKILL.md` khoảng 50 KB (~12k token mỗi lần nạp), và việc cập nhật do agent chạy lệnh nên tốn token. Không hiểu Spring: `@GetMapping` chỉ là cạnh "references annotation" | ✅ Index tốn 0 token, CODEMAP khoảng 2k. Hiểu endpoint, Feign, RestTemplate, WebClient, Kafka, gateway |
| 4. Dễ cài | ⚠️ Cần Python 3.11+ và uv/pipx (dev Java phải cài thêm Python). Hỗ trợ hơn 20 agent | ✅ Chỉ cần Node ≥ 22.13 (`npx`), không native build |
| 5. Mở rộng | ✅ Nhiều ngôn ngữ. ❌ Không có lớp framework plugin, không có khái niệm endpoint, channel hay remote call | 🟡 Có lớp framework plugin; core sẽ hết ghi cứng tên file sau S4 |

### 6.2 Ba điểm quyết định

1. **Không có liên kết xuyên service.** `cross_repo_calls.py` chỉ nối lời gọi method khi kiểu dữ liệu nằm ở repo khác (thư viện dùng chung). Nó không nối HTTP hay Kafka giữa các service: trong repo không có code nào nhắc `FeignClient`, `KafkaListener` hay `spring.application.name`. Các câu hỏi như "ai gọi `GET /users/{id}`", "đổi file này ảnh hưởng endpoint nào ở service khác", hay `service_map`, graphify không trả lời được.
2. **Freshness đi theo HEAD**, đúng hướng "map theo nhánh" từng được cân nhắc và đã bác. Code agent vừa viết mà chưa commit thì không có trong map. graphify bù bằng cách giao việc cập nhật cho agent, vừa tốn token vừa phụ thuộc agent nhớ làm.
3. **Bản mã nguồn mở cố ý không làm "always-on".** README dẫn sang bản hosted trả phí cho "always-on" và "monorepo and cross-repo support", đúng hai thứ Graphtica cần.

### 6.3 Ý mượn (Apache-2.0)

| Ý | Quyết định |
|---|---|
| Dặn agent chép quy tắc dùng graph vào prompt của mọi subagent | **Làm** trong P3a (Task 12, guidance) |
| Hook `PreToolUse` nhắc agent dùng graph trước Grep/Read: chỉ nhắc nhẹ, giới hạn số lần mỗi phiên, không chặn, không dùng để cập nhật map | **Backlog**, quyết sau khi benchmark P4 cho thấy agent có bỏ qua tool hay không |
| Tên mơ hồ thì liệt kê ứng viên thay vì đoán | Graphtica đã có (A1) |
| Cache kết quả parse theo hash nội dung | Đã có trong spec P3 §4.3 C. Chỉ làm khi bench đổi nhánh vượt 3 s (Task 10) |

**Kết luận:** giữ hướng Graphtica và plan P3a. Không dùng graphify làm nền vì khác ngôn ngữ (Python), không có lớp framework, và freshness yếu hơn yêu cầu số 1.
