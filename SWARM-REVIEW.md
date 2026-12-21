# pi-swarm: tổng hợp nghiên cứu, thay đổi, review và lộ trình

Tài liệu này tổng hợp cuộc trao đổi về pi-swarm. Nó không thay thế README. Mốc nguồn review ban đầu: local HEAD `d48bd8a` (các số dòng trong mục 3–4 tương đối theo snapshot `d48bd8a` và sẽ lệch khi code đổi).

Quy ước nhãn:

- **[Hiện trạng]**: có trong code hoặc README tại `d48bd8a`.
- **[Đã quan sát]**: kết quả thấy trong phiên làm việc trước, chưa chạy lại khi viết tài liệu này.
- **[Suy luận]**: rút ra từ đọc code hoặc từ nguồn ngoài, chưa kiểm chứng bằng chạy thật.
- **[Đề xuất]**: chưa làm. Không phải tính năng đã có.
- **[Nguồn ngoài / tổng hợp độc lập]**: số liệu hoặc mô tả lấy từ tài liệu PDF *Gemini 4 Neon: AI Agents Swarms* (`gemini-4-neon-ai-agents-swarms.pdf`, tháng 11/2026) — trang 16 ghi rõ đây là bản tổng hợp độc lập từ nguồn công khai, **không** liên kết hay được Google LLC bảo trợ. Khi trích dẫn cần ưu tiên kiểm chiếu các nguồn gốc mà PDF dẫn lại: tài liệu Antigravity [4]–[11], YK Sugi / Google Cloud [17], Flavio Copes [24], ADK 2.0 [29] (xem mục 9).

## 1. Tóm tắt quyết định

| # | Quyết định | Trạng thái |
| --- | --- | --- |
| 1 | Sửa correctness trước (mục 4), rồi mới thêm tính năng | **Đã triển khai đợt 1** (4.1–4.12; còn vài hạng mục tách riêng ở mục 5) |
| 2 | Chia sẻ bằng chứng (nguồn file/commit/check), không chỉ kết luận | **Đã triển khai đợt 3** (`POST_KINDS`, `sources`, `ungrounded`, `read.kinds`) |
| 3 | Thêm integration branch và verifier độc lập tại một SHA cụ thể; kết quả cũ mất hiệu lực khi SHA đổi | **Đã triển khai đợt 3** (`integrate`, `verifySha`/`verifyIntegration`, `verify`, `stale`) |
| 4 | Bỏ budget cho swarm theo yêu cầu, vẫn hiển thị chi phí | Quyết định |
| 5 | Chưa cần recursive swarm, hơn 16 worker, cloud VM cho cả đội, train model riêng | Khuyến nghị |
| 6 | Không thêm router chọn chế độ; chỉ mô tả khi nào dùng chế độ nào (mục 2) | Khuyến nghị |
| 7 | Đo bằng benchmark pi-evals trước khi khẳng định hiệu quả (mục 7) | Đề xuất |

## 2. So sánh theo khía cạnh

Cột "Local" là [Hiện trạng]. Cột "Antigravity (Google)" tổng hợp từ tài liệu công khai [4]–[11] qua bản PDF **[Nguồn ngoài / tổng hợp độc lập]**. Các cột còn lại là mô tả từ nguồn công khai ở mục 9, chưa tự chạy lại.

| Khía cạnh | Local pi-swarm | HF pi-swarm | Capy | Antigravity (Google) [Nguồn ngoài / tổng hợp độc lập] | Phil Schmid (nguyên lý) |
| --- | --- | --- | --- | --- | --- |
| Đơn vị công việc | Brief 4 phần PROBLEM/OWNS/MUST NOT TOUCH/DONE MEANS, board chung | Card, tray, board, triage, thread | Captain điều phối; ownership atomic | Public brief 3 phần OWNS / MUST NOT TOUCH / DONE MEANS đăng trên board append-only; worker nhận context sạch [4] | Nguyên lý, không phải sản phẩm |
| Điều phối | Session hiện tại làm coordinator; plan do người dùng duyệt | Board và triage | Captain | Coordinator **không bao giờ tự sửa code** (giao việc, đánh giá, báo cáo); bên trong coordinator dùng Orchestrator 2 model (planner chỉ đọc + executor chạy lệnh/sửa) với hand-back triggers (verify lỗi 2 lần, API bất thường, đến checkpoint, user nhắn giữa chừng) [4], [7], [18] | Chia việc rõ, kết quả kiểm chứng được |
| Đánh thức / trạng thái | Worker idle thức theo mention (`@name`, `@group`, `@all`); `action: "park"` ngủ theo signal (không `until`, `mentionsOnly: true` mặc định, hiện `waiting · parked: <reason>` trên mọi view); `wait` có timeout 30s mặc định (tối đa 120s) và hỗ trợ `reason` | Wake bằng mention, không phải Thread; giới hạn `maxActiveTurns`, budget và thời gian; thread theo ref | Coalesce wake (gộp các lần đánh thức) | 3 trạng thái: **Active** (đang chạy turn), **Waiting** (ngủ trên board, **0 token** tới khi có mention), **Killed** (đã gỡ, không hồi sinh được). Hết quota → **pause, không retry loop**, không tự chạy lại khi quota hồi [4] | - |
| Liên lạc người dùng | Pane `alt+s`, nudge, post `user` (lên board) | Board | Asks qua Captain cho quyết định của người dùng; Drive cho artifact | Người dùng có thể mở conversation của 1 worker từ tab Members để **DM trực tiếp** (vd duyệt tool call), tin không lên board; còn lại đi qua coordinator [4] | - |
| Tích hợp | Worktree local tùy chọn (`worktree: true`), `action: "integrate"` gộp branch trong worktree tách riêng (`swarm/integration`), `verifySha`/`verifyIntegration` checkout detached tại SHA cụ thể; **`stop` giữ worktree cho tới khi `cleanup` tường minh** (an toàn hơn) | Nhánh tích hợp, verifier detached | Artifact chia sẻ | Workspace chung mặc định; khi sửa/build trùng lặp dùng per-worker git worktree. **Gỡ worker sẽ xóa luôn working copy**, nên coordinator phải cho worker land thay đổi trước [1], [4] | - |
| Kiểm chứng | Verifier blind (`blind: true`: chỉ thấy brief và post gọi tên nó, `status` ẩn peers); `verify` gắn SHA, tự chuyển `stale` khi SHA đổi; tách Code Verifier vs Audit Verifier (mục dưới) | Verifier detached | Môi trường mới, họ model khác | Verifier **không blind** (đọc board chung, ~1 verifier cho 2–4 worker), chạy trên **model khác** với worker, đọc diff/chạy test/gửi lỗi lại author và là **exit condition** của swarm [1], [4] | Kiểm chứng độc lập |
| Handoff | Board post, fork từ digest của coordinator | Thread | Compact handoff | Board post + DM tới 1 worker | - |
| Giới hạn runtime | 16 worker, 10.000 post | - | Có giới hạn runtime | Không công bố hard cap số worker trong doc trích dẫn; cảnh báo dùng quota nhanh hơn chat đơn | - |

