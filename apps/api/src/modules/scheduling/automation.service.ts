import { type Prisma, type PrismaClient, getPrismaClient } from '@personal-schedule/database';
import { addMinutes } from 'date-fns';
import { ApiError } from '../../lib/errors.js';
import { bumpVersion, lockUser } from '../../lib/transaction.js';
import { buildPlanBacktracking, conflicts, type Interval, type PlanBlock } from './planner.js';
import { SchedulingService } from './scheduling.service.js';
import { dispatchNotification } from '../notifications/notification.service.js';
import { globalRoomHub } from '../realtime/room-hub.js';

export type AutomationTrigger =
  | 'TASK_CREATED'
  | 'TASK_UPDATED'
  | 'EVENT_CHANGED'
  | 'UED_SYNCED'
  | 'WORKER_SWEEP'
  | 'MANUAL_AUTO'
  | 'CONFLICT_RECOVERY'
  | 'MISSED_SESSION_RECOVERY'
  | 'TIMETABLE_IMPORTED'
  | 'SETTINGS_UPDATED'
  | 'AI_SECRETARY';

export interface AutomationRunSummary {
  id: string;
  trigger: string;
  strategy: string;
  status: string;
  blocksCreated: number;
  blocksMoved: number;
  unscheduledCount: number;
  backtracks: number;
  durationMs: number;
  summaryVi: string;
  summaryEn: string;
  createdAt: Date;
}

export class AutomationService {
  constructor(private readonly database: PrismaClient = getPrismaClient()) {}

