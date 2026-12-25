import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { getPrismaClient, Prisma } from '@personal-schedule/database';
import { config } from '../../config.js';
import { decrypt, encrypt, hash, token } from '../../lib/crypto.js';
import { ApiError } from '../../lib/errors.js';
import { recordAuditLog, requestIp } from '../../lib/audit.js';
import { lockUser } from '../../lib/transaction.js';
import { cookie, cookieOptions, issueSession } from './session.js';
import { pkcePair } from '../integrations/outlook/oauth.js';
import { getSystemPolicy, isEmailDomainAllowed, normalizeAllowedDomains } from '../system/policy.service.js';
import { dispatchNotification } from '../notifications/notification.service.js';

const BROWSER_COOKIE = 'ued_google_browser';
const ATTEMPT_MS = 10 * 60_000;
const randomToken = /^[A-Za-z0-9_-]{43}$/;

interface GoogleUserInfo {
  sub?: unknown;
  email?: unknown;
  email_verified?: unknown;
  name?: unknown;
}

export const googleAuthRouter = Router();

const googleStartLimit = rateLimit({
  windowMs: 15 * 60_000,
  limit: 15,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { error: { code: 'OAUTH_START_RATE_LIMIT' } },
});

function assertGoogleConfigured(): void {
  if (!config.google.clientId || !config.google.clientSecret) {
    throw new ApiError(503, 'GOOGLE_NOT_CONFIGURED', 'Google OAuth chưa được cấu hình trên máy chủ.');
  }
}

async function exchangeGoogleCode(code: string, verifier: string): Promise<string> {
  let response: Response;
  try {
    response = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(20_000),
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: config.google.clientId,
        client_secret: config.google.clientSecret,
        code,
        grant_type: 'authorization_code',
        redirect_uri: config.google.redirectUri,
        code_verifier: verifier,
      }),
    });
  } catch {
    throw new ApiError(502, 'GOOGLE_UNAVAILABLE');
  }
  const body = await response.json().catch(() => ({})) as Record<string, unknown>;
  if (!response.ok || typeof body.access_token !== 'string' || !body.access_token) {
    throw new ApiError(502, 'GOOGLE_SIGNIN_FAILED');
  }
  return body.access_token;
}

async function fetchGoogleUserInfo(accessToken: string): Promise<{ sub: string; email: string; name: string }> {
  let response: Response;
  try {
    response = await fetch('https://openidconnect.googleapis.com/v1/userinfo', {
      redirect: 'error',
      signal: AbortSignal.timeout(20_000),
      headers: { Authorization: `Bearer ${accessToken}` },
    });
  } catch {
    throw new ApiError(502, 'GOOGLE_UNAVAILABLE');
  }
  if (!response.ok) throw new ApiError(502, 'GOOGLE_SIGNIN_FAILED');
  const data = await response.json().catch(() => ({})) as GoogleUserInfo;
  if (typeof data.sub !== 'string' || !data.sub || data.sub.length > 255) {
    throw new ApiError(502, 'GOOGLE_SIGNIN_FAILED');
  }
  if (typeof data.email !== 'string' || !data.email || data.email.length > 320 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(data.email.trim())) {
    throw new ApiError(403, 'GOOGLE_EMAIL_UNVERIFIED');
  }
  if (data.email_verified !== true) {
    throw new ApiError(403, 'GOOGLE_EMAIL_UNVERIFIED');
  }
  const email = data.email.trim().toLowerCase();
  const name = (typeof data.name === 'string' && data.name.trim() ? data.name.trim() : email.split('@')[0]).slice(0, 120);
  return { sub: data.sub, email, name };
}