Ưu thế cần giữ ở local [Hiện trạng]: lưu SQLite theo session (bền qua restart), giữ worktree an toàn khi `stop` (chỉ xóa khi `cleanup` rõ ràng), guards (`pi-guards`), fallback model theo levels khi lỗi tạm thời, chọn tool theo worker, graph và replay trong pane, tối đa 16 worker sống, board giữ 10.000 post gần nhất.

### Phân biệt kiến trúc: Code Verifier (`blind: true`) vs Audit/Council Verifier (`blind: false`)

Hai chế độ verifier phục vụ mục tiêu khác nhau và không nên dùng lẫn:

| Loại verifier | `blind` | Dữ liệu được thấy | Khi nào dùng | Nguồn / ví dụ |
| --- | --- | --- | --- | --- |
| **Code Verifier** | `true` | Chỉ brief của chính nó + post gọi đích danh `@verifier` (không thấy `@all`, `@group`, brief builder khác, hay lập luận của builder) | Kiểm tra code/nhánh/commit: chỉ nhận branch/SHA + `DONE MEANS`, tự đọc diff và chạy test độc lập để tránh bị dẫn dắt bởi kết luận tự tin sai của builder | local `pi-swarm` (`blind: true`), sửa cách ly ở mục 4.2 |
| **Audit / Council Verifier** | `false` | Đọc toàn bộ board, báo cáo của các auditor song song và ngữ cảnh chéo | Kiểm toán read-only nhiều lane (đối chiếu file/line giữa các report, vd Flavio Copes [24]), Team of Reviewers, hoặc tổng hợp Council of Models sau khi các judge chấm ẩn danh [17] | Antigravity `/swarm` [4], [24]; Pattern D/E trong [17] |

Lưu ý: với Audit Verifier, sự độc lập đến từ **khác model / khác họ model** và kiểm tra bằng chứng trực tiếp (đường dẫn + số dòng + output lệnh), không đến từ che board. Với Code Verifier, `blind: true` bổ sung lớp chống confirmation bias trên board, nhưng vẫn cần sửa các kẽ hở cô lập ở mục 4.2 và chọn khác họ model.

### Khi nào dùng chế độ nào

Khuyến nghị không thêm router. Bảng dưới là hướng dẫn chọn tay, theo `pi-durable-shared/src/delegation-routing.ts` [Hiện trạng] (tương chiếu thêm với 7 primitive của Antigravity [4]–[11] và 5 pattern nghiên cứu của YK Sugi / Google Cloud [17] trong PDF **[Nguồn ngoài / tổng hợp độc lập]**):

| Chế độ | Dùng khi |
| --- | --- |
| Solo | Tự làm và kiểm chứng được trong vài bước |
| Orchestrator | Một thay đổi có bước theo thứ tự và check, do một executor chạy (Antigravity: planner + executor mặc định cho công việc hằng ngày, đo được giảm 24% quota và nhanh hơn 19% với cặp Carbon+Hydrogen trên Terminal-Bench 4.1 [2] **[Nguồn ngoài / tổng hợp độc lập]**) |
| Teamwork | 1–8 nhiệm vụ, mỗi worker xong thì báo về một lần (đơn, song song hoặc chuỗi; tương tự subagent/milestones có audit gate) |
| Workflow | Nhiều bước agent (fan-out theo danh sách, pipeline) mà code tổng hợp và validate kết quả; **quy tắc 10**: khi một swarm lặp đi lặp lại thành công, nâng cấp thành `pi-workflow` (tương ứng `/run-workflow` → SDK/ADK 2.0 [10], [29]) |
| Swarm | Worker chạy lâu và trao đổi nhiều vòng: việc tách thành các lane độc lập không đụng file (xem số liệu YK Sugi +80,8% vs -39%..-70% và ~-30% ở mục 6), verifier gửi fix request lại cho builder, slice phải thống nhất interface chung, hoặc người dùng xem board và chỉ đạo |
| Evals | Khi cần biết một cấu hình có thật sự tốt hơn (mục 7) |

### Quy trình chuẩn bị trước khi chạy swarm [Nguồn ngoài / tổng hợp độc lập]

Từ case study Mustache Protocol (`/grill-me → /swarm` [12]), Appendix A (Prompt Pack) và Appendix C (Pre-Launch Checklist) của PDF **[Nguồn ngoài / tổng hợp độc lập]**:

- **Luồng `/grill-me → plan → /swarm`**: phỏng vấn làm rõ yêu cầu để tạo plan được người dùng duyệt trước, rồi mới giao `/swarm` tách lane thực thi. Trên local pi-swarm, bước duyệt tương ứng với action `plan` (có gate chặn `add` trực tiếp ở mục 4.3).
- **Prompt Pack (các mẫu prompt hiệu quả)** [4]–[6], [17]:
  1. *Read-only audit* (an toàn nhất cho repo mới): 2–3 auditor song song + 1 audit verifier (`blind: false`) đối chiếu chéo.
  2. *Cross-model race check*: chia lane theo package, yêu cầu verifier khác model chạy test race/full suite.
  3. *Multi-package repair*: 1 worker/package hỏng, cấm xóa assertion, verifier chạy lại toàn bộ suite.
  4. *Plan first, then swarm*: `/grill-me` → `plan` → `/swarm`.
  5. *Best of N*: `@try-1..4` mỗi bản 1 worktree, benchmark tự động chọn bản thắng (không có check tự động sẽ chững quanh ~100 lần thử [17]).
  6. *Council of models*: nhiều họ model đề xuất độc lập, judge mới chấm ẩn tên model rồi gộp spec (read-only).
  7. *Migration by package*: 1 worker/package, mỗi worker 1 worktree, cấm sửa thư viện đích và cấm sửa test.
- **Pre-Launch Checklist**:
  - Task có tách được thành các lane **không chung file** không?
  - `DONE MEANS` có là **một lệnh cụ thể hoặc kiểm tra quan sát được** không?
  - Coordinator chỉ điều phối; worker dùng model nhanh/rẻ; verifier dùng model **khác họ**?
  - Brief có yêu cầu đường dẫn repo-relative và số dòng 1-based không?
  - Các worker sửa/build song song đã có `worktree: true` chưa?
  - Prompt đã cấm xóa/làm yếu assertion và bỏ qua test chưa?
  - Đã chấp nhận chi phí/quota gấp nhiều lần single agent (tham chiếu 4–5× của Copes [24]) và dừng worker đã xong chưa?
  - `AGENTS.md` đã cập nhật và đặt ở **đầu prefix ổn định** để tận dụng prompt cache chưa (xem mục 4 & 6)?
  - Lần đầu chạy có mở Board/Graph để quan sát luồng mention không?

