# Gói Tệp Bổ Sung (`only-missing-files`) — Đáp ứng Nhận xét Kỳ 28/11

Thư mục này chỉ chứa các tệp **bổ sung mới / còn thiếu** so với gói `05/11/2026` trên Google Drive, nhằm tuân thủ lưu ý không nộp trùng lặp toàn bộ tệp cũ:

1. `adversarial.test.ts` — Bộ `12` ca kiểm thử đối kháng (Challenge 1–3 + 30 bộ fuzzing có seed).
2. `challenger2.test.ts` — Bộ `5` ca kiểm thử quá tải (`15h/8h`), giới hạn `maxBacktracks` (`0/10/50/100/2000`), stress `30` nhiệm vụ và dispatcher.
3. `package.json` & `package-lock.json` — Khóa phiên bản `vitest`, `typescript`, `date-fns`, `date-fns-tz` phục vụ `npm ci`.

## Lưu ý quan trọng khi chạy kiểm thử

Hai tệp `adversarial.test.ts` và `challenger2.test.ts` import `./planner.js` và sử dụng các hàm mới được tích hợp trong bản cập nhật `29/11/2026` (`buildPlanBasicBacktracking`, `evaluateScheduleScore`, `maxBacktracks` trên `buildPlan`). Do đó:
- Nếu chỉ chép đè vào thư mục cũ ngày `05/11` mà **chưa** cập nhật `planner.ts`, các hàm mới sẽ chưa tồn tại.
- Để chạy kiểm chứng đầy đủ không phụ thuộc bản cũ, khuyến nghị sử dụng thư mục `../01_Ma_Nguon_Thuat_Toan_CSP_Backtracking_v2/` (chạy ngay `npm ci && npm test` đạt `40/40` ca PASS).
