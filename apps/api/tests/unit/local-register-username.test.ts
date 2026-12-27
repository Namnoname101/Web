import { beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

const mockDb = {
  user: {
    findFirst: vi.fn(),
    findUniqueOrThrow: vi.fn(),
    create: vi.fn(),
  },
  accessWhitelist: {
    findFirst: vi.fn(),
    update: vi.fn(),
  },
  systemPolicy: {
    findUnique: vi.fn(),
  },
  session: {
    create: vi.fn(),
  },
  $transaction: vi.fn(async (cb: (tx: typeof mockDb) => unknown) => cb(mockDb)),
};

vi.mock('@personal-schedule/database', () => ({
  getPrismaClient: () => mockDb,
}));

vi.mock('../../src/modules/system/policy.service.js', () => ({
  getSystemPolicy: vi.fn(async () => ({
    id: 'default',
    registrationMode: 'OPEN_DOMAIN',
    allowedEmailDomains: ['gmail.com'],
    defaultAutomationMode: 'FULL_AUTO',
  })),
  isEmailDomainAllowed: (email: string, domains: string[]) => domains.some(d => email.endsWith(`@${d}`)),
  normalizeAllowedDomains: (domains: string[]) => domains,
}));

vi.mock('../../src/lib/audit.js', () => ({
  recordAuditLog: vi.fn(async () => undefined),
  requestIp: () => '127.0.0.1',
}));

vi.mock('../../src/modules/notifications/notification.service.js', () => ({
  dispatchNotification: vi.fn(async () => ({ created: false, notificationId: null, deliveries: [] })),
}));

vi.mock('../../src/modules/auth/session.js', () => ({
  issueSession: vi.fn(async () => undefined),
  publicUser: (u: Record<string, unknown>) => u,
  requireUser: (_req: unknown, _res: unknown, next: () => void) => next(),
}));

import { localAuthRouter } from '../../src/modules/auth/local-auth.routes.js';
import { errorHandler } from '../../src/lib/errors.js';

async function withServer(fn: (baseUrl: string) => Promise<void>) {
  const app = express();
  app.use(express.json());
  app.use('/api/v1', localAuthRouter);
  app.use(errorHandler);
  const server: Server = createServer(app);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  try {
    await fn(`http://127.0.0.1:${port}/api/v1`);
  } finally {
    await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
  }
}

describe('local registration username separation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockDb.user.findFirst.mockResolvedValue(null);
    mockDb.accessWhitelist.findFirst.mockResolvedValue(null);
  });

  it('rejects studentId field during public registration (strict schema)', async () => {
    await withServer(async baseUrl => {
      const res = await fetch(`${baseUrl}/auth/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name: 'Kẻ mạo danh',
          email: 'attacker@gmail.com',
          studentId: '3120224021',
          password: 'Password123',
        }),
      });
      expect(res.status).toBe(400);
      expect(mockDb.user.create).not.toHaveBeenCalled();
    });
  });

  it('accepts username during registration and stores studentId as null', async () => {
    const createdUser = {
      id: 'new-user-1',
      name: 'Nguyễn Văn A',
      email: 'nguyenvana@gmail.com',
      username: 'nguyenvana',
      studentId: null,
      status: 'ACTIVE',
      role: 'STUDENT',
    };
    mockDb.user.create.mockResolvedValueOnce(createdUser);
    mockDb.user.findUniqueOrThrow.mockResolvedValueOnce(createdUser);

    await withServer(async baseUrl => {
      const res = await fetch(`${baseUrl}/auth/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name: 'Nguyễn Văn A',
          email: 'nguyenvana@gmail.com',
          username: 'NguyenVanA',
          password: 'Password123',
        }),
      });
      expect(res.status).toBe(201);
      expect(mockDb.user.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            email: 'nguyenvana@gmail.com',
            username: 'nguyenvana',
            studentId: null,
          }),
        }),
      );
      expect(mockDb.accessWhitelist.findFirst).toHaveBeenCalledWith({
        where: { claimedByUserId: null, email: 'nguyenvana@gmail.com' },
      });
    });
  });

  it('rejects @ued.udn.vn school email during local registration', async () => {
    await withServer(async baseUrl => {
      const res = await fetch(`${baseUrl}/auth/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name: 'Sinh viên UED',
          email: 'sv@ued.udn.vn',
          password: 'Password123',
        }),
      });
      const body = await res.json() as { error?: { code?: string } };
      expect(res.status).toBe(400);
      expect(body.error?.code).toBe('EDU_EMAIL_REGISTRATION_BLOCKED');
      expect(mockDb.user.create).not.toHaveBeenCalled();
    });
  });

  it('rejects .edu.vn and .edu emails during local registration', async () => {
    await withServer(async baseUrl => {
      for (const email of ['sv@dut.edu.vn', 'student@mit.edu']) {
        const res = await fetch(`${baseUrl}/auth/register`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            name: 'Sinh viên EDU',
            email,
            password: 'Password123',
          }),
        });
        const body = await res.json() as { error?: { code?: string } };
        expect(res.status).toBe(400);
        expect(body.error?.code).toBe('EDU_EMAIL_REGISTRATION_BLOCKED');
      }
      expect(mockDb.user.create).not.toHaveBeenCalled();
    });
  });

  it('rejects other non-gmail domains during local registration', async () => {
    await withServer(async baseUrl => {
      const res = await fetch(`${baseUrl}/auth/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name: 'Người dùng khác',
          email: 'user@yahoo.com',
          password: 'Password123',
        }),
      });
      const body = await res.json() as { error?: { code?: string } };
      expect(res.status).toBe(400);
      expect(body.error?.code).toBe('GMAIL_ONLY_REGISTRATION');
      expect(mockDb.user.create).not.toHaveBeenCalled();
    });
  });
});
