# Gói Mã nguồn Thuật toán CSP Backtracking v2 (Tái lập Độc lập)

Thư mục này là gói mã nguồn cập nhật ngày **29/11/2026** (thay thế bản `05/11/2026`), trích xuất nguyên vẹn bộ giải CSP Backtracking, toàn bộ 4 tệp kiểm thử tự động (`40` ca) và kịch bản benchmark 3 chiều từ kho dự án chính thức:
- GitHub Repository: https://github.com/Namnoname101/Web (nhánh `main`, commit `0855d35`)
- Ứng dụng Web Live: https://sched-ued.fly.dev/

## Danh sách tệp trong gói

- `planner.ts`: Cài đặt hoàn chỉnh `buildPlanGreedy`, `buildPlanBasicBacktracking` (baseline tĩnh, không MRV/FC), `buildPlanBacktracking` (Priority-tiered MRV + EDF + Forward Checking + nhánh Max-CSP + `maxBacktracks`) và `evaluateScheduleScore` (tính `priorityScore` 1 lần/task + `softScore`).
- `planner.test.ts`: `19` ca kiểm thử chuẩn hóa (`U1–U18` + `counterexample`).
- `adversarial.test.ts`: `12` ca kiểm thử đối kháng (Challenge 1–3 + 30 bộ fuzzing có seed `20261129`).
- `challenger2.test.ts`: `5` ca kiểm thử quá tải `15h/8h`, kiểm soát `maxBacktracks` (`0, 10, 50, 100, 2000`), stress `30` nhiệm vụ và dispatcher `buildPlan()`.
- `benchmark.test.ts`: `4` ca kiểm thử hàm thống kê `computeLatencyStats` và thực thi benchmark 3 chiến lược.
- `benchmark-csp.ts`: Kịch bản benchmark 3 chiều Phần A (`T1–T5`) và Phần B (`10 seeds × 3 kịch bản = 30 tổ hợp`) với phân vị `min / mean / p50 / p95 / max`.
- `benchmark-results.json`: Số liệu đo kiểm thực tế đã ghi nhận trong báo cáo.
- `test-evidence.log`: Nhật ký terminal Vitest chạy pass `100%` (`36/36` ca lõi trong `4.85s`).
- `package.json`, `package-lock.json`, `tsconfig.json`: Khai báo phụ thuộc và khóa phiên bản chạy độc lập ngoài monorepo.

## Hướng dẫn kiểm chứng tái lập (1 lệnh)

Yêu cầu: **Node.js >= 22** và **npm**.

```bash
npm ci
npm test
```

Kết quả kỳ vọng:
- Toàn bộ **4 tệp test (`40/40` tests)** đạt `PASS 100%` (`19` planner + `12` adversarial + `5` challenger2 + `4` benchmark).

Để chạy lại benchmark 3 chiều và xuất lại `./benchmark-results.json` tại thư mục hiện tại:

```bash
npm run benchmark
```

Để kiểm tra kiểu TypeScript độc lập:

```bash
npm run typecheck
```
