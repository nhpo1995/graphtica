# Graphtica P3 — Bản đồ luôn mới, worktree, tích hợp agent, đóng gói — Thiết kế

> Ngày: 2026-12-01 · Trạng thái: P3a xong (PR #7, #8); P3b xong (plan `2026-12-03-graphtica-p3b-overlay.md`)
> Spec gốc (ràng buộc): [`2026-11-30-graphtica-design.md`](2026-11-30-graphtica-design.md). Tài liệu này chi tiết hoá §13, §14, §15 cho P3 và **sửa** spec gốc ở những chỗ ghi rõ trong §9.
> Backlog: [`docs/backlog.md`](../../backlog.md).
> Ký hiệu **[call]** = quyết định của người viết thiết kế, có thể đổi. Phần còn lại người dùng đã chốt.

---

## 1. Mục đích

P1–P2 đã có index, resolver, Spring và MCP tools. Còn thiếu ba thứ để dùng thật hằng ngày:

1. **Bản đồ luôn đúng với code trên đĩa** mà agent không phải làm gì — kể cả khi agent vừa sửa file, khi người dùng `git checkout` / `git pull` ngoài agent, và với Codex (không có hook). Nếu sai, agent nhận câu trả lời cũ mà không biết (anti-goal A1).
2. **Nhiều worktree song song.** Người dùng (tác giả) chỉ làm trên một working tree, nhưng người khác có thể mở nhiều git worktree, mỗi worktree một task, mỗi task có thể thuộc một repo service khác nhau trong cùng thư mục cha. Hiện tại trường hợp này **trả lời sai** (xem §6.1).
3. **Cài và nối vào agent dễ:** `npx graphtica`, plugin Claude Code, `graphtica setup claude|codex`.

## 2. Mục tiêu / Không làm / Thất bại nếu

**Mục tiêu**
- F1. Index phản ánh **working tree trên đĩa** (kể cả thay đổi chưa stage / chưa commit, file mới chưa track nhưng không bị gitignore). Trạng thái git (staged, committed) không ảnh hưởng.
- F2. Mọi tool MCP trả lời theo code hiện tại: thay đổi xảy ra trước tool call được phản ánh trong câu trả lời, không cần agent gọi gì thêm.
- F3. Cập nhật 1 file (từ lúc tool call bắt đầu cập nhật các file đã đổi tới lúc trả lời được) trên workspace tổng hợp ~5.000 file / 10 service (spec §13), tách hai mục tiêu **[call]**:
  - F3a. Thay đổi **không** ảnh hưởng dữ liệu framework (sửa thân method): < 300 ms. Đo trên **class có annotation (`@Service`)**, vì đó là kiểu sửa phổ biến nhất trong code Spring (review 2026-12-01, S2).
  - F3b. Thay đổi ảnh hưởng framework (thêm annotation endpoint, sửa config): đo và báo số thật; mục tiêu ban đầu < 800 ms, chỉnh theo số đo.
- F4. Đổi branch (hàng trăm file đổi cùng lúc) được xử lý đúng; không index trạng thái nửa chừng khi git đang ghi.
- F5. Worktree: index chính không bao giờ chứa worktree; agent mở trong worktree không bao giờ nhận câu trả lời của branch khác; (P3b) agent mở trong worktree có bản đồ đúng của worktree đó cộng các service khác.
- F6. Cài bằng `npx graphtica` / `npm i -g graphtica` trên Windows, macOS, Linux **không chạy install script, không build native**.
- F7. Plugin Claude Code và `graphtica setup claude|codex` theo spec §15.

**Không làm (P3)**
- Không index theo commit/HEAD, không lớp truy vấn "thay đổi so với HEAD / `main`" (đó là "impact từ git diff", spec §20 mục 1).
- Index phủ cho **một** repo con mỗi worktree; task sửa nhiều repo cùng lúc (nhiều repo thay thế) để sau.
- Không publish lên npm thay người dùng — P3 chuẩn bị gói và kiểm tra; người dùng tự chạy `npm publish`.
- Không benchmark (P4). Chỉ thêm script đo hiệu năng cần cho F3.

**Thất bại nếu**
- Tool trả lời theo code cũ mà không báo (A1).
- Một agent trong worktree nhận kết quả của working tree chính hoặc của worktree khác.
- `npm i -g graphtica` đòi build tool / Python / node-gyp trên một máy sạch (A2).
- Watcher làm treo máy hoặc ăn hết inotify watch vì theo dõi `target/`, `node_modules/`.

## 3. Thứ tự làm (người dùng chốt)

- **P3a** — freshness cho một working tree + hiệu năng + chặn lỗi worktree + plugin / setup / npm + các lỗi nhỏ trong backlog. Một PR. Test xong mới sang P3b.
- **P3b** — index phủ cho worktree. Một PR riêng.
- Cuối cùng: kiểm thử toàn bộ P3 (§8.3).

## 4. Các phương án đã cân nhắc

### 4.1 Cách phát hiện thay đổi

| Phương án | Đánh giá |
|---|---|
| A. Cập nhật nền: watcher thấy file đổi → ~300 ms sau tự index; quét định kỳ 60 s; CODEMAP ghi lại sau mỗi đợt sửa | Bản nháp đầu. **Bỏ** — người dùng không yên tâm khi Graphtica chạy liên tục trong lúc đang code (autosave → index liên tục) và cả khi để yên (quét 60 s); CODEMAP bị ghi lại giữa chừng hiện lên trong `git status`. |
| **B. Lười (`auto`)**: watcher **chỉ ghi nhớ tên file đổi**, không index gì; cập nhật **khi agent gọi tool**, trước khi trả lời | **Chọn làm mặc định** (người dùng chốt 2026-12-01). Không làm gì khi đang code hay để yên; câu trả lời luôn theo code mới nhất; không phụ thuộc agent nhớ gọi. Trả giá: tool call đầu tiên sau một đợt sửa chậm hơn (vài file < 300 ms, đổi branch vài giây). |
| **M. Thủ công (`manual`)**: không tự cập nhật; người dùng / agent chạy `graphtica index` | **Giữ làm chế độ tuỳ chọn** (người dùng muốn tự kiểm soát). Quên chạy → trả lời theo code cũ; để giữ A1, tool vẫn trả lời nhưng **dòng đầu cảnh báo** khi có file đổi từ lần index cuối (§5.1). |
| C. Không watcher: walk toàn bộ (chỉ stat) trước mỗi tool call | Cờ `--no-watch`, cũng là chế độ dự phòng khi watcher lỗi. ~300 ms mỗi lần gọi trên 5.000 file. |
| Dựa vào git (`git status`, HEAD) làm nguồn chính | Không thấy thay đổi chưa stage theo thời gian thực, cần git binary, chậm trên repo lớn, không chạy với thư mục không phải git. Loại làm nguồn chính. |
| **Tín hiệu git làm lưới an toàn** (theo dõi `HEAD` / `index` trong `gitdir` của từng repo, không gọi git binary) | **Chọn (người dùng đề xuất 2026-12-01)**, thay cho quét định kỳ. Gần như mọi lệnh git đổi working tree (pull, merge, checkout, switch, rebase, reset, stash) đều ghi lại `HEAD` hoặc `index` → đánh dấu **quét lại repo đó**, bù cho sự kiện file bị rơi khi đổi hàng trăm file. Không thay watcher file vì không thấy sửa từ IDE / agent / file mới chưa commit. Cũng dùng `index.lock` làm tín hiệu chờ (§5.1) và đọc tên branch cho `status` (§5.9). |

Ghi chú từ trao đổi với người dùng (2026-12-01):
- **Graphtica không bao giờ sửa code.** "Cập nhật" luôn nghĩa là cập nhật bản đồ (`.graphtica/index.db`, `CODEMAP.md`); file nguồn chỉ được đọc. README và skill phải nói rõ điều này.
- MCP server chỉ chạy khi phiên agent đang mở; đóng agent là server tắt.
- **Nhiều repo, mỗi repo một branch khác nhau:** bản đồ = những gì đang nằm trên đĩa của từng repo; đổi branch trong repo nào = file của repo đó đổi, xử lý như sửa file. Không cần quản lý branch riêng. Nhiều branch **cùng lúc** = worktree → index phủ (P3b). Để người dùng thấy bản đồ đang mô tả branch nào, `status` liệt kê repo + branch + số file đổi (§5.9).

### 4.2 Hook Claude Code

| Phương án | Đánh giá |
|---|---|
| Giữ `PostToolUse → graphtica update <file>` và `SessionStart → graphtica index` như spec §13 | PostToolUse không bắt được `git checkout`/`pull` (chạy qua Bash hoặc ngoài agent); mỗi lần sửa tốn một tiến trình Node + nạp WASM (vài trăm ms) và ghi trùng với MCP server. SessionStart trùng với bước quét khi MCP server khởi động. |
| **Không hook; plugin = `.mcp.json` + skill** | **Chọn (người dùng duyệt 2026-12-01).** Sửa spec §13/§15. Ở chế độ `auto`, §5.1 đã bao trọn việc của cả hai hook. |
| Hook tuỳ chọn cho chế độ `manual`: `SessionStart` → `graphtica index`; `UserPromptSubmit` → `graphtica index` | **Bỏ (người dùng chốt 2026-12-01).** `graphtica index` ghi lại `CODEMAP.md` mỗi khi có thay đổi → hook `UserPromptSubmit` làm CODEMAP bị ghi lại sau mỗi prompt (hiện trong `git status`), trái §5.2. Ngoài ra: hook trong plugin có thể không tắt riêng được; tốn một tiến trình Node + nạp WASM mỗi prompt; không bắt `git checkout` qua Bash; trong cùng một lượt index vẫn cũ; Codex không có hook. Ở `auto` hook là thừa; ở `manual` dòng ⚠ (§5.1) đã báo, người dùng / agent tự chạy `graphtica index`. |

### 4.3 Nhiều worktree song song

| Phương án | Đánh giá |
|---|---|
| **A. Index phủ riêng cho mỗi worktree, khởi tạo bằng bản sao index chính rồi cập nhật phần khác** | **Chọn.** Chỉ parse lại file khác giữa hai branch; agent không ảnh hưởng nhau; không đổi kiến trúc. |
| B. Một index chung, mỗi worktree là một lớp delta | Mọi truy vấn và resolver phải gộp lớp; khó giữ "incremental = full". Loại. |
| C. DB riêng mỗi worktree + cache kết quả parse chung theo sha1 | Nhanh hơn A một chút, thêm một kho dữ liệu phải giữ nhất quán. Để sau nếu A chậm. |

---

## 5. P3a

### 5.1 Freshness trong MCP server

Thay cơ chế "walk nếu > 2 s" hiện tại (`src/mcp/server.ts`) bằng một **refresher** cho mỗi root mà server phục vụ. Chế độ chọn bằng `graphtica mcp --freshness auto|manual` và/hoặc cấu hình trong `<root>/.graphtica/` (builder chọn nơi lưu); **mặc định `auto`** (người dùng chốt 2026-12-01), `manual` là tuỳ chọn.

**Nguyên tắc chung cho cả hai chế độ:** Graphtica **không chạy index nền** — không có việc gì chạy khi người dùng / agent đang code hay khi để yên. Watcher chỉ **ghi nhớ** (một tập path "đã đổi" và một tập repo "cần quét lại" trong bộ nhớ); không đọc nội dung, không ghi DB. Không có quét định kỳ 60 s (sửa spec §13). Agent không bao giờ phải gọi gì để cập nhật; việc cập nhật chạy trong tiến trình server và không tốn token.

1. **Khi khởi động:** `auto` → chạy một lần index incremental (bắt thay đổi xảy ra khi server không chạy: `git pull`, sửa trong IDE); chạy **sau** handshake MCP để client không timeout; tool call đến trong lúc này chờ như bước 3. `manual` → chỉ walk (stat) để biết có file nào đổi từ lần index cuối, không index.
2. **Ba nguồn tín hiệu:**
   - **Watcher file:** ghi các path liên quan vào tập "đã đổi" — file có extension của language plugin, file config (`CONFIG_FILE`), build file (`BUILD_FILES`), và `<root>/.graphtica/rules.yaml`. Bỏ qua mọi thứ walker bỏ qua (`.gitignore`, `ALWAYS_SKIP`, `target/` / `build/` trừ generated-sources). Thư mục mới tạo được theo dõi tiếp; thư mục xoá → các file trong đó vào tập như bị xoá.
   - **Watcher git** (không đệ quy): `HEAD` và `index` trong `gitdir` của từng repo dưới root (`.git/`, hoặc `.git/worktrees/<tên>/`, `.git/modules/…` theo file `.git`). Đổi → đánh dấu repo đó **cần quét lại**.
   - **Sự kiện không rõ file** (sự kiện không có `filename`, tràn buffer, đổi tên thư mục): đánh dấu repo chứa nó **cần quét lại**; không xác định được repo → cả root.
3. **Trước mỗi tool call:**
   - **Chờ sự kiện lắng:** nhường event loop và chờ tới khi không còn sự kiện mới trong một khoảng ngắn (vài chục ms, builder đo theo từng hệ điều hành; tối đa ~200 ms) **[call]**. Lý do: agent sửa file rồi gọi tool ngay — sự kiện của hệ điều hành có thể tới sau request MCP (FSEvents gom sự kiện có độ trễ; trên mọi nền tảng sự kiện và stdin có thể được xử lý theo thứ tự bất kỳ). Đây là kịch bản phổ biến nhất của F2.
   - `auto`: nếu có path "đã đổi" hoặc repo "cần quét lại" → **lấy snapshot** hai tập rồi thay bằng tập rỗng mới (sự kiện đến trong lúc cập nhật vào tập mới, không mất) → cập nhật (§5.1.1) rồi **mới trả lời**. Nếu repo liên quan đang có `index.lock` trong `gitdir` của nó (git đang checkout / rebase / merge), chờ lock biến mất. Tổng thời gian chờ tối đa 10 s **[call]**; quá thì vẫn trả lời nhưng dòng đầu ghi `⚠ index is updating (N files pending) — results may be outdated` để agent biết (A1). Cập nhật lỗi → đưa snapshot trở lại tập để lần sau thử lại.
   - `manual`: không cập nhật. Trước khi cảnh báo, stat (và sha1 nếu size/mtime khác) các path trong tập, bỏ path có nội dung khớp index (chỉ bị touch, checkout quay lại); repo "cần quét lại" được walk stat. Còn file đổi thật → vẫn trả lời, dòng đầu ghi `⚠ N files changed since last index (<repo>, …) — run \`graphtica index\`` (A1). Khi refresher thấy `indexed_at` mới (CLI hoặc agent chạy `graphtica index`), **không xoá cả tập**: stat lại từng path và chỉ xoá path có size/mtime khớp DB — file sửa trong lúc `index` đang chạy vẫn được cảnh báo.
4. **Watcher lỗi** (hết inotify watch, ổ mạng, WSL `/mnt`…) hoặc `--no-watch`: không dừng server; trước mỗi tool call walk (chỉ stat) để dựng lại tập "đã đổi", rồi xử lý như bước 3. `status` hiện `watch: ok | off | degraded (<lý do>)`.
5. **Tool `status`** luôn walk stat toàn bộ trước khi báo (lưới an toàn cuối cho sự kiện bị rơi mà không có tín hiệu nào).

#### 5.1.1 Luồng cập nhật (khi tool call kích hoạt hoặc `graphtica index`)

Index có ba lớp, lớp sau dựa trên lớp trước: (1) theo từng file — symbols, annotations, comments, constants, refs chưa nối; (2) quan hệ — `refs.target_id`, `overrides`; (3) khái niệm framework — services, endpoints, remote_calls, channels, entities, link xuyên service. Cập nhật = làm lại lớp 1 **chỉ cho file đổi**, nối lại lớp 2 **chỉ cho phần bị ảnh hưởng**, tính lại lớp 3 khi đầu vào của nó đổi.

0. Snapshot tập "đã đổi" / "cần quét lại" (§5.1 bước 3).
1. **Lọc file đổi thật:** path trong tập → stat trực tiếp; repo "cần quét lại" → walk stat repo đó. Không còn trên đĩa → XOÁ; chưa có trong index → THÊM; size + mtime giống → bỏ qua; khác → sha1: giống → chỉ cập nhật mtime, khác → ĐỔI. Nên file chỉ bị touch, hay checkout đi rồi quay lại đúng nội dung đang có trong index, không bị parse lại.
2. **Tính tập re-resolve** trước khi xoá (như hiện tại, CLAUDE.md "Re-resolve set").
3. **Xoá + parse lại** file XOÁ/ĐỔI/THÊM (cascade xoá dữ liệu cũ; ref từ file khác thành `target_id = NULL`).
4. **Nối lại** tập re-resolve + ref của file mới parse (type → supertypes → call), rồi `overrides`. Build file đổi → module graph đổi → re-resolve toàn bộ.
5. **Framework stage** khi đầu vào của nó đổi (§5.2), tính lại toàn bộ lớp 3 + linker.
6. Trả lời. Không tính PageRank, không ghi CODEMAP (§5.2).

Ví dụ: sửa thân method → 1 file ĐỔI, bỏ qua bước 5 (F3a); thêm `@PostMapping` / sửa `application.yml` → chạy bước 5 (F3b); sửa `pom.xml` → re-resolve toàn bộ (vài giây trên repo lớn); `git checkout` 200 file → watcher git đánh dấu repo, tool call đầu tiên sau đó mất vài giây.

Yêu cầu triển khai:
- **Không walk toàn bộ** khi chỉ có vài path: stat trực tiếp các path trong tập, áp dụng cùng luật ignore của walker (cần dựng sẵn matcher `.gitignore` cho thư mục cha của path). Hiện `indexWorkspace({ onlyPaths })` vẫn walk toàn bộ (`indexer.ts:129`) — phải sửa. Walk một repo con (không phải cả root) khi repo đó "cần quét lại".
- So sánh nội dung giữ nguyên: size/mtime → sha1.

Yêu cầu watcher **[call]**: trên Linux không được đặt watch vào thư mục bị ignore (`target/`, `node_modules/`, `.git/` …) — `fs.watch({ recursive: true })` của Node trên Linux đặt inotify cho mọi thư mục con, nên phải tự theo dõi từng thư mục mà walker đi vào. macOS / Windows dùng watch recursive gốc của hệ điều hành và lọc sự kiện. Builder chọn chi tiết, miễn giữ yêu cầu này.

Lệnh CLI giữ nguyên ý nghĩa: `graphtica index` / `update <files…>` cập nhật đồng bộ rồi thoát, kể cả PageRank và CODEMAP. Đây cũng là cách cập nhật thủ công ở chế độ `manual`. Không thêm MCP tool `refresh`: ở `auto` mọi tool đã tự làm mới; ở `manual` agent chạy `graphtica index` qua shell (skill hướng dẫn khi thấy dòng ⚠; nếu Graphtica không cài global thì `npx graphtica@<phiên bản> index`). Không cần subagent cho việc cập nhật — nó không phải việc của LLM.

### 5.2 Hiệu năng (F3)

Đo hiện tại (backlog): `runFrameworks` ~420 ms, cập nhật 1 file ~1.200 ms, walk không đổi gì ~300 ms.

- **PageRank + CODEMAP không chạy trong lúc cập nhật theo tool call.** Chỉ chạy khi: MCP server khởi động (`auto`), gọi tool `status`, hoặc CLI `index` / `map`. Vì vậy `CODEMAP.md` **không bị ghi lại giữa lúc đang code**. Trong lúc đó các tool dùng rank cũ để sắp xếp (`find_symbol`, `module_overview`) — chấp nhận được vì rank chỉ ảnh hưởng thứ tự, không ảnh hưởng đúng sai. `status` báo `codemap: stale` khi CODEMAP chưa khớp.
- **Symbol mới không bị chìm:** symbol mới có `rank = 0`, `find_symbol` hiện sắp `ORDER BY s.rank DESC` → class agent vừa tạo có thể bị cắt sau 30 dòng. Sắp kết quả khớp tên chính xác trước, rồi mới theo rank **[call]**.
- **Bỏ walk toàn bộ** khi cập nhật theo tool call (§5.1).
- **Giảm chi phí framework stage** mà vẫn giữ "incremental = full" (backlog §2 "Recompute, don't patch"): builder chọn cách, ví dụ bỏ qua framework stage khi phần dữ liệu framework đọc (annotation, constant, ref có `receiver_type`/`args_json`, config) của các file bị ảnh hưởng không đổi, và xử lý các điểm nóng ghi trong backlog (`Runner` dựng lại theo plugin × module, `resolveArg` đi chuỗi cha mỗi call site). Mọi cách bỏ qua phải có test incremental-equals-full trên `dumpConcepts()`.
- **Script đo** dưới `bench/perf/` **[call]**: sinh workspace tổng hợp ~5.000 file / 10 service (dựng lại probe đã mất, backlog §1), đo: cập nhật 1 file (thân method trong class `@Service` — số dùng cho F3a; thêm thân method trong `@RestController` và trong class thường để tham khảo), cập nhật 1 file (thêm annotation endpoint), đổi branch giả lập (200 file), quét không đổi gì. In bảng markdown. Không chạy trong `npm test`.
- Nếu sau các bước trên vẫn vượt F3a / F3b, báo số đo thật trong PR và ghi vào backlog; mục tiêu là **[call]** của spec gốc. Hướng tiếp theo cho F3a nếu trượt: khi phần dữ liệu framework của file không đổi, gắn lại các dòng concept sang symbol id mới theo FQN và cập nhật số dòng thay vì chạy lại cả framework stage. Đổi branch quá 3 s → làm cache parse theo nội dung (§4.3 C).

### 5.3 Nhiều tiến trình cùng ghi

Hai phiên agent cùng mở một workspace → hai MCP server cùng watch cùng một index; CLI có thể chạy cùng lúc.

**[call]** Không thêm khoá riêng. Mỗi tiến trình tự xử lý tập "đã đổi" của mình trong `Store.tx()` (`BEGIN IMMEDIATE`, `busy_timeout` 5000 ms) — SQLite xếp hàng các lần ghi. Yêu cầu: bước so sánh hash phải nằm **trong** transaction (hiện nằm trước, `indexer.ts:162` vs `:179`), để tiến trình thứ hai thấy hash đã cập nhật và không parse lại. Kết quả: lần ghi thứ hai gần như không tốn gì. PageRank / CODEMAP (khi `status` / `map` / `index`) cũng chạy trong transaction và có thể chạy trùng — chấp nhận.

Bước so hash trong transaction nghĩa là đọc file trong lúc giữ write lock; một lần cập nhật lớn (đổi branch) có thể giữ transaction lâu hơn `busy_timeout`. Tiến trình khác phải thử lại chứ không lỗi ra agent, trong giới hạn chờ 10 s của §5.1; quá thì trả lời theo index hiện có kèm dòng `⚠ index is updating…`. WAL đã bật nên đọc không bị chặn.

### 5.4 Chặn lỗi worktree (phần an toàn, trước khi có P3b)

Lỗi đang tồn tại: `ALWAYS_SKIP` (`walker.ts:11`) không có `.claude`, và walker không nhận diện linked worktree → phiên mở ở thư mục cha tạo `.claude/worktrees/x` (hoặc worktree nằm trong thư mục cha) bị index thêm như bản trùng → FQN trùng, resolver chia confidence hoặc chọn nhầm module. Làm phần này **đầu tiên** trong P3a.

**Nhận diện linked worktree:** thư mục có `.git` là **file** chứa `gitdir: <đường dẫn>/.git/worktrees/<tên>`. Submodule cũng có `.git` là file nhưng trỏ tới `…/.git/modules/…` — vẫn được index như spec §7.4.

- **Checkout chính của một repo** = working tree chính (thư mục có `.git` là thư mục). Bare repo (mọi checkout đều là linked worktree) **[call]**: nếu dưới root chỉ có một checkout của repo đó thì checkout ấy là checkout chính; nếu có nhiều thì không index checkout nào của repo đó và `status` cảnh báo kèm hướng dẫn (giữ A1: không chọn theo thứ tự duyệt).
- **Walker** bỏ qua mọi linked worktree không phải checkout chính (trừ khi chính nó là thư mục đang được index như gốc của index phủ, P3b). Áp dụng cả với `.claude/worktrees/*` do Claude Code tạo.
- **Tìm root:** khi đi ngược lên từ thư mục khởi động mà đi qua một linked worktree trước khi gặp `.graphtica/`, root đó **không** được dùng cho worktree. Root được tìm từ checkout chính của repo (như §6.3 bước 1–2), nên worktree nằm ngoài thư mục cha (`~/wt/x`) cũng được nhận ra thay vì bị bảo chạy `graphtica init` trong worktree. P3a: trả lỗi thân thiện (giống `NoRootError`) — `This folder is a git worktree of <repo>; the index at <root> describes another checkout. Graphtica support for worktrees is coming (P3b).` P3b thay bằng index phủ.
- **Kiểm tra ở mỗi tool call (review 2026-12-01, S1; người dùng duyệt):** subagent `isolation: worktree`, hoặc phiên được chuyển vào worktree giữa chừng, dùng chung MCP server khởi động ở checkout chính. Nếu chỉ kiểm tra lúc server khởi động, agent đó nhận bản đồ của checkout chính mà không được báo (A1). Vì vậy **phần nhận diện của §6.7 làm ngay trong P3a**: thư mục phiên được xác định ở mỗi tool call (tham số `cwd` → MCP roots → thư mục khởi động); nằm trong linked worktree → trả thông báo trên thay vì kết quả. P3b chỉ thay thông báo bằng câu trả lời từ index phủ.

### 5.5 Plugin Claude Code

Thư mục `plugin/` (spec §18):
- `.claude-plugin/plugin.json` + marketplace manifest để cài bằng `/plugin` (builder kiểm tra định dạng manifest hiện hành của Claude Code).
- `.mcp.json`: server `graphtica` chạy `npx -y graphtica@<phiên bản của plugin> mcp` **[call]** — không đòi cài global; ghim phiên bản để plugin và CLI khớp nhau. **Builder phải kiểm tra trên Windows native**: tài liệu Claude Code nêu server stdio dùng `npx` trên Windows cần bọc `cmd /c`, mà `.mcp.json` của plugin dùng chung mọi hệ điều hành. Nếu đúng, chọn cách chạy được trên cả ba nền tảng (vd launcher `node` trong plugin, hoặc yêu cầu cài global) và ghi lý do vào PR. Lần `npx -y` đầu tải gói có thể vượt timeout khởi động MCP — README ghi cách cài trước.
- `skills/graphtica/SKILL.md` — skill **cho agent dùng Graphtica**, không phải skill phát triển repo này (backlog §3). Nội dung theo spec §15: gọi `status` một lần đầu phiên; đọc `CODEMAP.md`; dùng `endpoint` / `symbol_context` / `find_symbol` trước khi đọc file; `search scope=code` thay grep khi tìm trong code; `impact` sau khi sửa; grep vẫn dùng cho text / config. Không cần nhắc agent "cập nhật index" (§5.1 tự lo).
- **Không có hook** (§4.2, người dùng chốt 2026-12-01). Plugin không có thư mục `hooks/`.
- **`instructions` của MCP server** (review 2026-12-01, S3): server gửi một đoạn hướng dẫn ngắn (≤ 600 ký tự, lấy từ cùng nguồn với skill) lúc handshake. Agent chỉ nối bằng `claude mcp add` hay cấu hình Codex, không có plugin / skill / block AGENTS.md, vẫn biết cách dùng tool. Builder kiểm tra Codex có đưa `instructions` cho model không.
- Thứ tự đầu phiên: gọi `status` **trước** (nó làm mới CODEMAP), **rồi** đọc `CODEMAP.md`. Block trong `AGENTS.md` / `CLAUDE.md` chỉ nhắc đường dẫn, không `@`-import CODEMAP, vì file import được nạp trước khi server kịp cập nhật.
- Khi giao việc code cho subagent, agent chép quy tắc dùng Graphtica vào prompt của subagent (dùng tool trước grep / đọc file; truyền `cwd` khi làm trong worktree). Ý này mượn từ graphify (review §6.3).
- Skill nói rõ: Graphtica chỉ đọc code, không sửa code; ở `auto` không cần làm gì để cập nhật; ở `manual`, thấy dòng ⚠ thì chạy `graphtica index` (hoặc `npx graphtica@<phiên bản> index`) trước khi tin kết quả. Skill có thể gợi ý giao câu hỏi khám phá rộng (nhiều tool call) cho subagent để giữ context agent chính gọn — tuỳ chọn, không bắt buộc.

### 5.6 `graphtica setup claude|codex`

Theo spec §14–15:
- In ra (không tự sửa file): cách cài plugin / lệnh `claude mcp add` (claude), đoạn `[mcp_servers.graphtica]` cho `~/.codex/config.toml` (codex), và đoạn hướng dẫn cho `AGENTS.md` / `CLAUDE.md`.
- Đoạn hướng dẫn bọc giữa `<!-- graphtica:start -->` / `<!-- graphtica:end -->`. Có tuỳ chọn `--write` **[call]**: hỏi xác nhận (hoặc `--yes`), rồi chèn vào file ở `<root>`; nếu đã có marker thì chỉ thay phần giữa marker; không bao giờ đụng nội dung ngoài marker; file chưa tồn tại → hỏi trước khi tạo.
- Nội dung đoạn hướng dẫn và SKILL.md lấy từ **một nguồn** để không lệch nhau.
- Thư mục `codex/` (spec §18) chứa đoạn mẫu sinh từ cùng nguồn đó, hoặc bỏ nếu `setup codex` đã đủ — builder chọn.

### 5.7 Đóng gói npm (F6)

- Tên `graphtica` còn trống trên npm (kiểm tra 2026-11-30).
- **Vấn đề phát hiện:** `tree-sitter-java` có install script (`node-gyp-build`, kèm `node-addon-api`) để build binding native — trên máy thiếu prebuild cho nền tảng đó, `npm i` sẽ đòi node-gyp / build tool (vi phạm A2). Graphtica chỉ dùng file `.wasm` của nó.
  **[call]** Chép `tree-sitter-java.wasm` vào gói lúc build (`dist/grammars/`), chuyển `tree-sitter-java` sang `devDependencies`, kèm file license của grammar. `parser.ts` nạp wasm từ `dist/grammars/` (khi chạy từ source thì từ `node_modules`). Gói phát hành không có dependency nào có install script — kiểm bằng test (§8.1).
- `package.json`: `files` đủ (dist, README, LICENSE, plugin nếu cần), `prepublishOnly` = build + test, `bin` giữ nguyên, phiên bản `0.3.0` **[call]**.
- Kiểm thử gói: `npm pack` → cài tarball vào thư mục tạm với `--ignore-scripts` **và** không có `--ignore-scripts` → chạy `init`/`index`/`status`/`mcp` trên bản sao fixture.
- README: cài đặt, `init`/`index`, `setup claude|codex`, cách dùng với worktree.

### 5.8 Lỗi nhỏ từ backlog §1 **[call]: làm trong P3a**

Sáu mục "Minor review findings from PR #4": host không phân biệt hoa thường; bỏ `/src/test/` khỏi framework plugins; không nối channel có `{*}` ở độ tin cậy đầy đủ; `.properties` thắng `.yml`; `module_overview` liệt kê ứng viên khi trùng tên; fingerprint CODEMAP tính cả config. Mỗi mục một test viết trước. Xoá khỏi backlog trong cùng PR.

### 5.9 `status`: repo, branch, file đổi

Người dùng hỏi cách quản lý khi nhiều repo, mỗi repo một branch. Bản đồ luôn = những gì trên đĩa (§4.1), nên chỉ cần **cho thấy** nó đang mô tả gì. `status` (CLI và MCP) thêm một bảng, mỗi dòng một repo trong root:

```
freshness: auto   watch: ok
repos:
  order-service   feat-x   3 files changed since last index
  user-service    main     up to date
  (root)          -        up to date
```

- Repo = thư mục có `.git` (thư mục hoặc file) dưới root, kể cả root. Branch đọc từ `.git/HEAD` (hoặc `gitdir` của worktree/submodule) — không gọi git binary; HEAD tách rời → in 7 ký tự commit.
- "files changed since last index" lấy từ tập "đã đổi" của refresher (MCP) hoặc từ một lần walk stat (CLI). Ở `auto` thường là `up to date` vì tool call đã cập nhật.
- Ghi nhớ branch tại lần index cuối (meta) để in thêm `(indexed on main)` khi branch hiện tại khác branch lúc index — giúp người dùng ở `manual` thấy ngay cần chạy `graphtica index` sau khi đổi branch.

### 5.10 Tên file do plugin khai báo (review 2026-12-01, S4)

Core đang ghi cứng tên file của Java/Spring: `CONFIG_FILE` (`application*.yml|properties`), `BUILD_FILES` (`pom.xml`, `build.gradle*`), `BUILD_DIRS` (`target`, `build`). P3a thêm watcher, snapshot và pending, tức là thêm nơi dùng các hằng số này. Muốn hỗ trợ framework hay ngôn ngữ khác thì phải sửa core nhiều chỗ.

- **[call]** Một giá trị `FileRules` (extension nguồn, build file, thư mục build cùng thư mục con được index, mẫu file config) được ghép từ language plugin (Java khai báo pom/gradle, `target`/`build`) và framework registry (Spring khai báo `application*.yml|properties`). Walker, snapshot, watcher và pending đều nhận cùng giá trị này; không chỗ nào tự so tên file.
- Test chặn: ngoài `src/core/modules.ts`, không file nào trong `src/core/` chứa tên file của Java/Spring.
- Việc parse pom/gradle (`modules.ts`) chưa tách; tách thành "build-system plugin" là mục backlog.

---

## 6. P3b — Index phủ cho worktree

### 6.1 Tình huống

```
parent/                                  ← root chính: index của checkout chính mọi repo
├── .graphtica/
│   ├── index.db
│   └── worktrees/<khoá>/                 ← index phủ của một worktree
│       ├── index.db
│       ├── meta.json                    (đường dẫn worktree, repo gốc, mount)
│       └── CODEMAP.md
├── order-service/                       (checkout chính, branch main)
├── order-service-task1/                 (worktree của order-service, branch task1) ← index chính bỏ qua
└── user-service/
```

Worktree có thể nằm trong thư mục cha (như trên) hoặc ở chỗ khác hoàn toàn (`~/wt/order-task1`); cả hai đều được hỗ trợ.

### 6.2 Định nghĩa

Trường hợp chính (người dùng nêu): worktree của **một repo service** trong thư mục cha, mỗi worktree một task.

Workspace của worktree W = workspace của root chính, trong đó **các file thuộc repo R** (repo mà W là worktree của nó) được **thay bằng nội dung của W**. Thư mục checkout chính của R trong index phủ gọi là **mount**; `mount = relative(root, checkout chính của R)`. File thuộc một repo lồng bên trong R (repo service nằm trong thư mục cha khi chính thư mục cha là repo) **không** thuộc R → vẫn lấy từ checkout chính **[call]**. Nhờ vậy:
- monolith (`mount = ''`): thay toàn bộ;
- worktree của repo cha (vd `.claude/worktrees/*` khi phiên mở ở thư mục cha là repo): chỉ thay file repo cha theo dõi; các repo service lồng bên trong vẫn lấy từ checkout chính, nên bản đồ không bị rỗng.

- Đường dẫn lưu trong index phủ vẫn tương đối với root chính (`order-service/src/...`) — giữ quy ước lưu trữ, query và linker không đổi.
- Walker của index phủ: đi root chính như bình thường nhưng thay thư mục `mount` bằng W; bỏ qua R gốc.

### 6.3 Tìm root và tạo index phủ

Khi một lệnh / MCP server khởi động trong thư mục D:
1. Đi ngược lên; nếu gặp linked worktree W (`.git` là file trỏ `…/.git/worktrees/…`) → đọc thư mục chính của repo R từ `gitdir`.
2. Từ thư mục chính của R đi ngược lên tìm `.graphtica/` → root chính. Không có → `NoRootError` như cũ.
3. Khoá = `<tên thư mục W>-<6 ký tự sha1 của đường dẫn tuyệt đối W>` **[call]**.
4. Chưa có index phủ → tạo bằng `VACUUM INTO` từ `index.db` chính (bản sao nhất quán kể cả khi đang có ghi), rồi chạy index incremental với walker của index phủ → chỉ parse lại file khác giữa hai checkout. Không cần `graphtica init` trong W và **không ghi gì vào W** (git status của người dùng giữ sạch).
5. Index chính chưa có (`index.db` không tồn tại) → báo chạy `graphtica index` ở root trước.

### 6.4 Freshness của index phủ

- **[call]** Refresher của index phủ theo dõi **toàn bộ workspace ảo** (W + các repo khác, trừ checkout chính của R) giống hệt §5.1 (cùng chế độ `auto` / `manual`), để thay đổi ở repo khác cũng được thấy trước tool call. Chi phí: thêm một bộ watch cho mỗi phiên worktree, chỉ trên thư mục nguồn; watcher vẫn chỉ ghi nhớ tên file.
- Index chính được cập nhật không tự đẩy sang index phủ; mỗi index tự giữ mới.

### 6.5 Đường dẫn trong output và input

- Output `path:line` **[call]**: tương đối với thư mục gốc của phiên — W đối với index phủ (file trong mount → `src/...` dưới W; file service khác → `../user-service/...`, hoặc tuyệt đối nếu đường tương đối phải đi lên quá thư mục cha của root chính). Với index chính, giữ như hiện tại (tương đối với root).
- Input chứa đường dẫn (`impact file=…`, `module_overview path=…`, `search glob=…`) nhận cả hai dạng (theo W và theo root) và quy về dạng lưu trữ.
- `search` đọc file thật: path trong mount phải đọc từ W.

### 6.6 CODEMAP và status

- Index phủ ghi `CODEMAP.md` vào `.graphtica/worktrees/<khoá>/`, không ghi vào W.
- `status` ghi rõ: `worktree: <W> (branch …) overlay of <root>, mount <R>` và đường dẫn CODEMAP của index phủ. Skill dặn agent gọi `status` đầu phiên nên agent biết đọc CODEMAP nào.

### 6.7 Chuyển vào worktree giữa phiên (người dùng chốt: làm trong P3b; phần nhận diện làm sớm ở P3a, §5.4)

Claude Code có thể chuyển một phiên đang chạy vào worktree (hoặc agent `cd` vào đó) mà không khởi động lại MCP server. Server không được tiếp tục trả lời theo checkout chính khi agent đã làm việc trong W.

- **Thư mục phiên** được xác định ở **mỗi tool call**: ưu tiên MCP `roots` của client (`roots/list` lúc khởi tạo và mỗi khi nhận `notifications/roots/list_changed`); client không hỗ trợ roots → thư mục lúc khởi động server.
- Từ thư mục phiên, áp dụng §6.3 để chọn **index chính hoặc index phủ**. Một server giữ **nhiều index cùng lúc**, mỗi index một refresher (§5.1) riêng. Index không được dùng trong một thời gian (vd 10 phút **[call]**) thì dừng watcher của nó để tiết kiệm tài nguyên; dùng lại thì khởi động lại (kèm quét như bước 1 của §5.1).
- Client báo nhiều roots cùng lúc **[call]**: dùng root đầu tiên; nếu các roots thuộc các index khác nhau, mỗi tool call trả lời theo root đầu tiên và `status` liệt kê tất cả.
- Dòng đầu output của `status` luôn ghi index đang dùng (chính hay phủ, worktree nào). Skill dặn agent gọi `status` sau khi chuyển worktree; nếu client không hỗ trợ roots, `status` ghi rõ `session folder: <thư mục lúc khởi động> (client did not report roots)` để agent biết giới hạn.
- Builder kiểm tra Claude Code và Codex có gửi roots / `list_changed` khi chuyển worktree không, và ghi kết quả vào PR; nếu không, ghi giới hạn này vào README và backlog.
- **Subagent chạy trong worktree riêng** (Claude Code `isolation: worktree`): subagent dùng chung MCP server với phiên chính, và roots gắn với phiên chứ không gắn với từng subagent → subagent sửa code trong W nhưng Graphtica trả lời theo checkout chính (A1). **[call]** Mọi tool nhận thêm tham số tuỳ chọn `cwd` (thư mục agent đang làm việc); có `cwd` thì nó được dùng thay thư mục phiên để chọn index chính / phủ. Skill dặn agent truyền `cwd` khi làm việc trong worktree. Builder kiểm tra hành vi thực tế của Claude Code với subagent worktree và ghi vào PR.

### 6.8 Vòng đời

- Mỗi lần chạy ở root chính (CLI hoặc MCP server khởi động): xoá index phủ có `meta.json` trỏ tới worktree không còn tồn tại.
- `graphtica status` ở root chính liệt kê các index phủ đang có và dung lượng.
- `SCHEMA_VERSION` khác → index phủ bị xoá và tạo lại từ index chính.

---

## 7. Thay đổi lưu trữ

- Không đổi schema bảng cho P3a, trừ meta mới nếu cần (`watch_state`, …) — builder tự quyết; đổi schema thì bump `SCHEMA_VERSION`.
- P3b: `.graphtica/worktrees/<khoá>/` như §6.1.

## 8. Kiểm thử

Giữ quy tắc CLAUDE.md: TDD, test incremental-equals-full cho mọi thay đổi ảnh hưởng dữ liệu lưu.

### 8.1 P3a
- Refresher (không cần watcher thật — tách logic tập "đã đổi" / chờ khỏi nguồn sự kiện để test được):
  - `auto`: thay đổi trước tool call luôn thấy trong câu trả lời; quá thời gian chờ → dòng `⚠ index is updating`; `index.lock` tồn tại → chờ.
  - `manual`: tool không cập nhật; có file đổi → dòng `⚠ N files changed since last index`; sau `graphtica index` → hết cảnh báo; file sửa **trong lúc** `index` chạy → vẫn cảnh báo; file chỉ bị touch → không cảnh báo.
  - Sự kiện đến sau request (giả lập độ trễ của nguồn sự kiện) → vẫn được tính nhờ bước chờ lắng; sự kiện đến trong lúc đang cập nhật → nằm trong tập mới, được xử lý ở tool call sau.
  - Watcher git: `HEAD` / `index` đổi → repo bị quét lại; sự kiện không có `filename` → quét lại repo; `index.lock` của worktree / submodule (trong `gitdir`) cũng được chờ.
  - `find_symbol`: symbol vừa tạo (rank 0) khớp tên chính xác xuất hiện đầu danh sách.
  - Cả hai: **không có ghi DB nào** khi không có tool call (sửa file liên tục, để yên) — kiểm bằng số lần ghi / `indexed_at`; `CODEMAP.md` không bị ghi lại cho tới `status` / `map` / `index`.
  - Watcher lỗi hoặc `--no-watch` → walk trước tool call, `status` báo `degraded` / `off`.
- `status` §5.9: branch đọc đúng cho repo thường, worktree, submodule, HEAD tách rời; `(indexed on …)` khi branch đổi.
- Watcher thật (một test tích hợp ngắn, có timeout rộng): sửa / thêm / xoá file, tạo thư mục mới, xoá thư mục; file trong `target/`, `node_modules/`, file bị gitignore không gây cập nhật.
- Đổi branch: dùng `git` thật trên bản sao fixture spring-micro, `checkout` qua lại → kết quả bằng index lại từ đầu (`dumpConcepts()` + symbols/refs); checkout quay lại → không parse lại file nào.
- Hai tiến trình (hai store mở cùng DB) cùng xử lý một thay đổi → kết quả đúng, tiến trình thứ hai không parse lại.
- Worktree: walker bỏ qua linked worktree, vẫn index submodule; mở trong worktree (trong hoặc ngoài thư mục cha) → thông báo §5.4; server khởi động ở root chính nhận `cwd` hoặc roots trỏ vào worktree → thông báo §5.4; client không có roots → `status` ghi `(client did not report roots)`.
- `FileRules` (§5.10): walker với bộ luật tuỳ ý (vd `package.json`, `.env`) thu đúng file đó và không thu `pom.xml`; test chặn tên file Java/Spring trong `src/core/`.
- MCP `instructions`: client nhận đúng đoạn hướng dẫn, ≤ 600 ký tự, `status` đứng trước `CODEMAP.md`.
- Setup: chèn marker vào file có / không có marker, nội dung ngoài marker giữ nguyên byte-for-byte, không ghi khi chưa xác nhận.
- Gói npm: `npm pack` + cài tarball vào thư mục tạm + chạy CLI; kiểm cây dependency của gói không có package nào `hasInstallScript`. Chạy thử plugin (`.mcp.json`) trên Windows native, macOS / Linux nếu có máy.
- Hiệu năng: chạy `bench/perf/` và ghi số đo vào mô tả PR.

### 8.2 P3b
- Worktree trong thư mục cha và ngoài thư mục cha; monolith (`mount = ''`).
- Index phủ bằng index dựng từ đầu trên một workspace thật được ghép (root chính với R thay bằng W) — "phủ = full".
- Link xuyên service từ service trong W sang service khác và ngược lại.
- Đường dẫn output / input theo §6.5; `search` đọc đúng file của W.
- Xoá worktree → index phủ bị dọn; hai worktree của hai repo khác nhau chạy song song không ảnh hưởng nhau và không ảnh hưởng index chính.
- Worktree của repo cha (thư mục cha là repo, service là repo lồng bên trong): index phủ vẫn chứa đủ các service.
- Bare repo: một checkout → được index; nhiều checkout → không index, `status` cảnh báo.
- Chuyển giữa phiên: client MCP giả lập gửi roots rồi `list_changed` sang W → tool call sau đó trả lời theo index phủ; client không có roots → dùng thư mục khởi động và `status` ghi rõ.
- Tham số `cwd`: server khởi động ở root chính, tool call có `cwd` = W → trả lời theo index phủ; không có `cwd` → index chính.

### 8.3 Toàn bộ P3 (sau P3b)
Kịch bản end-to-end bằng MCP stdio thật trên bản sao spring-micro: khởi động server → sửa file → tool thấy thay đổi; `git checkout` branch khác → tool thấy thay đổi; tạo worktree của một service → mở server trong worktree → kết quả đúng của worktree, không lẫn với checkout chính; server đang chạy ở root chính nhận roots đổi sang worktree → chuyển sang index phủ; chạy song song hai server; cài từ tarball và chạy lại kịch bản qua `npx`.

## 9. Sửa spec gốc

Cập nhật `2026-11-30-graphtica-design.md` trong PR P3a:
- §13: bỏ hook và quét định kỳ 60 s; mô tả hai chế độ `auto` (mặc định) / `manual` và watcher git của §5.1; mục tiêu hiệu năng 1 file tách F3a / F3b; worktree trỏ sang tài liệu này.
- §15: plugin không có hook (người dùng chốt, §4.2).
- §7.4: thêm quy tắc linked worktree (§5.4, §6).

## 10. Để builder quyết định

- Chi tiết watcher trên từng hệ điều hành (giữ yêu cầu §5.1).
- Cách giảm chi phí framework stage (giữ incremental-equals-full).
- Cấu trúc code của refresher, nơi đặt matcher ignore dùng chung giữa walker và watcher.
- Định dạng manifest plugin / marketplace theo tài liệu Claude Code hiện hành.
- Có giữ thư mục `codex/` hay không.
- Thời gian chờ (10 s) và khoảng chờ sự kiện lắng có thể chỉnh theo số đo, giữ ý nghĩa.
- Cách chạy MCP server từ plugin trên Windows (§5.5).
- Nơi lưu cấu hình chế độ `auto` / `manual`.

## 11. Câu hỏi đã chốt (người dùng, 2026-12-01)

1. **Chế độ mặc định:** `auto`; `manual` là tuỳ chọn.
2. **Watcher ở `manual`:** có — chỉ ghi nhớ tên file đổi để in cảnh báo (A1).
3. **Hook:** bỏ hoàn toàn (§4.2).
4. **Thêm:** watcher git (`HEAD` / `index`) làm lưới an toàn thay quét định kỳ (§4.1, §5.1).
5. **Review tổng thể** ([`../reviews/2026-12-01-p3-overall-review.md`](../reviews/2026-12-01-p3-overall-review.md)): áp dụng S1 (§5.4), S2 (§2 F3a, §5.2), S3 (§5.5), S4 (§5.10). So sánh với graphify v8: giữ hướng hiện tại; mượn quy tắc chép hướng dẫn vào prompt subagent (§5.5); hook nhắc agent dùng tool để backlog, chờ số đo P4.
6. **Chỉ cập nhật theo git (cách của graphify) — không làm.** Đã cân nhắc lại sau khi so sánh với graphify: giữ `auto` làm mặc định, không thêm chế độ `git`. Lý do:
   - số lần cập nhật bằng số lần agent chuyển từ "sửa" sang "hỏi", không phải số tool call; tool call không có thay đổi chỉ tốn ~20 ms;
   - map đứng yên trong lúc code làm lệch số dòng, không thấy code vừa viết, và trả lời thiếu cho `impact` sau khi sửa (A1);
   - graphify cũng phải dặn agent tự chạy `graphify update .` sau khi sửa.
   
   Quyết định cuối dựa vào số đo F3a của Task 10.
