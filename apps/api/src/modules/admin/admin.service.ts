import { getPrismaClient, type UserRole, type UserStatus } from '@personal-schedule/database';
import { ApiError } from '../../lib/errors.js';
import { assertGmailEmail } from '../../lib/email-policy.js';
import { recordAuditLog } from '../../lib/audit.js';
import { hashPassword, validatePasswordStrength } from '../../lib/password.js';
import { publicUser } from '../auth/session.js';
import { dispatchNotification } from '../notifications/notification.service.js';
import { globalRoomHub } from '../realtime/room-hub.js';
import { computeUedPortalHealth, getSystemPolicy, normalizeAllowedDomains, updateSystemPolicy, type PolicyUpdateInput } from '../system/policy.service.js';
import { getWorkerHealth } from '../../jobs/worker-loop.js';
import { isSmtpConfigured } from '../notifications/email.channel.js';
import { isTelegramConfigured } from '../../integrations/telegram/telegram.service.js';

const db = () => getPrismaClient();

export async function getAdminOverview() {
  const since24h = new Date(Date.now() - 24 * 3_600_000);
  const [
    usersByRole,
    usersByStatus,
    roomsByStatus,
    automationRuns24h,
    deliveriesByStatus,
    integrationsByStatus,
    policy,
  ] = await Promise.all([
    db().user.groupBy({ by: ['role'], _count: { _all: true } }),
    db().user.groupBy({ by: ['status'], _count: { _all: true } }),
    db().studyRoom.groupBy({ by: ['status'], _count: { _all: true } }),
    db().automationRun.count({ where: { createdAt: { gte: since24h } } }),
    db().notificationDelivery.groupBy({ by: ['channel', 'status'], _count: { _all: true } }),
    db().integration.groupBy({ by: ['provider', 'status'], _count: { _all: true } }),
    getSystemPolicy(),
  ]);

  return {
    users: {
      byRole: Object.fromEntries(usersByRole.map(r => [r.role, r._count._all])),
      byStatus: Object.fromEntries(usersByStatus.map(s => [s.status, s._count._all])),
      total: usersByStatus.reduce((sum, s) => sum + s._count._all, 0),
    },
    studyRooms: {
      byStatus: Object.fromEntries(roomsByStatus.map(r => [r.status, r._count._all])),
      total: roomsByStatus.reduce((sum, r) => sum + r._count._all, 0),
    },
    automation: {
      runsLast24h: automationRuns24h,
      defaultMode: policy.defaultAutomationMode,
    },
    notifications: {
      channels: {
        inApp: true,
        browser: true,
        smtpConfigured: isSmtpConfigured(),
        telegramConfigured: isTelegramConfigured(),
      },
      deliveries: deliveriesByStatus.map(d => ({
        channel: d.channel,
        status: d.status,
        count: d._count._all,
      })),
    },
    integrations: integrationsByStatus.map(i => ({
      provider: i.provider,
      status: i.status,
      count: i._count._all,
    })),
    uedPortalHealth: computeUedPortalHealth(policy.uedPortalFallbackBanner),
    workerHealth: getWorkerHealth(),
    policy: {
      ...policy,
      allowedEmailDomains: normalizeAllowedDomains(policy.allowedEmailDomains),
    },
  };
}

export async function listAdminUsers(filters: {
  q?: string;
  role?: UserRole;
  status?: UserStatus;
  limit?: number;
}) {
  const q = filters.q?.trim();
  const users = await db().user.findMany({
    where: {
      ...(filters.role ? { role: filters.role } : {}),
      ...(filters.status ? { status: filters.status } : {}),
      ...(q
        ? {
            OR: [
              { name: { contains: q, mode: 'insensitive' } },
              { email: { contains: q, mode: 'insensitive' } },
              { studentId: { contains: q, mode: 'insensitive' } },
            ],
          }
        : {}),
    },
    orderBy: [{ status: 'asc' }, { createdAt: 'desc' }],
    take: Math.min(200, Math.max(1, filters.limit ?? 100)),
  });

  return users.map(u => ({
    ...publicUser(u),
    suspendedReason: u.suspendedReason,
    createdAt: u.createdAt.toISOString(),
  }));
}

