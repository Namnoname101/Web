# Hướng Dẫn Nộp Gói Bổ Sung Lên Google Drive (Kỳ 29/11/2026)

Thư mục Google Drive đích: `Trương Công Quảng Đại_24CNTT3` (`https://drive.google.com/drive/folders/1OGkVOFywmCfxq0K7XNsB5ns-1jNn_E-x`).

## Thành phần trong `docs/drive-supplement/`

1. **`BaoCaoTienDo_TuanKy_TruongCongQuangDai.docx`**: Báo cáo tiến độ cập nhật hoàn chỉnh chuẩn **Times New Roman 13pt**, khổ A4 lề `3/2/3/2 cm`, khớp `100%` số liệu thực nghiệm và XML.
2. **`charts-t1-t5.png`**: Biểu đồ cột đối chứng 3 chiến lược (`Greedy`, `Basic Backtracking`, `Heuristic Backtracking (MRV+FC)`) và phân vị độ trễ `p50/p95` (`T1–T5`).
3. **`web-planner-demo.png`**: Ảnh chụp thực tế màn hình Đề xuất xếp lịch tự động trên giao diện web (Playwright E2E).
4. **`01_Ma_Nguon_Thuat_Toan_CSP_Backtracking_v2/`**: Gói mã nguồn & kiểm thử độc lập thay thế bản `05/11` (chạy `npm ci && npm test` độc lập cho ra `40/40` ca PASS; không kèm `node_modules`).
5. **`only-missing-files/`**: Thư mục tách riêng đúng các tệp còn thiếu/mới (`adversarial.test.ts`, `challenger2.test.ts`, `package.json`, `package-lock.json`, `README-bo-sung.md`) theo lưu ý ngày 28/11 về việc không nộp lại bộ cũ không cần thiết.

## Gợi ý tải lên Google Drive

- Tải lên trực tiếp **3 tệp gốc**: `BaoCaoTienDo_TuanKy_TruongCongQuangDai.docx`, `charts-t1-t5.png`, `web-planner-demo.png` (cập nhật thay thế bản báo cáo cũ).
- Tải thư mục **`01_Ma_Nguon_Thuat_Toan_CSP_Backtracking_v2/`** (để Giảng viên chạy `npm ci && npm test` tái lập 1 lệnh) hoặc **`only-missing-files/`** nếu giữ nguyên cấu trúc cũ và chỉ bổ sung phần mới (kèm cập nhật `planner.ts`).