  /**
   * Closed-loop automation engine:
   * - FULL_AUTO: runs CSP Backtracking + MRV, commits blocks directly with Undo snapshot, and notifies user.
   * - SEMI_AUTO: creates a PENDING suggestion for manual review.
   */
  async autoScheduleUser(
    userId: string,
    trigger: AutomationTrigger,
    options: {
      forceFullAuto?: boolean;
      notifyOnNoChanges?: boolean;
      horizonDays?: number;
      silent?: boolean;
      movedCount?: number;
      movedBlocks?: Array<{ id: string; taskId: string; startTime: Date; endTime: Date; location: string | null }>;
      extraSnapshot?: {
        createdEventIds?: string[];
        createdTaskIds?: string[];
        note?: string;
      };
    } = {},
  ): Promise<AutomationRunSummary | null> {
    const startMs = Date.now();
    const userRecord = await this.database.user.findUnique({ where: { id: userId } });
    if (!userRecord || userRecord.status !== 'ACTIVE') return null;

    const effectiveAuto = options.forceFullAuto || userRecord.automationMode === 'FULL_AUTO';
    if (!effectiveAuto) {
      const now = new Date();
      const from = addMinutes(now, 2);
      const to = new Date(+from + (options.horizonDays ?? 14) * 86_400_000);
      try {
        await new SchedulingService(this.database).runAutoRescheduler(userId, from, to);
      } catch {
        // Proposal generation is best-effort for background triggers.
      }
      return null;
    }

    const result = await this.database.$transaction(async tx => {
      await lockUser(tx, userId);
      const user = await tx.user.findUniqueOrThrow({ where: { id: userId } });
      const now = new Date();
      const from = addMinutes(now, 2);
      const unscheduledTasks = await tx.task.findMany({
        where: { userId, status: { in: ['PENDING', 'IN_PROGRESS'] }, isScheduled: false },
        include: { scheduleBlocks: { where: { status: 'SCHEDULED' } } },
      });

      if (!unscheduledTasks.length) {
        if (!options.notifyOnNoChanges) return null;
        return tx.automationRun.create({
          data: {
            userId,
            trigger,
            strategy: 'BACKTRACKING',
            status: 'NO_CHANGES',
            durationMs: Math.max(1, Date.now() - startMs),
            summaryVi: 'Tất cả công việc đang mở đã được sắp xếp đầy đủ trên lịch.',
            summaryEn: 'All active tasks are already scheduled on your calendar.',
            snapshot: {},
          },
        });
      }

      const maxDeadlineMs = Math.max(
        ...unscheduledTasks.map(t => +t.deadline),
        +from + (options.horizonDays ?? 14) * 86_400_000,
      );
      const to = new Date(Math.min(maxDeadlineMs, +from + 90 * 86_400_000));
      if (+to <= +from) return null;

      const padding = user.travelMinutes * 60_000;
      const whereTime = { startTime: { lt: new Date(+to + padding) }, endTime: { gt: new Date(+from - padding) } };
      const [events, occupiedBlocks] = await Promise.all([
        tx.event.findMany({ where: { userId, status: { not: 'CANCELLED' }, ...whereTime } }),
        tx.taskScheduleBlock.findMany({ where: { userId, status: { not: 'CANCELLED' }, ...whereTime } }),
      ]);

      const plan = buildPlanBacktracking({
        user,
        from,
        to,
        tasks: unscheduledTasks,
        occupied: [...events, ...occupiedBlocks],
        existingBlocks: unscheduledTasks.flatMap(t => t.scheduleBlocks),
      });

      const createdBlockIds: string[] = [];
      const scheduledTaskIds: string[] = [];
      const groupedByTask = new Map<string, PlanBlock[]>();
      for (const block of plan.blocks) {
        const list = groupedByTask.get(block.taskId) ?? [];
        list.push(block);
        groupedByTask.set(block.taskId, list);
      }

      for (const block of plan.blocks) {
        if (typeof tx.taskScheduleBlock.deleteMany === 'function') {
          // Clear any previously CANCELLED row occupying this exact slot to avoid uq_task_schedule_blocks_exact_slot collisions.
          await tx.taskScheduleBlock.deleteMany({
            where: { userId, taskId: block.taskId, startTime: block.startTime, endTime: block.endTime, status: 'CANCELLED' },
          });
        }
        const created = await tx.taskScheduleBlock.create({
          data: {
            userId,
            taskId: block.taskId,
            startTime: block.startTime,
            endTime: block.endTime,
            location: block.location || null,
            origin: 'AUTO',
            status: 'SCHEDULED',
          },
        });
        createdBlockIds.push(created.id);
      }

      for (const [taskId, pieces] of groupedByTask.entries()) {
        const task = unscheduledTasks.find(t => t.id === taskId);
        if (!task) continue;
        const total = [...pieces, ...task.scheduleBlocks].reduce((sum, b) => sum + (+b.endTime - +b.startTime) / 60_000, 0);
        if (total >= task.durationMinutes) {
          await tx.task.update({ where: { id: taskId }, data: { isScheduled: true } });
          scheduledTaskIds.push(taskId);
        }
      }

      if (createdBlockIds.length > 0) {
        await tx.suggestion.updateMany({ where: { userId, kind: 'TASK_PLAN', status: 'PENDING' }, data: { status: 'EXPIRED' } });
        await bumpVersion(tx, userId);
      }

      const durationMs = Math.max(1, Date.now() - startMs);
      const status = createdBlockIds.length > 0
        ? (plan.unscheduled.length > 0 ? 'PARTIAL' : 'APPLIED')
        : (plan.unscheduled.length > 0 ? 'PARTIAL' : 'NO_CHANGES');

      const summaryVi = createdBlockIds.length > 0
        ? `Đã tự động xếp ${createdBlockIds.length} phiên học cho ${scheduledTaskIds.length} công việc.${plan.unscheduled.length ? ` Còn ${plan.unscheduled.length} việc chưa đủ thời gian trống trước hạn.` : ''}`
        : `Chưa đủ thời gian trống trước hạn để xếp ${plan.unscheduled.length} công việc.`;
      const summaryEn = createdBlockIds.length > 0
        ? `Auto-scheduled ${createdBlockIds.length} session(s) for ${scheduledTaskIds.length} task(s).${plan.unscheduled.length ? ` ${plan.unscheduled.length} task(s) did not fit before their deadline.` : ''}`
        : `Insufficient free time before deadline for ${plan.unscheduled.length} task(s).`;

      return tx.automationRun.create({
        data: {
          userId,
          trigger,
          strategy: 'BACKTRACKING',
          status,
          blocksCreated: createdBlockIds.length,
          blocksMoved: options.movedCount ?? 0,
          unscheduledCount: plan.unscheduled.length,
          backtracks: plan.backtracks ?? 0,
          durationMs,
          summaryVi,
          summaryEn,
          snapshot: {
            createdBlockIds,
            scheduledTaskIds,
            movedBlocks: (options.movedBlocks ?? []).map(b => ({
              id: b.id,
              taskId: b.taskId,
              startTime: b.startTime instanceof Date ? b.startTime.toISOString() : String(b.startTime),
              endTime: b.endTime instanceof Date ? b.endTime.toISOString() : String(b.endTime),
              location: b.location ?? null,
            })),
            ...(options.extraSnapshot?.createdEventIds?.length ? { createdEventIds: options.extraSnapshot.createdEventIds } : {}),
            ...(options.extraSnapshot?.createdTaskIds?.length ? { createdTaskIds: options.extraSnapshot.createdTaskIds } : {}),
            ...(options.extraSnapshot?.note ? { note: options.extraSnapshot.note } : {}),
            unscheduled: plan.unscheduled,
          } as unknown as Prisma.InputJsonValue,
        },
      });
    }, { timeout: 15_000 });

    if (!result) return null;

    globalRoomHub.sendToUser(userId, 'automation:applied', { run: result });
    if (!options.silent && (result.blocksCreated > 0 || result.unscheduledCount > 0)) {
      await dispatchNotification({
        userId,
        category: 'AUTO_SCHEDULE',
        titleVi: result.blocksCreated > 0 ? 'Đã tự động sắp xếp lịch học' : 'Cảnh báo: Chưa đủ thời gian xếp việc',
        titleEn: result.blocksCreated > 0 ? 'Your schedule was updated automatically' : 'Warning: Not enough time to schedule tasks',
        bodyVi: result.summaryVi,
        bodyEn: result.summaryEn,
        dedupeKey: `auto-run:${result.id}`,
        actionUrl: '#calendar',
        channels: result.unscheduledCount > 0 ? ['IN_APP', 'BROWSER', 'EMAIL', 'TELEGRAM'] : ['IN_APP', 'BROWSER'],
      }).catch(() => undefined);
    }

    return result;
  }