## 3. Thay đổi đã push (mốc `d48bd8a`)

6 commit, `16a6d82..d48bd8a` (theo `git log`), cũ nhất trước:

| Commit | Nội dung | Phím / lệnh |
| --- | --- | --- |
| `1485ee9` | Hiển thị token, chi phí, context từng worker | Thẻ worker, widget, `/swarm status` |
| `8be6871` | Bảng triage khi kẹt và luật `looping` | `alt+t`, `/swarm triage` |
| `17cb252` | Điều khiển worker từ pane board | `n` nudge, `c` compact, `@` post |
| `9b960d9` | Hỏi người dùng duyệt plan trước khi chạy | Action `plan`: Start / Edit brief / Cancel |
| `a8a809d` | Verifier blind chỉ thấy post gọi đích danh | `blind: true` |
| `d48bd8a` | README mô tả stall monitor, luật looping, badge | - |

Phím thực tế [Hiện trạng, `index.ts:1167-1179`]:
- Global shortcut: `alt+s` mở board (`:1167-1170`), `alt+t` mở triage (`:1171-1174`), `alt+x` ẩn widget đến post kế tiếp (`:1175-1179`).
- Trong board pane (`pane.ts:575-618`): `tab`, `r`, `/`, `p`, `g`, `f`, `z`, `t`, `enter` (ở roster: lọc post theo worker; ở post/message: ẩn/hiện message), `space` (mở rộng/thu gọn message; trong graph: play/pause replay), `←`/`→`/`l` (trong graph: bước replay và về live), `a`/`y`/`d`, `x` rồi `y`, `n` (nudge), `c` (compact), `@` (mở ô nhập post gắn `@name`). Xem README mục "Watching the swarm".
- Trong triage (`pane.ts:714-738`): `↑`/`↓` chọn member, `u` gửi lại cho member các post chưa đọc — **lưu ý: `u` hoạt động cả trên coordinator**, gửi **toàn bộ post worker chưa đọc** (qua `unreadByCoordinator`, không chỉ các post `@coordinator`, `index.ts:935-942`), còn trên worker gửi các post chưa đọc có nhắc tên nó (`boardView(worker, true)`). Các phím khác: `n` nudge, `c` compact, `x` rồi `y` dừng worker, `t` xem transcript.