export async function createAdminUser(
  actor: { id: string; role: UserRole },
  input: {
    name: string;
    email: string;
    studentId?: string | null;
    password: string;
    role: UserRole;
    status?: UserStatus;
  },
  ipAddress?: string | null,
) {
  const strength = validatePasswordStrength(input.password);
  if (!strength.valid) throw new ApiError(400, 'WEAK_PASSWORD', strength.reason);

  const email = input.email.trim().toLowerCase();
  assertGmailEmail(email, 'general');
  const studentId = input.studentId?.trim() || null;
  const existing = await db().user.findFirst({
    where: { OR: [{ email }, ...(studentId ? [{ studentId: { equals: studentId, mode: 'insensitive' as const } }] : [])] },
  });
  if (existing) throw new ApiError(409, 'ACCOUNT_EXISTS', 'Email hoặc MSSV đã tồn tại.');

  const created = await db().user.create({
    data: {
      name: input.name.trim(),
      email,
      contactEmail: email,
      studentId,
      passwordHash: hashPassword(input.password),
      role: input.role,
      status: input.status ?? 'ACTIVE',
    },
  });

  await recordAuditLog({
    actorId: actor.id,
    actorRole: actor.role,
    action: 'USER_CREATED_BY_ADMIN',
    targetType: 'USER',
    targetId: created.id,
    ipAddress,
    metadata: { email, studentId, role: created.role, status: created.status },
  });

  return publicUser(created);
}

export async function updateAdminUser(
  actor: { id: string; role: UserRole },
  targetUserId: string,
  input: {
    role?: UserRole;
    status?: UserStatus;
    suspendedReason?: string | null;
    newPassword?: string;
  },
  ipAddress?: string | null,
) {
  const target = await db().user.findUnique({ where: { id: targetUserId } });
  if (!target) throw new ApiError(404, 'USER_NOT_FOUND', 'Không tìm thấy người dùng.');

  // Guardrail: never allow removing or suspending the last active ADMIN account.
  const demotingAdmin = target.role === 'ADMIN' && ((input.role && input.role !== 'ADMIN') || (input.status && input.status !== 'ACTIVE'));
  if (demotingAdmin) {
    const activeAdmins = await db().user.count({ where: { role: 'ADMIN', status: 'ACTIVE' } });
    if (activeAdmins <= 1) {
      throw new ApiError(409, 'LAST_ADMIN_PROTECTED', 'Không thể hạ quyền hoặc khóa tài khoản Quản trị viên hoạt động cuối cùng.');
    }
  }

  let passwordHash: string | undefined;
  if (input.newPassword) {
    const strength = validatePasswordStrength(input.newPassword);
    if (!strength.valid) throw new ApiError(400, 'WEAK_PASSWORD', strength.reason);
    passwordHash = hashPassword(input.newPassword);
  }

  const updated = await db().user.update({
    where: { id: targetUserId },
    data: {
      ...(input.role !== undefined ? { role: input.role } : {}),
      ...(input.status !== undefined ? { status: input.status } : {}),
      ...(input.suspendedReason !== undefined ? { suspendedReason: input.suspendedReason } : {}),
      ...(input.status === 'ACTIVE' ? { suspendedReason: null } : {}),
      ...(passwordHash ? { passwordHash } : {}),
    },
  });

  if (input.status === 'SUSPENDED') {
    await db().session.deleteMany({ where: { userId: targetUserId } });
    globalRoomHub.disconnectUserSockets(targetUserId, 'account:suspended', {
      reason: input.suspendedReason || 'Tài khoản đã bị tạm khóa bởi quản trị viên.',
    });
    await recordAuditLog({
      actorId: actor.id,
      actorRole: actor.role,
      action: 'USER_SUSPENDED',
      targetType: 'USER',
      targetId: targetUserId,
      ipAddress,
      metadata: { reason: input.suspendedReason || null },
    });
  } else if (target.status === 'PENDING_APPROVAL' && input.status === 'ACTIVE') {
    await recordAuditLog({
      actorId: actor.id,
      actorRole: actor.role,
      action: 'USER_APPROVED',
      targetType: 'USER',
      targetId: targetUserId,
      ipAddress,
    });
    await dispatchNotification({
      userId: targetUserId,
      category: 'SECURITY',
      titleVi: 'Tài khoản của bạn đã được phê duyệt',
      titleEn: 'Your account has been approved',
      bodyVi: 'Quản trị viên đã kích hoạt tài khoản SchedUED của bạn. Bạn có thể đăng nhập và sử dụng ngay.',
      bodyEn: 'An administrator has approved your SchedUED account. You can sign in now.',
      channels: ['IN_APP', 'EMAIL'],
      force: true,
    }).catch(() => undefined);
  }

  if (input.role && input.role !== target.role) {
    await recordAuditLog({
      actorId: actor.id,
      actorRole: actor.role,
      action: 'USER_ROLE_CHANGED',
      targetType: 'USER',
      targetId: targetUserId,
      ipAddress,
      metadata: { from: target.role, to: input.role },
    });
  }

  return publicUser(updated);
}