  /**
   * Resolves conflicts when a fixed Event is inserted/updated:
   * - Conflicts with another fixed Event or MANUAL block still throw 409 TIME_CONFLICT.
   * - Conflicts with future AUTO blocks trigger automatic CSP rescheduling if enabled.
   */
  async resolveEventConflictsAndReschedule(
    tx: Prisma.TransactionClient,
    userId: string,
    interval: Interval,
    excludeEventId?: string,
    schoolImport = false,
  ): Promise<{ movedBlocks: Array<{ id: string; taskId: string; startTime: Date; endTime: Date; location: string | null }> }> {
    const user = await tx.user.findUniqueOrThrow({ where: { id: userId } });
    const pad = user.travelMinutes * 60_000;
    const timeWhere = { startTime: { lt: new Date(+interval.endTime + pad) }, endTime: { gt: new Date(+interval.startTime - pad) } };

    const [events, blocks] = await Promise.all([
      tx.event.findMany({ where: { userId, id: excludeEventId ? { not: excludeEventId } : undefined, status: { not: 'CANCELLED' }, ...timeWhere } }),
      tx.taskScheduleBlock.findMany({ where: { userId, status: 'SCHEDULED', ...timeWhere }, include: { task: true } }),
    ]);

    if (events.some(item => conflicts(interval, item, schoolImport && item.source === 'SCHOOL_PORTAL' ? 0 : user.travelMinutes))) {
      throw new ApiError(409, 'TIME_CONFLICT', 'Khung giờ này bị trùng với một sự kiện hoặc buổi học cố định khác.');
    }

    const conflictingBlocks = blocks.filter(item => conflicts(interval, item, user.travelMinutes));
    if (!conflictingBlocks.length) return { movedBlocks: [] };

    const now = Date.now();
    const canAutoMove = user.autoRescheduleOnConflict
      && conflictingBlocks.every(b => b.origin === 'AUTO' && +b.startTime > now);

    if (!canAutoMove) {
      throw new ApiError(409, 'TIME_CONFLICT', 'Khoảng thời gian này trùng với phiên tự học đã khóa hoặc đang diễn ra.');
    }

    const affectedTaskIds = [...new Set(conflictingBlocks.map(b => b.taskId))];
    // Cancel all future AUTO blocks of the affected tasks so the task can be cleanly re-solved as a unit.
    const futureBlocksToMove = await tx.taskScheduleBlock.findMany({
      where: { userId, taskId: { in: affectedTaskIds }, status: 'SCHEDULED', origin: 'AUTO', startTime: { gt: new Date(now) } },
    });

    await tx.taskScheduleBlock.updateMany({
      where: { id: { in: futureBlocksToMove.map(b => b.id) } },
      data: { status: 'CANCELLED' },
    });
    await tx.task.updateMany({
      where: { userId, id: { in: affectedTaskIds } },
      data: { isScheduled: false },
    });

    return {
      movedBlocks: futureBlocksToMove.map(b => ({
        id: b.id,
        taskId: b.taskId,
        startTime: b.startTime,
        endTime: b.endTime,
        location: b.location,
      })),
    };
  }

