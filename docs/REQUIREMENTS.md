# SchedUED (Personal Automated Schedule) — Yêu cầu đã nâng cấp

Cập nhật: 2026-12-25. Đối tượng: sinh viên, giảng viên và quản trị viên Trường Đại học Sư phạm, Đại học Đà Nẵng.

## 1. Phân quyền RBAC & Quản trị hệ thống
- **3 vai trò (`UserRole`)**: `STUDENT` (sinh viên), `LECTURER` (giảng viên / cố vấn học tập), `ADMIN` (quản trị viên hệ thống).
- **Trạng thái tài khoản (`UserStatus`)**: `ACTIVE`, `PENDING_APPROVAL`, `SUSPENDED`. Khi Admin khóa tài khoản, toàn bộ phiên `Session` bị thu hồi và kết nối WebSocket đang mở bị ngắt ngay lập tức.
- **Bảo vệ ở tầng server**: Middleware `requireUser` và `requireRole(...)` bảo vệ toàn bộ `/api/v1/admin/*`, các route duyệt/đóng phòng học và toàn bộ `/api/v1/study-rooms*`.
- **Admin Portal tách biệt (`AdminShell`)**: tài khoản `ADMIN` đăng nhập vào thẳng Cổng Quản trị riêng (sidebar tối với 5 phân hệ: Tổng quan & Broadcast, Người dùng & Whitelist, Quản trị Phòng học, Chính sách Hệ thống, Nhật ký & Giao nhận) kèm nút xem trước giao diện Sinh viên khi cần. `STUDENT` giữ nguyên 8 mục sinh viên; `LECTURER` giữ giao diện học tập kèm mục thứ 9 *Điều phối phòng*.

## 2. Tự động hóa khép kín (Full-Auto CSP Engine)
- **Mặc định `FULL_AUTO`** (người dùng có thể đổi sang `SEMI_AUTO` trong Cài đặt):
  - Khi thêm/cập nhật công việc, đổi giờ hoạt động, thêm/hủy sự kiện hoặc hoàn tất đồng bộ TKB UED, hệ thống **tự động chạy thuật toán CSP Backtracking + MRV** và ghi trực tiếp các phiên tự học `TaskScheduleBlock` (`origin: 'AUTO'`).
  - **Tự động xử lý xung đột (`autoRescheduleOnConflict`)**: khi thêm sự kiện cố định trùng vào block `AUTO` chưa diễn ra, hệ thống tự giải phóng và xếp lại vào khung giờ hợp lệ trước deadline.
- **Tự phục hồi phiên học bị lỡ & tái phân bổ khi rảnh lịch**: tiến trình Worker tự phát hiện `AUTO` block đã qua giờ nhưng task chưa hoàn thành và tự dời lịch (kèm cooldown 60 phút tránh lặp spam cho task bất khả thi); hoàn tất/hủy task trong chế độ `FULL_AUTO` tự động lấp chỗ trống mới.
  - **Đồng bộ UED tùy chọn (`autoApplySchoolChanges`)**: khi bật, hệ thống tự áp dụng thay đổi `CREATE`/`UPDATE`/`CANCEL` đã xác minh từ cổng UED (giữ `REVIEW` chờ xác nhận thủ công) và tự dời các block `AUTO` bị ảnh hưởng.
  - **Minh bạch & Hoàn tác 1 chạm**: mọi lần chạy đều lưu vào `AutomationRun` kèm số bước backtrack, thời gian xử lý (ms), snapshot rollback và nút **Hoàn tác (Undo)**.
- Chế độ `SEMI_AUTO` giữ nguyên cơ chế xem trước `Suggestion` chờ duyệt trước khi áp dụng.

