import { describe, expect, it, vi, beforeEach } from 'vitest';

const mockDb = {
  pushSubscription: {
    findMany: vi.fn(),
    update: vi.fn(),
    deleteMany: vi.fn(),
  },
  user: {
    findUnique: vi.fn(),
  },
  notification: {
    findUnique: vi.fn(),
    create: vi.fn(),
  },
  notificationDelivery: {
    upsert: vi.fn(),
  },
};

const mockSendNotification = vi.fn();
const mockSetVapidDetails = vi.fn();
const mockHasUserSocket = vi.fn();
const mockSendToUser = vi.fn();

vi.mock('@personal-schedule/database', () => ({
  getPrismaClient: () => mockDb,
}));

vi.mock('web-push', () => ({
  setVapidDetails: (...args: unknown[]) => mockSetVapidDetails(...args),
  sendNotification: (...args: unknown[]) => mockSendNotification(...args),
}));

vi.mock('../../src/modules/realtime/room-hub.js', () => ({
  globalRoomHub: {
    hasUserSocket: (...args: unknown[]) => mockHasUserSocket(...args),
    sendToUser: (...args: unknown[]) => mockSendToUser(...args),
  },
}));

import { formatTelegramReminder, isTelegramConfigured, sendTelegramMessage } from '../../src/integrations/telegram/telegram.service.js';
import { isRealEmailAddress } from '../../src/modules/notifications/email.channel.js';
import { isWebPushConfigured, sendWebPushToUser } from '../../src/modules/notifications/web-push.channel.js';
import { dispatchNotification } from '../../src/modules/notifications/notification.service.js';

