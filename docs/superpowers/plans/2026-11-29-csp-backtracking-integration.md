# Tích hợp CSP Backtracking, Kiểm thử Tái lập, Benchmark 3 Chiều & Báo cáo SchedUED Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Tích hợp thuật toán CSP Backtracking nâng cấp (sửa `Score(S)` theo task, bổ sung `BASIC_BACKTRACKING` đối chứng, khôi phục đủ `adversarial.test.ts` + `challenger2.test.ts`), chạy benchmark 3 chiều đa hạt giống kèm phân vị độ trễ, xác minh tích hợp web + deploy live lên Fly.io, và xuất lại báo cáo DOCX chuẩn TNR 13.

**Architecture:** Mở rộng module thuần [planner.ts](file:///e:/Du%20An/Web_Do_An/apps/api/src/modules/scheduling/planner.ts) giữ nguyên API tương thích ngược với `SchedulingService` và `Planner.tsx`. Tách rõ 3 chiến lược (`GREEDY`, `BASIC_BACKTRACKING`, `BACKTRACKING` với Priority-tiered MRV + Forward Checking) và hàm đánh giá `evaluateScheduleScore` tách bạch điểm nhiệm vụ và ràng buộc mềm `Score(S)`, sau đó kiểm chứng bằng Vitest, benchmark CLI, Playwright E2E và XML audit cho DOCX.

**Tech Stack:** TypeScript 5.9, Node.js 24, Vitest 4, Playwright, date-fns / date-fns-tz, Express, Prisma / PostgreSQL, Python (`python-docx`, `matplotlib`).

**Spec:** [docs/superpowers/specs/2026-11-29-csp-backtracking-integration-design.md](file:///e:/Du%20An/Web_Do_An/docs/superpowers/specs/2026-11-29-csp-backtracking-integration-design.md)

## Global Constraints

- Bảo toàn toàn bộ export & signature cũ của `planner.ts` (`allowedWindows`, `conflicts`, `buildPlan`, `Plan`, `PlanBlock`, `Interval`, `PlanningSettings`, `PlanningTask`, `UnscheduledTask`) và invariant `U1–U13`.
- Giữ thứ tự ưu tiên ngoài `HIGH > MEDIUM > LOW` (`U3` và UI `Planner.tsx`); MRV chỉ áp dụng trong cùng nhóm ưu tiên.
- Không sửa schema Prisma hay các module UED/Outlook/StudyRooms/Chat.
- `Score(S)` tính trọng số ưu tiên đúng **1 lần mỗi task** trong `assignedTaskIds`, không nhân theo số block.
- Mọi báo cáo thời gian phải kèm phân vị `min / p50 / p95 / max` và cấu hình máy thực tế; không suy rộng mean thành giới hạn mọi lượt.
- DOCX bắt buộc khổ A4, lề `3 / 2 / 3 / 2 cm`, thân bài & toàn bộ bảng **100% Times New Roman 13pt**.
- Không commit `docs/schedued-system-report.html` và `docs/workflow-presentation.html`.

## Review Focus

1. **Cộng điểm lặp theo số block chia nhỏ:** Một task `LOW` chia 4 mảnh trong `05/11` từng đạt `40 > 10` (thậm chí đè điểm nếu không cẩn thận); Task 1 phải kiểm chứng trực tiếp trường hợp task chia 3 mảnh chỉ được cộng trọng số 1 lần + bị trừ phạt phân mảnh.
2. **Đảo thứ tự `U3` khi trộn Priority với MRV:** Nếu MRV chạy trước `priority`, task `LOW` deadline gần (`10:00`) bị xếp trước `HIGH` deadline xa (`22:00`), làm hỏng `U3`; Task 1 kiểm chứng rõ Priority-first + MRV trong nhóm vẫn qua trọn `U1–U13` và phản ví dụ.
3. **Bùng nổ đệ quy ở `BASIC_BACKTRACKING` và Stress 30 task:** Thiếu pruning/FC dễ treo ở 30 task quá tải; Task 1 & Task 2 phải kiểm tra `maxBacktracks` được tuân thủ nghiêm ngặt (`0, 10, 50, 100, 2000`) trên cả `BASIC_BACKTRACKING` và `BACKTRACKING`.
4. **Fuzzing không xác định làm test flaky:** `adversarial.test.ts` (30 lượt fuzzing) dùng PRNG có seed cố định (`mulberry32`) để tái lập 100% trên mọi máy chấm.
5. **Lệch số liệu hoặc font ẩn trong DOCX:** Task 5 dùng script kiểm tra XML tự động quét mọi `<w:rPr>` trong thân bài và bảng để đảm bảo `0` run lạc cỡ chữ `11.5 / 12 / 13.5` và đối chiếu tự động từng con số với `benchmark-results.json`.

---

### Task 1: Nâng cấp Thuật toán Lõi CSP (`planner.ts`) & Unit Tests (`planner.test.ts`)

**Files:**
- Modify: `apps/api/src/modules/scheduling/planner.ts`
- Modify: `apps/api/tests/unit/planner.test.ts`

**Interfaces:**
- Produces in `apps/api/src/modules/scheduling/planner.ts`:
  - `export type PlanningStrategy = 'BACKTRACKING' | 'BASIC_BACKTRACKING' | 'GREEDY';`
  - `export interface PlanningOptions { strategy?: PlanningStrategy; maxBacktracks?: number; }`
  - `export interface ScheduleScoreBreakdown { scheduledTaskCount: number; priorityScore: number; softScore: number; fragmentCount: number; largeGapCount: number; longStreakCount: number; }`
  - `export function evaluateScheduleScore(tasks: PlanningTask[], assignedTaskIds: Set<string>, blocks: PlanBlock[], settings: PlanningSettings): ScheduleScoreBreakdown`
  - `export function buildPlanGreedy(input: BuildPlanInput): Plan`
  - `export function buildPlanBasicBacktracking(input: BuildPlanInput, options?: { maxBacktracks?: number }): Plan`
  - `export function buildPlanBacktracking(input: BuildPlanInput, options?: { maxBacktracks?: number }): Plan`
  - `export function buildPlan(input: BuildPlanInput, options?: PlanningOptions): Plan`

- [ ] **Step 1: Write failing tests in `apps/api/tests/unit/planner.test.ts`**

Giữ nguyên `U1–U13` (khớp nhãn `U1:`..`U13:` và `counterexample`), bổ sung:

```ts
  it('U14: BASIC_BACKTRACKING resolves counterexample without MRV or forward checking', () => {
    const result = buildPlan(
      { user, from: at('08:00'), to: at('10:00'), tasks: [
        task('task-flexible', 60, { priority: 'HIGH', deadline: at('10:00'), isSplittable: false }),
        task('task-tight', 60, { priority: 'MEDIUM', deadline: at('09:00'), isSplittable: false }),
      ], occupied: [], existingBlocks: [] },
      { strategy: 'BASIC_BACKTRACKING' },
    );
    expect(result.blocks).toHaveLength(2);
    expect(result.unscheduled).toHaveLength(0);
    expect(result.backtracks).toBeGreaterThanOrEqual(1);
  });

  it('U15: evaluateScheduleScore counts priority once per unique task and scores soft quality', () => {
    const tLow = task('low-split', 90, { priority: 'LOW', deadline: at('22:00') });
    const tHigh = task('high-whole', 90, { priority: 'HIGH', deadline: at('22:00') });
    const splitBlocks = [
      { taskId: 'low-split', taskTitle: 'low', startTime: at('07:00'), endTime: at('07:30'), location: null },
      { taskId: 'low-split', taskTitle: 'low', startTime: at('08:00'), endTime: at('08:30'), location: null },
      { taskId: 'low-split', taskTitle: 'low', startTime: at('10:30'), endTime: at('11:00'), location: null },
    ];
    const wholeBlocks = [
      { taskId: 'low-split', taskTitle: 'low', startTime: at('07:00'), endTime: at('08:30'), location: null },
    ];
    const splitScore = evaluateScheduleScore([tLow, tHigh], new Set(['low-split']), splitBlocks, user);
    const wholeScore = evaluateScheduleScore([tLow, tHigh], new Set(['low-split']), wholeBlocks, user);
    expect(splitScore.priorityScore).toBe(10);
    expect(wholeScore.priorityScore).toBe(10);
    expect(splitScore.fragmentCount).toBe(2);
    expect(wholeScore.fragmentCount).toBe(0);
    expect(wholeScore.softScore).toBeGreaterThan(splitScore.softScore);
  });
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run apps/api/tests/unit/planner.test.ts` (từ `apps/api`: `npx vitest run tests/unit/planner.test.ts`)
Expected: FAIL — `evaluateScheduleScore` / `BASIC_BACKTRACKING` chưa tồn tại.

- [ ] **Step 3: Implement upgraded CSP planner in `apps/api/src/modules/scheduling/planner.ts`**

Port phần lõi CSP từ bản `05/11` (giữ nguyên `allowedWindows`, `bufferBetween`, `overlaps`, `conflicts`, `freeWindows`, `getCandidateValues`) và nâng cấp:
1. `evaluateScheduleScore`:
   - `priorityScore`: tổng trọng số (`HIGH: 1000`, `MEDIUM: 100`, `LOW: 10`) duyệt qua `assignedTaskIds` (mỗi task 1 lần).
   - `fragmentCount = blocks.length - assignedTaskIds.size`.
   - `largeGapCount`: sắp xếp `blocks` theo `startTime`; trên cùng ngày địa phương (`formatInTimeZone(..., 'yyyy-MM-dd')`), nếu khoảng trống giữa 2 block liên tiếp `> 60` phút và không chứa giờ nghỉ trưa (`breakStart..breakEnd`) thì tăng `largeGapCount`.
   - `longStreakCount`: gom các block liên tiếp có khoảng cách `< 10` phút; nếu tổng thời lượng chuỗi `> 120` phút thì tăng `longStreakCount`.
   - `slackBonus`: trung bình `(task.deadline - lastBlockEnd) / Math.max(1, task.deadline - from)` nhân `0.5`.
   - `softScore = Number((-1.5 * fragmentCount - 0.5 * largeGapCount - 1.0 * longStreakCount + slackBonus).toFixed(4))`.
2. Hàm so sánh `isBetterSchedule(cand, best)`: so sánh từ điển `(scheduledTaskCount, priorityScore, softScore)`.
3. `buildPlanBasicBacktracking(input, options)`:
   - Sắp xếp tĩnh `candidateTasks` một lần theo `priority → deadline → createdAt → id` (bỏ `getCandidateValues` pre-filter hoặc giữ lọc task 0 slot ban đầu để nhất quán `INSUFFICIENT_TIME`, không dùng MRV động và không dùng Forward Checking/Branch-and-Bound trong đệ quy).
   - Đệ quy tuần tự `idx = 0..n-1`: thử gán một giá trị từ `getCandidateValues(item, occupied)`, hoặc nhánh bỏ qua item (để vẫn tìm được lịch Max-CSP nếu item trước không ghép vừa với item sau), dừng ngay khi `assignedTaskIds.size === activeTasks.length` hoặc `backtrackCount >= maxBacktracks`.
4. `buildPlanBacktracking(input, options)`:
   - Priority-tiered MRV (`priority → |D(x)| → deadline → remaining DESC → createdAt → id`), Forward Checking + upper-bound pruning (`assignedTaskIds.size + schedulable.length < bestScheduledCount`), EDF value ordering, state restoration, `isBetterSchedule` dùng `evaluateScheduleScore`.
   - Ghi comment rõ ràng: dừng tại nghiệm đầy đủ đầu tiên hoặc khi đạt `maxBacktracks`, không khẳng định tối ưu toàn cục về `softScore`.
5. `buildPlan(input, options)`: dispatch `'GREEDY' | 'BASIC_BACKTRACKING' | 'BACKTRACKING'` (mặc định `'BACKTRACKING'`).

- [ ] **Step 4: Run test to verify it passes**

Run: `npm test --workspace @personal-schedule/api -- tests/unit/planner.test.ts`
Expected: PASS (16/16 tests pass).

- [ ] **Step 5: Commit**

```bash
git add apps/api/src/modules/scheduling/planner.ts apps/api/tests/unit/planner.test.ts
git commit -m "feat(scheduling): integrate CSP backtracking with task-level Score(S) and basic baseline"
```

---

### Task 2: Khôi phục Đầy đủ `adversarial.test.ts` (12 ca) và `challenger2.test.ts` (5 ca)

**Files:**
- Create: `apps/api/tests/unit/adversarial.test.ts`
- Create: `apps/api/tests/unit/challenger2.test.ts`
- Create: `docs/evidence/test-evidence.log`

**Interfaces:**
- Consumes from `../../src/modules/scheduling/planner.js`: `buildPlan`, `buildPlanBacktracking`, `buildPlanBasicBacktracking`, `buildPlanGreedy`, `conflicts`, `overlaps`, `allowedWindows`, `type PlanningSettings`, `type PlanningTask`, `type Interval`, `type Plan`.

- [ ] **Step 1: Write `apps/api/tests/unit/adversarial.test.ts` (12 test cases)**

Viết đủ 4 `describe` và đúng 12 ca kiểm thử khớp tên theo `test-evidence.log`:
- `Challenge 1: Tight Horizon with Competing Tasks & Strict Deadlines`:
  - `1.1: 4-task cascading deadline inversion where greedy fails but backtracking succeeds 100%` (4 task cạnh tranh trong 4 slot 60p khiến Greedy lỡ ít nhất 1 task, Backtracking đạt 4/4 `unscheduled = []`).
  - `1.1-working: 2-task competing deadline inversion succeeds in backtracking (counterexample baseline)`
  - `1.2: Boundary deadline enforcement: tasks with deadlines clipping slot boundaries`
  - `1.3: Overconstrained Max-CSP fallback prioritizes higher priority tasks`
- `Challenge 2: Travel Time Buffer Stress Test`:
  - `2.1: Multi-location sequence with travel buffers between different venues`
  - `2.2: Occupied interval sandwich: task cannot squeeze into gap narrower than travel buffer + duration`
  - `2.3: Same location eliminates travel buffer across occupied intervals`
- `Challenge 3: Anti-Tail & minBlock Enforcement`:
  - `3.1: 70m task splits into 40m + 30m instead of 60m + 10m tail`
  - `3.2: 85m task splits into 55m + 30m instead of 60m + 25m tail`
  - `3.3: 50m task cannot be split into two 30m slots (no pieces < 30m permitted)`
  - `3.4: Unsplittable task is never broken across slots`
- `Adversarial Stress Harness: Fuzzing & Property-Based Verification`:
  - `executes 30 randomized competitive instances with zero constraint violations`: dùng PRNG seed cố định (`seed = 20261129`), kiểm tra với mọi block trả về: (a) nằm trọn trong `allowedWindows`, (b) `endTime <= task.deadline`, (c) mỗi block `>= minBlockMinutes`, (d) không có 2 block hay occupied nào `conflicts(a, b, travelMinutes)`, (e) tổng thời lượng mỗi task được xếp đúng `task.durationMinutes` và `!isSplittable` có đúng 1 block.

- [ ] **Step 2: Write `apps/api/tests/unit/challenger2.test.ts` (5 test cases)**

Viết đủ 2 `describe` và 5 ca khớp tên trong `test-evidence.log`:
- `Challenger M1-2: Counterexample & Backtracking Mechanics`:
  - `Verifies mathematical genuineness of counterexample (Greedy deterministically fails, Backtracking succeeds)`
- `Challenger M1-2: Stress Test Overconstrained Scenarios (10 tasks, 15h in 8h window)`:
  - `Supplies 10 tasks requiring 15 hours in an 8-hour window (480 mins total capacity)` (kiểm tra tổng phút xếp `<= 480`, 0 vi phạm ràng buộc, có nhiệm vụ rơi vào `unscheduled` với `INSUFFICIENT_TIME`).
  - `Respects maxBacktracks strictly across varying limits (0, 10, 50, 100, 2000)` (kiểm tra `result.backtracks <= limit` trên cả `BACKTRACKING` và `BASIC_BACKTRACKING`).
  - `Stress tests deep recursion and memory stability with 30 competing tasks`
  - `Verifies dispatcher strategy parameter defaulting to BACKTRACKING and fallback to GREEDY` (kiểm tra cả `'BASIC_BACKTRACKING'`).

- [ ] **Step 3: Run the 3 scheduling unit test suites and capture terminal evidence**

Run: `npm test --workspace @personal-schedule/api -- tests/unit/planner.test.ts tests/unit/adversarial.test.ts tests/unit/challenger2.test.ts`
Expected: PASS — 3 test files, `33` tests (`16 + 12 + 5`), 0 failed! Lưu output đầy đủ vào `docs/evidence/test-evidence.log` (stripped ANSI codes để đọc sạch khi kiểm tra).

- [ ] **Step 4: Commit**

```bash
git add apps/api/tests/unit/adversarial.test.ts apps/api/tests/unit/challenger2.test.ts docs/evidence/test-evidence.log
git commit -m "test(scheduling): restore adversarial and challenger2 test suites with reproducible evidence"
```

---

### Task 3: Benchmark 3 Chiều Đa Hạt Giống & Phân Bố Độ Trễ (`benchmark-csp.ts`)

**Files:**
- Create: `apps/api/scripts/benchmark-csp.ts`
- Modify: `apps/api/package.json`
- Modify: `apps/api/tests/unit/benchmark.test.ts`
- Create: `docs/evidence/benchmark-results.json`

**Interfaces:**
- Produces script `npm run benchmark:csp --workspace @personal-schedule/api`
- Exports helper `computeLatencyStats(samplesMs: number[])` -> `{ mean_ms, min_ms, p50_ms, p95_ms, max_ms }` (có test nhanh trong `benchmark.test.ts`).

- [ ] **Step 1: Update `apps/api/tests/unit/benchmark.test.ts` to verify 3-strategy execution & latency stats**

Mở rộng `benchmark.test.ts` kiểm tra cả 3 chiến lược (`GREEDY`, `BASIC_BACKTRACKING`, `BACKTRACKING`) trả về đầy đủ kết quả hợp lệ và thống kê phân vị không bị `NaN`/`Infinity`.

- [ ] **Step 2: Create `apps/api/scripts/benchmark-csp.ts`**

Xây dựng benchmark gồm 2 phần:
1. **Deterministic T1–T5 (`5, 10, 20, 35, 50` tasks)** với `WARMUP_RUNS = 3`, `MEASURED_ITERATIONS = 20`:
   - Đo từng lượt riêng bằng `performance.now()` (không chỉ chia tổng) để tính chính xác `mean_ms`, `min_ms`, `p50_ms`, `p95_ms`, `max_ms` cho cả 3 chiến lược: `GREEDY`, `BASIC_BACKTRACKING`, `BACKTRACKING`.
   - Ghi nhận `scheduled_tasks`, `success_rate_pct`, `total_blocks`, `backtracks`, `priority_score`, `soft_score`.
2. **Multi-Seed Tight & Overconstrained Suite (10 deterministic seeds × {12 tasks tight, 20 tasks mixed, 30 tasks overconstrained})**:
   - Đánh giá độ ổn định trên nhiều cấu trúc deadline đan xen và trường hợp vô nghiệm toàn phần.
   - Ghi nhận tỷ lệ thắng/hòa giữa `BACKTRACKING` vs `GREEDY` (số nhiệm vụ xếp thêm) và mức giảm `backtracks` / độ trễ so với `BASIC_BACKTRACKING`, cùng `p50 / p95 / max` latency.
- Xuất JSON ra `docs/evidence/benchmark-results.json` (kèm `environment`: `nodeVersion`, `platform`, `arch`, `cpuModel`, `generatedAt`).

- [ ] **Step 3: Add script to `apps/api/package.json`, run benchmark & test**

Thêm `"benchmark:csp": "tsx scripts/benchmark-csp.ts"` vào `apps/api/package.json`.
Run:
- `npm run benchmark:csp --workspace @personal-schedule/api`
- `npm test --workspace @personal-schedule/api -- tests/unit/benchmark.test.ts`
Expected: Xuất file `docs/evidence/benchmark-results.json` hoàn chỉnh, 0 lỗi.

- [ ] **Step 4: Commit**

```bash
git add apps/api/scripts/benchmark-csp.ts apps/api/package.json apps/api/tests/unit/benchmark.test.ts docs/evidence/benchmark-results.json
git commit -m "perf(scheduling): add 3-way multi-seed CSP benchmark with latency percentiles"
```

---

### Task 4: Xác minh Toàn hệ thống, Demo Web E2E, Push & Deploy Fly.io

**Files:**
- Create (nếu cần lưu ảnh/evidence): `docs/evidence/web-planner-demo.png` (hoặc chụp từ Playwright E2E)
- Possibly modify: `tests/e2e/student-workflow.spec.ts` (chỉ nếu cần chụp ảnh minh chứng hoặc cập nhật selector nếu UI thay đổi)

- [ ] **Step 1: Run full repository verification locally**

Run in sequence:
1. `npm run typecheck` -> Expected: exit 0
2. `npm test` -> Expected: exit 0 (tất cả API + Web unit tests pass)
3. `npm run test:integration` -> Expected: exit 0
4. `npm run build` -> Expected: exit 0
5. `node scripts/smoke-production.mjs` -> Expected: exit 0

- [ ] **Step 2: Run Playwright Planner Web E2E Demo & capture screenshots**

Run: `npx playwright test tests/e2e/student-workflow.spec.ts` (kèm script chụp 1 ảnh màn hình màn `Đề xuất xếp lịch` / `Lịch tuần` vào `docs/evidence/web-planner-demo.png` qua Playwright).
Expected: PASS, xác nhận luồng tạo task → CSP Backtracking tạo đề xuất → xác nhận thêm vào lịch hoạt động thật trên DB + UI.

- [ ] **Step 3: Commit & Push to `origin/main` to trigger Fly.io Auto-Deploy**

Run:
1. Verify `git status` không dính 2 file `.html` untracked hay file rác.
2. `git push origin main`
3. Theo dõi GitHub Actions (`gh run list` / poll hợp lý) và kiểm tra live URL:
   - `https://sched-ued.fly.dev/api/v1/ready` trả `{"status":"ready"}`
   - Dùng `browser` subagent kiểm tra trang live `https://sched-ued.fly.dev/` (demo login → tạo công việc → tạo đề xuất lịch CSP → chụp screenshot live làm minh chứng).

---

### Task 5: Tạo Báo cáo DOCX Chuẩn TNR 13 (`docs/BaoCaoTienDo_TuanKy_TruongCongQuangDai.docx`) & Gói Bổ sung Drive (`docs/drive-supplement/`)

**Files:**
- Create: `docs/BaoCaoTienDo_TuanKy_TruongCongQuangDai.docx`
- Create: `docs/evidence/charts-t1-t5.png` (biểu đồ cột đối chứng 3 thuật toán + phân bố độ trễ sinh từ `docs/evidence/benchmark-results.json` bằng `matplotlib`)
- Create: `docs/drive-supplement/` (chỉ chứa phần bổ sung/cập nhật cho Drive: `adversarial.test.ts`, `challenger2.test.ts`, `planner.ts`, `benchmark-csp.ts`, `benchmark-results.json`, `test-evidence.log`, `package.json`, `package-lock.json`, `README.md`, `BaoCaoTienDo_TuanKy_TruongCongQuangDai.docx`, ảnh minh chứng)

- [ ] **Step 1: Generate clean comparison chart from `docs/evidence/benchmark-results.json`**

Viết script Python tạm trong `scratch/make_charts.py` vẽ 2 biểu đồ sắc nét DPI 220 vào `docs/evidence/charts-t1-t5.png`:
- Trái: Tỷ lệ xếp lịch thành công (%) T1–T5 giữa `Greedy`, `Basic Backtracking`, `Heuristic Backtracking (MRV+FC)`.
- Phải: Thời gian thực thi `p50` và `p95` (ms) giữa `Basic Backtracking` vs `Heuristic Backtracking (MRV+FC)`.

- [ ] **Step 2: Build `docs/BaoCaoTienDo_TuanKy_TruongCongQuangDai.docx` via Python `python-docx`**

Cấu trúc báo cáo chuẩn:
- Trang bìa: ĐẠI HỌC ĐÀ NẴNG / TRƯỜNG ĐẠI HỌC SƯ PHẠM / KHOA TOÁN - TIN (giữ nhất quán mẫu), đề tài CSP & Backtracking, SV Trương Công Quảng Đại (3120224021 – 24CNTT3), GVHD Đinh Thị Mỹ Hạnh, Tháng 11/2026.
- Thiết lập trang: Khổ A4 (`21.0 x 29.7 cm`), lề `Trên 3 cm, Dưới 2 cm, Trái 3 cm, Phải 2 cm`.
- Quy chuẩn font bắt buộc: Toàn bộ thân bài, gạch đầu dòng và toàn bộ ô bảng **100% Times New Roman 13pt**, giãn dòng 1.3, tiêu đề rõ cấp bậc (`TNR 14pt–16pt Bold`), khối lệnh/cấu trúc thư mục dùng **Consolas 10.5pt**.
- Nội dung cập nhật trung thực & đầy đủ:
  1. Phần I: Kiến trúc monorepo (`Namnoname101/Web`, live `https://sched-ued.fly.dev/`), mô hình CSP, giải thích đúng **Priority-first + MRV trong nhóm ưu tiên**, công thức `Score(S)` tính **1 lần mỗi task** + phạt phân mảnh/khoảng trống/chuỗi dài + điều kiện dừng nghiệm đầy đủ đầu tiên / `maxBacktracks`, đối chứng **3 chiến lược (`Greedy`, `Basic Backtracking`, `Heuristic Backtracking`)**, bảng U1–U15 + phản ví dụ, bảng số liệu thực nghiệm T1–T5 & đa hạt giống khớp **100%** với `docs/evidence/benchmark-results.json` (có `min / p50 / p95 / max`), chèn biểu đồ `charts-t1-t5.png`, và tổng kết `33+` ca kiểm thử pass từ `docs/evidence/test-evidence.log`.
  2. Phần II: Đủ **9 màn hình / phân hệ web** đã tích hợp thực tế + ảnh chụp demo live `web-planner-demo.png`.
  3. Phần III: Cấu trúc repo chuẩn + link GitHub `https://github.com/Namnoname101/Web` + link live Fly.io `https://sched-ued.fly.dev/`.
  4. Phần IV: Giải trình minh bạch các hạng mục hoàn thành, quá hạn kỳ `30/10` / `28/11` và các điểm tiếp tục hoàn thiện chuẩn bị bảo vệ (không ghi kế hoạch gia hạn chưa duyệt).

- [ ] **Step 3: Automated XML Style & Data Integrity Verification**

Chạy script Python kiểm tra `docs/BaoCaoTienDo_TuanKy_TruongCongQuangDai.docx`:
- Xác nhận A4 + margins `3/2/3/2 cm`.
- Xác nhận `0` run trong thân bài/ô bảng mang size khác `13pt` (`sz != 26`) ngoại trừ tiêu đề/code `Consolas 10.5pt`.
- Đối chiếu chuỗi số `mean_ms`, `p50_ms`, `p95_ms`, `max_ms`, `scheduled_tasks`, `backtracks` trong DOCX khớp 100% với `docs/evidence/benchmark-results.json`.

- [ ] **Step 4: Assemble `docs/drive-supplement/`, commit & push final deliverables**

Copy đúng phần bổ sung/cập nhật vào `docs/drive-supplement/` (kèm `package.json`, `package-lock.json` sinh bằng `npm install --package-lock-only` trong thư mục bổ sung độc lập, và chạy thử `npm test` độc lập trong một bản copy tạm để chứng minh tái lập `100%` không thiếu dependency!), commit và `git push origin main`!
