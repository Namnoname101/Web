import { describe, expect, it, vi, beforeEach } from 'vitest';

const mockDb = {
  systemPolicy: {
    findUnique: vi.fn(),
    upsert: vi.fn(),
  },
  studyRoom: {
    count: vi.fn(),
    create: vi.fn(),
    findUnique: vi.fn(),
    findMany: vi.fn(),
    update: vi.fn(),
    updateMany: vi.fn(),
  },
  studyRoomParticipant: {
    upsert: vi.fn(),
    deleteMany: vi.fn(),
    findMany: vi.fn(),
    count: vi.fn(),
  },
  auditLog: {
    create: vi.fn(),
  },
  user: {
    findMany: vi.fn(),
    findUnique: vi.fn(),
  },
  $executeRaw: vi.fn(),
  $transaction: vi.fn(async (cb: (tx: typeof mockDb) => unknown) => cb(mockDb)),
};

vi.mock('@personal-schedule/database', () => ({
  getPrismaClient: () => mockDb,
}));

vi.mock('../../src/modules/notifications/notification.service.js', () => ({
  dispatchNotification: vi.fn().mockResolvedValue({ created: true, notificationId: 'n1', deliveries: [] }),
}));

const mockBroadcastRoom = vi.fn();
vi.mock('../../src/modules/realtime/room-hub.js', () => ({
  globalRoomHub: {
    broadcastRoom: (...args: unknown[]) => mockBroadcastRoom(...args),
    sendToUser: vi.fn(),
  },
}));

import { createStudyRoom, closeStudyRoom, getStudyRoomDetails, joinStudyRoom, leaveStudyRoom, listActiveStudyRooms, processStudyRoomLifecycle } from '../../src/modules/study-rooms/study-rooms.service.js';

describe('Study room governance', () => {
  const defaultPolicy = {
    id: 'default',
    registrationMode: 'OPEN_DOMAIN',
    allowedEmailDomains: ['ued.udn.vn'],
    uedPortalFallbackBanner: false,
    roomAllowedStartHour: 6,
    roomAllowedEndHour: 23,
    roomMaxDurationMinutes: 180,
    roomMaxActivePerStudent: 1,
    roomIdleTimeoutMinutes: 30,
    roomRequireApproval: false,
    defaultAutomationMode: 'FULL_AUTO',
    updatedById: null,
    updatedAt: new Date(),
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockDb.systemPolicy.findUnique.mockResolvedValue(defaultPolicy);
    mockDb.studyRoom.count.mockResolvedValue(0);
    mockDb.studyRoom.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
      id: 'room-1',
      ...data,
    }));
    mockDb.studyRoomParticipant.upsert.mockResolvedValue({ id: 'p-1' });
    mockDb.auditLog.create.mockResolvedValue({ id: 'log-1' });
    mockDb.user.findMany.mockResolvedValue([]);
  });

  it('rejects student attempting to create an OFFICIAL room', async () => {
    await expect(
      createStudyRoom({ id: 'u1', role: 'STUDENT' }, { title: 'Official Class', roomType: 'OFFICIAL' }),
    ).rejects.toMatchObject({ status: 403, code: 'OFFICIAL_ROOM_FORBIDDEN' });
  });