## 3. Xác thực đa luồng & Dự phòng khi cổng UED chặn đăng nhập
- **Tách Xác thực ứng dụng khỏi Nguồn đồng bộ TKB**:
  1. Cổng sinh viên UED (Playwright read-only, không lưu mật khẩu UED).
  2. Đăng nhập/Đăng ký nội bộ bằng Email/MSSV + mật khẩu (`scrypt` + salt ngẫu nhiên + `timingSafeEqual`).
  3. Microsoft OAuth2 + PKCE (hiển thị ngay trên trang Login khi cấu hình).
  4. Google OAuth2 + PKCE (`GET /api/v1/auth/google/start` & `/callback`, yêu cầu `email_verified`, áp dụng đầy đủ `RegistrationPolicy` và `AccessWhitelist`).
- **Mật khẩu dự phòng**: sinh viên đăng nhập lần đầu từ UED có thể đặt mật khẩu nội bộ và email liên hệ trong Cài đặt để không bao giờ bị khóa ngoài khi trường chặn cổng UED.
- **4 chế độ `RegistrationPolicy` do Admin cấu hình nóng**: `OPEN_DOMAIN` (mặc định tự duyệt `@ued.udn.vn` hoặc `AccessWhitelist`), `ADMIN_APPROVAL`, `WHITELIST_ONLY`, `CLOSED`.
- **Circuit Breaker & Nhập TKB dự phòng**: tự phát hiện sự cố cổng UED (`HEALTHY` / `DEGRADED` / `BLOCKED`) và cung cấp chức năng **Import ICS / CSV** kèm tự động xếp lịch.

## 4. Hệ thống thông báo đa giai đoạn & 4 kênh
- **Đa giai đoạn tự động trong Worker**: nhắc trước deadline theo nhiều mốc (`24h / 3h / 1h` tùy chỉnh) + cảnh báo `OVERDUE`; nhắc trước giờ học/phiên tự học (`reminderLeadMinutes`, mặc định 15 phút); lời mời phòng học; kết quả tự động xếp lịch; thông báo toàn trường từ Admin.
- **4 kênh phát song song**:
  1. In-App Realtime WebSocket (`notification:new` -> popup toast & badge tức thì).
  2. Browser Desktop Push (`Notification` API).
  3. Email SMTP (`nodemailer`, hỗ trợ preview mode khi dev chưa cấu hình SMTP).
  4. Telegram Bot API (`fetch` thuần, liên kết bằng `telegramChatId`).
- Ghi nhận trạng thái từng kênh (`SENT` / `FAILED` / `SKIPPED`) trong `NotificationDelivery` và tự retry tối đa 3 lần cho kênh Email/Telegram.

## 5. Quản trị Phòng học trực tuyến (Study Room Governance)
- Yêu cầu đăng nhập cho toàn bộ route `/api/v1/study-rooms*`.
- Lưu bất biến người tạo gốc (`createdById`), tách biệt khỏi chủ phòng hiện tại (`hostId`) khi chuyển quyền.
- Ràng buộc **khung giờ hoạt động (`scheduledStartAt` / `scheduledEndAt`, không đặt trong quá khứ >5 phút hoặc quá 30 ngày)**, **giờ cho phép mở phòng (`06:00–23:00`)**, **thời lượng tối đa**, **giới hạn số phòng/sinh viên**, phân loại phòng (`PUBLIC` / `PRIVATE` / `OFFICIAL`), chặn sinh viên vào phòng `SCHEDULED` sớm quá 10 phút (`ROOM_NOT_STARTED_YET`), cô lập hoàn toàn phòng/chat giữa tài khoản demo và tài khoản thật, và ẩn phòng `PENDING_APPROVAL` của người khác.
- Worker tự nhắc trước 10 phút mở phòng (`room-start`), tự kích hoạt phòng `SCHEDULED`, tự đóng phòng quá giờ hoặc rỗng người quá `roomIdleTimeoutMinutes` kèm thông báo cho chủ phòng và ghi `AuditLog`.
- Admin và Giảng viên có quyền duyệt, từ chối và buộc đóng khẩn cấp (`force-close`) bất kỳ phòng nào.
