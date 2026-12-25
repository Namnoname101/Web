import { getPrismaClient, type StudyRoomType, type UserRole } from '@personal-schedule/database';
import { formatInTimeZone } from 'date-fns-tz';
import { ApiError } from '../../lib/errors.js';
import { recordAuditLog } from '../../lib/audit.js';
import { getSystemPolicy } from '../system/policy.service.js';
import { dispatchNotification } from '../notifications/notification.service.js';
import { globalRoomHub } from '../realtime/room-hub.js';

export interface StudyRoomActor {
  id: string;
  role?: UserRole;
  name?: string;
  isDemo?: boolean;
  timezone?: string;
}

export interface CreateStudyRoomInput {
  title: string;
  description?: string;
  passcode?: string;
  maxParticipants?: number;
  focusMinutes?: number;
  breakMinutes?: number;
  scheduledStartAt?: Date | string;
  scheduledEndAt?: Date | string;
  durationMinutes?: number;
  roomType?: StudyRoomType;
}

function toActor(actorOrUserId: string | StudyRoomActor): StudyRoomActor {
  return typeof actorOrUserId === 'string'
    ? { id: actorOrUserId, role: 'STUDENT' }
    : actorOrUserId;
}

function localHourFraction(date: Date, timezone = 'Asia/Ho_Chi_Minh'): number {
  const hhmm = formatInTimeZone(date, timezone, 'HH:mm');
  const [h, m] = hhmm.split(':').map(Number);
  return h + m / 60;
}

