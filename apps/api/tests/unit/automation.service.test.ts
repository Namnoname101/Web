import { describe, expect, it, vi, beforeEach } from 'vitest';

const mockTx = {
  $executeRaw: vi.fn(),
  $queryRaw: vi.fn(),
  user: { findUniqueOrThrow: vi.fn(), update: vi.fn() },
  task: { findMany: vi.fn(), findFirst: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
  event: { findMany: vi.fn(), updateMany: vi.fn() },
  taskScheduleBlock: {
    findMany: vi.fn(),
    create: vi.fn(),
    updateMany: vi.fn(),
    deleteMany: vi.fn(),
    count: vi.fn(),
  },
  suggestion: { updateMany: vi.fn() },
  automationRun: {
    create: vi.fn(),
    findFirst: vi.fn(),
    update: vi.fn(),
  },
};

const mockDb = {
  user: { findUnique: vi.fn(), findMany: vi.fn() },
  event: { updateMany: vi.fn() },
  taskScheduleBlock: { findMany: vi.fn() },
  automationRun: { findFirst: vi.fn() },
  $transaction: vi.fn(async (cb: (tx: typeof mockTx) => unknown) => cb(mockTx)),
};

vi.mock('../../src/modules/notifications/notification.service.js', () => ({
  dispatchNotification: vi.fn().mockResolvedValue({ created: true, notificationId: 'n1', deliveries: [] }),
}));

import { AutomationService } from '../../src/modules/scheduling/automation.service.js';

describe('AutomationService (Full-Auto CSP & Undo)', () => {
  const baseUser = {
    id: 'user-1',
    status: 'ACTIVE',
    automationMode: 'FULL_AUTO',
    autoRescheduleOnConflict: true,
    timezone: 'Asia/Ho_Chi_Minh',
    activeStartTime: new Date('1970-01-01T07:00:00Z'),
    activeEndTime: new Date('1970-01-01T22:00:00Z'),
    breakStartTime: new Date('1970-01-01T11:30:00Z'),
    breakEndTime: new Date('1970-01-01T13:00:00Z'),
    minBlockMinutes: 30,
    travelMinutes: 15,
    studyLocation: 'Thư viện',
    scheduleVersion: 1,
    notificationsEnabled: true,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockDb.user.findUnique.mockResolvedValue(baseUser);
    mockTx.user.findUniqueOrThrow.mockResolvedValue(baseUser);
    mockTx.user.update.mockResolvedValue(baseUser);
    mockTx.event.findMany.mockResolvedValue([]);
    mockTx.taskScheduleBlock.findMany.mockResolvedValue([]);
    let blockSeq = 0;
    mockTx.taskScheduleBlock.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
      id: `block-${++blockSeq}`,
      ...data,
    }));
    mockTx.automationRun.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
      id: 'run-1',
      createdAt: new Date(),
      ...data,
    }));
    mockTx.suggestion.updateMany.mockResolvedValue({ count: 0 });
  });

  it('auto-schedules unscheduled tasks directly via CSP Backtracking and stores Undo snapshot', async () => {
    const deadline = new Date(Date.now() + 3 * 86_400_000);
    mockTx.task.findMany.mockResolvedValue([
      {
        id: 'task-1',
        userId: 'user-1',
        title: 'Làm bài tập CSP',
        durationMinutes: 60,
        deadline,
        priority: 'HIGH',
        isSplittable: true,
        isScheduled: false,
        status: 'PENDING',
        createdAt: new Date(),
        location: 'Thư viện',
        scheduleBlocks: [],
      },
    ]);

    const service = new AutomationService(mockDb as never);
    const run = await service.autoScheduleUser('user-1', 'TASK_CREATED');

    expect(run).not.toBeNull();
    expect(run!.status).toBe('APPLIED');
    expect(run!.blocksCreated).toBeGreaterThanOrEqual(1);
    expect(mockTx.taskScheduleBlock.create).toHaveBeenCalled();
    expect(mockTx.task.update).toHaveBeenCalledWith({ where: { id: 'task-1' }, data: { isScheduled: true } });
  });

  it('cancels conflicting future AUTO blocks for automatic rescheduling', async () => {
    const futureStart = new Date(Date.now() + 2 * 3_600_000);
    const futureEnd = new Date(Date.now() + 3 * 3_600_000);
    mockTx.event.findMany.mockResolvedValue([]);
    mockTx.taskScheduleBlock.findMany
      .mockResolvedValueOnce([
        {
          id: 'auto-block-1',
          taskId: 'task-1',
          startTime: futureStart,
          endTime: futureEnd,
          origin: 'AUTO',
          status: 'SCHEDULED',
          location: 'Thư viện',
        },
      ])
      .mockResolvedValueOnce([
        {
          id: 'auto-block-1',
          taskId: 'task-1',
          startTime: futureStart,
          endTime: futureEnd,
          origin: 'AUTO',
          status: 'SCHEDULED',
          location: 'Thư viện',
        },
      ]);

    const service = new AutomationService(mockDb as never);
    const res = await service.resolveEventConflictsAndReschedule(mockTx as never, 'user-1', {
      startTime: futureStart,
      endTime: futureEnd,
      location: 'A5.203',
    });

    expect(res.movedBlocks).toHaveLength(1);
    expect(mockTx.taskScheduleBlock.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ['auto-block-1'] } },
      data: { status: 'CANCELLED' },
    });
    expect(mockTx.task.updateMany).toHaveBeenCalledWith({
      where: { userId: 'user-1', id: { in: ['task-1'] } },
      data: { isScheduled: false },
    });
  });

  it('undoes an automation run and resets task scheduling state', async () => {
    mockTx.automationRun.findFirst.mockResolvedValue({
      id: 'run-1',
      userId: 'user-1',
      status: 'APPLIED',
      snapshot: { createdBlockIds: ['b1'], scheduledTaskIds: ['task-1'] },
    });
    mockTx.taskScheduleBlock.updateMany.mockResolvedValue({ count: 1 });
    mockTx.taskScheduleBlock.count.mockResolvedValue(0);
    mockTx.taskScheduleBlock.findMany.mockResolvedValue([]);
    mockTx.task.findFirst.mockResolvedValue({ id: 'task-1', durationMinutes: 60, status: 'PENDING' });
    mockTx.automationRun.update.mockResolvedValue({ id: 'run-1', status: 'UNDONE' });

    const service = new AutomationService(mockDb as never);
    const result = await service.undoAutomationRun('user-1', 'run-1');

    expect(result.cancelledBlocks).toBe(1);
    expect(result.run.status).toBe('UNDONE');
    expect(mockTx.task.updateMany).toHaveBeenCalledWith({
      where: { userId: 'user-1', id: 'task-1', status: { in: ['PENDING', 'IN_PROGRESS'] } },
      data: { isScheduled: false },
    });
  });

  it('skips repeated worker sweeps during 60-minute cooldown when no tasks changed', async () => {
    const now = new Date();
    mockDb.event.updateMany.mockResolvedValue({ count: 0 });
    mockDb.taskScheduleBlock.findMany.mockResolvedValue([]);
    mockDb.user.findMany.mockResolvedValue([
      { id: 'user-1', tasks: [{ updatedAt: new Date(now.getTime() - 30 * 60_000) }] },
    ]);
    mockDb.automationRun.findFirst.mockResolvedValue({
      createdAt: new Date(now.getTime() - 10 * 60_000),
      blocksCreated: 0,
      unscheduledCount: 1,
    });

    const service = new AutomationService(mockDb as never);
    const spy = vi.spyOn(service, 'autoScheduleUser');
    const summary = await service.runBackgroundSweep(now);

    expect(summary.rescheduledRuns).toBe(0);
    expect(spy).not.toHaveBeenCalled();
  });

  it('restores non-conflicting movedBlocks on undo and sets isScheduled=false when only partial duration remains', async () => {
    const futureStart = new Date(Date.now() + 4 * 3_600_000);
    const futureEnd = new Date(Date.now() + 5 * 3_600_000);
    mockTx.automationRun.findFirst.mockResolvedValue({
      id: 'run-undo-2',
      userId: 'user-1',
      status: 'APPLIED',
      snapshot: {
        createdBlockIds: ['new-b1'],
        scheduledTaskIds: ['task-1'],
        movedBlocks: [
          {
            id: 'old-b1',
            taskId: 'task-1',
            startTime: futureStart.toISOString(),
            endTime: futureEnd.toISOString(),
            location: 'Thư viện',
          },
        ],
      },
    });
    mockTx.taskScheduleBlock.updateMany.mockResolvedValue({ count: 1 });
    mockTx.event.findMany.mockResolvedValue([]);
    mockTx.taskScheduleBlock.findMany
      .mockResolvedValueOnce([]) // conflict check before restore
      .mockResolvedValueOnce([{ startTime: futureStart, endTime: new Date(+futureStart + 30 * 60_000) }]); // remaining minutes = 30
    mockTx.task.findFirst.mockResolvedValue({ id: 'task-1', durationMinutes: 90, status: 'PENDING' });
    mockTx.automationRun.update.mockResolvedValue({ id: 'run-undo-2', status: 'UNDONE' });

    const service = new AutomationService(mockDb as never);
    const result = await service.undoAutomationRun('user-1', 'run-undo-2');

    expect(result.cancelledBlocks).toBe(1);
    expect(mockTx.taskScheduleBlock.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        userId: 'user-1',
        taskId: 'task-1',
        startTime: futureStart,
        endTime: futureEnd,
        location: 'Thư viện',
        origin: 'AUTO',
        status: 'SCHEDULED',
      }),
    });
    expect(mockTx.task.updateMany).toHaveBeenCalledWith({
      where: { userId: 'user-1', id: 'task-1', status: { in: ['PENDING', 'IN_PROGRESS'] } },
      data: { isScheduled: false },
    });
  });

  it('clears previously CANCELLED exact-slot blocks before creating new blocks and cancels AI created events on undo', async () => {
    const deadline = new Date(Date.now() + 3 * 86_400_000);
    mockTx.task.findMany.mockResolvedValue([
      {
        id: 'task-slot',
        userId: 'user-1',
        title: 'Ôn thi CSP',
        durationMinutes: 60,
        deadline,
        priority: 'HIGH',
        isSplittable: true,
        isScheduled: false,
        status: 'PENDING',
        createdAt: new Date(),
        location: 'Thư viện',
        scheduleBlocks: [],
      },
    ]);
    mockTx.taskScheduleBlock.deleteMany.mockResolvedValue({ count: 1 });

    const service = new AutomationService(mockDb as never);
    await service.autoScheduleUser('user-1', 'AI_SECRETARY');

    expect(mockTx.taskScheduleBlock.deleteMany).toHaveBeenCalledWith({
      where: expect.objectContaining({
        userId: 'user-1',
        taskId: 'task-slot',
        status: 'CANCELLED',
      }),
    });

    mockTx.automationRun.findFirst.mockResolvedValue({
      id: 'run-ai-undo',
      userId: 'user-1',
      status: 'APPLIED',
      snapshot: {
        createdEventIds: ['ev-noel-1'],
        createdTaskIds: ['task-ai-1'],
        createdBlockIds: ['b-ai-1'],
        scheduledTaskIds: ['task-ai-1'],
        movedBlocks: [],
      },
    });
    mockTx.event.updateMany.mockResolvedValue({ count: 1 });
    mockTx.taskScheduleBlock.updateMany.mockResolvedValue({ count: 1 });
    mockTx.task.findFirst.mockResolvedValue(null);
    mockTx.automationRun.update.mockResolvedValue({ id: 'run-ai-undo', status: 'UNDONE' });

    await service.undoAutomationRun('user-1', 'run-ai-undo');

    expect(mockTx.event.updateMany).toHaveBeenCalledWith({
      where: { userId: 'user-1', id: { in: ['ev-noel-1'] }, source: 'MANUAL' },
      data: { status: 'CANCELLED' },
    });
    expect(mockTx.task.updateMany).toHaveBeenCalledWith({
      where: { userId: 'user-1', id: { in: ['task-ai-1'] } },
      data: { status: 'CANCELLED', isScheduled: false },
    });
  });
});