Kiểm tra:
- Mốc trước sửa (`d48bd8a`, [Đã quan sát, phiên trước]): `npm test` 130 pass, 0 fail, 0 skip; typecheck pass.
- Đợt 2 (`@swarm-core` #11, `@swarm-ui` #8, `@swarm-verifier` #13): `npm test && npm run typecheck` pass — `lint:state` sạch, **145/145 pass**, 0 fail, 0 skip.
- **Đợt 3 (đã xác minh ở `29254d5`)**: `npm test && npm run typecheck` pass — `lint:state` sạch, **154/154 pass**, 0 fail, 0 cancelled, 0 skipped (`durable-runtime.test.ts` 65 + 1 subtest, `swarm-utils.test.ts` 42, `pane.test.ts` 39, `sprites.test.ts` 4, `graph.test.ts` 3), `tsc -p .` exit 0.
- **Đợt 4 (working tree hiện tại)**: bổ sung xóa `target.verifiedSha` khi rollback `startBatch` và bỏ lặp `brief` trong `addWorker`/`workerInstructions` (đóng phần còn lại của 4.9) — `npm test && npm run typecheck` pass — `lint:state` sạch, **156/156 pass**, 0 fail, 0 cancelled, 0 skipped, `tsc -p .` exit 0. **TUI thật vẫn chưa smoke test** trong terminal thật.

## 4. Review đầy đủ (2 vòng review đã xác minh trên `d48bd8a`)

Mức độ do reviewer đánh giá. "Cách xác minh" cho biết đã thử helper hay chỉ suy ra từ đọc code tại `d48bd8a`.

| # | Mức | File:dòng (`d48bd8a`) | Tóm tắt | Cách xác minh |
| --- | --- | --- | --- | --- |
| 4.1 | Cao | `index.ts:1043,332`, `pi-durable-shared/src/levels.ts:141-144,150-157` (`MODEL_PICK_TTL_MS` ở `:95`) | `resolveLevel` chạy hai lần, phá tách provider của blind verifier & rò `pick:` load 2 phút | Đã thử helper + đọc code |
| 4.2 | Cao | `swarm-utils.ts:74,81,162,242-251`, `index.ts:512,516,537,585,1189` | Blind thiếu lọc `joined`, lộ `brief:<otherId>`, lộ `status` peers, mâu thuẫn prompt `/swarm`, `waitEdges` sai | Đã thử helper + đọc code |
| 4.3 | Trung bình | `index.ts:1189`, `index.ts:1077` | `add` trực tiếp bỏ qua gate duyệt plan; cần giữ tương thích `!ctx.hasUI` & `/reload` | Đọc code |
| 4.4 | Trung bình | `swarm-utils.ts:459,464,465`, `index.ts:61,1060-1072` | `planCard` cắt mất `DONE MEANS`; `ctx.ui.select` không cuộn được tiêu đề dài | Đã thử helper + đọc code |
| 4.5 | Thấp–TB | `index.ts:351-353`, `index.ts:1005,1034` | Ghi đè `doc.workers` làm mất record/cost/transcript cũ, lịch sử Retired và rollback khi trùng tên | Đọc code |
| 4.6 | Cao | `index.ts:1045-1053`, `index.ts:605-625` | Auto-chọn provider cho blind bỏ qua `level`, chép `thinking` cũ, bỏ qua builder đang sống; `switchWorkerModel` không tôn trọng `blind` | Đọc code |
| 4.7 | Trung bình | `index.ts:368-378` | `checkBatch` thiếu kiểm tra `checkGroupClash` giữa các member trong cùng batch | Đọc code |
| 4.8 | Trung bình | `pane.ts:709-713` | `openTriagePane` không cuộn được danh sách member lẫn transcript | Đọc code |
| 4.9 | Cao (chi phí) | `swarm-utils.ts:285-303`, `index.ts:341,585` | `workerInstructions` đặt `name`/`brief` trước rules chung & 6k `AGENTS.md` (phá prompt cache chéo) và lặp lại brief của `admitBrief` | Đọc code |
| 4.10 | Trung bình | `swarm-utils.ts:292`, `swarm-utils.ts:57`, `index.ts:176,553,744,844,929` | Rule 4 `"then wait"` gây vòng timeout 30s thay vì ngủ 0-token; worker đang `swarm wait` hiển thị là `working` | Đọc code |
| 4.11 | Thấp–TB | `index.ts:721,767,858,933-943` | Hiệu năng & race: quét lại `stopped` worker mỗi 5s, `paneSource` poll khi idle, timer 1s thiếu `.unref?.()`, `triageSource.deliver("coordinator")` chưa khóa `ref.flushing` | Đọc code |
| 4.12 | Thấp | `pane.ts:36-40` | `boardRows` bỏ sót post `@group` / `@all` khi lọc theo worker | Đọc code |

### 4.1 Level resolve hai lần

- **Tình huống**: `plan` chọn model bằng `workerModel` ở `index.ts:1043`, rồi `startBatch` gọi lại `workerModel` ở `index.ts:332`. `resolveLevel` (`pi-durable-shared/src/levels.ts:150-157`) sắp xếp model ít bận nhất (`orderedEntries`) và gọi `picked()` (`:141-144`) ghi tải `pick:` trong `MODEL_PICK_TTL_MS = 2 phút` (`:95`). Do đó lần gọi thứ hai không những có thể chọn model khác thẻ plan đã hiện, mà còn **phá vỡ tách provider của blind verifier** (builder có thể nhảy sang đúng provider của verifier khi resolve lại), đồng thời **rò `pick:` load trong 2 phút** kể cả khi người dùng bấm Cancel hoặc Start (nếu model thực tế đổi khác pick đầu).
- **Bằng chứng**: helper giả đã tái hiện hai lần resolve cho ra `a/one` rồi `b/two`.
- **Hướng sửa** [Đề xuất]: resolve một lần ở `plan`, ghi thẳng `model` và `thinking` đã chọn (gồm cả kết quả override blind) vào `items[index].params` để `startBatch → addWorker → workerModel` không gọi `resolveLevel` nữa. (Mở rộng sâu hơn ở `pi-durable-shared`: thêm chế độ dry-run hoặc release pick khi Cancel.)
- **Test hồi quy**: level có hai model → thẻ plan và worker được tạo cùng model; blind diversity không bị đảo khi Start.

### 4.2 Blind: cô lập chưa kín và mâu thuẫn luồng

- **Các lỗ hổng đã xác minh**:
  1. `selectMessages` (`swarm-utils.ts:74`) và `boardView` (`:81`) chỉ lọc `directOf` theo tên, **thiếu điều kiện `seq > joined`**. Verifier joined ở seq 10 vẫn thấy post #2 cũ gọi trùng tên nếu `since: 0`.
  2. `durableTool` (`index.ts:516`) dùng `args.since ?? worker?.lastReadSeq ?? 0` nên `read` không truyền `since` trước lần đọc đầu sẽ đọc từ `0` thay vì `joined`.
  3. `wait({ since: 0 })` (`index.ts:537`) truyền `cursor = 0`, bỏ qua `joined` khi không có trần `minSeq`.
  4. `admitBrief` (`index.ts:585`) đăng brief của builder với `requestId = "brief:<otherId>"`. Nếu brief của builder A nhắc `@verifier`, post đó **lọt vào blind verifier** và kích hoạt `unansweredPing` (`swarm-utils.ts:162`) ở stall monitor.
  5. Prompt `/swarm <goal>` (`index.ts:1189`) **tự mâu thuẫn** với blind isolation: một câu bảo coordinator chỉ đưa branch/commit + `DONE MEANS` (không đưa lập luận builder), câu khác lại bảo blind verifier gửi fix request trực tiếp cho builder bằng `@name` (và chưa cấm rõ coordinator tự sửa code).
  6. `swarm` action `status` (`index.ts:512`) lộ danh sách `peers` và `lastPostSeq` cho cả blind worker.
  7. `waitEdges` (`swarm-utils.ts:242-251`) dùng `mentions(named, other)` thay vì `reaches(named, other)`, nên hiển thị sai quan hệ chờ đối với blind worker (vd `@all` hoặc `@group`).
  8. Khác `provider` chưa đồng nghĩa khác **họ model** (vd Claude chạy qua hai provider khác nhau).
- **Hướng sửa** [Đề xuất]: thêm `minSeq` (= `joined`) và `ownWorkerId` vào `BoardView`; chặn `brief:<otherId>` trong cả `selectMessages` và `reaches`; mặc định `since` lấy `worker?.joined ?? 0`; thêm `modelFamily(spec)` kiểm tra họ model; truyền `blind`/`id` vào `waitEdges` và dùng `reaches`; sửa prompt `/swarm <goal>` cấm coordinator sửa code và định tuyến kết quả blind verifier rõ ràng. (Cân nhắc riêng việc lọc `status` cho blind worker nếu cần cô lập chặt hơn.)
- **Test hồi quy**: blind worker `joined=10` gọi `read`, `read({since:0})`, `wait({since:0})` không thấy #2 cũ và không thấy brief của builder khác nhắc `@verifier`, nhưng thấy brief của mình và mention mới hợp lệ.

### 4.3 `add` trực tiếp không bị gate duyệt plan

- **Tình huống**: prompt `/swarm` yêu cầu dùng `plan` (`index.ts:1189`), nhưng action `add` (`index.ts:1077`) không có gate nên coordinator vẫn có thể gọi `add` bỏ qua duyệt.
- **Ràng buộc quan trọng**:
  - Phải giữ tương thích **headless / `pi-evals` / unit test** (`!ctx.hasUI` không được chặn `add`).
  - Trạng thái gate cần **bền qua `/reload`** (lưu `planPending?: boolean` trên `SwarmState` bên cạnh `RuntimeRef`).
  - `/swarm <goal>` **không được mở runtime mới** nếu chưa có durable runtime (tránh phá hành vi test `hasDurableRuntime === false`).
- **Hướng sửa** [Đề xuất]: đặt `planPending = true` khi chạy `/swarm <goal>` với `ctx.hasUI` (chỉ commit vào doc nếu runtime đã tồn tại, hoặc persist khi user Cancel plan), chặn `add` khi `ctx.hasUI && (ref.planPending || state.planPending)`, và xóa cờ khi Start của `plan` thành công.
- **Test hồi quy**: `/swarm <goal>` khi chưa có runtime không tạo runtime; `add` bị từ chối khi `planPending` và `ctx.hasUI`; `!ctx.hasUI` vẫn chạy bình thường; Start thành công mở khóa `add`.

### 4.4 `planCard` cắt nội dung và giới hạn cuộn

- **Tình huống**: `planCard` cắt goal 200 ký tự (`swarm-utils.ts:459`), tools 80 (`:464`), brief 300 (`:465`), trong khi `MAX_BRIEF` là 7.950 ký tự (`index.ts:61`). Phần `DONE MEANS` ở cuối brief có thể biến mất khỏi thẻ duyệt. Ngoài ra `ctx.ui.select` **không cuộn được** các tiêu đề/card quá dài.
- **Hướng sửa** [Đề xuất]: giữ phần đầu brief và luôn giữ lại đoạn `DONE MEANS: ...` khi cắt; thêm lựa chọn `"View a brief"` để xem toàn bộ brief mà không sửa, rồi quay lại thẻ duyệt.
- **Test hồi quy**: brief dài 2.000 ký tự có `DONE MEANS` ở cuối → thẻ `planCard` vẫn hiển thị dòng `DONE MEANS`.

### 4.5 Dùng lại tên làm mất record cũ

- **Tình huống**: thêm worker trùng tên một worker đã `stopped` sẽ **ghi đè** `doc.workers[existingIndex]` (`index.ts:351-353`). Hệ quả:
  - Tổng chi phí tính từ `doc.workers` thiếu chi phí của worker cũ.
  - Mất quyền xem **transcript** của worker cũ (cả theo `id` lẫn `name`).
  - Mất lịch sử trong nhóm **Retired** của board pane.
  - Phá **rollback** khi batch lỗi mà tên trùng với worker cũ.
- **Cảnh báo khi sửa**: nếu luôn `push` record mới (giữ record stopped cũ), các chỗ tra cứu dùng `.find` theo tên (`index.ts:1005,1034`) có thể trả nhầm worker stopped cũ thay vì worker active hoặc mới nhất. Phải viết helper `findWorker` ưu tiên: khớp chính xác `id` → worker active (`status !== "stopped"`) theo `name` → `findLast` worker stopped theo `name`.
- **Test hồi quy**: dừng `a`, thêm lại `a` → tổng chi phí gồm cả hai, transcript cũ vẫn mở được bằng `id` cũ, tra cứu theo tên `a` trỏ đúng worker active.

### 4.6 Auto-chọn provider/family cho blind & `switchWorkerModel`

- **Tình huống**:
  - `plan` (`index.ts:1045-1053`) khi đổi provider cho blind member chỉ gọi `getAvailable().find(...)`: **bỏ qua `member.level`**, **giữ nguyên `thinking` của model cũ** (`{ ...chosen[index]! }`), và **bỏ qua builder non-blind đang sống trong `state.workers`**.
  - `switchWorkerModel` (`index.ts:605-625`) gọi `fallbackModel` chỉ truyền `attempted`, **không kiểm tra `current.blind`** — một blind verifier gặp 429 có thể âm thầm fallback sang đúng provider/họ model của builder.
- **Hướng sửa** [Đề xuất]: gom provider và `modelFamily` của cả `state.workers` active non-blind lẫn `params.members` non-blind; ưu tiên tìm model khác provider/family trong `readLevels()` (đúng `level`, dùng `thinking` của entry đó) trước khi fallback sang `getAvailable()` (dùng `member.thinking ?? ctx.thinkingLevel ?? "medium"`); trong `switchWorkerModel`, lọc bỏ các model trùng provider/family builder khi `current.blind` (không ghi chúng vào `attemptedModels`).

### 4.7 Thiếu `checkGroupClash` nội bộ trong `checkBatch`

- **Tình huống**: `checkBatch` (`index.ts:368-378`) gọi `checkGroupClash(item.name, active.map(...))` nhưng không truyền các tên đã duyệt trước đó trong cùng batch (`names`). Một batch chứa cả `foo` và `foo-1` sẽ lọt qua bước kiểm tra dù xung đột nhóm `@foo`.
- **Hướng sửa** [Đề xuất]: gọi `checkGroupClash(item.name, [...active.map(o => o.name), ...names])` trước khi thêm `item.name.toLowerCase()` vào `names`.

### 4.8 `openTriagePane` không cuộn được

- **Tình huống**: `pane.ts:709-713` cắt cứng `body.slice(0, room)` cho danh sách member và `lines.slice(-(room - 1))` cho transcript. Với 16 member trên terminal 24 dòng, các member phía dưới không nhìn thấy được; transcript dài không cuộn ngược để đọc lỗi cũ được.
- **Hướng sửa** [Đề xuất]: thêm `memberScroll` giữ cả 2 dòng của member đang chọn luôn nằm trong khung; thêm `transcriptScroll`/`transcriptTail` cuộn bằng `pageUp`/`pageDown` (giữ `↑`/`↓` chuyển member như hành vi hiện tại).

### 4.9 Prompt cache prefix & lặp brief

- **Tình huống**: `workerInstructions` (`swarm-utils.ts:285-303`) đặt câu `You are swarm worker ${name}. Your brief: ${brief}` **ở đầu tiên**, trước toàn bộ rules chung (1–9, `JUDGMENT`, `NO_WEAKENING`) và trước tối đa 6.000 ký tự `AGENTS.md`/`rules`. Vì mỗi worker có `name`/`brief` khác nhau, prefix chung bị vỡ ngay byte đầu — **không tận dụng được prompt cache chéo giữa các worker** (theo hướng dẫn Gemini 4 Neon [15], implicit caching chỉ kích hoạt cho prefix ổn định từ 4.096 token; hydrogen cached input giảm giá tới 95% [30] **[Nguồn ngoài / tổng hợp độc lập]**). Đồng thời `admitBrief` (`index.ts:585`) lại gửi đúng `worker.brief` một lần nữa làm input đầu tiên.
- **Hướng sửa** [Đề xuất]: đảo `workerInstructions` đưa phần tĩnh chung (`rules`/`AGENTS.md`, rồi shared rules 1–9) lên **đầu**, và phần riêng của từng worker (`name`, `brief`, `blind`, `branch`, `context`) xuống **cuối**. (Cân nhắc tiếp: loại bỏ bản brief lặp trong system prompt khi `admitBrief` đã gửi.)

### 4.10 Rule 4 `"then wait"` & hiển thị parked waiters

- **Tình huống**: Rule 4 (`swarm-utils.ts:292`) dặn `"post once with @<owner> or @coordinator, then wait"`, khiến model gọi công cụ `swarm wait` (mặc định timeout 30s, tối đa 120s ở `index.ts:63-64`) theo vòng lặp thay vì kết thúc turn để ngủ 0-token. Ngoài ra, trong khi `stallInput` (`index.ts:176`) đã biết waiter đang ngủ qua bảng `Waiters`, `displayStatus` (`swarm-utils.ts:57`, dùng ở `index.ts:512,744,844,929`) chỉ đọc `worker.status`, nên worker đang parked trong `swarm wait` vẫn hiện là `working` (và widget tiếp tục chạy timer 1s/refresh 5s).
- **Hướng sửa** [Đề xuất]: sửa Rule 4 khuyên kết thúc turn sau khi post để park `waiting` ở mức 0 token (chỉ dùng `wait` `mentionsOnly: true` khi thật sự cần ở trong cùng một turn). Bước tiếp theo (lộ trình): truyền tập `waiting` vào view để phân biệt trạng thái parked vs active `working`.

### 4.11 Hiệu năng & race ở tầng runtime/UI

Từ code [Hiện trạng, `d48bd8a`]:
- `usageOf` (`index.ts:721`) gọi `workerUsage` cho **cả worker đã `stopped`**, mỗi lượt đọc tối đa 50 entry (`CONTEXT_SCAN`, `index.ts:698`). Với 16 worker × 2 timer (widget `index.ts:751,767` và pane `index.ts:858`) ≈ 1.600 entry đọc mỗi 5 giây (ước tính từ code, **chưa benchmark**).
- Widget 1s timer (`index.ts:767`) **thiếu `.unref?.()`** (trong khi `paneSource` `usageTimer` ở `index.ts:859` đã có), có thể giữ event loop treo trong test/exit.
- `paneSource.subscribe` (`index.ts:858`) bắn `listener()` mỗi 5 giây kể cả khi không có worker nào `working`.
- `triageSource.deliver("coordinator")` (`index.ts:933-943`) không serialize qua `ref.flushing`, có nguy cơ race với `flushToCoordinator` làm gửi trùng follow-up.

### 4.12 `boardRows` bỏ sót `@group` / `@all`

- **Tình huống**: `boardRows` (`pane.ts:36-40`) chỉ lọc `workerId === name || mentions.includes(name)`, bỏ sót các post `@group` và `@all` mà worker thực tế đã nhận.
- **Hướng sửa** [Đề xuất]: tái sử dụng `reaches(message, worker)` từ `swarm-utils.ts` (đồng thời tôn trọng `blind: true` khi có).

## 5. Lộ trình [Đề xuất & theo dõi]

Thứ tự: 1) correctness; 2) chia sẻ bằng chứng; 3) tích hợp và kiểm chứng; 4) điều phối; 5) giao diện.

