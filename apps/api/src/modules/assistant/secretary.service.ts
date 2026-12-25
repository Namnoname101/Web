import { getPrismaClient } from '@personal-schedule/database';
import { formatInTimeZone } from 'date-fns-tz';
import { recordAuditLog } from '../../lib/audit.js';
import { ApiError } from '../../lib/errors.js';
import { bumpVersion, withUser } from '../../lib/transaction.js';
import { AutomationService } from '../scheduling/automation.service.js';
import { conflicts } from '../scheduling/planner.js';
import { inferTaskPriority, parseSecretaryCommand, type SecretaryContext } from './secretary.parser.js';

export interface SecretaryBriefing {
  scope: 'TODAY' | 'TOMORROW' | 'WEEK';
  todayEventsCount: number;
  todaySessionsCount: number;
  dueWithin48hCount: number;
  unscheduledTasksCount: number;
  highlightsVi: string[];
  highlightsEn: string[];
  summaryVi: string;
  summaryEn: string;
}

export interface SecretaryReceipt {
  provider: 'GEMINI' | 'LOCAL_NLP';
  model: string;
  replyVi: string;
  replyEn: string;
  createdEvents: Array<{
    id: string;
    title: string;
    startTime: string;
    endTime: string;
    location: string | null;
    kind: 'PRIORITY_EVENT' | 'BUSY_WINDOW';
  }>;
  createdTasks: Array<{
    id: string;
    title: string;
    deadline: string;
    durationMinutes: number;
    priority: 'HIGH' | 'MEDIUM' | 'LOW';
    isScheduled: boolean;
  }>;
  movedSessions: Array<{
    taskId: string;
    taskTitle: string;
    oldStartTime: string;
    oldEndTime: string;
    newStartTime: string | null;
    newEndTime: string | null;
  }>;
  scheduledSessions: Array<{
    taskId: string;
    taskTitle: string;
    startTime: string;
    endTime: string;
    location: string | null;
  }>;
  conflicts: Array<{
    requestedTitle: string;
    reasonVi: string;
    reasonEn: string;
    conflictingTitle?: string;
  }>;
  briefing: SecretaryBriefing | null;
  automationRunId: string | null;
  cspStats: {
    durationMs: number;
    backtracks: number;
    blocksCreated: number;
    blocksMoved: number;
    unscheduledCount: number;
  } | null;
}

function fmtWall(d: Date | string): string {
  const iso = d instanceof Date ? d.toISOString() : String(d);
  const match = iso.match(/T(\d{2}:\d{2})/);
  return match ? match[1] : '07:00';
}