  /**
   * Undoes an AUTO run by cancelling still-future blocks it created and marking affected tasks unscheduled.
   */
  async undoAutomationRun(userId: string, runId: string) {
    return this.database.$transaction(async tx => {
      await lockUser(tx, userId);
      const run = await tx.automationRun.findFirst({ where: { id: runId, userId } });
      if (!run) throw new ApiError(404, 'NOT_FOUND', 'Không tìm thấy lịch sử tự động hóa.');
      if (run.status === 'UNDONE') throw new ApiError(409, 'ALREADY_UNDONE', 'Lần tự động hóa này đã được hoàn tác.');

      const snapshot = (run.snapshot && typeof run.snapshot === 'object' ? run.snapshot : {}) as {
        createdBlockIds?: string[];
        scheduledTaskIds?: string[];
        createdEventIds?: string[];
        createdTaskIds?: string[];
        movedBlocks?: Array<{ id?: string; taskId: string; startTime: string; endTime: string; location: string | null }>;
      };
      const blockIds = Array.isArray(snapshot.createdBlockIds) ? snapshot.createdBlockIds : [];
      const taskIds = Array.isArray(snapshot.scheduledTaskIds) ? snapshot.scheduledTaskIds : [];
      const createdEventIds = Array.isArray(snapshot.createdEventIds) ? snapshot.createdEventIds : [];
      const createdTaskIds = Array.isArray(snapshot.createdTaskIds) ? snapshot.createdTaskIds : [];
      const movedBlocks = Array.isArray(snapshot.movedBlocks) ? snapshot.movedBlocks : [];

      const now = new Date();
      let cancelledCount = 0;
      if (blockIds.length > 0) {
        const res = await tx.taskScheduleBlock.updateMany({
          where: { userId, id: { in: blockIds }, status: 'SCHEDULED', startTime: { gt: now } },
          data: { status: 'CANCELLED' },
        });
        cancelledCount = res.count;
      }

      // Undo AI Secretary created manual events & tasks BEFORE restoring moved blocks so freed slots have no conflicts.
      if (createdEventIds.length > 0 && typeof tx.event?.updateMany === 'function') {
        await tx.event.updateMany({
          where: { userId, id: { in: createdEventIds }, source: 'MANUAL' },
          data: { status: 'CANCELLED' },
        });
      }
      if (createdTaskIds.length > 0) {
        await tx.taskScheduleBlock.updateMany({
          where: { userId, taskId: { in: createdTaskIds }, status: 'SCHEDULED' },
          data: { status: 'CANCELLED' },
        });
        await tx.task.updateMany({
          where: { userId, id: { in: createdTaskIds } },
          data: { status: 'CANCELLED', isScheduled: false },
        });
      }

      // Restore non-conflicting future blocks displaced by conflict recovery.
      const affectedTaskIds = new Set<string>([...taskIds, ...movedBlocks.map(b => b.taskId)]);
      if (movedBlocks.length > 0 && typeof tx.taskScheduleBlock.create === 'function') {
        const user = await tx.user.findUniqueOrThrow({ where: { id: userId } });
        for (const mb of movedBlocks) {
          const startTime = new Date(mb.startTime);
          const endTime = new Date(mb.endTime);
          if (Number.isNaN(startTime.getTime()) || Number.isNaN(endTime.getTime()) || +startTime <= +now) continue;
          const pad = (user.travelMinutes ?? 0) * 60_000;
          const timeWhere = { startTime: { lt: new Date(+endTime + pad) }, endTime: { gt: new Date(+startTime - pad) } };
          const [evList, blkList] = await Promise.all([
            tx.event.findMany({ where: { userId, status: { not: 'CANCELLED' }, ...timeWhere } }),
            tx.taskScheduleBlock.findMany({ where: { userId, status: 'SCHEDULED', ...timeWhere } }),
          ]);
          const hasConflict = [...evList, ...blkList].some(item => conflicts({ startTime, endTime, location: mb.location }, item, user.travelMinutes));
          if (!hasConflict) {
            if (typeof tx.taskScheduleBlock.deleteMany === 'function') {
              await tx.taskScheduleBlock.deleteMany({
                where: { userId, taskId: mb.taskId, startTime, endTime, status: 'CANCELLED' },
              });
            }
            await tx.taskScheduleBlock.create({
              data: {
                userId,
                taskId: mb.taskId,
                startTime,
                endTime,
                location: mb.location ?? null,
                origin: 'AUTO',
                status: 'SCHEDULED',
              },
            }).catch(() => undefined);
          }
        }
      }

      for (const taskId of affectedTaskIds) {
        if (typeof tx.taskScheduleBlock.findMany === 'function' && typeof tx.task.findFirst === 'function') {
          const task = await tx.task.findFirst({ where: { id: taskId, userId, status: { in: ['PENDING', 'IN_PROGRESS'] } } });
          if (!task) continue;
          const remainingBlocks = await tx.taskScheduleBlock.findMany({
            where: { userId, taskId, status: 'SCHEDULED' },
            select: { startTime: true, endTime: true },
          });
          const remainingMins = remainingBlocks.reduce((sum, b) => sum + (+b.endTime - +b.startTime) / 60_000, 0);
          await tx.task.updateMany({
            where: { userId, id: taskId, status: { in: ['PENDING', 'IN_PROGRESS'] } },
            data: { isScheduled: remainingMins >= task.durationMinutes },
          });
        } else {
          const remaining = await tx.taskScheduleBlock.count({
            where: { userId, taskId, status: 'SCHEDULED' },
          });
          if (remaining === 0) {
            await tx.task.updateMany({
              where: { userId, id: taskId, status: { in: ['PENDING', 'IN_PROGRESS'] } },
              data: { isScheduled: false },
            });
          }
        }
      }

      const updated = await tx.automationRun.update({
        where: { id: run.id },
        data: { status: 'UNDONE' },
      });
      await bumpVersion(tx, userId);
      return { run: updated, cancelledBlocks: cancelledCount };
    });
  }