| Ưu tiên | Hạng mục | Tiêu chí nghiệm thu | Trạng thái |
| --- | --- | --- | --- |
| P0 | Sửa 4.1 (single resolve trong `plan`), 4.2 (blind `minSeq`/`ownWorkerId`/`brief:` + `modelFamily` + `waitEdges` + `/swarm` prompt + ẩn `peers`/`lastPostSeq` trong `status`), 4.6 (blind auto-pick theo `level` & builder đang sống + `switchWorkerModel`), 4.7 (intra-batch `checkGroupClash`) | Có test hồi quy từng mục và `npm test && npm run typecheck` pass | **Đã triển khai** (đợt 2 + ẩn `status` peers đợt 3) |
| P1 | Sửa 4.3 (`planPending` gate, tương thích `!ctx.hasUI`, `/swarm <goal>` không mở runtime), 4.4 (`planBriefLine` giữ `DONE MEANS` + `"View a brief"`), 4.5 (luôn `push` record + `findWorker`), 4.8 (`openTriagePane` cuộn member & transcript `pageUp`/`pageDown`), 4.9 (`workerInstructions` đưa rules/AGENTS.md lên đầu prefix), 4.10 (Rule 4 ưu tiên park `waiting` 0 token), 4.11 (`stoppedUsage` cache, `.unref?.()`, idle poll `paneSource`, serialize `triageSource.deliver("coordinator")` qua `ref.flushing`), 4.12 (`boardRows` dùng `reaches` + `blind`) | Như trên | **Đã triển khai** (đợt 2) |
| P1 | Bằng chứng có cấu trúc: `POST_KINDS` (`brief`, `evidence`, `hypothesis`, `contract`, `blocker`, `review`, `fix`, `result`); `sources`/`sha`/`verdict`/`ungrounded`; `read.kinds` không đẩy `lastReadSeq`; tag `[kind]`/`[ungrounded]` trong `boardRow`, `boardLine` và board pane | Post kết luận không có nguồn bị đánh dấu `ungrounded: true`; `read` lọc được theo `kinds`; output cũ giữ nguyên byte-for-byte | **Đã xác minh ở `29254d5`** (đợt 3) |
| P1 | Integration branch (`action: "integrate"`, worktree tách riêng `swarm/integration`) và verifier độc lập tại SHA (`verifySha`/`verifyIntegration`, detached worktree + cleanup); `action: "verify"` & auto-record từ `post` `kind: "review"`; refresh git `headSha` đánh dấu `stale`; banner trên board pane + badge trên `swarm_read status`/widget | Đổi SHA thì trạng thái `verified` quay về `stale`; verifier chạy trong checkout sạch ở đúng SHA | **Đã xác minh ở `29254d5`** (đợt 3) |
| P1 | `action: "park"` (signal-only sleep không `until`, `mentionsOnly: true` mặc định, `reason`), hiển thị `parkedReason`/`displayStatus` tách khỏi `working` trên widget/statusBar/workerStatus/overview/board card/triage row, và ẩn `peers` trong `status` cho blind worker | Widget/pane/triage phân biệt rõ `working` vs `waiting · parked: <reason>`; blind `status` trả `Peers: hidden (blind verifier)` | **Đã xác minh ở `29254d5`** (đợt 3) |
| P1 | Đợt 4: xóa `target.verifiedSha` khi rollback `startBatch` (`index.ts`); `workerInstructions(name, brief?, ...)` tùy chọn và `addWorker` truyền `undefined` để tránh lặp `brief` với `admitBrief` (đóng phần còn lại của 4.9) | Có test hồi quy cho rollback `verifiedSha` và không lặp `brief` trong `options.agent.instructions` | **Đã triển khai** (đợt 4; 156/156 pass) |
| P2 | Plan pane đầy đủ (cuộn, sửa, đổi model/thinking; live activity; snapshot chung); publish `@minhtri2710/pi-durable-shared` mới (dry-run / release `pick:` trong `src/levels.ts` khi Cancel, `fallbackModel({ skip })`) | Sửa plan trong pane không cần mở editor ngoài; `pick:` không rò khi Cancel; `pi-swarm` dùng API mới sau khi publish | Chưa làm |
| P2 | Nâng cấp swarm lặp lại thành `pi-workflow` (Rule 10 trong PDF **[Nguồn ngoài / tổng hợp độc lập]**) | Workflow mẫu thay thế được 1 swarm định kỳ | Chưa làm |
| P3 | DM tới 1 worker (kiểu Antigravity), task ownership/dependency, nhiều verifier theo domain, reply-to | Mỗi mục có spec riêng trước khi làm | Chưa làm |

