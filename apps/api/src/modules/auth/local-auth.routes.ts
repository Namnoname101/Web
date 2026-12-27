import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { z } from 'zod';
import { getPrismaClient } from '@personal-schedule/database';
import { ApiError } from '../../lib/errors.js';
import { recordAuditLog, requestIp } from '../../lib/audit.js';
import { hashPassword, validatePasswordStrength, verifyPassword } from '../../lib/password.js';
import { issueSession, publicUser, requireUser } from './session.js';
import { getSystemPolicy, isEmailDomainAllowed, normalizeAllowedDomains } from '../system/policy.service.js';
import { dispatchNotification } from '../notifications/notification.service.js';

export const localAuthRouter = Router();
const db = () => getPrismaClient();

const authRateLimit = rateLimit({
  windowMs: 15 * 60_000,
  limit: 20,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { error: { code: 'AUTH_RATE_LIMIT' } },
});

const loginSchema = z.object({
  identifier: z.string().trim().min(3).max(320),
  password: z.string().min(1).max(128),
}).strict();

const registerSchema = z.object({
  email: z.string().trim().email().max(320),
  username: z.string().trim().regex(/^[a-zA-Z0-9._-]{3,32}$/).optional().or(z.literal('')),
  name: z.string().trim().min(2).max(120),
  password: z.string().min(8).max(128),
}).strict();

const setPasswordSchema = z.object({
  currentPassword: z.string().max(128).optional(),
  newPassword: z.string().min(8).max(128),
  contactEmail: z.string().trim().email().max(320).optional().or(z.literal('')),
}).strict();

localAuthRouter.post('/auth/login', authRateLimit, async (req, res) => {
  const input = loginSchema.parse(req.body);
  const normalized = input.identifier.trim().toLowerCase();
  const user = await db().user.findFirst({
    where: {
      OR: [
        { email: normalized },
        { username: { equals: normalized, mode: 'insensitive' } },
        { studentId: { equals: input.identifier.trim(), mode: 'insensitive' } },
      ],
    },
  });

  if (!user || !user.passwordHash || !verifyPassword(input.password, user.passwordHash)) {
    throw new ApiError(401, 'INVALID_CREDENTIALS', 'Email/MSSV hoặc mật khẩu không chính xác.');
  }
  if (user.status === 'PENDING_APPROVAL') {
    throw new ApiError(403, 'ACCOUNT_PENDING_APPROVAL', 'Tài khoản của bạn đang chờ quản trị viên phê duyệt.');
  }
  if (user.status === 'SUSPENDED') {
    throw new ApiError(403, 'ACCOUNT_SUSPENDED', user.suspendedReason || 'Tài khoản đã bị tạm khóa bởi quản trị viên.');
  }

  await issueSession(user.id, res, 'LOCAL');
  await recordAuditLog({
    actorId: user.id,
    actorRole: user.role,
    action: 'USER_LOGIN',
    targetType: 'USER',
    targetId: user.id,
    ipAddress: requestIp(req),
    metadata: { method: 'LOCAL' },
  });

  const refreshed = await db().user.findUniqueOrThrow({ where: { id: user.id } });
  res.json({ user: publicUser(refreshed) });
});

const getEmailDomain = (email: string) => {
  const atIndex = email.lastIndexOf('@');
  return atIndex >= 0 ? email.slice(atIndex + 1).toLowerCase() : '';
};

const isSchoolOrEduDomain = (domain: string) =>
  domain === 'ued.udn.vn'
  || domain.endsWith('.ued.udn.vn')
  || domain === 'udn.vn'
  || domain.endsWith('.udn.vn')
  || domain === 'edu.vn'
  || domain.endsWith('.edu.vn')
  || domain === 'edu'
  || domain.endsWith('.edu');