export async function getSecretaryBriefing(
  userId: string,
  scope: 'TODAY' | 'TOMORROW' | 'WEEK' = 'TODAY',
): Promise<SecretaryBriefing> {
  const db = getPrismaClient();
  const user = await db.user.findUnique({ where: { id: userId } });
  if (!user) throw new ApiError(404, 'NOT_FOUND');

  const tz = user.timezone || 'Asia/Ho_Chi_Minh';
  const now = new Date();
  const days = scope === 'WEEK' ? 7 : scope === 'TOMORROW' ? 2 : 1;
  const horizonEnd = new Date(+now + days * 86_400_000);
  const due48h = new Date(+now + 48 * 3_600_000);

  const [events, blocks, activeTasks] = await Promise.all([
    db.event.findMany({
      where: { userId, status: 'SCHEDULED', startTime: { lt: horizonEnd }, endTime: { gt: now } },
      orderBy: { startTime: 'asc' },
      take: 30,
    }),
    db.taskScheduleBlock.findMany({
      where: { userId, status: 'SCHEDULED', startTime: { lt: horizonEnd }, endTime: { gt: now } },
      include: { task: { select: { title: true } } },
      orderBy: { startTime: 'asc' },
      take: 30,
    }),
    db.task.findMany({
      where: { userId, status: { in: ['PENDING', 'IN_PROGRESS'] } },
      orderBy: { deadline: 'asc' },
      take: 30,
    }),
  ]);

  const urgentTasks = activeTasks.filter(t => +t.deadline <= +due48h);
  const unscheduledTasks = activeTasks.filter(t => !t.isScheduled);

  const highlightsVi: string[] = [];
  const highlightsEn: string[] = [];

  if (events.length) {
    const nextEv = events[0];
    const startLabel = formatInTimeZone(nextEv.startTime, tz, 'HH:mm dd/MM');
    highlightsVi.push(`Sự kiện tiếp theo: “${nextEv.title}” lúc ${startLabel}.`);
    highlightsEn.push(`Next event: “${nextEv.title}” at ${startLabel}.`);
  }
  if (urgentTasks.length) {
    const nextTask = urgentTasks[0];
    const dueLabel = formatInTimeZone(nextTask.deadline, tz, 'HH:mm dd/MM');
    highlightsVi.push(`Việc gấp gần nhất: “${nextTask.title}” (hạn ${dueLabel}).`);
    highlightsEn.push(`Most urgent task: “${nextTask.title}” (due ${dueLabel}).`);
  }
  if (unscheduledTasks.length) {
    highlightsVi.push(`Có ${unscheduledTasks.length} công việc chưa được xếp đủ lịch.`);
    highlightsEn.push(`${unscheduledTasks.length} task(s) are not fully scheduled yet.`);
  }
  if (!highlightsVi.length) {
    highlightsVi.push('Lịch trình hiện tại rất thoáng, không có deadline gấp trong 48 giờ tới.');
    highlightsEn.push('Your schedule looks clear with no urgent deadlines in the next 48 hours.');
  }

  const scopeLabelVi = scope === 'WEEK' ? '7 ngày tới' : scope === 'TOMORROW' ? 'hôm nay & ngày mai' : 'hôm nay';
  const scopeLabelEn = scope === 'WEEK' ? 'the next 7 days' : scope === 'TOMORROW' ? 'today and tomorrow' : 'today';

  return {
    scope,
    todayEventsCount: events.length,
    todaySessionsCount: blocks.length,
    dueWithin48hCount: urgentTasks.length,
    unscheduledTasksCount: unscheduledTasks.length,
    highlightsVi,
    highlightsEn,
    summaryVi: `Trong ${scopeLabelVi}, bạn có ${events.length} sự kiện/lớp học, ${blocks.length} phiên tự học, ${urgentTasks.length} việc sắp đến hạn trong 48h và ${unscheduledTasks.length} việc chưa xếp đủ lịch.`,
    summaryEn: `For ${scopeLabelEn}, you have ${events.length} event(s)/class(es), ${blocks.length} study session(s), ${urgentTasks.length} task(s) due within 48h, and ${unscheduledTasks.length} unscheduled task(s).`,
  };
}