**Ghi chú các hạng mục còn mở sau đợt 4**:
- `4.9`: đã hoàn tất cả hai phần (đảo thứ tự prefix ở đợt 2 và bỏ lặp `brief` giữa `workerInstructions` với `admitBrief` ở đợt 4).
- `4.1`: `plan` không còn resolve hai lần, nhưng `@minhtri2710/pi-durable-shared` bản npm `6.3.0` chưa được publish bản mới (có `resolveLevel({ reserve: false })` / release handle), nên lần resolve đầu vẫn giữ slot `pick:` 2 phút nếu người dùng bấm Cancel.
- Kiểm thử thủ công: TUI thật (board pane, tags `[kind]`/`[ungrounded]`, verification banner, `parked: <reason>`, graph, triage, plan card) vẫn chưa smoke test trong terminal thật.

Ví dụ flow thực tế (đợt 3):

```text
@coordinator [evidence] parser lỗi ở src/a.ts:42, commit 3f2c1ab, check: npm test -- a.test.ts (fail)
@fixer-1     [fix]      sửa src/a.ts:42, commit 9d41e07
@verifier    [review]   kiểm tại SHA 9d41e07 trong checkout sạch: pass
...fixer-1 commit thêm -> SHA đổi -> trạng thái tự chuyển stale trên status/widget/pane
```

