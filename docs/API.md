# SchedUED HTTP API Reference (v1)

Base path: `/api/v1`. Responses use JSON except OAuth redirects and the empty UED challenge close response. Authentication uses an opaque, hashed server-side session stored in the HttpOnly `ued_session` cookie. Every non-GET request must be JSON and carry an `Origin` matching `WEB_ORIGIN` (CSRF protection). Dates are ISO 8601 instants with explicit offset. IDs are UUIDs. Errors have shape `{ "error": { "code": "...", "message"?: "...", "details"?: [] } }`.

## 1. Service & Multi-Path Authentication
| Method | Path | Auth | Purpose |
| --- | --- | --- | --- |
| GET | `/health` | No | Process liveness. |
| GET | `/ready` | No | Database-aware readiness. |
| GET | `/auth/config` | No | Sign-in methods, `registrationMode`, `allowedEmailDomains`, `uedPortalHealth`, SMTP/Telegram status. |
| GET | `/auth/me` | ACTIVE user | Current public user profile (`role`, `status`, `automationMode`, notification prefs). |
| POST | `/auth/login` | No | Local login `{ identifier, password }` (email or studentId, `scrypt`). |
| POST | `/auth/register` | No | Self-registration subject to `SystemPolicy.registrationMode` and `AccessWhitelist`. |
| POST | `/auth/set-password` | ACTIVE user | Set/update backup local password and `contactEmail` (protects against UED outages). |
| POST | `/auth/ued/start`, `/auth/ued/submit` | No / optional | UED portal login with CAPTCHA relay, circuit breaker, `UserStatus`/`SystemPolicy` enforcement, and `AuditLog(USER_LOGIN)`. |
| GET | `/auth/microsoft/start`, `/auth/microsoft/callback` | No / optional | Microsoft OAuth2 + PKCE SSO enforcing `UserStatus`/`SystemPolicy` (`CLOSED`, `WHITELIST_ONLY`, `ADMIN_APPROVAL`) and `AuditLog(USER_LOGIN)`. |
| GET | `/auth/google/start`, `/auth/google/callback` | No | Google OAuth2 + PKCE SSO enforcing verified email, `UserStatus`, `SystemPolicy` (`CLOSED`, `WHITELIST_ONLY`, `ADMIN_APPROVAL`, `OPEN_DOMAIN`), `AccessWhitelist`, and `AuditLog(USER_LOGIN)`. |
| POST | `/auth/demo` | No (dev only) | Create an isolated labelled demo student. |
| POST | `/auth/logout` | Optional | Revoke the current server-side session. |

## 2. Full-Auto CSP Scheduling & Fallback Timetable Import
| Method | Path | Auth | Purpose |
| --- | --- | --- | --- |
| GET | `/bootstrap` | ACTIVE user | Initial workspace snapshot including `automationRuns` and notification deliveries. |
| POST | `/tasks` | ACTIVE user | Create task; auto-schedules via CSP Backtracking + MRV immediately when `automationMode === 'FULL_AUTO'`. |
| PATCH | `/tasks/:id/status` | ACTIVE user | Update task status; completing/cancelling in `FULL_AUTO` triggers automatic backfill of freed slots. |
| POST | `/events` | ACTIVE user | Create event; automatically reschedules conflicting future `AUTO` blocks when `autoRescheduleOnConflict` is enabled. |
| PATCH | `/events/:id/status` | ACTIVE user | Update event status; restoring an event automatically recovers conflicting future `AUTO` blocks. |
| POST | `/events/import-timetable` | ACTIVE user | Fallback `.ics` / `.csv` timetable import (skips fixed conflicts cleanly, reschedules displaced `AUTO` blocks, then auto-schedules). |
| GET | `/automation/runs` | ACTIVE user | Recent 30 `AutomationRun` records (trigger, backtracks, duration ms, blocksCreated/Moved). |
| POST | `/automation/run` | ACTIVE user | Trigger immediate `FULL_AUTO` CSP optimization sweep. |
| POST | `/automation/runs/:id/undo` | ACTIVE user | Roll back future blocks created by an automation run. |
| POST | `/scheduling/proposals` | ACTIVE user | Create a `PENDING` `Suggestion` preview (`SEMI_AUTO` mode). |
| POST | `/suggestions/:id/accept`, `/reject` | ACTIVE user | Accept/reject pending suggestions atomically. |