export async function executeSecretaryCommand(
  userId: string,
  message: string,
  options: { ipAddress?: string } = {},
): Promise<SecretaryReceipt> {
  const startMs = Date.now();
  const db = getPrismaClient();
  const user = await db.user.findUnique({ where: { id: userId } });
  if (!user || user.status !== 'ACTIVE') {
    throw new ApiError(403, 'ACCOUNT_INACTIVE', 'Tài khoản không khả dụng.');
  }

  const now = new Date();
  const tz = user.timezone || 'Asia/Ho_Chi_Minh';
  const sevenDaysLater = new Date(+now + 7 * 86_400_000);

  const [upcomingEvents, activeTasks] = await Promise.all([
    db.event.findMany({
      where: { userId, status: 'SCHEDULED', startTime: { lt: sevenDaysLater }, endTime: { gt: now } },
      orderBy: { startTime: 'asc' },
      take: 25,
    }),
    db.task.findMany({
      where: { userId, status: { in: ['PENDING', 'IN_PROGRESS'] } },
      orderBy: { deadline: 'asc' },
      take: 15,
    }),
  ]);

  const context: SecretaryContext = {
    now,
    timezone: tz,
    userName: user.name,
    activeStartTime: fmtWall(user.activeStartTime),
    activeEndTime: fmtWall(user.activeEndTime),
    breakStartTime: fmtWall(user.breakStartTime),
    breakEndTime: fmtWall(user.breakEndTime),
    upcomingEvents: upcomingEvents.map(e => ({
      title: e.title,
      startTime: e.startTime.toISOString(),
      endTime: e.endTime.toISOString(),
      eventType: e.eventType,
      source: e.source,
    })),
    activeTasks: activeTasks.map(t => ({
      title: t.title,
      deadline: t.deadline.toISOString(),
      durationMinutes: t.durationMinutes,
      priority: t.priority,
      isScheduled: t.isScheduled,
    })),
  };

  const parsed = await parseSecretaryCommand(message, context);
  const automation = new AutomationService(db);

  const createdEvents: SecretaryReceipt['createdEvents'] = [];
  const createdTasks: SecretaryReceipt['createdTasks'] = [];
  const conflictsList: SecretaryReceipt['conflicts'] = [];
  const allMovedBlocks: Array<{ id: string; taskId: string; startTime: Date; endTime: Date; location: string | null }> = [];
  const createdEventIds: string[] = [];
  const createdTaskIds: string[] = [];
  let hasReoptimize = false;
  let briefing: SecretaryBriefing | null = null;

  for (const action of parsed.actions) {
    if (action.kind === 'BRIEFING') {
      briefing = await getSecretaryBriefing(userId, action.scope);
      continue;
    }
    if (action.kind === 'REOPTIMIZE_WEEK') {
      hasReoptimize = true;
      continue;
    }
    if (action.kind === 'CREATE_PRIORITY_EVENT' || action.kind === 'CLEAR_WINDOW') {
      const startTime = new Date(action.startTimeIso);
      const endTime = new Date(action.endTimeIso);
      if (Number.isNaN(startTime.getTime()) || Number.isNaN(endTime.getTime()) || +endTime <= +startTime) {
        conflictsList.push({
          requestedTitle: action.title,
          reasonVi: `Khung giờ yêu cầu cho “${action.title}” không hợp lệ.`,
          reasonEn: `The requested time range for “${action.title}” is invalid.`,
        });
        continue;
      }

      try {
        const outcome = await withUser(userId, async tx => {
          const pad = (user.travelMinutes ?? 0) * 60_000;
          const timeWhere = { startTime: { lt: new Date(+endTime + pad) }, endTime: { gt: new Date(+startTime - pad) } };
          const collidingEvents = await tx.event.findMany({
            where: { userId, status: { not: 'CANCELLED' }, ...timeWhere },
            select: { title: true, startTime: true, endTime: true, location: true, source: true },
          });
          const hit = collidingEvents.find(ev => conflicts({ startTime, endTime, location: action.kind === 'CREATE_PRIORITY_EVENT' ? action.location : null }, ev, user.travelMinutes));
          if (hit) {
            return { conflictTitle: hit.title, isOfficial: hit.source === 'SCHOOL_PORTAL' };
          }

          const { movedBlocks } = await automation.resolveEventConflictsAndReschedule(tx, userId, {
            startTime,
            endTime,
            location: action.kind === 'CREATE_PRIORITY_EVENT' ? (action.location ?? null) : null,
          });
          const event = await tx.event.create({
            data: {
              userId,
              title: action.title.slice(0, 255),
              startTime,
              endTime,
              location: action.kind === 'CREATE_PRIORITY_EVENT' ? (action.location ?? null) : null,
              eventType: 'PERSONAL',
              status: 'SCHEDULED',
              source: 'MANUAL',
              sourceMetadata: {
                createdBy: 'AI_SECRETARY',
                priority: action.kind === 'CREATE_PRIORITY_EVENT' ? 'TOP' : 'BUSY_WINDOW',
                provider: parsed.provider,
              },
            },
          });
          await bumpVersion(tx, userId);
          return { event, movedBlocks };
        });

        if ('conflictTitle' in outcome) {
          conflictsList.push({
            requestedTitle: action.title,
            conflictingTitle: outcome.conflictTitle,
            reasonVi: outcome.isOfficial
              ? `Khung giờ của “${action.title}” trùng với lớp học cố định “${outcome.conflictTitle}” từ cổng UED nên hệ thống không ghi đè. Vui lòng chọn khung giờ khác.`
              : `Khung giờ của “${action.title}” đang trùng với sự kiện cố định “${outcome.conflictTitle}”.`,
            reasonEn: outcome.isOfficial
              ? `“${action.title}” overlaps with the fixed UED class “${outcome.conflictTitle}”, so I did not overwrite it.`
              : `“${action.title}” overlaps with existing fixed event “${outcome.conflictTitle}”.`,
          });
          continue;
        }

        createdEventIds.push(outcome.event.id);
        allMovedBlocks.push(...outcome.movedBlocks);
        createdEvents.push({
          id: outcome.event.id,
          title: outcome.event.title,
          startTime: outcome.event.startTime.toISOString(),
          endTime: outcome.event.endTime.toISOString(),
          location: outcome.event.location,
          kind: action.kind === 'CREATE_PRIORITY_EVENT' ? 'PRIORITY_EVENT' : 'BUSY_WINDOW',
        });
      } catch (err) {
        if (err instanceof ApiError && err.code === 'TIME_CONFLICT') {
          conflictsList.push({
            requestedTitle: action.title,
            reasonVi: err.message || `Khung giờ của “${action.title}” trùng với lịch đã khóa hoặc đang diễn ra.`,
            reasonEn: `The requested slot for “${action.title}” conflicts with a locked or ongoing session.`,
          });
          continue;
        }
        throw err;
      }
      continue;
    }

    if (action.kind === 'CREATE_TASK') {
      let deadline = new Date(action.deadlineIso);
      if (Number.isNaN(deadline.getTime()) || +deadline <= +now) {
        deadline = new Date(+now + Math.max(24 * 3_600_000, action.durationMinutes * 60_000 + 4 * 3_600_000));
      }
      const priority = action.priority || inferTaskPriority(action.title, deadline, now, action.durationMinutes);
      const task = await withUser(userId, async tx => {
        const created = await tx.task.create({
          data: {
            userId,
            title: action.title.slice(0, 255),
            notes: action.notes ?? '',
            location: action.location ?? null,
            durationMinutes: action.durationMinutes,
            deadline,
            priority,
            status: 'PENDING',
            isSplittable: action.isSplittable ?? true,
            isScheduled: false,
          },
        });
        await bumpVersion(tx, userId);
        return created;
      });
      createdTaskIds.push(task.id);
      createdTasks.push({
        id: task.id,
        title: task.title,
        deadline: task.deadline.toISOString(),
        durationMinutes: task.durationMinutes,
        priority: task.priority,
        isScheduled: task.isScheduled,
      });
    }
  }

  let automationRun = null;
  if (createdTaskIds.length > 0 || allMovedBlocks.length > 0 || hasReoptimize) {
    automationRun = await automation.autoScheduleUser(userId, 'AI_SECRETARY', {
      forceFullAuto: true,
      notifyOnNoChanges: hasReoptimize,
      movedCount: allMovedBlocks.length,
      movedBlocks: allMovedBlocks,
      extraSnapshot: {
        createdEventIds,
        createdTaskIds,
        note: message.slice(0, 200),
      },
    }).catch(err => {
      console.warn('[ai-secretary] autoScheduleUser failed:', err instanceof Error ? err.message : err);
      return null;
    });
  }

  // Ensure a 1-click Undo record always exists even when creating a standalone priority event with zero displaced study blocks.
  if (createdEventIds.length > 0 && !automationRun) {
    const durationMs = Math.max(1, Date.now() - startMs);
    const titles = createdEvents.map(e => `“${e.title}”`).join(', ');
    automationRun = await db.automationRun.create({
      data: {
        userId,
        trigger: 'AI_SECRETARY',
        strategy: 'BACKTRACKING',
        status: 'APPLIED',
        blocksCreated: 0,
        blocksMoved: 0,
        unscheduledCount: 0,
        backtracks: 0,
        durationMs,
        summaryVi: `Điều phối tự động đã chốt ${titles} (0 phiên học bị xung đột).`,
        summaryEn: `Auto-schedule added ${titles} (0 conflicting study sessions).`,
        snapshot: {
          createdEventIds,
          createdTaskIds,
          createdBlockIds: [],
          scheduledTaskIds: [],
          movedBlocks: [],
        },
      },
    });
  }

  // Hydrate newly scheduled blocks for created tasks & moved sessions to produce a transparent Change Receipt.
  const trackedTaskIds = [...new Set([...createdTaskIds, ...allMovedBlocks.map(b => b.taskId)])];
  let scheduledSessions: SecretaryReceipt['scheduledSessions'] = [];
  let movedSessions: SecretaryReceipt['movedSessions'] = [];

  if (trackedTaskIds.length > 0) {
    const [freshTasks, freshBlocks] = await Promise.all([
      db.task.findMany({
        where: { userId, id: { in: trackedTaskIds } },
        select: { id: true, title: true, isScheduled: true },
      }),
      db.taskScheduleBlock.findMany({
        where: { userId, taskId: { in: trackedTaskIds }, status: 'SCHEDULED', endTime: { gt: now } },
        orderBy: { startTime: 'asc' },
      }),
    ]);

    const taskTitleById = new Map(freshTasks.map(t => [t.id, t.title]));
    const taskScheduledById = new Map(freshTasks.map(t => [t.id, t.isScheduled]));

    for (const ct of createdTasks) {
      ct.isScheduled = taskScheduledById.get(ct.id) ?? false;
    }

    const movedTaskIds = new Set(allMovedBlocks.map(b => b.taskId));
    scheduledSessions = freshBlocks
      .filter(b => createdTaskIds.includes(b.taskId) || movedTaskIds.has(b.taskId))
      .map(b => ({
        taskId: b.taskId,
        taskTitle: taskTitleById.get(b.taskId) || 'Phiên tự học',
        startTime: b.startTime.toISOString(),
        endTime: b.endTime.toISOString(),
        location: b.location,
      }));

    movedSessions = allMovedBlocks.map(mb => {
      const replacement = freshBlocks.find(b => b.taskId === mb.taskId);
      return {
        taskId: mb.taskId,
        taskTitle: taskTitleById.get(mb.taskId) || 'Phiên tự học',
        oldStartTime: mb.startTime.toISOString(),
        oldEndTime: mb.endTime.toISOString(),
        newStartTime: replacement ? replacement.startTime.toISOString() : null,
        newEndTime: replacement ? replacement.endTime.toISOString() : null,
      };
    });
  }

  // Enrich reply if there were conflicts or real moved sessions.
  let replyVi = parsed.assistantReplyVi;
  let replyEn = parsed.assistantReplyEn;
  if (conflictsList.length > 0 && createdEvents.length === 0 && createdTasks.length === 0) {
    replyVi = conflictsList.map(c => c.reasonVi).join(' ');
    replyEn = conflictsList.map(c => c.reasonEn).join(' ');
  } else if (movedSessions.length > 0) {
    const first = movedSessions[0];
    const oldStr = formatInTimeZone(new Date(first.oldStartTime), tz, 'HH:mm dd/MM');
    const newStr = first.newStartTime ? formatInTimeZone(new Date(first.newStartTime), tz, 'HH:mm dd/MM') : 'chưa đủ chỗ trống';
    replyVi += ` Đã tự động dời ${movedSessions.length} phiên tự học (ví dụ “${first.taskTitle}”: ${oldStr} → ${newStr}).`;
    replyEn += ` Automatically moved ${movedSessions.length} study session(s) (e.g. “${first.taskTitle}”: ${oldStr} → ${newStr}).`;
  } else if (briefing && createdEvents.length === 0 && createdTasks.length === 0) {
    replyVi = briefing.summaryVi;
    replyEn = briefing.summaryEn;
  }

  await recordAuditLog({
    actorId: userId,
    actorRole: user.role,
    action: 'AI_SECRETARY_COMMAND',
    targetType: 'SCHEDULE',
    targetId: automationRun?.id ?? null,
    ipAddress: options.ipAddress,
    metadata: {
      provider: parsed.provider,
      model: parsed.model,
      createdEvents: createdEvents.length,
      createdTasks: createdTasks.length,
      movedSessions: movedSessions.length,
      conflicts: conflictsList.length,
    },
  });

  return {
    provider: parsed.provider,
    model: parsed.model,
    replyVi,
    replyEn,
    createdEvents,
    createdTasks,
    movedSessions,
    scheduledSessions,
    conflicts: conflictsList,
    briefing,
    automationRunId: automationRun?.id ?? null,
    cspStats: automationRun
      ? {
          durationMs: automationRun.durationMs,
          backtracks: automationRun.backtracks,
          blocksCreated: automationRun.blocksCreated,
          blocksMoved: automationRun.blocksMoved,
          unscheduledCount: automationRun.unscheduledCount,
        }
      : null,
  };
}
