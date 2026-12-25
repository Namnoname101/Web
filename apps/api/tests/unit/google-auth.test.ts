import { createServer, type Server } from 'node:http';
import express from 'express';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const fixture = vi.hoisted(() => ({
  prisma: {} as any,
  issueSession: vi.fn(),
  recordAuditLog: vi.fn(),
  dispatchNotification: vi.fn(),
  config: {
    production: false,
    webOrigin: 'http://localhost:5173',
    google: {
      clientId: 'google-client-id',
      clientSecret: 'google-client-secret',
      redirectUri: 'http://localhost:3000/api/v1/auth/google/callback',
    },
  },
}));

vi.mock('@personal-schedule/database', () => ({
  getPrismaClient: () => fixture.prisma,
  Prisma: { TransactionIsolationLevel: { ReadCommitted: 'ReadCommitted' } },
}));
vi.mock('../../src/config.js', () => ({ config: fixture.config }));
vi.mock('../../src/lib/crypto.js', () => ({
  token: () => 'c'.repeat(43),
  hash: (value: string) => `hash:${value}`,
  encrypt: () => 'encrypted',
  decrypt: () => ({ verifier: 'verifier' }),
}));
vi.mock('../../src/lib/transaction.js', () => ({ lockUser: vi.fn() }));
vi.mock('../../src/lib/audit.js', () => ({ recordAuditLog: fixture.recordAuditLog, requestIp: () => '127.0.0.1' }));
vi.mock('../../src/modules/notifications/notification.service.js', () => ({
  dispatchNotification: fixture.dispatchNotification,
}));
vi.mock('../../src/modules/auth/session.js', () => ({
  cookie: (req: any) => req.headers.cookie,
  cookieOptions: { path: '/' },
  issueSession: fixture.issueSession,
}));

import { googleAuthRouter } from '../../src/modules/auth/google-auth.routes.js';
import { errorHandler } from '../../src/lib/errors.js';

const state = 'a'.repeat(43);
const browser = 'b'.repeat(43);
let server: Server;
let origin: string;
let attempt: any;

beforeAll(async () => {
  const app = express();
  app.use(googleAuthRouter);
  app.use(errorHandler);
  server = createServer(app);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing test server address');
  origin = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.restoreAllMocks();
  fixture.config.google.clientId = 'google-client-id';
  fixture.config.google.clientSecret = 'google-client-secret';
  fixture.dispatchNotification.mockResolvedValue({ created: true, notificationId: 'n1', deliveries: [] });
  attempt = {
    stateHash: `hash:${state}`,
    browserHash: `hash:${browser}`,
    userId: null,
    encryptedSecret: 'enc',
    expiresAt: new Date(Date.now() + 600_000),
  };
  fixture.prisma = {
    $queryRaw: vi.fn(),
    $transaction: vi.fn(async (cb: (tx: any) => unknown) => cb(fixture.prisma)),
    oAuthAttempt: {
      create: vi.fn(),
      findUnique: vi.fn(async () => (attempt ? { ...attempt } : null)),
      updateMany: vi.fn(async ({ where, data }: any) => {
        if (!attempt || attempt.browserHash !== where.browserHash || +attempt.expiresAt <= Date.now()) return { count: 0 };
        Object.assign(attempt, data);
        return { count: 1 };
      }),
      deleteMany: vi.fn(async ({ where }: any) => {
        if (!attempt || (where?.stateHash && attempt.stateHash !== where.stateHash)) return { count: 0 };
        attempt = null;
        return { count: 1 };
      }),
    },
    systemPolicy: {
      findUnique: vi.fn(async () => ({
        id: 'default',
        registrationMode: 'OPEN_DOMAIN',
        allowedEmailDomains: ['ued.udn.vn'],
        defaultAutomationMode: 'FULL_AUTO',
      })),
      upsert: vi.fn(),
    },
    accessWhitelist: {
      findFirst: vi.fn(async () => null),
      update: vi.fn(),
    },
    user: {
      findUnique: vi.fn(async () => null),
      findMany: vi.fn(async () => [{ id: 'admin-1' }]),
      create: vi.fn(async ({ data }: any) => ({ id: 'new-user-1', ...data })),
      update: vi.fn(async ({ data }: any) => ({ id: 'existing-1', ...data })),
    },
  };
});

const realFetch = globalThis.fetch.bind(globalThis);

