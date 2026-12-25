import { describe, expect, it, vi, beforeEach } from 'vitest';

const mockDb = {
  user: {
    findUnique: vi.fn(),
    findMany: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
  },
  directConversation: {
    findUnique: vi.fn(),
    create: vi.fn(),
  },
  integration: {
    findUnique: vi.fn(),
    upsert: vi.fn(),
  },
  notificationDelivery: {
    findMany: vi.fn(),
    update: vi.fn(),
  },
  systemPolicy: {
    findUnique: vi.fn(),
    upsert: vi.fn(),
  },
  accessWhitelist: {
    findFirst: vi.fn(),
    update: vi.fn(),
  },
  $transaction: vi.fn(async (cb: (tx: typeof mockDb) => unknown) => cb(mockDb)),
};

vi.mock('@personal-schedule/database', () => ({
  getPrismaClient: () => mockDb,
}));

vi.mock('../../src/lib/crypto.js', () => ({
  encrypt: () => 'enc',
  decrypt: () => ({}),
  hash: (v: string) => `h:${v}`,
}));

vi.mock('../../src/lib/transaction.js', () => ({
  bumpVersion: vi.fn(),
  withUser: vi.fn(async (_uid: string, cb: (tx: typeof mockDb) => unknown) => cb(mockDb)),
}));

vi.mock('../../src/modules/notifications/email.channel.js', () => ({
  isRealEmailAddress: () => true,
  sendEmailReminder: vi.fn(),
}));

vi.mock('../../src/integrations/telegram/telegram.service.js', () => ({
  formatTelegramReminder: (t: string, b: string) => `${t}\n${b}`,
  isTelegramConfigured: () => false,
  sendTelegramMessage: vi.fn(),
}));

import { getOrCreateConversation, searchStudents } from '../../src/modules/chat/chat.service.js';
import { connectVerifiedUed } from '../../src/modules/integrations/ued/ued.service.js';
import { retryFailedDeliveries } from '../../src/modules/notifications/notification.service.js';

describe('Strict professor Round 1 regression tests', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('filters chat search to ACTIVE users inside the same real/demo boundary', async () => {
    mockDb.user.findUnique.mockResolvedValue({ id: 'u1', isDemo: false });
    mockDb.user.findMany.mockResolvedValue([{ id: 'u2', name: 'An', email: 'an@ued.udn.vn', studentId: '3120001' }]);

    await searchStudents('an', 'u1');

    expect(mockDb.user.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          status: 'ACTIVE',
          isDemo: false,
        }),
      }),
    );
  });

  it('blocks direct conversations with suspended or cross-demo accounts', async () => {
    mockDb.user.findMany.mockResolvedValueOnce([
      { id: 'u1', status: 'ACTIVE', isDemo: false },
      { id: 'u2', status: 'SUSPENDED', isDemo: false },
    ]);
    await expect(getOrCreateConversation('u1', 'u2')).rejects.toMatchObject({ status: 404, code: 'USER_NOT_AVAILABLE' });

    mockDb.user.findMany.mockResolvedValueOnce([
      { id: 'u1', status: 'ACTIVE', isDemo: false },
      { id: 'u2', status: 'ACTIVE', isDemo: true },
    ]);
    await expect(getOrCreateConversation('u1', 'u2')).rejects.toMatchObject({ status: 403, code: 'FORBIDDEN' });
  });

  it('rejects SUSPENDED and PENDING_APPROVAL users on UED portal sign-in', async () => {
    mockDb.user.findUnique.mockResolvedValueOnce({
      id: 'u1', studentId: '3120224021', status: 'SUSPENDED', suspendedReason: 'Vi phạm quy chế',
    });
    await expect(
      connectVerifiedUed({ studentId: '3120224021' }, { cookies: [], origins: [] }),
    ).rejects.toMatchObject({ status: 403, code: 'ACCOUNT_SUSPENDED' });

    mockDb.user.findUnique.mockResolvedValueOnce({
      id: 'u2', studentId: '3120224022', status: 'PENDING_APPROVAL',
    });
    await expect(
      connectVerifiedUed({ studentId: '3120224022' }, { cookies: [], origins: [] }),
    ).rejects.toMatchObject({ status: 403, code: 'ACCOUNT_PENDING_APPROVAL' });
  });

  it('skips retrying failed deliveries for inactive users or disabled channels', async () => {
    mockDb.notificationDelivery.findMany.mockResolvedValue([
      {
        id: 'd1',
        channel: 'EMAIL',
        recipient: 'a@ued.udn.vn',
        user: { status: 'SUSPENDED', locale: 'vi', emailNotificationsEnabled: true },
        notification: { category: 'DEADLINE_REMINDER', titleVi: 't', titleEn: 't', bodyVi: 'b', bodyEn: 'b', actionUrl: null },
      },
      {
        id: 'd2',
        channel: 'EMAIL',
        recipient: 'b@ued.udn.vn',
        user: { status: 'ACTIVE', locale: 'vi', emailNotificationsEnabled: false },
        notification: { category: 'DEADLINE_REMINDER', titleVi: 't', titleEn: 't', bodyVi: 'b', bodyEn: 'b', actionUrl: null },
      },
    ]);

    const retried = await retryFailedDeliveries();

    expect(retried).toBe(0);
    expect(mockDb.notificationDelivery.update).toHaveBeenNthCalledWith(1, {
      where: { id: 'd1' },
      data: { status: 'SKIPPED', lastError: 'USER_INACTIVE' },
    });
    expect(mockDb.notificationDelivery.update).toHaveBeenNthCalledWith(2, {
      where: { id: 'd2' },
      data: { status: 'SKIPPED', lastError: 'USER_DISABLED' },
    });
  });
});