export async function listAdminStudyRooms(filters: { status?: string; q?: string }) {
  const q = filters.q?.trim();
  const rooms = await db().studyRoom.findMany({
    where: {
      ...(filters.status && ['PENDING_APPROVAL', 'SCHEDULED', 'ACTIVE', 'CLOSED', 'REJECTED'].includes(filters.status)
        ? { status: filters.status as 'PENDING_APPROVAL' | 'SCHEDULED' | 'ACTIVE' | 'CLOSED' | 'REJECTED' }
        : {}),
      ...(q
        ? {
            OR: [
              { title: { contains: q, mode: 'insensitive' } },
              { creator: { name: { contains: q, mode: 'insensitive' } } },
              { creator: { studentId: { contains: q, mode: 'insensitive' } } },
            ],
          }
        : {}),
    },
    include: {
      host: { select: { id: true, name: true, studentId: true, role: true } },
      creator: { select: { id: true, name: true, studentId: true, role: true } },
      closedBy: { select: { id: true, name: true, role: true } },
      _count: { select: { participants: true, messages: true } },
    },
    orderBy: [{ createdAt: 'desc' }],
    take: 100,
  });

  return rooms.map(room => ({
    id: room.id,
    title: room.title,
    description: room.description,
    status: room.status,
    roomType: room.roomType,
    isClosed: room.isClosed,
    hasPasscode: Boolean(room.passcode),
    maxParticipants: room.maxParticipants,
    participantCount: room._count.participants,
    messageCount: room._count.messages,
    host: room.host,
    creator: room.creator || room.host,
    closedBy: room.closedBy,
    closeReason: room.closeReason,
    scheduledStartAt: room.scheduledStartAt,
    scheduledEndAt: room.scheduledEndAt,
    closedAt: room.closedAt,
    createdAt: room.createdAt,
  }));
}

export async function listWhitelist() {
  return db().accessWhitelist.findMany({
    orderBy: { createdAt: 'desc' },
    take: 300,
  });
}

export async function upsertWhitelistEntries(
  actor: { id: string; role: UserRole },
  entries: Array<{ studentId?: string | null; email?: string | null; fullName?: string | null; role?: UserRole; note?: string | null }>,
  ipAddress?: string | null,
) {
  let added = 0;
  let skipped = 0;
  for (const raw of entries.slice(0, 500)) {
    const email = raw.email?.trim().toLowerCase() || null;
    if (email) assertGmailEmail(email, 'general');
    const studentId = raw.studentId?.trim() || null;
    if (!email && !studentId) {
      skipped++;
      continue;
    }
    const exists = await db().accessWhitelist.findFirst({
      where: {
        OR: [
          ...(email ? [{ email }] : []),
          ...(studentId ? [{ studentId: { equals: studentId, mode: 'insensitive' as const } }] : []),
        ],
      },
    });
    if (exists) {
      skipped++;
      continue;
    }
    await db().accessWhitelist.create({
      data: {
        email,
        studentId,
        fullName: raw.fullName?.trim() || null,
        role: raw.role ?? 'STUDENT',
        note: raw.note?.trim() || null,
        createdById: actor.id,
      },
    });
    added++;
  }

  await recordAuditLog({
    actorId: actor.id,
    actorRole: actor.role,
    action: 'WHITELIST_UPDATED',
    targetType: 'WHITELIST',
    ipAddress,
    metadata: { added, skipped },
  });

  return { added, skipped };
}

