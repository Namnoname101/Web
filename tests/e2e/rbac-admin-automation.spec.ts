import { test, expect } from '@playwright/test';

const nowIso = '2026-12-25T03:00:00.000Z';

function baseUser(role: 'STUDENT' | 'ADMIN' = 'STUDENT') {
  return {
    id: role === 'ADMIN' ? 'admin-1' : 'student-1',
    name: role === 'ADMIN' ? 'Quản trị viên SchedUED' : 'Sinh viên Test',
    email: role === 'ADMIN' ? 'admin@ued.udn.vn' : 'sv@ued.udn.vn',
    studentId: role === 'ADMIN' ? 'ADMIN001' : '3120224021',
    role,
    status: 'ACTIVE',
    locale: 'vi',
    timezone: 'Asia/Ho_Chi_Minh',
    isDemo: false,
    activeStartTime: '07:00',
    activeEndTime: '22:00',
    breakStartTime: '11:30',
    breakEndTime: '13:00',
    minBlockMinutes: 30,
    travelMinutes: 15,
    studyLocation: 'Thư viện',
    notificationsEnabled: true,
    emailNotificationsEnabled: true,
    browserNotificationsEnabled: true,
    telegramNotificationsEnabled: false,
    telegramConnected: false,
    automationMode: 'FULL_AUTO',
    autoRescheduleOnConflict: true,
    autoApplySchoolChanges: false,
    reminderLeadMinutes: 15,
    deadlineAlertHours: [24, 3, 1],
    hasLocalPassword: true,
  };
}

function baseBootstrap(user: ReturnType<typeof baseUser>) {
  return {
    user,
    events: [],
    blocks: [],
    tasks: [],
    taskHistoryPage: { hasMore: false, nextCursor: null },
    taskStats: { active: 0, completed: 0, cancelled: 0 },
    suggestions: [],
    notifications: [],
    integrations: [],
    academicRecords: [],
    automationRuns: [
      {
        id: 'run-1',
        trigger: 'TASK_CREATED',
        strategy: 'BACKTRACKING',
        status: 'APPLIED',
        blocksCreated: 2,
        blocksMoved: 0,
        unscheduledCount: 0,
        backtracks: 1,
        durationMs: 12,
        summaryVi: 'Tự động xếp 2 phiên học cho 1 công việc bằng CSP Backtracking + MRV (1 backtrack, 12ms).',
        summaryEn: 'Auto-scheduled 2 sessions for 1 task via CSP Backtracking + MRV.',
        createdAt: nowIso,
      },
    ],
    agendaOverview: {
      asOf: nowIso,
      localDate: '2026-12-25',
      dayStart: '2026-12-24T17:00:00.000Z',
      dayEnd: '2026-12-25T17:00:00.000Z',
      limit: 50,
      today: { events: [], blocks: [] },
      upcoming: { events: [], blocks: [] },
      past: { events: [], blocks: [] },
    },
  };
}

test('login screen shows UED outage fallback banner, 2 auth tabs, and UED/Google continue buttons', async ({ page }) => {
  await page.route('**/api/v1/auth/config', route => route.fulfill({
    json: {
      demoEnabled: true,
      microsoftEnabled: false,
      googleEnabled: true,
      uedEnabled: true,
      localAuthEnabled: true,
      registrationMode: 'WHITELIST_ONLY',
      allowedEmailDomains: ['ued.udn.vn'],
      uedPortalHealth: 'BLOCKED',
    },
  }));
  await page.route('**/api/v1/auth/me', route => route.fulfill({ status: 401, json: { error: { code: 'AUTH_REQUIRED' } } }));

  await page.goto('/');
  await expect(page.getByText('Cổng UED đang gặp gián đoạn')).toBeVisible();
  await expect(page.getByRole('tab', { name: /Đăng nhập/ })).toBeVisible();
  await expect(page.getByRole('tab', { name: /Đăng ký/ })).toBeVisible();
  await expect(page.getByRole('button', { name: /Tiếp tục bằng tài khoản UED/ })).toBeVisible();
  await expect(page.getByRole('link', { name: /Tiếp tục với Google/ })).toBeVisible();
  await page.getByRole('tab', { name: /Đăng ký/ }).click();
  await expect(page.getByText(/Whitelist/)).toBeVisible();
});