  /**
   * Worker sweep: marks elapsed SCHEDULED events as COMPLETED, detects missed future-deadline AUTO
   * task sessions, and automatically reschedules them for FULL_AUTO users.
   */
  async runBackgroundSweep(now = new Date()): Promise<{ completedEvents: number; recoveredUsers: number; rescheduledRuns: number }> {
    const completed = await this.database.event.updateMany({
      where: { status: 'SCHEDULED', endTime: { lte: now } },
      data: { status: 'COMPLETED' },
    });

    const missedBlocks = await this.database.taskScheduleBlock.findMany({
      where: {
        status: 'SCHEDULED',
        origin: 'AUTO',
        endTime: { lte: now },
        task: { status: { in: ['PENDING', 'IN_PROGRESS'] }, deadline: { gt: now } },
      },
      select: { id: true, userId: true, taskId: true },
      take: 200,
    });

    const missedByUser = new Map<string, { blockIds: string[]; taskIds: Set<string> }>();
    for (const block of missedBlocks) {
      const entry = missedByUser.get(block.userId) ?? { blockIds: [], taskIds: new Set<string>() };
      entry.blockIds.push(block.id);
      entry.taskIds.add(block.taskId);
      missedByUser.set(block.userId, entry);
    }

    let recoveredUsers = 0;
    let rescheduledRuns = 0;
    for (const [userId, entry] of missedByUser.entries()) {
      await this.database.$transaction(async tx => {
        await lockUser(tx, userId);
        await tx.taskScheduleBlock.updateMany({
          where: { id: { in: entry.blockIds }, status: 'SCHEDULED' },
          data: { status: 'CANCELLED' },
        });
        await tx.task.updateMany({
          where: { id: { in: [...entry.taskIds] }, userId, status: { in: ['PENDING', 'IN_PROGRESS'] } },
          data: { isScheduled: false },
        });
        await bumpVersion(tx, userId);
      });
      recoveredUsers++;
      const run = await this.autoScheduleUser(userId, 'MISSED_SESSION_RECOVERY').catch(() => null);
      if (run && run.blocksCreated > 0) rescheduledRuns++;
    }

    // Also sweep any unscheduled active tasks for FULL_AUTO users.
    const usersWithPending = await this.database.user.findMany({
      where: {
        status: 'ACTIVE',
        automationMode: 'FULL_AUTO',
        isDemo: false,
        tasks: { some: { status: { in: ['PENDING', 'IN_PROGRESS'] }, isScheduled: false, deadline: { gt: now } } },
      },
      select: {
        id: true,
        tasks: {
          where: { status: { in: ['PENDING', 'IN_PROGRESS'] }, isScheduled: false, deadline: { gt: now } },
          select: { updatedAt: true },
          orderBy: { updatedAt: 'desc' },
          take: 1,
        },
      },
      take: 20,
    });

    const cooldownCutoff = new Date(now.getTime() - 60 * 60_000);
    for (const u of usersWithPending) {
      if (missedByUser.has(u.id)) continue;
      if (typeof this.database.automationRun?.findFirst === 'function') {
        const lastRun = await this.database.automationRun.findFirst({
          where: { userId: u.id, trigger: { in: ['WORKER_SWEEP', 'MANUAL_AUTO', 'TASK_CREATED', 'TASK_UPDATED', 'EVENT_CHANGED'] } },
          orderBy: { createdAt: 'desc' },
          select: { createdAt: true, blocksCreated: true, unscheduledCount: true },
        });
        const newestTaskUpdate = u.tasks?.[0]?.updatedAt;
        const noNewTaskChange = !newestTaskUpdate || (lastRun ? +newestTaskUpdate <= +lastRun.createdAt : false);
        if (lastRun && +lastRun.createdAt >= +cooldownCutoff && lastRun.blocksCreated === 0 && lastRun.unscheduledCount > 0 && noNewTaskChange) {
          // Skip repeated failed sweeps for 60 minutes until a task or calendar change occurs.
          continue;
        }
      }
      const run = await this.autoScheduleUser(u.id, 'WORKER_SWEEP', { silent: false }).catch(() => null);
      if (run && run.blocksCreated > 0) rescheduledRuns++;
    }

    return { completedEvents: completed.count, recoveredUsers, rescheduledRuns };
  }
}