## 3. Multi-Channel Notifications (In-App WS, Browser Push, Email SMTP, Telegram)
| Method | Path | Auth | Purpose |
| --- | --- | --- | --- |
| GET | `/notifications/deliveries` | ACTIVE user | Recent channel delivery outcomes (`SENT` / `FAILED` / `SKIPPED`). |
| POST | `/notifications/test` | ACTIVE user | Dispatch a live test alert across all enabled channels and return delivery statuses. |
| POST | `/notifications/telegram/link` | ACTIVE user | Link `{ chatId }` for Telegram Bot reminders. |
| DELETE | `/notifications/telegram/unlink` | ACTIVE user | Unlink Telegram Bot. |
| POST | `/notifications/read-all`, `/notifications/:id/read` | ACTIVE user | Mark notifications read. |

## 4. Study Rooms & Governance
All study room routes require `requireUser` (unauthenticated requests receive `401`).

| Method | Path | Auth | Purpose |
| --- | --- | --- | --- |
| GET | `/study-rooms`, `/study-rooms/:id` | ACTIVE user | List/inspect rooms with immutable `creator`, `host`, `status`, `roomType`, `scheduledStartAt`, `scheduledEndAt`. Enforces real↔demo isolation and hides other students' `PENDING_APPROVAL` rooms (`403 ROOM_PENDING_APPROVAL`). |
| GET | `/study-rooms/invites/my`, `/study-rooms/rtc-config` | ACTIVE user | Pending invites and ICE/TURN configuration. |
| POST | `/study-rooms` | ACTIVE user | Create room enforcing `SystemPolicy` hours, duration, quota, approval rules, and start window (`>= now - 5m`, `<= now + 30d`; `OFFICIAL` requires `LECTURER`/`ADMIN`). |
| POST | `/study-rooms/:id/join`, `/leave`, `/invite` | ACTIVE user | Join (advisory-locked capacity; blocks non-host/non-staff >10m early with `403 ROOM_NOT_STARTED_YET`), leave (preserves `createdById`), invite (case-insensitive MSSV, `ACTIVE` only, demo-isolated, realtime alert). |
| POST | `/study-rooms/:id/approve`, `/reject`, `/force-close` | `ADMIN` / `LECTURER` | Approve pending room, decline, or force-close active room with WebSocket ejection + `AuditLog`. |
| DELETE | `/study-rooms/:id` | Host / Staff | Close study room. |

## 5. Admin Console (`/api/v1/admin/*`)
| Method | Path | Auth | Purpose |
| --- | --- | --- | --- |
| GET | `/admin/overview` | `ADMIN` / `LECTURER` | System KPIs, worker health, UED circuit breaker status, notification channel status. |
| GET | `/admin/study-rooms` | `ADMIN` / `LECTURER` | Full room registry (all statuses, creators, hosts, windows, close reasons). |
| GET/POST | `/admin/users` | `ADMIN` | Search/filter/create local accounts. |
| PATCH | `/admin/users/:id` | `ADMIN` | Change role, approve `PENDING_APPROVAL`, suspend (revokes sessions + kicks WS), reset password. |
| GET/POST/DELETE | `/admin/whitelist` (`/:id`) | `ADMIN` | Manage pre-approved MSSV/email whitelist for portal-outage fallback. |
| GET/PATCH | `/admin/policy` | `ADMIN` | Live configuration of `SystemPolicy`. |
| GET | `/admin/audit-logs` | `ADMIN` | Immutable audit trail of sensitive actions. |
| GET | `/admin/deliveries` | `ADMIN` | System-wide notification delivery audit. |
| POST | `/admin/broadcast` | `ADMIN` | Send `SYSTEM_ANNOUNCEMENT` to `ALL` / `STUDENT` / `LECTURER`. |
| POST | `/admin/worker/trigger` | `ADMIN` | Manually run one full background worker sweep immediately. |

## 6. Direct Chat & WebSocket Hardening
- `GET /chat/students` and `POST /chat/conversations` filter to `status = 'ACTIVE'` and enforce strict real↔demo isolation (`404 USER_NOT_AVAILABLE` / `403 FORBIDDEN`).
- WebSocket `/ws` rejects non-`ACTIVE` sessions on upgrade (`403`), enforces `joinStudyRoom` role/demo/early-join rules on `room:join`, blocks `chat:room_send` and `pomodoro:action` on closed/rejected rooms, and returns `chat:error` on rejected direct sends.
