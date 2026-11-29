# Đặc tả Thiết kế: Tích hợp CSP Backtracking, Kiểm thử Tái lập, Benchmark 3 Chiều & Chuẩn hóa Báo cáo SchedUED

- **Ngày tạo**: 29/11/2026
- **Trạng thái**: Chờ duyệt Spec (Pending Spec Review)
- **Tác giả**: Antigravity & Trương Công Quảng Đại (24CNTT3)
- **Dự án**: SchedUED (`Web_Do_An` — `https://github.com/Namnoname101/Web`)
- **Tham chiếu đánh giá**: Bảng đánh giá tiến độ `14/11/2026` và `28/11/2026` (`Đánh giá tiến độ đồ án - 2026-11-28_07-07`)

---

## 1. Mục tiêu & Phạm vi (Goals & Scope)

### 1.1 Mục tiêu
Khắc phục triệt để toàn bộ nhận xét về thuật toán, kiểm thử tái lập, tích hợp web và quy cách báo cáo từ các kỳ rà soát `14/11/2026` và `28/11/2026`:
1. **Tích hợp thuật toán CSP + Backtracking vào hệ thống web thực tế (`Web_Do_An`)**: Thay thế bản Greedy cũ trong [planner.ts](file:///e:/Du%20An/Web_Do_An/apps/api/src/modules/scheduling/planner.ts) bằng bản CSP + Backtracking nâng cấp, giữ nguyên hợp đồng giao tiếp với `SchedulingService` và giao diện `Planner.tsx`.
2. **Khắc phục lỗi học thuật & thêm đối chứng Basic vs Heuristic Backtracking**:
   - Sửa hàm tính điểm từ cộng theo *block* sang cộng theo *task* duy nhất, bổ sung hàm điểm ràng buộc mềm `Score(S)`.
   - Thêm chiến lược `BASIC_BACKTRACKING` (không MRV động, không Forward Checking) để đối chứng 3 chiều: `Greedy` vs `Basic Backtracking` vs `Heuristic Backtracking (MRV + Forward Checking)`.
   - Diễn giải chính xác cơ chế Priority-first + MRV trong nhóm ưu tiên và điều kiện dừng nghiệm đầy đủ đầu tiên / chốt chặn `maxBacktracks` (không tuyên bố tối ưu toàn cục).
3. **Bổ sung đầy đủ kiểm thử tái lập (`31+` ca)**: Tạo lại `adversarial.test.ts` (12 ca) và `challenger2.test.ts` (5 ca) khớp với nhật ký `test-evidence.log`, đồng bộ `planner.test.ts` (14 ca `U1–U13` + phản ví dụ) và bổ sung unit test cho `BASIC_BACKTRACKING` + `Score(S)` theo task.
4. **Benchmark đa hạt giống & phân bố độ trễ**: Thực nghiệm T1–T5 (`5/10/20/35/50` tác vụ) kèm đa hạt giống (10 seed/mức) và kịch bản vô nghiệm/quá tải; thống kê `min`, `p50` (median), `p95`, `max`, `mean`, `backtracks`, `Score(S)` vào JSON.
5. **Xác minh tích hợp Web + Deploy Live & Chuẩn hóa Báo cáo DOCX**: Chạy pass `typecheck`, unit, integration, build, smoke/E2E luồng lập lịch; push `main` để auto-deploy lên `https://sched-ued.fly.dev/`; xuất lại `BaoCaoTienDo_TuanKy_TruongCongQuangDai.docx` chuẩn **Times New Roman 13**, lề A4 `3/2/3/2 cm`, số liệu khớp 100% JSON/log mới.

### 1.2 Giới hạn phạm vi (Scope Boundaries)
- **Không** thay đổi schema Prisma hay phá vỡ giao diện `Planner.tsx`, `SchedulingService`, `event-changes.ts`.
- **Không** đổi thứ tự ưu tiên ngoài `HIGH → MEDIUM → LOW` để bảo toàn invariant `U3` và cam kết trên UI hiện hành.
- **Không** sửa đổi mã nguồn các phân hệ không liên quan (UED scraper, Outlook, Study Rooms, Chat), trừ khi cần thiết cho E2E/build pass.

---

## 2. Thiết kế Thuật toán Lõi (`apps/api/src/modules/scheduling/planner.ts`)

### 2.1 Giao diện hàm & Kiểu dữ liệu (Backward-Compatible)
Giữ nguyên các export hiện hành (`Interval`, `PlanningTask`, `PlanningSettings`, `PlanBlock`, `UnscheduledTask`, `Plan`, `clock`, `validateSettings`, `allowedWindows`, `bufferBetween`, `overlaps`, `conflicts`, `freeWindows`, `buildPlan`) và bổ sung:

```ts
export type PlanningStrategy = 'BACKTRACKING' | 'BASIC_BACKTRACKING' | 'GREEDY';

export interface PlanningOptions {
  strategy?: PlanningStrategy;
  maxBacktracks?: number;
}

export interface ScheduleScoreBreakdown {
  scheduledTaskCount: number;
  priorityScore: number; // HIGH=1000, MEDIUM=100, LOW=10 — counted ONCE per task
  softScore: number;     // Bounded soft constraint quality Score(S)
  fragmentCount: number; // Total split blocks beyond 1 per scheduled task
  largeGapCount: number; // Same-day idle gaps > 60m inside active windows
  longStreakCount: number; // Unbroken study runs > 120m without >=10m break
}
```

- `buildPlan(input, options = { strategy: 'BACKTRACKING' })` trả về `{ blocks, unscheduled, backtracks? }`.
- Export thêm `buildPlanGreedy(input)`, `buildPlanBasicBacktracking(input, options)`, `buildPlanBacktracking(input, options)` và `evaluateScheduleScore(tasks, assignedTaskIds, blocks, settings)`.

### 2.2 Hàm mục tiêu theo Task & Ràng buộc mềm `Score(S)`
Để sửa triệt để lỗi cộng điểm lặp theo block ở bản `05/11`:
1. **Điểm ưu tiên tính theo nhiệm vụ (`priorityScore`)**: Duyệt `assignedTaskIds` (tập ID duy nhất, không duyệt mảng `blocks`). Mỗi nhiệm vụ xếp trọn vẹn đóng góp đúng 1 lần trọng số (`HIGH: 1000`, `MEDIUM: 100`, `LOW: 10`).
2. **Hàm chất lượng ràng buộc mềm (`softScore`)**:
   - Phạt phân mảnh (`-1.5 * fragmentCount`): ưu tiên lịch ít mảnh ghép hơn.
   - Phạt khoảng trống lớn (`-0.5 * largeGapCount`): đếm số khoảng trống `> 60` phút giữa các block học liên tiếp trong cùng một phiên hoạt động trong ngày.
   - Phạt chuỗi quá dài không nghỉ (`-1.0 * longStreakCount`): đếm số lần tổng thời lượng liên tiếp `> 120` phút mà khoảng cách giữa 2 block `< 10` phút.
   - Thưởng hoàn thành sớm (`+0.5 * avgSlackRatio`): tỷ lệ thời gian còn dư trước deadline, giúp ưu tiên xếp sớm hơn khi các tiêu chí trên bằng nhau.
3. **So sánh thứ tự từ điển (Lexicographic Objective)**:
   Một phương án `A` tốt hơn `B` khi và chỉ khi:
   - `A.scheduledTaskCount > B.scheduledTaskCount` (tối đa hóa số nhiệm vụ xếp trọn — Max-CSP), hoặc
   - cùng `scheduledTaskCount` và `A.priorityScore > B.priorityScore`, hoặc
   - cùng `scheduledTaskCount` và `priorityScore` và `A.softScore > B.softScore`.

### 2.3 Ba chiến lược đối chứng
1. **`GREEDY` (`buildPlanGreedy`)**: Sắp xếp tĩnh `Priority → Deadline → createdAt → id`; mỗi nhiệm vụ lấy các slot rảnh sớm nhất; không quay lui khi nhiệm vụ sau bị chèn ép.
2. **`BASIC_BACKTRACKING` (`buildPlanBasicBacktracking`)**:
   - Thứ tự biến **tĩnh** cố định trước khi đệ quy (`Priority → Deadline → createdAt → id`).
   - Không tính lại miền giá trị để sắp xếp MRV động; không có Forward Checking hay cắt tỉa cận trên nhánh.
   - Thử từng phương án trong miền sinh tại thời điểm hiện tại, quay lui hoàn nguyên `occupied`/`assigned`/`assignedTaskIds`, giới hạn bởi `maxBacktracks` (mặc định `2000`), lưu `bestAssigned` theo hàm mục tiêu từ điển.
3. **`BACKTRACKING` (`buildPlanBacktracking` — Heuristic CSP)**:
   - **Chọn biến (Priority-tiered MRV)**: Phân tầng theo `Priority` (`HIGH > MEDIUM > LOW`) để giữ invariant `U3`; *bên trong cùng mức ưu tiên*, áp dụng **MRV** (`|D(x)|` nhỏ nhất trước), phá hòa bằng `Deadline (EDF) → remaining giảm dần → createdAt → id`.
   - **Chọn giá trị (EDF)**: Sắp xếp các phương án ứng viên theo `startTime` tăng dần.
   - **Forward Checking & Branch-and-Bound**: Sau mỗi phép gán, tính lại miền hợp lệ của các biến chưa gán; cắt tỉa ngay khi không còn biến khả thi hoặc cận trên `assignedTaskIds.size + schedulable.length < bestScheduledCount`.
   - **Điều kiện dừng & Tính trung thực**: Dừng ngay khi gán trọn toàn bộ `activeTasks` (`assignedTaskIds.size === activeTasks.length`) hoặc khi `backtrackCount >= maxBacktracks`. Giải thuật là **satisficing first-complete / bounded Max-CSP**, không khẳng định tối ưu toàn cục về ràng buộc mềm.

---

## 3. Bộ Kiểm thử & Tái lập (`apps/api/tests/unit/`)

1. **`planner.test.ts` (14 ca chuẩn hóa + ca kiểm chứng mới)**:
   - Giữ toàn bộ `U1–U13` + `counterexample` (`Greedy` thất bại, `Backtracking` thành công).
   - Bổ sung kiểm thử xác minh: (a) `BASIC_BACKTRACKING` giải được phản ví dụ nhưng tốn nhiều bước quay lui/không có FC so với heuristic; (b) `evaluateScheduleScore` tính điểm ưu tiên đúng 1 lần/task kể cả khi task chia 3 block; (c) ràng buộc mềm ưu tiên ít phân mảnh hơn.
2. **`adversarial.test.ts` (12 ca khớp `test-evidence.log`)**:
   - *Challenge 1 (4 ca)*: `1.1` (4-task cascading deadline inversion), `1.1-working` (2-task counterexample), `1.2` (boundary deadline clipping), `1.3` (overconstrained Max-CSP prioritizes higher priority).
   - *Challenge 2 (3 ca)*: `2.1` (multi-location sequence with travel buffers), `2.2` (occupied interval sandwich narrower than buffer + duration), `2.3` (same normalized location eliminates travel buffer).
   - *Challenge 3 (4 ca)*: `3.1` (70m -> 40m + 30m anti-tail), `3.2` (85m -> 55m + 30m anti-tail), `3.3` (50m cannot split into two 30m slots), `3.4` (unsplittable task never broken across slots).
   - *Adversarial Stress Harness (1 ca)*: 30 bộ sinh ngẫu nhiên có seed cố định, kiểm tra 0 vi phạm ràng buộc cứng (active hours, break, deadline, minBlock, travel buffer, no overlaps, non-split integrity).
3. **`challenger2.test.ts` (5 ca khớp `test-evidence.log`)**:
   - Tính chân thực toán học của ca phản ví dụ (Greedy thất bại xác định, Backtracking đạt 100%).
   - Quá tải `10` nhiệm vụ tổng `15h` trong khung `8h` (`480` phút) — kiểm chứng Max-CSP fallback và bảo toàn tính hợp lệ.
   - Tuân thủ nghiêm ngặt `maxBacktracks` qua các mức `0, 10, 50, 100, 2000`.
   - Stress test đệ quy sâu và ổn định bộ nhớ với `30` nhiệm vụ cạnh tranh.
   - Dispatcher `buildPlan()` mặc định `BACKTRACKING` và hỗ trợ chuyển `BASIC_BACKTRACKING` / `GREEDY`.
4. **Kiểm thử tích hợp & E2E Web**:
   - Chạy lại toàn bộ unit test (`apps/api` + `apps/web`), `npm run typecheck`, `npm run test:integration`, `npm run build`, `node scripts/smoke-production.mjs`.
   - Chạy Playwright kiểm chứng luồng lập lịch web end-to-end (`calendar-planner` / tạo task → tạo đề xuất từ CSP planner → chấp nhận → hiển thị trên lịch) và cập nhật nếu selector/tab E2E cũ bị lệch hoặc tạo spec kiểm chứng luồng Planner mới để có ảnh chụp màn hình/log xác thực.

---

## 4. Benchmark Đa Hạt Giống & Phân Bố Độ Trễ

Tạo kịch bản `apps/api/scripts/benchmark-csp.ts` (kèm script `npm run benchmark:csp --workspace @personal-schedule/api`) xuất kết quả ra `docs/evidence/benchmark-results.json`:
1. **Phần A — Bộ chuẩn xác định T1–T5 (`5, 10, 20, 35, 50` nhiệm vụ)**:
   - Chạy 3 warm-up + 20 lượt đo cho cả 3 chiến lược: `GREEDY`, `BASIC_BACKTRACKING`, `BACKTRACKING`.
   - Thống kê cho từng thuật toán ở mỗi mức tải: `mean_ms`, `min_ms`, `p50_ms`, `p95_ms`, `max_ms`, `success_rate_pct`, `scheduled_tasks`, `total_blocks`, `backtracks`, `priority_score`, `soft_score`.
2. **Phần B — Bộ đa hạt giống & tình huống khó (`10 seeds` cho các mức khả thi chặt & quá tải vô nghiệm)**:
   - Mỗi seed tạo bộ task với deadline đan xen, vị trí khác nhau và hỗn hợp `isSplittable`.
   - Báo cáo tỷ lệ thành công trung bình, độ lệch/phân vị độ trễ và số ca mà `BACKTRACKING` giải tốt hơn `GREEDY` hoặc giảm `backtracks` mạnh so với `BASIC_BACKTRACKING`.
3. **Nguyên tắc số liệu**: Tuyệt đối không suy rộng giá trị trung bình thành cam kết độ trễ mọi lượt `< 650 ms`; luôn báo cáo `p95` và `max` quan sát được cùng cấu hình Node/CPU/OS cụ thể.

---

## 5. Báo cáo DOCX, Deploy Live & Gói Nộp Drive

1. **Git Commit, Push & Auto-Deploy Fly.io**:
   - Commit toàn bộ thay đổi trên `main`, push lên `origin/main` để `.github/workflows/deploy.yml` triển khai lên `https://sched-ued.fly.dev/`.
   - Kiểm tra `/api/v1/ready` và luồng web live sau deploy.
2. **Chuẩn hóa Báo cáo DOCX (`docs/BaoCaoTienDo_TuanKy_TruongCongQuangDai.docx`)**:
   - Giữ khổ giấy A4, lề `Trên 3 cm – Dưới 2 cm – Trái 3 cm – Phải 2 cm`.
   - **100% Times New Roman 13pt** cho toàn bộ thân bài, danh sách và toàn bộ ô bảng; tiêu đề phân cấp rõ ràng; khối code/cấu trúc dùng `Consolas 10.5pt` dễ đọc; kiểm tra tự động XML không còn run `11.5pt`, `12pt`, `13.5pt` lạc trong thân/bảng.
   - Nội dung cập nhật đồng bộ 100% với mã nguồn & kết quả thực tế:
     - Giải thích đúng `Priority` trước → `MRV` trong nhóm ưu tiên, `Score(S)` tính 1 lần/task + ràng buộc mềm, dừng ở nghiệm đầy đủ đầu tiên / `maxBacktracks`.
     - Bảng đối chứng **3 thuật toán** (`Greedy` vs `Basic Backtracking` vs `Heuristic Backtracking`) trên T1–T5 + bảng đa hạt giống kèm `min / p50 / p95 / max`.
     - Bảng tóm tắt kiểm thử tự động `31+` ca từ file log mới chạy.
     - Phần II phản ánh đủ các phân hệ web hiện tại (9 màn hình, tích hợp live trên `https://sched-ued.fly.dev/`) kèm ảnh chụp màn hình demo thực tế.
     - Phần III cập nhật cấu trúc monorepo `Namnoname101/Web` và link commit thực tế.
     - Phần IV giải trình minh bạch tình trạng tiến độ/hạn, không ghi kế hoạch gia hạn chưa duyệt.
3. **Gói bổ sung sẵn sàng cho Google Drive (`docs/drive-supplement/`)**:
   - Đóng gói đúng phần bổ sung/cập nhật theo yêu cầu cô (`adversarial.test.ts`, `challenger2.test.ts`, `planner.ts`, `benchmark-csp.ts`, `benchmark-results.json`, `test-evidence.log`, `package.json`, `package-lock.json`, `README.md`, `BaoCaoTienDo_TuanKy_TruongCongQuangDai.docx` và ảnh/log demo web), kèm hướng dẫn 1 lệnh cài đặt & chạy tái lập độc lập.

---

## 6. Tiêu chí nghiệm thu (Acceptance Criteria)
1. `npm run typecheck`, `npm test`, `npm run test:integration`, `npm run build`, `node scripts/smoke-production.mjs` đều đạt exit code `0`.
2. Đủ `planner.test.ts` (`14+` ca), `adversarial.test.ts` (`12` ca), `challenger2.test.ts` (`5+` ca) chạy pass 100% và xuất log tái lập sạch.
3. `benchmark-csp.ts` chạy tạo `benchmark-results.json` hợp lệ với số liệu 3 thuật toán + phân vị `min/p50/p95/max` + đa hạt giống.
4. Báo cáo `.docx` vượt qua kiểm tra XML tự động (A4, lề `3/2/3/2 cm`, thân/bảng đồng nhất TNR 13pt, số liệu khớp 100% JSON mới).
5. Code được commit & push lên `origin/main`, kiểm tra `https://sched-ued.fly.dev/api/v1/ready` trả `ready` và giao diện web hoạt động bình thường.