export async function deleteWhitelistEntry(actor: { id: string; role: UserRole }, id: string, ipAddress?: string | null) {
  const deleted = await db().accessWhitelist.deleteMany({ where: { id } });
  if (!deleted.count) throw new ApiError(404, 'NOT_FOUND');
  await recordAuditLog({
    actorId: actor.id,
    actorRole: actor.role,
    action: 'WHITELIST_DELETED',
    targetType: 'WHITELIST',
    targetId: id,
    ipAddress,
  });
  return { deleted: true };
}

export async function saveAdminPolicy(
  actor: { id: string; role: UserRole },
  input: PolicyUpdateInput,
  ipAddress?: string | null,
) {
  const policy = await updateSystemPolicy(actor.id, input);
  await recordAuditLog({
    actorId: actor.id,
    actorRole: actor.role,
    action: 'POLICY_UPDATED',
    targetType: 'SYSTEM_POLICY',
    targetId: 'default',
    ipAddress,
    metadata: input as Record<string, unknown>,
  });
  return {
    ...policy,
    allowedEmailDomains: normalizeAllowedDomains(policy.allowedEmailDomains),
  };
}

export async function listAuditLogs(filters: { action?: string; targetType?: string; limit?: number }) {
  return db().auditLog.findMany({
    where: {
      ...(filters.action ? { action: { contains: filters.action, mode: 'insensitive' } } : {}),
      ...(filters.targetType ? { targetType: { contains: filters.targetType, mode: 'insensitive' } } : {}),
    },
    include: {
      actor: { select: { id: true, name: true, email: true, studentId: true, role: true } },
    },
    orderBy: { createdAt: 'desc' },
    take: Math.min(200, Math.max(1, filters.limit ?? 100)),
  });
}

export async function listNotificationDeliveries(limit = 100) {
  return db().notificationDelivery.findMany({
    include: {
      user: { select: { id: true, name: true, email: true, studentId: true } },
      notification: { select: { id: true, titleVi: true, titleEn: true, category: true } },
    },
    orderBy: { createdAt: 'desc' },
    take: Math.min(200, Math.max(1, limit)),
  });
}

export async function broadcastAnnouncement(
  actor: { id: string; role: UserRole; name: string },
  input: {
    targetRole: 'ALL' | 'STUDENT' | 'LECTURER';
    titleVi: string;
    titleEn?: string;
    bodyVi: string;
    bodyEn?: string;
  },
  ipAddress?: string | null,
) {
  const recipients = await db().user.findMany({
    where: {
      status: 'ACTIVE',
      isDemo: false,
      ...(input.targetRole !== 'ALL' ? { role: input.targetRole } : {}),
    },
    select: { id: true },
  });

  let sent = 0;
  for (const recipient of recipients) {
    const res = await dispatchNotification({
      userId: recipient.id,
      category: 'SYSTEM_ANNOUNCEMENT',
      titleVi: input.titleVi,
      titleEn: input.titleEn || input.titleVi,
      bodyVi: input.bodyVi,
      bodyEn: input.bodyEn || input.bodyVi,
      actionUrl: '#notifications',
      channels: ['IN_APP', 'BROWSER', 'EMAIL', 'TELEGRAM'],
      force: true,
    }).catch(() => ({ created: false }));
    if (res.created) sent++;
  }

  await recordAuditLog({
    actorId: actor.id,
    actorRole: actor.role,
    action: 'ANNOUNCEMENT_BROADCAST',
    targetType: 'SYSTEM',
    ipAddress,
    metadata: { targetRole: input.targetRole, recipientCount: recipients.length, sent },
  });

  return { recipients: recipients.length, sent };
}