Ví dụ UI (đợt 3):

```text
verifier · @9d41e07 · pass
verifier · @9d41e07 · stale → @deadbee
fixer-1  · working · 3m12s · ctx 42% · $0.12
scout    · waiting · parked: awaiting @api schema
```

Quyết định của người dùng: bỏ budget swarm; chi phí vẫn hiện như hiện tại. Khuyến nghị (chưa phải quyết định): chưa làm recursive swarm, hơn 16 worker, cloud VM cho cả đội, model riêng.

## 6. Bằng chứng từ bên ngoài, kinh tế chi phí và giới hạn

### Số liệu định lượng từ YK Sugi / Google Cloud [17] & Flavio Copes [24] [Nguồn ngoài / tổng hợp độc lập]

- **Cấu trúc tác vụ quyết định dấu hiệu quả** (YK Sugi [17], dẫn nghiên cứu Google + MIT và một nghiên cứu 652 coding task năm 2026):
  - *Tách lane độc lập* (finance benchmark): đội agent đạt điểm cao hơn single agent **tới +80,8%**.
  - *Công việc tuần tự phụ thuộc từng bước* (planning benchmark): đội agent **thua từ −39% đến −70%**.
  - *Hai agent sửa code chồng lấn* (652 coding task): tỷ lệ thành công giảm **khoảng −30%** so với một agent làm cả hai.