localAuthRouter.post('/auth/register', authRateLimit, async (req, res) => {
  const input = registerSchema.parse(req.body);
  const strength = validatePasswordStrength(input.password);
  if (!strength.valid) {
    throw new ApiError(400, 'WEAK_PASSWORD', strength.reason || 'Mật khẩu phải từ 8 ký tự, gồm cả chữ và số.');
  }

  const email = input.email.trim().toLowerCase();
  const domain = getEmailDomain(email);
  if (domain !== 'gmail.com') {
    if (isSchoolOrEduDomain(domain)) {
      throw new ApiError(
        400,
        'EDU_EMAIL_REGISTRATION_BLOCKED',
        'Không cho phép đăng ký nội bộ bằng email trường (.edu / @ued.udn.vn). Vui lòng dùng "Tiếp tục bằng tài khoản UED" hoặc "Microsoft (Email trường)", hoặc đăng ký bằng @gmail.com.',
      );
    }
    throw new ApiError(
      400,
      'GMAIL_ONLY_REGISTRATION',
      'Đăng ký tài khoản mới chỉ hỗ trợ địa chỉ @gmail.com.',
    );
  }
  const username = input.username?.trim().toLowerCase() || null;
  const policy = await getSystemPolicy();

  if (policy.registrationMode === 'CLOSED') {
    throw new ApiError(403, 'REGISTRATION_CLOSED', 'Hệ thống tạm thời đóng đăng ký mới. Vui lòng liên hệ quản trị viên.');
  }

  const existing = await db().user.findFirst({
    where: {
      OR: [
        { email },
        ...(username ? [{ username: { equals: username, mode: 'insensitive' as const } }] : []),
      ],
    },
  });
  if (existing) {
    throw new ApiError(409, 'ACCOUNT_EXISTS', 'Email hoặc tên đăng nhập (username) này đã được sử dụng.');
  }

  const whitelistEntry = await db().accessWhitelist.findFirst({
    where: {
      claimedByUserId: null,
      email,
    },
  });

  const allowedDomains = normalizeAllowedDomains(policy.allowedEmailDomains);
  const domainAllowed = isEmailDomainAllowed(email, allowedDomains);

  let initialStatus: 'ACTIVE' | 'PENDING_APPROVAL' = 'ACTIVE';
  let assignedRole = whitelistEntry?.role || 'STUDENT';

  if (whitelistEntry) {
    initialStatus = 'ACTIVE';
  } else if (policy.registrationMode === 'WHITELIST_ONLY') {
    throw new ApiError(
      403,
      'REGISTRATION_WHITELIST_ONLY',
      'Hiện tại hệ thống chỉ cho phép đăng ký với Email/MSSV nằm trong danh sách duyệt trước (Whitelist).',
    );
  } else if (policy.registrationMode === 'ADMIN_APPROVAL') {
    initialStatus = 'PENDING_APPROVAL';
  } else if (policy.registrationMode === 'OPEN_DOMAIN') {
    initialStatus = domainAllowed ? 'ACTIVE' : 'PENDING_APPROVAL';
  }

  const passwordHash = hashPassword(input.password);
  const user = await db().$transaction(async tx => {
    const created = await tx.user.create({
      data: {
        email,
        contactEmail: email,
        username,
        studentId: null,
        name: input.name,
        passwordHash,
        role: assignedRole,
        status: initialStatus,
        automationMode: policy.defaultAutomationMode,
      },
    });
    if (whitelistEntry) {
      await tx.accessWhitelist.update({
        where: { id: whitelistEntry.id },
        data: { claimedByUserId: created.id },
      });
    }
    return created;
  });

  await recordAuditLog({
    actorId: user.id,
    actorRole: user.role,
    action: 'USER_REGISTER',
    targetType: 'USER',
    targetId: user.id,
    ipAddress: requestIp(req),
    metadata: { status: initialStatus, whitelisted: Boolean(whitelistEntry), registrationMode: policy.registrationMode },
  });

  if (initialStatus === 'PENDING_APPROVAL') {
    const admins = await db().user.findMany({ where: { role: 'ADMIN', status: 'ACTIVE' }, select: { id: true } });
    await Promise.all(admins.map(admin => dispatchNotification({
      userId: admin.id,
      category: 'SECURITY',
      titleVi: 'Có tài khoản mới chờ phê duyệt',
      titleEn: 'New account awaiting approval',
      bodyVi: `${user.name} (${user.email}${user.username ? ` · @${user.username}` : ''}) vừa đăng ký và đang chờ bạn duyệt.`,
      bodyEn: `${user.name} (${user.email}${user.username ? ` · @${user.username}` : ''}) registered and awaits your approval.`,
      actionUrl: '#admin',
      channels: ['IN_APP', 'BROWSER', 'EMAIL'],
      force: true,
    }).catch(() => undefined)));

    res.status(202).json({
      status: 'PENDING_APPROVAL',
      message: 'Đăng ký thành công. Tài khoản đang chờ quản trị viên phê duyệt trước khi đăng nhập.',
    });
    return;
  }

  await issueSession(user.id, res, 'LOCAL');
  const refreshed = await db().user.findUniqueOrThrow({ where: { id: user.id } });
  res.status(201).json({ status: 'ACTIVE', user: publicUser(refreshed) });
});

localAuthRouter.post('/auth/set-password', requireUser, async (req, res) => {
  if (req.user!.isDemo) {
    throw new ApiError(403, 'DEMO_ACCOUNT_RESTRICTED', 'Tài khoản demo không thể đặt mật khẩu nội bộ.');
  }
  const input = setPasswordSchema.parse(req.body);
  const strength = validatePasswordStrength(input.newPassword);
  if (!strength.valid) {
    throw new ApiError(400, 'WEAK_PASSWORD', strength.reason || 'Mật khẩu phải từ 8 ký tự, gồm cả chữ và số.');
  }

  const currentUser = await db().user.findUniqueOrThrow({ where: { id: req.user!.id } });
  if (currentUser.passwordHash) {
    if (!input.currentPassword || !verifyPassword(input.currentPassword, currentUser.passwordHash)) {
      throw new ApiError(400, 'CURRENT_PASSWORD_INVALID', 'Mật khẩu hiện tại không chính xác.');
    }
  }

  const contactEmail = input.contactEmail !== undefined
    ? (input.contactEmail.trim().toLowerCase() || null)
    : undefined;

  const updated = await db().user.update({
    where: { id: currentUser.id },
    data: {
      passwordHash: hashPassword(input.newPassword),
      ...(contactEmail !== undefined ? { contactEmail } : {}),
    },
  });

  await recordAuditLog({
    actorId: updated.id,
    actorRole: updated.role,
    action: 'PASSWORD_UPDATED',
    targetType: 'USER',
    targetId: updated.id,
    ipAddress: requestIp(req),
  });

  res.json({ updated: true, user: publicUser(updated) });
});
