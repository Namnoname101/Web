import { beforeEach, describe, expect, it, vi } from 'vitest';

const fixture = vi.hoisted(() => ({
  findTasks: vi.fn(),
  findEvents: vi.fn(),
  findBlocks: vi.fn(),
  deleteSessions: vi.fn(),
  deleteAttempts: vi.fn(),
  findIntegration: vi.fn(),
  updateIntegrations: vi.fn(),
  syncUed: vi.fn(),
  dispatchNotification: vi.fn(),
}));

vi.mock('@personal-schedule/database', () => ({
  getPrismaClient: () => ({
    task: { findMany: fixture.findTasks },
    event: { findMany: fixture.findEvents },
    taskScheduleBlock: { findMany: fixture.findBlocks },
    session: { deleteMany: fixture.deleteSessions },
    oAuthAttempt: { deleteMany: fixture.deleteAttempts },
    integration: { findFirst: fixture.findIntegration, updateMany: fixture.updateIntegrations },
    pushSubscription: { findMany: vi.fn().mockResolvedValue([]) },
  }),
}));
vi.mock('../../src/modules/integrations/outlook/outlook.service.js', () => ({ syncOutlook: vi.fn() }));
vi.mock('../../src/modules/integrations/ued/ued.service.js', () => ({ syncUed: fixture.syncUed }));
vi.mock('../../src/modules/notifications/notification.service.js', () => ({
  dispatchNotification: fixture.dispatchNotification,
  retryFailedDeliveries: vi.fn().mockResolvedValue(0),
}));

import {
  cleanupExpiredAuthentication,
  createDeadlineReminders,
  createUpcomingSessionReminders,
  syncUserIntegrationNow,
  workerErrorSummary,
} from '../../src/jobs/worker-loop.js';

describe('worker maintenance', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fixture.dispatchNotification.mockResolvedValue({ created: true, notificationId: 'n1', deliveries: [] });
  });

  it('dispatches multi-stage deadline reminders (24h, 3h, 1h, and OVERDUE) via notification service', async () => {
    const now = new Date('2026-12-25T10:00:00.000Z');
    const baseUser = { timezone: 'Asia/Ho_Chi_Minh', deadlineAlertHours: [24, 3, 1], notificationsEnabled: true, status: 'ACTIVE' };
    fixture.findTasks.mockResolvedValue([
      { id: 't-24h', userId: 'u1', title: 'Task 24h', deadline: new Date(+now + 20 * 3_600_000), user: baseUser },
      { id: 't-1h', userId: 'u1', title: 'Task 1h', deadline: new Date(+now + 45 * 60_000), user: baseUser },
      { id: 't-overdue', userId: 'u1', title: 'Task overdue', deadline: new Date(+now - 30 * 60_000), user: baseUser },
    ]);

    const count = await createDeadlineReminders(now);

    expect(count).toBe(3);
    expect(fixture.dispatchNotification).toHaveBeenCalledTimes(3);
    const keys = fixture.dispatchNotification.mock.calls.map(c => c[0].dedupeKey);
    expect(keys[0]).toMatch(/^deadline:t-24h:24h:/);
    expect(keys[1]).toMatch(/^deadline:t-1h:1h:/);
    expect(keys[2]).toMatch(/^overdue:t-overdue:/);
    // Urgent (<=3h) and overdue alerts include Telegram channel
    expect(fixture.dispatchNotification.mock.calls[1][0].channels).toContain('TELEGRAM');
    expect(fixture.dispatchNotification.mock.calls[2][0].channels).toContain('TELEGRAM');
  });

  it('dispatches upcoming class and study session reminders within user lead time', async () => {
    const now = new Date('2026-12-25T07:00:00.000Z');
    const user = { timezone: 'Asia/Ho_Chi_Minh', reminderLeadMinutes: 15, notificationsEnabled: true, status: 'ACTIVE' };
    fixture.findEvents.mockResolvedValue([
      { id: 'ev-soon', userId: 'u1', title: 'CS101', eventType: 'CLASS', location: 'A5.203', startTime: new Date(+now + 10 * 60_000), user },
      { id: 'ev-later', userId: 'u1', title: 'Later', eventType: 'CLASS', location: null, startTime: new Date(+now + 60 * 60_000), user },
    ]);
    fixture.findBlocks.mockResolvedValue([
      { id: 'b-soon', userId: 'u1', location: 'Thư viện', startTime: new Date(+now + 12 * 60_000), task: { title: 'Ôn CSP', user } },
    ]);

    const sent = await createUpcomingSessionReminders(now);

    expect(sent).toBe(2);
    expect(fixture.dispatchNotification).toHaveBeenCalledTimes(2);
    expect(fixture.dispatchNotification.mock.calls[0][0].category).toBe('CLASS_REMINDER');
    expect(fixture.dispatchNotification.mock.calls[1][0].category).toBe('SESSION_REMINDER');
  });

  it('deletes expired sessions and OAuth attempts with one shared cutoff', async () => {
    fixture.deleteSessions.mockResolvedValue({ count: 3 });
    fixture.deleteAttempts.mockResolvedValue({ count: 2 });
    const cutoff = new Date('2030-09-14T00:00:00.000Z');

    await expect(cleanupExpiredAuthentication(cutoff)).resolves.toEqual({ sessions: 3, oauthAttempts: 2 });

    expect(fixture.deleteSessions).toHaveBeenCalledWith({ where: { expiresAt: { lte: cutoff } } });
    expect(fixture.deleteAttempts).toHaveBeenCalledWith({ where: { expiresAt: { lte: cutoff } } });
  });

  it('logs only a bounded diagnostic code and never an exception message', () => {
    const error = Object.assign(new Error('query and student data must stay private'), { code: 'P2010' });
    expect(workerErrorSummary(error)).toEqual({ name: 'Error', code: 'P2010' });
    expect(JSON.stringify(workerErrorSummary(error))).not.toContain('student data');
    expect(workerErrorSummary({ code: 'unsafe code with spaces', token: 'secret' }))
      .toEqual({ name: 'object', code: 'UNEXPECTED_ERROR' });
  });

  it('claims, syncs and releases the lease for a newly signed-in user integration', async () => {
    fixture.findIntegration.mockResolvedValue({ id: 'int-ued-1', provider: 'UED', encryptedSecret: 'secret', failures: 0 });
    fixture.updateIntegrations.mockResolvedValue({ count: 1 });
    fixture.syncUed.mockResolvedValue({ records: 10, imported: 10, proposals: 0 });

    await expect(syncUserIntegrationNow('user-1', 'UED')).resolves.toBe(true);

    expect(fixture.findIntegration).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ userId: 'user-1', provider: 'UED', status: 'CONNECTED', user: { status: 'ACTIVE' } }),
    }));
    expect(fixture.syncUed).toHaveBeenCalledWith('int-ued-1');
    expect(fixture.updateIntegrations).toHaveBeenCalledTimes(2);
  });
});