export async function createStudyRoom(
  actorOrUserId: string | StudyRoomActor,
  data: CreateStudyRoomInput,
  ipAddress?: string | null,
) {
  const db = getPrismaClient();
  const actor = toActor(actorOrUserId);
  const role: UserRole = actor.role ?? 'STUDENT';
  const tz = actor.timezone || 'Asia/Ho_Chi_Minh';

  const title = (data.title || '').trim();
  if (!title || title.length > 120) {
    throw new ApiError(400, 'INVALID_ROOM_TITLE', 'Tiêu đề phòng phải từ 1 đến 120 ký tự');
  }

  const requestedType: StudyRoomType = data.roomType
    ?? (data.passcode?.trim() ? 'PRIVATE' : 'PUBLIC');
  if (requestedType === 'OFFICIAL' && role === 'STUDENT') {
    throw new ApiError(403, 'OFFICIAL_ROOM_FORBIDDEN', 'Chỉ Giảng viên hoặc Quản trị viên mới có quyền tạo phòng học chính thức.');
  }

  const maxAllowedCapacity = requestedType === 'OFFICIAL' ? 16 : 8;
  const maxParticipants = data.maxParticipants ?? 6;
  if (maxParticipants < 2 || maxParticipants > maxAllowedCapacity) {
    throw new ApiError(400, 'INVALID_CAPACITY', `Số lượng người tham gia phải từ 2 đến ${maxAllowedCapacity}`);
  }

  const policy = typeof db.systemPolicy?.findUnique === 'function'
    ? await getSystemPolicy(db)
    : null;

  const now = new Date();
  const scheduledStartAt = data.scheduledStartAt ? new Date(data.scheduledStartAt) : now;
  if (Number.isNaN(scheduledStartAt.getTime())) {
    throw new ApiError(400, 'INVALID_SCHEDULE', 'Thời gian bắt đầu phòng không hợp lệ.');
  }
  if (+scheduledStartAt < +now - 5 * 60_000) {
    throw new ApiError(400, 'INVALID_SCHEDULE', 'Không thể đặt lịch phòng học trong quá khứ.');
  }
  if (+scheduledStartAt > +now + 30 * 86_400_000) {
    throw new ApiError(400, 'INVALID_SCHEDULE', 'Chỉ được đặt lịch phòng trước tối đa 30 ngày.');
  }

  const durationMinutes = data.durationMinutes ?? (
    data.scheduledEndAt
      ? Math.round((new Date(data.scheduledEndAt).getTime() - scheduledStartAt.getTime()) / 60_000)
      : 120
  );
  const scheduledEndAt = data.scheduledEndAt
    ? new Date(data.scheduledEndAt)
    : new Date(scheduledStartAt.getTime() + durationMinutes * 60_000);

  if (Number.isNaN(scheduledEndAt.getTime()) || +scheduledEndAt <= +scheduledStartAt) {
    throw new ApiError(400, 'INVALID_SCHEDULE', 'Thời gian kết thúc phòng phải sau thời gian bắt đầu.');
  }

  if (policy && role === 'STUDENT') {
    const startHour = localHourFraction(scheduledStartAt, tz);
    const endHour = localHourFraction(scheduledEndAt, tz);
    const sameLocalDay = formatInTimeZone(scheduledStartAt, tz, 'yyyy-MM-dd') === formatInTimeZone(scheduledEndAt, tz, 'yyyy-MM-dd');
    if (startHour < policy.roomAllowedStartHour || !sameLocalDay || endHour > policy.roomAllowedEndHour) {
      throw new ApiError(
        400,
        'ROOM_OUTSIDE_HOURS',
        `Sinh viên chỉ được mở phòng trong khung ${String(policy.roomAllowedStartHour).padStart(2, '0')}:00–${String(policy.roomAllowedEndHour).padStart(2, '0')}:00.`,
      );
    }

    if (durationMinutes > policy.roomMaxDurationMinutes) {
      throw new ApiError(
        400,
        'ROOM_DURATION_EXCEEDED',
        `Thời lượng mỗi phòng tối đa ${policy.roomMaxDurationMinutes} phút.`,
      );
    }

    if (typeof db.studyRoom?.count === 'function') {
      const openOwned = await db.studyRoom.count({
        where: {
          createdById: actor.id,
          isClosed: false,
          status: { in: ['PENDING_APPROVAL', 'SCHEDULED', 'ACTIVE'] },
        },
      });
      if (openOwned >= policy.roomMaxActivePerStudent) {
        throw new ApiError(
          409,
          'ROOM_QUOTA_EXCEEDED',
          `Bạn đã đạt giới hạn tối đa ${policy.roomMaxActivePerStudent} phòng đang mở/đặt lịch. Hãy đóng phòng cũ trước khi tạo mới.`,
        );
      }
    }
  }

  const focusMinutes = data.focusMinutes ?? 25;
  const breakMinutes = data.breakMinutes ?? 5;
  const passcode = data.passcode?.trim() || null;

  const requiresApproval = Boolean(policy?.roomRequireApproval && role === 'STUDENT');
  const status = requiresApproval
    ? 'PENDING_APPROVAL'
    : (+scheduledStartAt > +now + 60_000 ? 'SCHEDULED' : 'ACTIVE');

  const room = await db.studyRoom.create({
    data: {
      title,
      description: data.description?.trim() || null,
      passcode,
      maxParticipants,
      focusMinutes,
      breakMinutes,
      hostId: actor.id,
      createdById: actor.id,
      roomType: requestedType,
      status,
      scheduledStartAt,
      scheduledEndAt,
      pomodoroState: 'IDLE',
      isClosed: false,
    },
  });

  if (status === 'ACTIVE') {
    await db.studyRoomParticipant.upsert({
      where: {
        roomId_userId: {
          roomId: room.id,
          userId: actor.id,
        },
      },
      create: {
        roomId: room.id,
        userId: actor.id,
        isCamOn: false,
        isMicOn: false,
      },
      update: {
        lastSeenAt: new Date(),
      },
    });
  }

  await recordAuditLog({
    actorId: actor.id,
    actorRole: role,
    action: 'ROOM_CREATED',
    targetType: 'STUDY_ROOM',
    targetId: room.id,
    ipAddress,
    metadata: {
      title: room.title,
      roomType: requestedType,
      status,
      scheduledStartAt: scheduledStartAt.toISOString(),
      scheduledEndAt: scheduledEndAt.toISOString(),
      maxParticipants,
    },
  });

  if (requiresApproval && typeof db.user?.findMany === 'function') {
    const moderators = await db.user.findMany({
      where: { role: { in: ['ADMIN', 'LECTURER'] }, status: 'ACTIVE' },
      select: { id: true },
    });
    await Promise.all(moderators.map(mod => dispatchNotification({
      userId: mod.id,
      category: 'STUDY_ROOM',
      titleVi: 'Phòng học mới chờ phê duyệt',
      titleEn: 'New study room awaiting approval',
      bodyVi: `Phòng “${room.title}” cần bạn duyệt trước khi mở cho sinh viên tham gia.`,
      bodyEn: `Study room “${room.title}” requires approval before students can join.`,
      actionUrl: '#admin',
      channels: ['IN_APP', 'BROWSER'],
    }).catch(() => undefined)));
  }

  return {
    ...room,
    hasPasscode: !!room.passcode,
    passcode: undefined,
  };
}

