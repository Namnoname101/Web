import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { z } from 'zod';
import { config } from '../../../config.js';
import { ApiError } from '../../../lib/errors.js';
import { recordAuditLog, requestIp } from '../../../lib/audit.js';
import { cookie, cookieOptions, issueSession, publicUser } from '../../auth/session.js';
import { getPrismaClient } from '@personal-schedule/database';
import { dispatchNotification } from '../../notifications/notification.service.js';
import { getUedAdapter, uedReadiness } from './adapter.js';
import { closeChallenge, startUedLogin, submitUedLogin, UED_CHALLENGE_TTL_MS } from './browser.js';
import { connectVerifiedUed } from './ued.service.js';
import { syncUserIntegrationNow } from '../../../jobs/worker-loop.js';
import { recordUedPortalFailure, recordUedPortalSuccess } from '../../system/policy.service.js';

const LOGIN_SYNC_WAIT_MS = 15_000;

async function awaitSyncWithDeadline(userId: string, timeoutMs = LOGIN_SYNC_WAIT_MS): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<boolean>(resolve => {
    timer = setTimeout(() => resolve(false), timeoutMs);
    timer.unref();
  });
  try {
    return await Promise.race([
      syncUserIntegrationNow(userId, 'UED').catch(() => false),
      deadline,
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export const uedRouter = Router();
const CHALLENGE_COOKIE = 'ued_challenge';
const challengeCookieOptions = { ...cookieOptions, path: '/api/v1/auth/ued', maxAge: UED_CHALLENGE_TTL_MS };
const loginLimit = rateLimit({ windowMs: 15 * 60_000, limit: 15, standardHeaders: 'draft-8', legacyHeaders: false,
  message: { error: { code: 'UED_LOGIN_RATE_LIMIT' } } });
// A started challenge owns a real Chromium context for up to five minutes.
// Bound starts separately from CAPTCHA submissions so one client cannot hold
// every browser slot with a handful of abandoned challenges.
const challengeStartLimit = rateLimit({ windowMs: 10 * 60_000, limit: 3, standardHeaders: 'draft-8', legacyHeaders: false,
  message: { error: { code: 'UED_CHALLENGE_RATE_LIMIT' } } });
const submission = z.object({ challengeId: z.string().min(32).max(100),
  studentId: z.string().trim().regex(/^[a-zA-Z0-9._-]{3,64}$/),
  password: z.string().min(1).max(256), captcha: z.string().trim().min(1).max(128).optional() }).strict();

uedRouter.get('/integrations/ued/readiness', (_req, res) => res.json(uedReadiness()));
uedRouter.use('/auth/ued', loginLimit, (_req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); });
uedRouter.post('/auth/ued/start', challengeStartLimit, async (req, res) => {
  z.object({}).strict().parse(req.body);
  await closeChallenge(cookie(req, CHALLENGE_COOKIE));
  const { browserToken, ...result } = await startUedLogin(getUedAdapter(), req.user?.id);
  res.cookie(CHALLENGE_COOKIE, browserToken, challengeCookieOptions).json(result);
});
uedRouter.post('/auth/ued/submit', async (req, res) => {
  const input = submission.parse(req.body);
  let result;
  try {
    result = await submitUedLogin(cookie(req, CHALLENGE_COOKIE), input, req.user?.id);
  } catch (error) {
    const code = (error as { code?: string })?.code || 'UED_PORTAL_UNAVAILABLE';
    recordUedPortalFailure(code);
    throw error;
  }
  if (result.status !== 'VERIFIED') { res.json(result); return; }
  recordUedPortalSuccess();
  res.clearCookie(CHALLENGE_COOKIE, { path: challengeCookieOptions.path, secure: config.production });
  const user = await connectVerifiedUed(result.identity, result.storageState, req.user?.id);
  if (user.status === 'PENDING_APPROVAL') {
    const admins = await getPrismaClient().user.findMany({ where: { role: 'ADMIN', status: 'ACTIVE' }, select: { id: true } });
    await Promise.all(admins.map(admin => dispatchNotification({
      userId: admin.id,
      category: 'SECURITY',
      titleVi: 'Có tài khoản UED mới chờ duyệt',
      titleEn: 'New UED account awaiting approval',
      bodyVi: `${user.name} (${user.studentId || user.email}) vừa xác thực cổng UED và đang chờ bạn duyệt.`,
      bodyEn: `${user.name} (${user.studentId || user.email}) verified UED portal login and awaits your approval.`,
      actionUrl: '#admin',
      channels: ['IN_APP', 'BROWSER', 'EMAIL'],
      force: true,
    }).catch(() => undefined)));
    throw new ApiError(403, 'ACCOUNT_PENDING_APPROVAL', 'Tài khoản của bạn đang chờ quản trị viên phê duyệt.');
  }
  if (user.status === 'SUSPENDED') {
    throw new ApiError(403, 'ACCOUNT_SUSPENDED', user.suspendedReason || 'Tài khoản đã bị tạm khóa bởi quản trị viên.');
  }
  await issueSession(user.id, res, 'UED');
  await recordAuditLog({
    actorId: user.id,
    actorRole: user.role ?? 'STUDENT',
    action: 'USER_LOGIN',
    targetType: 'USER',
    targetId: user.id,
    ipAddress: requestIp(req),
    metadata: { method: 'UED' },
  });
  const synced = await awaitSyncWithDeadline(user.id);
  res.json({ status: 'CONNECTED', user: publicUser(user), synced });
});
uedRouter.delete('/auth/ued/challenge', async (req, res) => {
  await closeChallenge(cookie(req, CHALLENGE_COOKIE));
  res.clearCookie(CHALLENGE_COOKIE, { path: challengeCookieOptions.path, secure: config.production }).status(204).end();
});