googleAuthRouter.get('/auth/google/start', googleStartLimit, async (_req, res) => {
  assertGoogleConfigured();
  const state = token();
  const browser = token();
  const pkce = pkcePair();
  const stateHash = hash(state);
  const prisma = getPrismaClient();
  await prisma.oAuthAttempt.deleteMany({ where: { expiresAt: { lte: new Date() } } });
  await prisma.oAuthAttempt.create({
    data: {
      stateHash,
      browserHash: hash(browser),
      encryptedSecret: encrypt({ verifier: pkce.verifier }, `GOOGLE_OAUTH:${stateHash}`),
      userId: null,
      expiresAt: new Date(Date.now() + ATTEMPT_MS),
    },
  });
  res.cookie(BROWSER_COOKIE, browser, { ...cookieOptions, maxAge: ATTEMPT_MS });
  res.setHeader('Cache-Control', 'no-store');
  const authUrl = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  authUrl.search = new URLSearchParams({
    client_id: config.google.clientId,
    redirect_uri: config.google.redirectUri,
    response_type: 'code',
    scope: 'openid email profile',
    state,
    code_challenge: pkce.challenge,
    code_challenge_method: 'S256',
    prompt: 'select_account',
  }).toString();
  res.redirect(authUrl.toString());
});

googleAuthRouter.get('/auth/google/callback', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  let claim: { stateHash: string; browserHash: string } | undefined;
  try {
    assertGoogleConfigured();
    const state = typeof req.query.state === 'string' ? req.query.state : '';
    const browser = cookie(req, BROWSER_COOKIE) || '';
    if (!randomToken.test(state) || !randomToken.test(browser)) throw new ApiError(400, 'OAUTH_STATE_INVALID');
    const prisma = getPrismaClient();
    const stateHash = hash(state);
    const attempt = await prisma.oAuthAttempt.findUnique({ where: { stateHash } });
    if (!attempt || attempt.browserHash !== hash(browser) || +attempt.expiresAt <= Date.now()) {
      throw new ApiError(400, 'OAUTH_STATE_INVALID');
    }
    const browserHash = hash(token());
    const claimed = await prisma.oAuthAttempt.updateMany({
      where: { stateHash, browserHash: hash(browser), expiresAt: { gt: new Date() } },
      data: { browserHash },
    });
    if (claimed.count !== 1) throw new ApiError(400, 'OAUTH_STATE_INVALID');
    claim = { stateHash, browserHash };
    res.clearCookie(BROWSER_COOKIE, cookieOptions);
    if (req.query.error) throw new ApiError(400, 'GOOGLE_CONSENT_DECLINED');
    const code = typeof req.query.code === 'string' ? req.query.code : '';
    if (!code || code.length > 8192) throw new ApiError(400, 'OAUTH_CODE_MISSING');

    const { verifier } = decrypt<{ verifier: string }>(attempt.encryptedSecret, `GOOGLE_OAUTH:${stateHash}`);
    const accessToken = await exchangeGoogleCode(code, verifier);
    const profile = await fetchGoogleUserInfo(accessToken);

    const { user, createdPendingApproval } = await prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`GOOGLE:${profile.sub}`}, 0))::text`;
      const consumed = await tx.oAuthAttempt.deleteMany({ where: { ...claim!, expiresAt: { gt: new Date() } } });
      if (consumed.count !== 1) throw new ApiError(409, 'OAUTH_ATTEMPT_CANCELLED');

      let resolved = await tx.user.findUnique({ where: { googleId: profile.sub } });
      let pending = false;

      if (resolved) {
        if (resolved.status === 'SUSPENDED') throw new ApiError(403, 'ACCOUNT_SUSPENDED');
        if (resolved.status === 'PENDING_APPROVAL') throw new ApiError(403, 'ACCOUNT_PENDING_APPROVAL');
      } else {
        const byEmail = await tx.user.findUnique({ where: { email: profile.email } });
        if (byEmail) {
          if (byEmail.isDemo) throw new ApiError(403, 'ACCOUNT_LINK_NOT_ALLOWED');
          if (byEmail.status === 'SUSPENDED') throw new ApiError(403, 'ACCOUNT_SUSPENDED');
          if (byEmail.status === 'PENDING_APPROVAL') throw new ApiError(403, 'ACCOUNT_PENDING_APPROVAL');
          if (byEmail.googleId && byEmail.googleId !== profile.sub) throw new ApiError(409, 'GOOGLE_ACCOUNT_ALREADY_LINKED');
          resolved = await tx.user.update({
            where: { id: byEmail.id },
            data: {
              googleId: profile.sub,
              ...(byEmail.contactEmail ? {} : { contactEmail: profile.email }),
            },
          });
        } else {
          const policy = typeof tx.systemPolicy?.findUnique === 'function' ? await getSystemPolicy(tx) : null;
          const whitelistEntry = typeof tx.accessWhitelist?.findFirst === 'function'
            ? await tx.accessWhitelist.findFirst({ where: { claimedByUserId: null, email: profile.email } })
            : null;
          if (policy?.registrationMode === 'CLOSED') {
            throw new ApiError(403, 'REGISTRATION_CLOSED');
          }
          if (policy?.registrationMode === 'WHITELIST_ONLY' && !whitelistEntry) {
            throw new ApiError(403, 'REGISTRATION_WHITELIST_ONLY');
          }
          let initialStatus: 'ACTIVE' | 'PENDING_APPROVAL' = 'ACTIVE';
          if (whitelistEntry) {
            initialStatus = 'ACTIVE';
          } else if (policy?.registrationMode === 'ADMIN_APPROVAL') {
            initialStatus = 'PENDING_APPROVAL';
          } else if (policy?.registrationMode === 'OPEN_DOMAIN') {
            const allowedDomains = normalizeAllowedDomains(policy.allowedEmailDomains);
            initialStatus = isEmailDomainAllowed(profile.email, allowedDomains) ? 'ACTIVE' : 'PENDING_APPROVAL';
          }
          resolved = await tx.user.create({
            data: {
              email: profile.email,
              contactEmail: profile.email,
              name: profile.name,
              googleId: profile.sub,
              role: whitelistEntry?.role || 'STUDENT',
              status: initialStatus,
              ...(policy ? { automationMode: policy.defaultAutomationMode } : {}),
            },
          });
          if (whitelistEntry) {
            await tx.accessWhitelist.update({ where: { id: whitelistEntry.id }, data: { claimedByUserId: resolved.id } });
          }
          pending = initialStatus === 'PENDING_APPROVAL';
        }
      }

      await lockUser(tx, resolved.id);
      return { user: resolved, createdPendingApproval: pending };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, timeout: 15_000 });

    if (createdPendingApproval || user.status === 'PENDING_APPROVAL') {
      if (createdPendingApproval && typeof prisma.user?.findMany === 'function') {
        const admins = await prisma.user.findMany({ where: { role: 'ADMIN', status: 'ACTIVE' }, select: { id: true } });
        await Promise.all(admins.map(admin => dispatchNotification({
          userId: admin.id,
          category: 'SECURITY',
          titleVi: 'Có tài khoản Google mới chờ duyệt',
          titleEn: 'New Google account awaiting approval',
          bodyVi: `${user.name} (${user.email}) vừa đăng nhập Google và đang chờ bạn duyệt.`,
          bodyEn: `${user.name} (${user.email}) signed in with Google and awaits your approval.`,
          actionUrl: '#admin',
          channels: ['IN_APP', 'BROWSER', 'EMAIL'],
          force: true,
        }).catch(() => undefined)));
      }
      throw new ApiError(403, 'ACCOUNT_PENDING_APPROVAL');
    }

    if (user.status === 'SUSPENDED') throw new ApiError(403, 'ACCOUNT_SUSPENDED');
    await issueSession(user.id, res, 'GOOGLE');
    await recordAuditLog({
      actorId: user.id,
      actorRole: user.role ?? 'STUDENT',
      action: 'USER_LOGIN',
      targetType: 'USER',
      targetId: user.id,
      ipAddress: requestIp(req),
      metadata: { method: 'GOOGLE' },
    });
    res.redirect(`${config.webOrigin}/?google=connected`);
  } catch (error) {
    const code = error instanceof ApiError ? error.code : 'GOOGLE_SIGNIN_FAILED';
    res.redirect(`${config.webOrigin}/?authError=${encodeURIComponent(code)}`);
  } finally {
    if (claim) await getPrismaClient().oAuthAttempt.deleteMany({ where: claim }).catch(() => undefined);
  }
});
