import type { RequestHandler, Response, Request } from 'express';
import { getPrismaClient, type User, type UserRole } from '@personal-schedule/database';
import { config } from '../../config.js';
import { hash, token } from '../../lib/crypto.js';
import { ApiError } from '../../lib/errors.js';
import { clock } from '../scheduling/planner.js';

declare global { namespace Express { interface Request { user?: User; sessionId?: string } } }
export const SESSION_COOKIE = 'ued_session';
export type LoginMethod = 'UED' | 'LOCAL' | 'MICROSOFT' | 'GOOGLE' | 'DEMO';

export function cookie(req: Request, name: string): string | undefined {
  if (req.cookies && typeof req.cookies[name] === 'string') return req.cookies[name];
  const value = req.headers.cookie?.split(';').map(x => x.trim()).find(x => x.startsWith(`${name}=`))?.slice(name.length + 1);
  try { return value ? decodeURIComponent(value) : undefined; } catch { return undefined; }
}

export const cookieOptions = { httpOnly: true, sameSite: 'lax' as const, secure: config.production, path: '/' };

export async function issueSession(userId: string, response: Response, method?: LoginMethod) {
  const value = token();
  const expiresAt = new Date(Date.now() + 7 * 86_400_000);
  const db = getPrismaClient();
  await db.session.create({ data: { userId, tokenHash: hash(value), expiresAt } });
  if (method) {
    await db.user.update({
      where: { id: userId },
      data: { lastLoginAt: new Date(), lastLoginMethod: method },
    }).catch(() => undefined);
  }
  response.cookie(SESSION_COOKIE, value, { ...cookieOptions, expires: expiresAt });
}

export const attachSession: RequestHandler = async (req, _res, next) => {
  const value = cookie(req, SESSION_COOKIE);
  if (value) {
    const db = getPrismaClient();
    const session = await db.session.findUnique({ where: { tokenHash: hash(value) }, include: { user: true } });
    if (session && +session.expiresAt > Date.now()) {
      if (session.user.status === 'ACTIVE') {
        req.user = session.user;
        req.sessionId = session.id;
      } else if (session.user.status === 'SUSPENDED') {
        await db.session.deleteMany({ where: { id: session.id } }).catch(() => undefined);
      }
    } else if (session) {
      await db.session.deleteMany({ where: { id: session.id, expiresAt: { lte: new Date() } } });
    }
  }
  next();
};

export const requireUser: RequestHandler = (req, _res, next) => {
  if (!req.user) throw new ApiError(401, 'AUTH_REQUIRED');
  if (req.user.status === 'SUSPENDED') throw new ApiError(403, 'ACCOUNT_SUSPENDED');
  if (req.user.status === 'PENDING_APPROVAL') throw new ApiError(403, 'ACCOUNT_PENDING_APPROVAL');
  next();
};

export function requireRole(...roles: UserRole[]): RequestHandler {
  return (req, _res, next) => {
    if (!req.user) throw new ApiError(401, 'AUTH_REQUIRED');
    if (req.user.status !== 'ACTIVE') throw new ApiError(403, 'ACCOUNT_NOT_ACTIVE');
    if (!roles.includes(req.user.role)) throw new ApiError(403, 'FORBIDDEN', 'Bạn không có quyền thực hiện thao tác này.');
    next();
  };
}

export function publicUser(user: User) {
  const deadlineAlertHours = Array.isArray(user.deadlineAlertHours)
    ? user.deadlineAlertHours.filter((v): v is number => typeof v === 'number' && Number.isFinite(v))
    : [24, 3, 1];
  return {
    id: user.id,
    email: user.email,
    username: user.username ?? null,
    name: user.name,
    studentId: user.studentId,
    role: user.role,
    status: user.status,
    locale: user.locale,
    timezone: user.timezone,
    activeStartTime: clock(user.activeStartTime),
    activeEndTime: clock(user.activeEndTime),
    breakStartTime: clock(user.breakStartTime),
    breakEndTime: clock(user.breakEndTime),
    minBlockMinutes: user.minBlockMinutes,
    travelMinutes: user.travelMinutes,
    studyLocation: user.studyLocation,
    notificationsEnabled: user.notificationsEnabled,
    emailNotificationsEnabled: user.emailNotificationsEnabled,
    telegramNotificationsEnabled: user.telegramNotificationsEnabled,
    browserNotificationsEnabled: user.browserNotificationsEnabled,
    contactEmail: user.contactEmail,
    telegramConnected: Boolean(user.telegramChatId),
    automationMode: user.automationMode,
    autoApplySchoolChanges: user.autoApplySchoolChanges,
    autoRescheduleOnConflict: user.autoRescheduleOnConflict,
    reminderLeadMinutes: user.reminderLeadMinutes,
    deadlineAlertHours,
    hasLocalPassword: Boolean(user.passwordHash),
    lastLoginAt: user.lastLoginAt ? user.lastLoginAt.toISOString() : null,
    lastLoginMethod: user.lastLoginMethod,
    isDemo: user.isDemo,
  };
}

export const protectMutations: RequestHandler = (req, _res, next) => {
  if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
    if (req.headers.origin !== config.webOrigin) throw new ApiError(403, 'ORIGIN_NOT_ALLOWED');
    const hasBody = req.headers['content-length'] && req.headers['content-length'] !== '0';
    if (hasBody && !req.is('application/json')) throw new ApiError(415, 'JSON_REQUIRED');
  }
  next();
};