test('student sees 8 nav items without Admin Console and sees Full-Auto CSP panel', async ({ page }) => {
  const user = baseUser('STUDENT');
  await page.route('**/api/v1/auth/config', route => route.fulfill({ json: { demoEnabled: false, microsoftEnabled: false, uedEnabled: true, uedPortalHealth: 'HEALTHY' } }));
  await page.route('**/api/v1/auth/me', route => route.fulfill({ json: { user } }));
  await page.route('**/api/v1/bootstrap*', route => route.fulfill({ json: baseBootstrap(user) }));

  await page.goto('/');
  const nav = page.getByRole('navigation', { name: 'Điều hướng chính' });
  await expect(nav.getByRole('button')).toHaveCount(8);
  await expect(nav.getByRole('button', { name: /Quản trị hệ thống/ })).toHaveCount(0);
  await expect(page.getByText(/TỰ ĐỘNG HÓA CSP · FULL-AUTO/)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Tự động xếp ngay' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Hoàn tác' })).toBeVisible();
});

test('admin enters dedicated dark Admin Portal with 5 nav items and can preview Student UI', async ({ page }) => {
  const admin = baseUser('ADMIN');
  await page.route('**/api/v1/auth/config', route => route.fulfill({ json: { demoEnabled: false, microsoftEnabled: false, googleEnabled: false, uedEnabled: true, uedPortalHealth: 'HEALTHY' } }));
  await page.route('**/api/v1/auth/me', route => route.fulfill({ json: { user: admin } }));
  await page.route('**/api/v1/bootstrap*', route => route.fulfill({ json: baseBootstrap(admin) }));
  await page.route('**/api/v1/admin/overview', route => route.fulfill({
    json: {
      users: { total: 12, byStatus: { ACTIVE: 10, PENDING_APPROVAL: 2 } },
      studyRooms: { total: 3, byStatus: { ACTIVE: 2, CLOSED: 1 } },
      automation: { runsLast24h: 14, defaultMode: 'FULL_AUTO' },
      notifications: { channels: { inApp: true, browser: true, smtpConfigured: false, telegramConfigured: false }, deliveries: [] },
      integrations: [],
      uedPortalHealth: { status: 'HEALTHY', consecutiveFailures: 0, lastErrorCode: null, lastFailureAt: null, lastSuccessAt: nowIso, manualFallbackBanner: false },
      workerHealth: { running: true, lastTickAt: nowIso, lastTickDurationMs: 42, ticksCount: 5, lastSummary: {} },
      policy: { registrationMode: 'OPEN_DOMAIN', allowedEmailDomains: ['ued.udn.vn'] },
    },
  }));
  await page.route('**/api/v1/admin/study-rooms*', route => route.fulfill({
    json: [
      {
        id: 'room-1',
        title: 'Phòng ôn thi CSP',
        roomType: 'OFFICIAL',
        creator: { name: 'TS. Nguyễn Văn A', studentId: 'GV001', role: 'LECTURER' },
        host: { name: 'TS. Nguyễn Văn A', studentId: 'GV001', role: 'LECTURER' },
        createdAt: nowIso,
        scheduledStartAt: nowIso,
        scheduledEndAt: '2026-12-25T05:00:00.000Z',
        participantCount: 4,
        maxParticipants: 12,
        status: 'ACTIVE',
        closeReason: null,
      },
    ],
  }));

  await page.goto('/');
  const adminNav = page.getByRole('navigation', { name: 'Điều hướng quản trị' });
  await expect(adminNav.getByRole('button')).toHaveCount(5);
  await adminNav.getByRole('button', { name: /Quản trị Phòng học/ }).click();
  await expect(page.getByText('Phòng ôn thi CSP')).toBeVisible();
  await expect(page.getByText('TS. Nguyễn Văn A').first()).toBeVisible();
  await page.getByRole('button', { name: /Xem giao diện Sinh viên/ }).click();
  await expect(page.getByText(/Đang xem trước giao diện Sinh viên/)).toBeVisible();
  await page.getByRole('button', { name: /Quay lại Cổng Quản trị/ }).click();
  await expect(adminNav).toBeVisible();
});