function futureVnIso(daysAhead: number, hourVn: number, minuteVn = 0): string {
  const base = new Date(Date.now() + daysAhead * 86_400_000);
  const utcMs = Date.UTC(base.getUTCFullYear(), base.getUTCMonth(), base.getUTCDate(), hourVn - 7, minuteVn, 0);
  return new Date(utcMs).toISOString();
}

  it('allows lecturer to create an OFFICIAL room with up to 16 participants', async () => {
    const room = await createStudyRoom(
      { id: 'gv1', role: 'LECTURER' },
      {
        title: 'Ôn tập CSP',
        roomType: 'OFFICIAL',
        maxParticipants: 12,
        scheduledStartAt: futureVnIso(2, 9, 0), // 09:00 Asia/Ho_Chi_Minh
        durationMinutes: 120,
      },
    );
    expect(room.roomType).toBe('OFFICIAL');
    expect(room.createdById).toBe('gv1');
    expect(mockDb.auditLog.create).toHaveBeenCalledOnce();
  });

  it('blocks student room outside allowed operating hours', async () => {
    await expect(
      createStudyRoom(
        { id: 's1', role: 'STUDENT', timezone: 'Asia/Ho_Chi_Minh' },
        {
          title: 'Late Night',
          scheduledStartAt: futureVnIso(2, 23, 30), // 23:30 VN time
          durationMinutes: 60,
        },
      ),
    ).rejects.toMatchObject({ status: 400, code: 'ROOM_OUTSIDE_HOURS' });
  });

  it('blocks student exceeding concurrent room quota', async () => {
    mockDb.studyRoom.count.mockResolvedValue(1);
    await expect(
      createStudyRoom(
        { id: 's1', role: 'STUDENT', timezone: 'Asia/Ho_Chi_Minh' },
        {
          title: 'Second Room',
          scheduledStartAt: futureVnIso(2, 10, 0), // 10:00 VN
          durationMinutes: 60,
        },
      ),
    ).rejects.toMatchObject({ status: 409, code: 'ROOM_QUOTA_EXCEEDED' });
  });

  it('routes student room to PENDING_APPROVAL when policy requires approval', async () => {
    mockDb.systemPolicy.findUnique.mockResolvedValue({ ...defaultPolicy, roomRequireApproval: true });
    mockDb.user.findMany.mockResolvedValue([{ id: 'admin-1' }]);
    const room = await createStudyRoom(
      { id: 's1', role: 'STUDENT', timezone: 'Asia/Ho_Chi_Minh' },
      {
        title: 'Moderated Room',
        scheduledStartAt: futureVnIso(2, 10, 0),
        durationMinutes: 60,
      },
    );
    expect(room.status).toBe('PENDING_APPROVAL');
    expect(mockDb.studyRoomParticipant.upsert).not.toHaveBeenCalled();
  });

  it('preserves immutable createdById when original host leaves and another member takes over', async () => {
    mockDb.studyRoomParticipant.deleteMany.mockResolvedValue({ count: 1 });
    mockDb.studyRoomParticipant.findMany.mockResolvedValue([{ userId: 's2' }]);
    mockDb.studyRoom.findUnique.mockResolvedValue({ id: 'room-1', hostId: 's1', createdById: 's1' });
    mockDb.studyRoom.update.mockResolvedValue({ id: 'room-1' });
    mockDb.user.findUnique.mockResolvedValue({ id: 's2', name: 'Trần B', studentId: 'SV2', role: 'STUDENT' });

    await leaveStudyRoom('s1', 'room-1');

    expect(mockDb.studyRoom.update).toHaveBeenCalledWith({
      where: { id: 'room-1' },
      data: { hostId: 's2' },
    });
    expect(mockBroadcastRoom).toHaveBeenCalledWith(
      'room-1',
      'room:host_changed',
      expect.objectContaining({
        roomId: 'room-1',
        hostId: 's2',
        host: expect.objectContaining({ id: 's2', name: 'Trần B' }),
      }),
    );
  });

  it('preserves solo room when closeIfEmpty is false (transient WS disconnect)', async () => {
    mockDb.studyRoomParticipant.deleteMany.mockResolvedValue({ count: 1 });
    mockDb.studyRoomParticipant.findMany.mockResolvedValue([]);
    mockDb.studyRoom.findUnique.mockResolvedValue({ id: 'room-solo', hostId: 's1', createdById: 's1' });

    await leaveStudyRoom('s1', 'room-solo', { closeIfEmpty: false });

    expect(mockDb.studyRoom.update).not.toHaveBeenCalled();
    expect(mockBroadcastRoom).not.toHaveBeenCalledWith('room-solo', 'room:closed', expect.anything());
  });

  it('allows ADMIN to force-close another user room and records audit log', async () => {
    mockDb.studyRoom.findUnique.mockResolvedValue({ id: 'room-1', title: 'Test', hostId: 's1' });
    mockDb.studyRoom.update.mockResolvedValue({ id: 'room-1', isClosed: true, status: 'CLOSED' });

    await closeStudyRoom({ id: 'admin-1', role: 'ADMIN', name: 'Admin' }, 'room-1', 'POLICY_VIOLATION');

    expect(mockDb.auditLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          action: 'ROOM_FORCE_CLOSED',
          actorId: 'admin-1',
        }),
      }),
    );
  });

  it('rejects scheduling a study room in the past or beyond 30 days', async () => {
    const past = new Date(Date.now() - 60 * 60_000).toISOString();
    const farFuture = new Date(Date.now() + 45 * 86_400_000).toISOString();
    await expect(
      createStudyRoom({ id: 's1', role: 'STUDENT' }, { title: 'Past Room', scheduledStartAt: past, durationMinutes: 60 }),
    ).rejects.toMatchObject({ status: 400, code: 'INVALID_SCHEDULE' });
    await expect(
      createStudyRoom({ id: 's1', role: 'STUDENT' }, { title: 'Far Future Room', scheduledStartAt: farFuture, durationMinutes: 60 }),
    ).rejects.toMatchObject({ status: 400, code: 'INVALID_SCHEDULE' });
  });

  it('blocks students from joining a SCHEDULED room more than 10 minutes early', async () => {
    mockDb.studyRoom.findUnique.mockResolvedValue({
      id: 'room-future',
      title: 'Evening Prep',
      status: 'SCHEDULED',
      isClosed: false,
      hostId: 'host-1',
      createdById: 'host-1',
      passcode: null,
      maxParticipants: 6,
      scheduledStartAt: new Date(Date.now() + 60 * 60_000),
      participants: [],
      host: { id: 'host-1', name: 'Host', studentId: 'SV1', role: 'STUDENT', isDemo: false },
      creator: { id: 'host-1', name: 'Host', studentId: 'SV1', role: 'STUDENT' },
    });
    mockDb.studyRoomParticipant.count.mockResolvedValue(0);

    await expect(
      joinStudyRoom('student-2', 'room-future', undefined, undefined, undefined, { role: 'STUDENT', isDemo: false }),
    ).rejects.toMatchObject({ status: 403, code: 'ROOM_NOT_STARTED_YET' });
  });

  it('allows host/staff to enter a SCHEDULED room early and sends pre-start reminders in lifecycle sweep', async () => {
    const startSoon = new Date(Date.now() + 5 * 60_000);
    mockDb.studyRoom.findUnique.mockResolvedValue({
      id: 'room-soon',
      title: 'Soon Room',
      status: 'SCHEDULED',
      isClosed: false,
      hostId: 'host-1',
      createdById: 'host-1',
      passcode: null,
      maxParticipants: 6,
      scheduledStartAt: startSoon,
      participants: [],
      host: { id: 'host-1', name: 'Host', studentId: 'SV1', role: 'STUDENT', isDemo: false },
      creator: { id: 'host-1', name: 'Host', studentId: 'SV1', role: 'STUDENT' },
    });
    mockDb.studyRoomParticipant.count.mockResolvedValue(0);
    await expect(
      joinStudyRoom('admin-1', 'room-soon', undefined, undefined, undefined, { role: 'ADMIN', isDemo: false }),
    ).resolves.toHaveProperty('room.id', 'room-soon');

    mockDb.studyRoom.findMany
      .mockResolvedValueOnce([{ id: 'room-soon', title: 'Soon Room', createdById: 'host-1', hostId: 'host-1', scheduledStartAt: startSoon, invites: [] }])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);
    mockDb.studyRoom.updateMany.mockResolvedValue({ count: 0 });
    const sweep = await processStudyRoomLifecycle(new Date());
    expect(sweep.reminded).toBe(1);
  });

  it('rejects non-creator student viewing a PENDING_APPROVAL room and blocks cross-demo detail access', async () => {
    mockDb.studyRoom.findUnique.mockResolvedValue({
      id: 'room-pending',
      title: 'Unapproved Room',
      status: 'PENDING_APPROVAL',
      isClosed: false,
      hostId: 'owner-1',
      createdById: 'owner-1',
      passcode: null,
      participants: [],
      messages: [],
      host: { id: 'owner-1', name: 'Owner', studentId: 'SV1', role: 'STUDENT', isDemo: false },
      creator: { id: 'owner-1', name: 'Owner', studentId: 'SV1', role: 'STUDENT' },
    });

    await expect(
      getStudyRoomDetails('room-pending', 'student-2', { role: 'STUDENT', isDemo: false }),
    ).rejects.toMatchObject({ status: 403, code: 'ROOM_PENDING_APPROVAL' });

    await expect(
      getStudyRoomDetails('room-pending', 'demo-1', { role: 'STUDENT', isDemo: true }),
    ).rejects.toMatchObject({ status: 403, code: 'FORBIDDEN' });

    await expect(
      getStudyRoomDetails('room-pending', 'owner-1', { role: 'STUDENT', isDemo: false }),
    ).resolves.toHaveProperty('id', 'room-pending');

    await expect(
      getStudyRoomDetails('room-pending', 'admin-1', { role: 'ADMIN', isDemo: false }),
    ).resolves.toHaveProperty('id', 'room-pending');
  });

  it('scopes PENDING_APPROVAL rooms to creator and enforces demo boundary in listActiveStudyRooms', async () => {
    mockDb.studyRoom.findMany.mockResolvedValue([]);
    await listActiveStudyRooms({ id: 's1', role: 'STUDENT', isDemo: false });
    expect(mockDb.studyRoom.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          isClosed: false,
          host: { isDemo: false },
          OR: [
            { status: { in: ['ACTIVE', 'SCHEDULED'] } },
            { status: 'PENDING_APPROVAL', createdById: 's1' },
          ],
        }),
      }),
    );
  });
});