describe('Multi-channel notification helpers', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    mockDb.pushSubscription.findMany.mockReset();
    mockDb.pushSubscription.update.mockReset();
    mockDb.pushSubscription.deleteMany.mockReset();
    mockDb.user.findUnique.mockReset();
    mockDb.notification.findUnique.mockReset();
    mockDb.notification.create.mockReset();
    mockDb.notificationDelivery.upsert.mockReset();
    mockSendNotification.mockReset();
    mockSetVapidDetails.mockReset();
    mockHasUserSocket.mockReset();
    mockSendToUser.mockReset();
    delete process.env.TELEGRAM_BOT_TOKEN;
    delete process.env.VAPID_PUBLIC_KEY;
    delete process.env.VAPID_PRIVATE_KEY;
    delete process.env.VAPID_SUBJECT;
  });

  it('distinguishes real emails from invalid placeholders', () => {
    expect(isRealEmailAddress('3120224021@ued.udn.vn')).toBe(true);
    expect(isRealEmailAddress('student@gmail.com')).toBe(true);
    expect(isRealEmailAddress('3120224021@students.ued.invalid')).toBe(false);
    expect(isRealEmailAddress('demo-abc@example.invalid')).toBe(false);
    expect(isRealEmailAddress('not-an-email')).toBe(false);
    expect(isRealEmailAddress(null)).toBe(false);
  });

  it('formats telegram reminders safely and allows hash routes', () => {
    expect(formatTelegramReminder('Nhắc hạn', 'Bài tập sắp tới hạn', '#tasks')).toBe('Nhắc hạn\n\nBài tập sắp tới hạn\n\n#tasks');
    expect(formatTelegramReminder('Alert', 'Body', 'javascript:alert(1)')).toBe('Alert\n\nBody');
  });

  it('validates telegram config and chatId safely without calling network', async () => {
    expect(isTelegramConfigured()).toBe(false);
    expect(await sendTelegramMessage('invalid-id', 'hello')).toEqual({ ok: false, error: 'TELEGRAM_INVALID_CHAT_ID' });
    expect(await sendTelegramMessage('123456789', 'hello')).toEqual({ ok: false, error: 'TELEGRAM_NOT_CONFIGURED' });
  });

  it('sends telegram messages via native fetch when configured', async () => {
    process.env.TELEGRAM_BOT_TOKEN = '123456:ABCDEF_test_token';
    expect(isTelegramConfigured()).toBe(true);
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ ok: true, result: { message_id: 99 } }), { status: 200 }),
    );
    const res = await sendTelegramMessage('987654321', 'Deadline in 1h');
    expect(res).toEqual({ ok: true, messageId: 99 });
    expect(fetchSpy).toHaveBeenCalledOnce();
  });

  it('skips web push cleanly when VAPID keys are not configured', async () => {
    expect(isWebPushConfigured()).toBe(false);
    const res = await sendWebPushToUser('user-1', { id: 'n-1', title: 'Test', body: 'Hello' });
    expect(res).toEqual({ attempted: 0, delivered: 0, failed: 0, expiredRemoved: 0, lastError: 'WEB_PUSH_NOT_CONFIGURED' });
    expect(mockDb.pushSubscription.findMany).not.toHaveBeenCalled();
  });

  it('delivers web push and removes expired 410 subscriptions automatically', async () => {
    process.env.VAPID_PUBLIC_KEY = 'pub-key-1';
    process.env.VAPID_PRIVATE_KEY = 'priv-key-1';
    expect(isWebPushConfigured()).toBe(true);
    mockDb.pushSubscription.findMany.mockResolvedValue([
      { id: 'sub-ok', endpoint: 'https://push.example/ok', p256dh: 'p256-ok', auth: 'auth-ok' },
      { id: 'sub-gone', endpoint: 'https://push.example/gone', p256dh: 'p256-gone', auth: 'auth-gone' },
    ]);
    mockDb.pushSubscription.update.mockResolvedValue({});
    mockDb.pushSubscription.deleteMany.mockResolvedValue({ count: 1 });
    mockSendNotification
      .mockResolvedValueOnce({ statusCode: 201 })
      .mockRejectedValueOnce({ statusCode: 410 });

    const res = await sendWebPushToUser('user-1', {
      id: 'n-2',
      title: 'Sắp đến hạn',
      body: 'Nộp đề cương trước 21:00',
      actionUrl: '#tasks',
    });

    expect(res).toEqual({ attempted: 2, delivered: 1, failed: 0, expiredRemoved: 1, lastError: null });
    expect(mockDb.pushSubscription.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'sub-ok' } }),
    );
    expect(mockDb.pushSubscription.deleteMany).toHaveBeenCalledWith({ where: { id: 'sub-gone' } });
  });

  it('suppresses duplicate client browserNotify when Web Push already delivered', async () => {
    process.env.VAPID_PUBLIC_KEY = 'pub-key-2';
    process.env.VAPID_PRIVATE_KEY = 'priv-key-2';
    mockDb.user.findUnique.mockResolvedValue({
      id: 'user-2',
      locale: 'vi',
      notificationsEnabled: true,
      browserNotificationsEnabled: true,
      emailNotificationsEnabled: false,
      telegramNotificationsEnabled: false,
      email: 'sv@example.invalid',
      contactEmail: null,
      telegramChatId: null,
    });
    mockDb.notification.create.mockResolvedValue({
      id: 'notif-1',
      userId: 'user-2',
      titleVi: 'Nhắc hạn',
      titleEn: 'Reminder',
      bodyVi: 'Còn 1 giờ',
      bodyEn: '1 hour left',
    });
    mockDb.notificationDelivery.upsert.mockResolvedValue({});
    mockDb.pushSubscription.findMany.mockResolvedValue([
      { id: 'sub-1', endpoint: 'https://push.example/1', p256dh: 'p256-1', auth: 'auth-1' },
    ]);
    mockDb.pushSubscription.update.mockResolvedValue({});
    mockSendNotification.mockResolvedValue({ statusCode: 201 });
    mockHasUserSocket.mockReturnValue(true);

    const res = await dispatchNotification({
      userId: 'user-2',
      category: 'DEADLINE_REMINDER',
      titleVi: 'Nhắc hạn',
      titleEn: 'Reminder',
      bodyVi: 'Còn 1 giờ',
      bodyEn: '1 hour left',
      actionUrl: '#tasks',
      channels: ['IN_APP', 'BROWSER'],
    });

    expect(res.created).toBe(true);
    expect(res.deliveries.find(d => d.channel === 'BROWSER')).toMatchObject({
      status: 'SENT',
      recipient: 'WEB_PUSH',
    });
    expect(mockSendToUser).toHaveBeenCalledWith(
      'user-2',
      'notification:new',
      expect.objectContaining({ browserNotify: false }),
    );
  });

  it('honestly records BROWSER as SKIPPED (NO_PUSH_SUBSCRIPTION) when unsubscribed', async () => {
    process.env.VAPID_PUBLIC_KEY = 'pub-key-3';
    process.env.VAPID_PRIVATE_KEY = 'priv-key-3';
    mockDb.user.findUnique.mockResolvedValue({
      id: 'user-3',
      locale: 'vi',
      notificationsEnabled: true,
      browserNotificationsEnabled: true,
      emailNotificationsEnabled: false,
      telegramNotificationsEnabled: false,
      email: 'demo@example.invalid',
      contactEmail: null,
      telegramChatId: null,
    });
    mockDb.notification.create.mockResolvedValue({
      id: 'notif-2',
      userId: 'user-3',
      titleVi: 'Kiểm tra',
      titleEn: 'Test',
      bodyVi: 'Chưa bật thiết bị',
      bodyEn: 'Not subscribed',
    });
    mockDb.notificationDelivery.upsert.mockResolvedValue({});
    mockDb.pushSubscription.findMany.mockResolvedValue([]);
    mockHasUserSocket.mockReturnValue(true);

    const res = await dispatchNotification({
      userId: 'user-3',
      category: 'SYSTEM_ANNOUNCEMENT',
      titleVi: 'Kiểm tra',
      titleEn: 'Test',
      bodyVi: 'Chưa bật thiết bị',
      bodyEn: 'Not subscribed',
      channels: ['IN_APP', 'BROWSER'],
      force: true,
    });

    expect(res.deliveries.find(d => d.channel === 'BROWSER')).toMatchObject({
      status: 'SKIPPED',
      error: 'NO_PUSH_SUBSCRIPTION',
    });
    expect(mockSendToUser).toHaveBeenCalledWith(
      'user-3',
      'notification:new',
      expect.objectContaining({ browserNotify: true }),
    );
  });
});