export async function joinStudyRoom(
  userId: string,
  roomId: string,
  passcode?: string,
  currentTask?: string,
  media?: { isCamOn?: boolean; isMicOn?: boolean },
  actorContext?: { role?: UserRole; isDemo?: boolean },
) {
  const db = getPrismaClient();

  const runWithLock = async (tx: any) => {
    if (typeof tx.$executeRaw === 'function') {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${roomId}, 1))`;
    }

    const room = await tx.studyRoom.findUnique({
      where: { id: roomId },
      include: {
        participants: true,
        host: {
          select: { id: true, name: true, studentId: true, role: true, isDemo: true },
        },
        creator: {
          select: { id: true, name: true, studentId: true, role: true },
        },
      },
    });

    if (!room || room.isClosed || room.status === 'CLOSED' || room.status === 'REJECTED') {
      throw new ApiError(404, 'ROOM_NOT_FOUND', 'Phòng học không tồn tại hoặc đã đóng');
    }

    if (room.status === 'PENDING_APPROVAL') {
      throw new ApiError(403, 'ROOM_PENDING_APPROVAL', 'Phòng học đang chờ Giảng viên/Admin phê duyệt.');
    }

    if (actorContext?.isDemo !== undefined && room.host?.isDemo !== undefined && room.host.isDemo !== actorContext.isDemo) {
      throw new ApiError(403, 'FORBIDDEN', 'Không thể tham gia phòng giữa tài khoản demo và tài khoản thật.');
    }

    const isHostOrStaff = room.hostId === userId
      || room.createdById === userId
      || actorContext?.role === 'ADMIN'
      || actorContext?.role === 'LECTURER';

    if (room.status === 'SCHEDULED' && !isHostOrStaff) {
      const openAtMs = new Date(room.scheduledStartAt).getTime() - 10 * 60_000;
      if (Date.now() < openAtMs) {
        throw new ApiError(
          403,
          'ROOM_NOT_STARTED_YET',
          'Phòng chưa tới giờ mở. Bạn có thể tham gia trước giờ bắt đầu tối đa 10 phút.',
        );
      }
    }

    if (room.status === 'SCHEDULED' && new Date(room.scheduledStartAt).getTime() <= Date.now()) {
      await tx.studyRoom.update({ where: { id: room.id }, data: { status: 'ACTIVE' } });
      room.status = 'ACTIVE';
    }

    const alreadyJoined = room.participants.some((p: any) => p.userId === userId);

    if (!alreadyJoined && room.passcode && room.hostId !== userId && room.createdById !== userId) {
      if (!passcode || passcode.trim() !== room.passcode) {
        throw new ApiError(403, 'INVALID_PASSCODE');
      }
    }

    const count = typeof tx.studyRoomParticipant.count === 'function'
      ? await tx.studyRoomParticipant.count({ where: { roomId: room.id } })
      : room.participants.length;

    if (!alreadyJoined && count >= room.maxParticipants) {
      throw new ApiError(409, 'ROOM_FULL');
    }

    const participant = await tx.studyRoomParticipant.upsert({
      where: {
        roomId_userId: {
          roomId: room.id,
          userId,
        },
      },
      create: {
        roomId: room.id,
        userId,
        currentTask: currentTask?.trim() || null,
        isCamOn: media?.isCamOn ?? false,
        isMicOn: media?.isMicOn ?? false,
      },
      update: {
        currentTask: currentTask !== undefined ? currentTask.trim() || null : undefined,
        ...(typeof media?.isCamOn === 'boolean' ? { isCamOn: media.isCamOn } : {}),
        ...(typeof media?.isMicOn === 'boolean' ? { isMicOn: media.isMicOn } : {}),
        lastSeenAt: new Date(),
      },
    });

    return {
      room: { ...room, hasPasscode: !!room.passcode, passcode: undefined },
      participant,
    };
  };

  if (typeof db.$transaction === 'function') {
    return db.$transaction(runWithLock);
  }
  return runWithLock(db);
}

export async function leaveStudyRoom(userId: string, roomId: string, options: { closeIfEmpty?: boolean } = {}) {
  const closeIfEmpty = options.closeIfEmpty ?? true;
  const db = getPrismaClient();

  await db.studyRoomParticipant.deleteMany({
    where: {
      roomId,
      userId,
    },
  });

  const remaining = await db.studyRoomParticipant.findMany({
    where: { roomId },
    orderBy: { joinedAt: 'asc' },
  });

  const room = await db.studyRoom.findUnique({ where: { id: roomId } });
  if (room && room.hostId === userId) {
    if (remaining.length > 0) {
      const nextHostId = remaining[0].userId;
      // Transfer active host ONLY — createdById stays immutable for audit attribution!
      await db.studyRoom.update({
        where: { id: roomId },
        data: { hostId: nextHostId },
      });
      const nextHost = typeof db.user?.findUnique === 'function'
        ? await db.user.findUnique({
            where: { id: nextHostId },
            select: { id: true, name: true, studentId: true, role: true },
          }).catch(() => null)
        : null;
      globalRoomHub.broadcastRoom(roomId, 'room:host_changed', {
        roomId,
        hostId: nextHostId,
        host: nextHost || { id: nextHostId, name: 'Host' },
      });
    } else if (closeIfEmpty) {
      await db.studyRoom.update({
        where: { id: roomId },
        data: {
          isClosed: true,
          status: 'CLOSED',
          closedAt: new Date(),
          closeReason: 'ALL_LEFT',
          pomodoroState: 'IDLE',
          timerEndsAt: null,
        },
      });
      globalRoomHub.broadcastRoom(roomId, 'room:closed', { roomId, reason: 'ALL_LEFT' });
    }
  }
}

export async function inviteStudentToRoom(
  actorOrUserId: string | StudyRoomActor,
  roomId: string,
  targetStudentId: string,
) {
  const db = getPrismaClient();
  const actor = toActor(actorOrUserId);
  const role: UserRole = actor.role ?? 'STUDENT';

  const room = await db.studyRoom.findUnique({ where: { id: roomId } });
  if (!room || room.isClosed || room.status === 'CLOSED' || room.status === 'REJECTED') {
    throw new ApiError(404, 'ROOM_NOT_FOUND', 'Phòng học không tồn tại');
  }

  if (room.hostId !== actor.id && role !== 'ADMIN' && role !== 'LECTURER') {
    throw new ApiError(403, 'FORBIDDEN');
  }

  const student = typeof db.user.findFirst === 'function'
    ? await db.user.findFirst({
        where: {
          studentId: { equals: targetStudentId.trim(), mode: 'insensitive' },
          status: 'ACTIVE',
        },
      })
    : await db.user.findUnique({
        where: { studentId: targetStudentId.trim() },
      });

  if (!student) {
    throw new ApiError(404, 'STUDENT_NOT_FOUND');
  }
  if (actor.isDemo !== undefined && student.isDemo !== undefined && student.isDemo !== actor.isDemo) {
    throw new ApiError(403, 'FORBIDDEN', 'Không thể gửi lời mời giữa tài khoản demo và tài khoản thật.');
  }

  const invite = await db.studyRoomInvite.create({
    data: {
      roomId,
      invitedByUserId: actor.id,
      targetStudentId: student.studentId || targetStudentId.trim(),
      status: 'PENDING',
    },
  });

  await dispatchNotification({
    userId: student.id,
    category: 'STUDY_ROOM',
    titleVi: 'Lời mời tham gia phòng học',
    titleEn: 'Study room invitation',
    bodyVi: `${actor.name || 'Một sinh viên'} mời bạn vào phòng “${room.title}”.`,
    bodyEn: `${actor.name || 'A classmate'} invited you to join “${room.title}”.`,
    dedupeKey: `room-invite:${invite.id}`,
    actionUrl: '#study-rooms',
    channels: ['IN_APP', 'BROWSER', 'EMAIL', 'TELEGRAM'],
  }).catch(() => undefined);

  return invite;
}

export async function getMyInvites(studentId?: string | null) {
  if (!studentId) return [];
  const db = getPrismaClient();

  const invites = await db.studyRoomInvite.findMany({
    where: {
      targetStudentId: studentId,
      status: 'PENDING',
      room: { isClosed: false, status: { in: ['ACTIVE', 'SCHEDULED'] } },
    },
    include: {
      room: {
        select: {
          id: true,
          title: true,
          description: true,
          passcode: true,
          maxParticipants: true,
          status: true,
          scheduledStartAt: true,
          scheduledEndAt: true,
          host: { select: { id: true, name: true, studentId: true } },
          participants: { select: { id: true } },
        },
      },
      inviter: {
        select: { id: true, name: true, studentId: true },
      },
    },
    orderBy: { createdAt: 'desc' },
  });

  return invites.map(inv => ({
    ...inv,
    room: {
      ...inv.room,
      hasPasscode: !!inv.room.passcode,
      passcode: undefined,
    },
  }));
}

export async function closeStudyRoom(
  actorOrUserId: string | StudyRoomActor,
  roomId: string,
  reason = 'CLOSED_BY_HOST',
) {
  const db = getPrismaClient();
  const actor = toActor(actorOrUserId);
  const role: UserRole = actor.role ?? 'STUDENT';

  const room = await db.studyRoom.findUnique({ where: { id: roomId } });
  if (!room) throw new ApiError(404, 'ROOM_NOT_FOUND');

  if (room.hostId !== actor.id && role !== 'ADMIN' && role !== 'LECTURER') {
    throw new ApiError(403, 'FORBIDDEN');
  }

  const updated = await db.studyRoom.update({
    where: { id: roomId },
    data: {
      isClosed: true,
      status: 'CLOSED',
      closedAt: new Date(),
      closedById: actor.id,
      closeReason: reason.slice(0, 255),
      pomodoroState: 'IDLE',
      timerEndsAt: null,
    },
  });

  globalRoomHub.broadcastRoom(roomId, 'room:closed', {
    roomId,
    reason,
    closedBy: actor.name || role,
  });

  await recordAuditLog({
    actorId: actor.id,
    actorRole: role,
    action: room.hostId === actor.id ? 'ROOM_CLOSED' : 'ROOM_FORCE_CLOSED',
    targetType: 'STUDY_ROOM',
    targetId: roomId,
    metadata: { title: room.title, reason },
  });

  return updated;
}

export async function approveStudyRoom(actor: StudyRoomActor, roomId: string) {
  const db = getPrismaClient();
  const room = await db.studyRoom.findUnique({ where: { id: roomId } });
  if (!room) throw new ApiError(404, 'ROOM_NOT_FOUND');
  if (room.status !== 'PENDING_APPROVAL') {
    throw new ApiError(409, 'ROOM_NOT_PENDING', 'Phòng này không ở trạng thái chờ duyệt.');
  }

  const nextStatus = +room.scheduledStartAt > Date.now() + 60_000 ? 'SCHEDULED' : 'ACTIVE';
  const updated = await db.studyRoom.update({
    where: { id: roomId },
    data: {
      status: nextStatus,
      approvedById: actor.id,
      approvedAt: new Date(),
    },
  });

  await recordAuditLog({
    actorId: actor.id,
    actorRole: actor.role || 'ADMIN',
    action: 'ROOM_APPROVED',
    targetType: 'STUDY_ROOM',
    targetId: roomId,
    metadata: { title: room.title, nextStatus },
  });

  if (room.createdById) {
    await dispatchNotification({
      userId: room.createdById,
      category: 'STUDY_ROOM',
      titleVi: 'Phòng học đã được phê duyệt',
      titleEn: 'Your study room was approved',
      bodyVi: `Phòng “${room.title}” đã được duyệt và sẵn sàng hoạt động.`,
      bodyEn: `Your study room “${room.title}” has been approved and is ready.`,
      actionUrl: '#study-rooms',
      channels: ['IN_APP', 'BROWSER', 'EMAIL'],
    }).catch(() => undefined);
  }

  return updated;
}

export async function rejectStudyRoom(actor: StudyRoomActor, roomId: string, reason = 'REJECTED_BY_MODERATOR') {
  const db = getPrismaClient();
  const room = await db.studyRoom.findUnique({ where: { id: roomId } });
  if (!room) throw new ApiError(404, 'ROOM_NOT_FOUND');

  const updated = await db.studyRoom.update({
    where: { id: roomId },
    data: {
      isClosed: true,
      status: 'REJECTED',
      closedAt: new Date(),
      closedById: actor.id,
      closeReason: reason.slice(0, 255),
    },
  });

  await recordAuditLog({
    actorId: actor.id,
    actorRole: actor.role || 'ADMIN',
    action: 'ROOM_REJECTED',
    targetType: 'STUDY_ROOM',
    targetId: roomId,
    metadata: { title: room.title, reason },
  });

  if (room.createdById) {
    await dispatchNotification({
      userId: room.createdById,
      category: 'STUDY_ROOM',
      titleVi: 'Phòng học bị từ chối',
      titleEn: 'Study room request declined',
      bodyVi: `Phòng “${room.title}” không được duyệt. Lý do: ${reason}`,
      bodyEn: `Study room “${room.title}” was declined. Reason: ${reason}`,
      actionUrl: '#study-rooms',
      channels: ['IN_APP', 'BROWSER'],
    }).catch(() => undefined);
  }

  return updated;
}

export async function listActiveStudyRooms(viewer?: boolean | { id?: string; role?: UserRole; isDemo?: boolean }) {
  const db = getPrismaClient();
  const normalized = typeof viewer === 'boolean' ? { isDemo: viewer } : (viewer ?? {});
  const isStudentScoped = normalized.role === 'STUDENT' && Boolean(normalized.id);

  const rooms = await db.studyRoom.findMany({
    where: {
      isClosed: false,
      ...(isStudentScoped
        ? {
            OR: [
              { status: { in: ['ACTIVE', 'SCHEDULED'] } },
              { status: 'PENDING_APPROVAL', createdById: normalized.id },
            ],
          }
        : { status: { in: ['ACTIVE', 'SCHEDULED', 'PENDING_APPROVAL'] } }),
      ...(normalized.isDemo !== undefined ? { host: { isDemo: normalized.isDemo } } : {}),
    },
    include: {
      host: { select: { id: true, name: true, studentId: true, role: true } },
      creator: { select: { id: true, name: true, studentId: true, role: true } },
      participants: {
        include: {
          user: { select: { id: true, name: true, studentId: true } },
        },
      },
    },
    orderBy: [{ status: 'asc' }, { scheduledStartAt: 'asc' }],
    take: 50,
  });

  return rooms.map(room => ({
    id: room.id,
    title: room.title,
    description: room.description,
    hasPasscode: !!room.passcode,
    maxParticipants: room.maxParticipants,
    participantCount: room.participants.length,
    status: room.status,
    roomType: room.roomType,
    scheduledStartAt: room.scheduledStartAt,
    scheduledEndAt: room.scheduledEndAt,
    participants: room.participants.map(p => ({
      userId: p.userId,
      name: p.user.name,
      studentId: p.user.studentId,
      currentTask: p.currentTask,
      isCamOn: p.isCamOn,
      isMicOn: p.isMicOn,
    })),
    host: room.host,
    creator: room.creator || room.host,
    pomodoroState: room.pomodoroState,
    focusMinutes: room.focusMinutes,
    breakMinutes: room.breakMinutes,
    timerEndsAt: room.timerEndsAt,
    createdAt: room.createdAt,
  }));
}

export async function getStudyRoomDetails(
  roomId: string,
  viewerUserId?: string,
  viewerContext?: { role?: UserRole; isDemo?: boolean },
) {
  const db = getPrismaClient();

  const room = await db.studyRoom.findUnique({
    where: { id: roomId },
    include: {
      host: { select: { id: true, name: true, studentId: true, role: true, isDemo: true } },
      creator: { select: { id: true, name: true, studentId: true, role: true } },
      participants: {
        include: {
          user: { select: { id: true, name: true, studentId: true } },
        },
      },
      messages: {
        include: {
          sender: { select: { id: true, name: true, studentId: true } },
        },
        orderBy: { createdAt: 'asc' },
        take: 100,
      },
    },
  });

  if (!room || room.isClosed || room.status === 'REJECTED') {
    throw new ApiError(404, 'ROOM_NOT_FOUND', 'Phòng học không tồn tại hoặc đã đóng');
  }

  if (viewerContext?.isDemo !== undefined && room.host?.isDemo !== undefined && room.host.isDemo !== viewerContext.isDemo) {
    throw new ApiError(403, 'FORBIDDEN', 'Không thể xem phòng học giữa tài khoản demo và tài khoản thật.');
  }

  const isStaff = viewerContext?.role === 'ADMIN' || viewerContext?.role === 'LECTURER';
  const isOwner = Boolean(viewerUserId && (room.hostId === viewerUserId || room.createdById === viewerUserId));
  if (room.status === 'PENDING_APPROVAL' && !isStaff && !isOwner) {
    throw new ApiError(403, 'ROOM_PENDING_APPROVAL', 'Phòng học đang chờ Giảng viên/Admin phê duyệt.');
  }

  const isMemberOrHost = viewerUserId && (room.hostId === viewerUserId || room.participants.some(p => p.userId === viewerUserId));
  const safeMessages = room.passcode && !isMemberOrHost ? [] : room.messages;

  return {
    ...room,
    creator: room.creator || room.host,
    messages: safeMessages,
    hasPasscode: !!room.passcode,
    passcode: undefined,
  };
}

/** Background lifecycle job: send pre-start reminders, activate scheduled rooms & auto-close expired/idle rooms. */
export async function processStudyRoomLifecycle(now = new Date()): Promise<{
  activated: number;
  autoClosed: number;
  reminded: number;
}> {
  const db = getPrismaClient();
  const policy = await getSystemPolicy(db);

  // Send 10-minute pre-start reminder to creators and invited students for upcoming SCHEDULED rooms.
  let reminded = 0;
  const startingSoonCutoff = new Date(now.getTime() + 10 * 60_000);
  if (typeof db.studyRoom?.findMany === 'function') {
    const upcomingRooms = await db.studyRoom.findMany({
      where: {
        isClosed: false,
        status: 'SCHEDULED',
        scheduledStartAt: { gt: now, lte: startingSoonCutoff },
      },
      include: {
        invites: { where: { status: { in: ['PENDING', 'ACCEPTED'] } }, select: { targetStudentId: true } },
      },
      take: 50,
    });
    for (const room of upcomingRooms) {
      const startIso = room.scheduledStartAt.toISOString();
      const recipientIds = new Set<string>();
      if (room.createdById) recipientIds.add(room.createdById);
      if (room.hostId) recipientIds.add(room.hostId);
      if (room.invites?.length && typeof db.user?.findMany === 'function') {
        const invitedUsers = await db.user.findMany({
          where: { studentId: { in: room.invites.map((i: { targetStudentId: string }) => i.targetStudentId) }, status: 'ACTIVE' },
          select: { id: true },
        });
        for (const u of invitedUsers) recipientIds.add(u.id);
      }
      for (const uid of recipientIds) {
        const res = await dispatchNotification({
          userId: uid,
          category: 'STUDY_ROOM',
          titleVi: 'Phòng học sắp bắt đầu',
          titleEn: 'Study room starting soon',
          bodyVi: `Phòng học “${room.title}” sẽ mở trong chưa đầy 10 phút. Hãy chuẩn bị tham gia.`,
          bodyEn: `Study room “${room.title}” starts in less than 10 minutes.`,
          dedupeKey: `room-start:${room.id}:${startIso}`,
          actionUrl: '#study-rooms',
          channels: ['IN_APP', 'BROWSER', 'TELEGRAM'],
        }).catch(() => ({ created: false }));
        if (res.created) reminded++;
      }
    }
  }

  const activatedRes = await db.studyRoom.updateMany({
    where: { isClosed: false, status: 'SCHEDULED', scheduledStartAt: { lte: now } },
    data: { status: 'ACTIVE' },
  });

  const expiredRooms = await db.studyRoom.findMany({
    where: {
      isClosed: false,
      status: { in: ['ACTIVE', 'SCHEDULED'] },
      scheduledEndAt: { lte: now },
    },
    select: { id: true, title: true, createdById: true, hostId: true },
    take: 100,
  });

  let autoClosed = 0;
  for (const room of expiredRooms) {
    await db.studyRoom.update({
      where: { id: room.id },
      data: {
        isClosed: true,
        status: 'CLOSED',
        closedAt: now,
        closeReason: 'AUTO_EXPIRED',
        pomodoroState: 'IDLE',
        timerEndsAt: null,
      },
    });
    globalRoomHub.broadcastRoom(room.id, 'room:closed', { roomId: room.id, reason: 'AUTO_EXPIRED' });
    await recordAuditLog({
      actorRole: 'SYSTEM',
      action: 'ROOM_AUTO_CLOSED',
      targetType: 'STUDY_ROOM',
      targetId: room.id,
      metadata: { title: room.title, reason: 'AUTO_EXPIRED' },
    });
    const notifyOwnerId = room.createdById || room.hostId;
    if (notifyOwnerId) {
      await dispatchNotification({
        userId: notifyOwnerId,
        category: 'STUDY_ROOM',
        titleVi: 'Phòng học đã tự đóng do hết giờ',
        titleEn: 'Study room auto-closed (time expired)',
        bodyVi: `Phòng “${room.title}” đã kết thúc khung giờ đặt lịch và được hệ thống tự động đóng.`,
        bodyEn: `Study room “${room.title}” reached its scheduled end time and was closed automatically.`,
        dedupeKey: `room-closed:${room.id}:AUTO_EXPIRED`,
        actionUrl: '#study-rooms',
        channels: ['IN_APP', 'BROWSER'],
      }).catch(() => undefined);
    }
    autoClosed++;
  }

  const idleCutoff = new Date(now.getTime() - policy.roomIdleTimeoutMinutes * 60_000);
  const idleRooms = await db.studyRoom.findMany({
    where: {
      isClosed: false,
      status: 'ACTIVE',
      scheduledStartAt: { lte: idleCutoff },
      participants: { none: {} },
    },
    select: { id: true, title: true, createdById: true, hostId: true },
    take: 100,
  });

  for (const room of idleRooms) {
    await db.studyRoom.update({
      where: { id: room.id },
      data: {
        isClosed: true,
        status: 'CLOSED',
        closedAt: now,
        closeReason: 'AUTO_IDLE',
        pomodoroState: 'IDLE',
        timerEndsAt: null,
      },
    });
    globalRoomHub.broadcastRoom(room.id, 'room:closed', { roomId: room.id, reason: 'AUTO_IDLE' });
    await recordAuditLog({
      actorRole: 'SYSTEM',
      action: 'ROOM_AUTO_CLOSED',
      targetType: 'STUDY_ROOM',
      targetId: room.id,
      metadata: { title: room.title, reason: 'AUTO_IDLE' },
    });
    const notifyOwnerId = room.createdById || room.hostId;
    if (notifyOwnerId) {
      await dispatchNotification({
        userId: notifyOwnerId,
        category: 'STUDY_ROOM',
        titleVi: 'Phòng học đã tự đóng do không có người tham gia',
        titleEn: 'Study room auto-closed (idle)',
        bodyVi: `Phòng “${room.title}” không có người tham gia quá ${policy.roomIdleTimeoutMinutes} phút và đã được tự động đóng.`,
        bodyEn: `Study room “${room.title}” stayed empty past ${policy.roomIdleTimeoutMinutes} minutes and was closed automatically.`,
        dedupeKey: `room-closed:${room.id}:AUTO_IDLE`,
        actionUrl: '#study-rooms',
        channels: ['IN_APP', 'BROWSER'],
      }).catch(() => undefined);
    }
    autoClosed++;
  }

  return { activated: activatedRes.count, autoClosed, reminded };
}