- **Chi phí thực tế đã đo** (Flavio Copes [24], audit read-only 5 member trên site thật: 3 auditor + 1 verifier + 1 monitor, chạy `gemini-4-hydrogen`, tìm ra lỗi thật ở report #7 và ký duyệt sau 9 phút 42 giây): **tốn khoảng 4–5× quota** của một agent đơn. Tác giả vẫn chọn single agent cho sửa đổi gắn chặt hoặc tác vụ nhỏ.
- **Best-of-N** (YK Sugi [17], dẫn nghiên cứu 2024 trên GitHub issue): tăng từ **15,9%** (1 lần thử) lên **56%** (250 lần thử), nhưng **chỉ tăng tiếp khi có check tự động**; không có check tự động thì chững quanh ~100 lần thử.
- **Team of Reviewers** (YK Sugi [17]): dẫn nghiên cứu năm 1995 cho thấy reviewer phân vai khác nhau tìm thấy **nhiều hơn khoảng ~35% lỗi** so với cùng một checklist.
- **Độ tin cậy câu trả lời** (Theo Browne [25], [26]): trong 1 bản tổng hợp kiến trúc có **10/72 claim sai**, trong khi code review tìm ra 21 lỗi thật, 5 lỗi nhỏ, 0 sai — củng cố lý do cần verifier độc lập + bằng chứng file:line + output lệnh.

### Kinh tế chi phí (Section XI của PDF **[Nguồn ngoài / tổng hợp độc lập]**, minh họa giá list [16], [30])

Bảng minh họa (không phải số đo của local pi-swarm; giả định 1 coordinator Neon + 4 worker Hydrogen + 1 verifier Carbon):

| Thành phần | Token giả định (in / out) | Chi phí không cache | Ghi chú |
| --- | --- | --- | --- |
| Coordinator (Neon $3/$15 mỗi 1M) | 300K / 30K | $1.35 | Sống xuyên suốt, viết ít |
| 4 Workers (Hydrogen $1.50/$7.50 mỗi 1M) | 4 × (600K / 60K) | $5.40 | **Chiếm phần lớn chi phí** (đặc biệt output) |
| Verifier (Carbon $4/$20 mỗi 1M, giá từ 1/12) | 400K / 20K | $2.00 | Đọc diff nhiều, viết verdict ngắn |
| **Tổng (không cache)** | | **$8.75** | |
| 4 Workers (cache read 80%, $0.075/M — giảm 95%) | | $2.66 | Tổng cả đội giảm còn **$6.01** |

3 bài học giữ nguyên bất kể giá model:
1. **Worker output thống trị hóa đơn**: brief chặt và báo cáo ngắn tiết kiệm hơn cả đổi model.
2. **Prefix cache chéo giữa các worker** (đặt `AGENTS.md` và shared rules lên đầu như mục 4.9) có thể cắt mạnh chi phí input khi prefix ổn định vượt ngưỡng cache (Neon implicit cache ≥ 4.096 token [15]).
3. **Đặt model đắt/mạnh ở ghế Verifier**: ghế này đọc nhiều, viết ít, chỉ thức khi được gọi — chi phí biên thấp hơn nhiều so với đặt ở các worker song song.

### Các giới hạn bằng chứng khác

- HF Part 2 [nguồn: bài blog]: nhóm 4 agent trên HiddenBench 60 câu; board dữ kiện trả lời đúng nhiều hơn bỏ phiếu độc lập 10 câu khi dữ kiện chia tách ở mức token cao hơn, và 11 câu khi dùng chung dữ kiện, trên 60 câu mỗi điều kiện với cùng trần token sinh; không phải tỷ lệ 10/11. Đây là gợi ý cho chia sẻ bằng chứng, không phải kết quả coding.
- Ý s³ (học khi nào làm riêng, khi nào đọc, khi nào chia sẻ) là hướng nghiên cứu huấn luyện swarm, không phải kết quả của extension này.
- HF Part 1: 6,6% lên 82,3% và giảm 37,4% token là chỉ số huấn luyện trên bài xếp số, **không phải coding** và không suy ra được cho pi-swarm.
- "4 agent nhanh khoảng 2 lần, tốn khoảng 2 lần token" chỉ là ước lượng từ scaling, không phải SLA (thực tế Copes đo 4–5× quota [24]).
- Chưa có số đo nào cho pi-swarm local. Không khẳng định hiệu quả khi chưa đo (xem mục 7).

## 7. Benchmark đề xuất (pi-evals)

Cùng task, cùng model, cùng điều kiện cho mọi cấu hình; kiểm tra kết quả bằng cách độc lập (không dựa vào lời agent).

| Cấu hình | Mô tả |
| --- | --- |
| A | Solo |
| B | Solo cùng ngân sách token với swarm |
| C | Teamwork độc lập |
| D | Swarm hiện tại |
| E | Swarm + chia sẻ bằng chứng |
| F | E + verification siết chặt (blind đã sửa ở 4.2) |

Cấu hình A–F dùng cùng model để so sánh sạch. Thí nghiệm verifier khác họ model là thí nghiệm riêng, đổi đúng một biến, không trộn vào bảng này.

Chỉ số: success; false completion (báo xong nhưng kiểm độc lập không đạt); time-to-verified; tokens trên mỗi success; idle; duplicate work; số vòng fix; handoff hữu ích.

Tiêu chí nghiệm thu benchmark: mỗi cấu hình chạy đủ số lần lặp đã định trước, chỉ số ghi ở tệp kết quả, và báo cáo nêu rõ mẫu nhỏ nếu có. Kết luận chỉ được nêu theo số đo.

## 8. Phụ lục: sự cố pi-factory (tách biệt với pi-swarm)

Lần chạy pi-teamwork ngày 19/12/2026 [Đã quan sát, phiên trước]:

- Dừng ở bước setup npm trong Gondolin; log có 35 lỗi fetch (`ETIMEDOUT`, `FETCH_ERROR`, `EAI_AGAIN`).
- PID mất, nhưng row trong DB vẫn `running` và clone vẫn còn. `reapRuns` (`pi-factory/runner.ts`) đánh dấu `interrupted` khi được gọi lúc đọc; nó không tự dọn clone.
- `runner.ts` ghi counters ở cuối, nên các số 0 **không** chứng minh chưa setup.
- 6.2.0 và 6.3.0 là phiên bản `@minhtri2710/pi-durable-shared` do process Pi trên host nạp, không phải npm (log guest ghi npm 11.11.0). Cache ở `/scratch/home/.npm` thay vì `/tmp/npm-cache` chỉ là dấu hiệu process còn nạp 6.2.0 thay vì 6.3.0 (giới hạn 4 socket, 5 retries) [Suy luận]; không chứng minh vì sao tiến trình thoát.
- 13 definitions validate pass; chưa chạy lại, chưa sửa factory. Audit độc lập (`@ext-auditor-core`, #9) đã xác nhận khớp từng dòng cho các mục trên (`pi-factory/runner.ts:71-76,196,214,291,293`, `store.ts:11-12`, và bản npm copy `@minhtri2710/pi-durable-shared@6.3.0` trùng khớp `dist/` local).
- Kiến nghị [Đề xuất]: checkpoint trạng thái và cleanup clone an toàn (giữ clone cho đến khi người dùng xác nhận; lưu ý `runner.ts:291` hiện xóa trong `finally`, nhưng SIGKILL bỏ qua `finally` và để rò clone không có path trong DB); đánh dấu row chết đã có qua `reapRuns`; thêm migrate `ALTER TABLE` trước khi đổi schema (`store.ts:10,25` đang `DROP TABLE`).

## 9. Nguồn

### Nguồn chính của hệ sinh thái & pi-swarm
- https://github.com/huggingface/pi-swarm
- https://capy.ai/blog/introducing-capy-swarms
- https://www.philschmid.de/what-are-agent-swarms (bài blog, không phải repo)
- https://antigravity.google/docs/swarm
- https://huggingface.co/blog/training-swarms
- https://huggingface.co/blog/training-swarms-part-2
- https://arxiv.org/abs/2611.08615
- https://www.tobyord.com/writing/swarm-scaling

### Tài liệu tổng hợp PDF [Nguồn ngoài / tổng hợp độc lập]
- *Gemini 4 Neon: AI Agents Swarms — A Practitioner's Blueprint for /swarm, Orchestrator, and Multi-Agent Teams in Google Antigravity* (`gemini-4-neon-ai-agents-swarms.pdf`, bản tổng hợp độc lập ngày 26/11/2026; trang 16 xác nhận không liên kết hay được Google LLC bảo trợ).
- Các nguồn gốc được trích dẫn lại từ PDF (số mục giữ theo PDF):
  - **[1]–[3]** Google Antigravity Blog: Carbon & `/swarm` (10/11/2026), Hydrogen & Orchestrator (12/11/2026), Neon (18/11/2026).
  - **[4]–[11]** Google Antigravity Docs: `/swarm` [4], *Build a playable 3D browser world* [5], *How AI agents work* [6], *Models: Orchestrator* [7], `/boost` [8], `/teamwork` [9], `/run-workflow` [10], *Subagents* [11].
  - **[12]** J. O'Reilly, *Leveling up game development for a good cause* (`/grill-me → /swarm`), Antigravity Blog, 24/11/2026.
  - **[15]–[16], [30]** Google Cloud Gemini 4 Neon developer guide (implicit cache ≥ 4.096 token), Gemini API changelog, Vertex AI pricing (chụp ngày 25/11/2026).
  - **[17]** Y. Sugi (Google Cloud), *"5 agent orchestration patterns backed by research"*, X, 19/11/2026.
  - **[18]** T. Schepers, *A Practitioner's Cheat Sheet to Multi-Agent Workflows in Google Antigravity*, Medium, 14/11/2026.
  - **[24]** F. Copes, *Antigravity /swarm*, flaviocopes.com, 25/11/2026.
  - **[25]–[26]** F. Copes & T. Browne (`@theo`), Gemini 4 Neon review & ts-rust `/swarm` run, 11/2026.
  - **[29]** Agent Development Kit (ADK 2.0), *Graph-based agent workflows* & *Parallel worker mode* (`adk.dev/graphs`).