function mockGoogleFetch(profile: Record<string, unknown>) {
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = String(input);
    if (url.includes('oauth2.googleapis.com/token')) {
      return new Response(JSON.stringify({ access_token: 'g-access-token' }), { status: 200 });
    }
    if (url.includes('openidconnect.googleapis.com/v1/userinfo')) {
      return new Response(JSON.stringify(profile), { status: 200 });
    }
    return realFetch(input, init);
  });
}

function callback() {
  return fetch(`${origin}/auth/google/callback?state=${state}&code=test-code`, {
    headers: { Cookie: browser },
    redirect: 'manual',
  });
}

describe('Google OAuth2 + PKCE routes', () => {
  it('returns 503 on /auth/google/start when Google env keys are missing', async () => {
    fixture.config.google.clientId = '';
    fixture.config.google.clientSecret = '';
    const res = await fetch(`${origin}/auth/google/start`, { redirect: 'manual' });
    expect(res.status).toBe(503);
    const json = await res.json() as { error: { code: string } };
    expect(json.error.code).toBe('GOOGLE_NOT_CONFIGURED');
  });

  it('redirects to Google OAuth2 authorization endpoint with PKCE S256', async () => {
    const res = await fetch(`${origin}/auth/google/start`, { redirect: 'manual' });
    expect(res.status).toBe(302);
    const loc = res.headers.get('location') || '';
    expect(loc).toContain('https://accounts.google.com/o/oauth2/v2/auth');
    expect(loc).toContain('code_challenge_method=S256');
    expect(fixture.prisma.oAuthAttempt.create).toHaveBeenCalledOnce();
  });

  it('activates @ued.udn.vn user under OPEN_DOMAIN, issues GOOGLE session, and writes audit log', async () => {
    mockGoogleFetch({ sub: 'g-sub-1', email: 'sv01@ued.udn.vn', email_verified: true, name: 'Sinh Viên A' });
    const res = await callback();
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toContain('google=connected');
    expect(fixture.prisma.user.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ email: 'sv01@ued.udn.vn', status: 'ACTIVE', googleId: 'g-sub-1' }),
    }));
    expect(fixture.issueSession).toHaveBeenCalledWith('new-user-1', expect.anything(), 'GOOGLE');
    expect(fixture.recordAuditLog).toHaveBeenCalledWith(expect.objectContaining({
      action: 'USER_LOGIN',
      metadata: { method: 'GOOGLE' },
    }));
  });

  it('sets external @gmail.com user to PENDING_APPROVAL under OPEN_DOMAIN without issuing session', async () => {
    mockGoogleFetch({ sub: 'g-sub-2', email: 'outsider@gmail.com', email_verified: true, name: 'External User' });
    const res = await callback();
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toContain('ACCOUNT_PENDING_APPROVAL');
    expect(fixture.prisma.user.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ email: 'outsider@gmail.com', status: 'PENDING_APPROVAL' }),
    }));
    expect(fixture.issueSession).not.toHaveBeenCalled();
    expect(fixture.dispatchNotification).toHaveBeenCalledOnce();
  });

  it('rejects suspended users and CLOSED registration policy', async () => {
    mockGoogleFetch({ sub: 'g-sub-3', email: 'banned@ued.udn.vn', email_verified: true, name: 'Banned' });
    fixture.prisma.user.findUnique.mockResolvedValueOnce({
      id: 'banned-1', email: 'banned@ued.udn.vn', googleId: 'g-sub-3', status: 'SUSPENDED', role: 'STUDENT',
    });
    const suspendedRes = await callback();
    expect(suspendedRes.headers.get('location')).toContain('ACCOUNT_SUSPENDED');
    expect(fixture.issueSession).not.toHaveBeenCalled();

    attempt = {
      stateHash: `hash:${state}`,
      browserHash: `hash:${browser}`,
      userId: null,
      encryptedSecret: 'enc',
      expiresAt: new Date(Date.now() + 600_000),
    };
    fixture.prisma.systemPolicy.findUnique.mockResolvedValueOnce({
      id: 'default', registrationMode: 'CLOSED', allowedEmailDomains: ['ued.udn.vn'], defaultAutomationMode: 'FULL_AUTO',
    });
    mockGoogleFetch({ sub: 'g-sub-4', email: 'new@ued.udn.vn', email_verified: true, name: 'New User' });
    const closedRes = await callback();
    expect(closedRes.headers.get('location')).toContain('REGISTRATION_CLOSED');
    expect(fixture.issueSession).not.toHaveBeenCalled();
  });
});
