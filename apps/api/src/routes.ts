import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { z } from 'zod';
import { getPrismaClient } from '@personal-schedule/database';
import { config } from './config.js';
import { ApiError } from './lib/errors.js';
import { assertGmailEmail } from './lib/email-policy.js';
import { recordAuditLog, requestIp } from './lib/audit.js';
import { bumpVersion, withUser } from './lib/transaction.js';
import { eventInput, taskInput, settingsInput, horizonInput, idSchema } from './lib/validation.js';
import { requireUser, publicUser, issueSession, SESSION_COOKIE, cookieOptions } from './modules/auth/session.js';
import { createDemoStudent } from './modules/auth/demo.js';
import { SchedulingService } from './modules/scheduling/scheduling.service.js';
import { AutomationService } from './modules/scheduling/automation.service.js';
import { getAgendaOverview } from './modules/scheduling/agenda-overview.js';
import { acceptEventChange } from './modules/scheduling/event-changes.js';
import { uedReadiness } from './modules/integrations/ued/adapter.js';
import { proposeAfterCalendarChange } from './modules/scheduling/automatic-proposals.js';
import { parseTimetableImport } from './modules/integrations/timetable-import.js';
import { computeUedPortalHealth, getSystemPolicy, normalizeAllowedDomains } from './modules/system/policy.service.js';
import { dispatchNotification } from './modules/notifications/notification.service.js';
import { isSmtpConfigured } from './modules/notifications/email.channel.js';
import { getVapidPublicKey, isWebPushConfigured } from './modules/notifications/web-push.channel.js';
import { isTelegramConfigured } from './integrations/telegram/telegram.service.js';
import {
  getBootstrapTasks,
  getTaskBlockPage,
  getTaskHistoryPage,
  MAX_TASK_BLOCK_PAGE_SIZE,
  MAX_TASK_HISTORY_PAGE_SIZE,
} from './modules/tasks/task-history.js';
import { workerTick } from './jobs/worker-loop.js';
import { scopedDb } from './lib/scoped-query.js';

export const router = Router();
const db = () => getPrismaClient();
const mutationLimit = rateLimit({ windowMs: 60_000, limit: 30, standardHeaders: 'draft-8', legacyHeaders: false });
const bootstrapLimit = rateLimit({ windowMs: 60_000, limit: 60, standardHeaders: 'draft-8', legacyHeaders: false });

function publicIntegrations<T extends { provider: 'UED' | 'OUTLOOK'; cursor: unknown }>(integrations: T[]) {
  return integrations.map(({ cursor, ...integration }) => {
    if (integration.provider !== 'UED' || !cursor || typeof cursor !== 'object' || Array.isArray(cursor)) return integration;
    const value = cursor as Record<string, unknown>;
    return {
      ...integration,
      cursor: {
        ...(value.uedTerm !== undefined ? { uedTerm: value.uedTerm } : {}),
        ...(value.uedTermMode !== undefined ? { uedTermMode: value.uedTermMode } : {}),
        ...(value.uedTermChoices !== undefined ? { uedTermChoices: value.uedTermChoices } : {}),
      },
    };
  });
}

router.get('/auth/config', async (_req, res) => {
  let registrationMode = 'OPEN_DOMAIN';
  let allowedEmailDomains = ['gmail.com'];
  let uedFallbackBanner = false;
  try {
    const policy = await getSystemPolicy();
    registrationMode = policy.registrationMode;
    allowedEmailDomains = normalizeAllowedDomains(policy.allowedEmailDomains);
    uedFallbackBanner = policy.uedPortalFallbackBanner;
  } catch {
    // Graceful fallback when DB policy table is unreachable during startup/tests.
  }
  const uedHealth = computeUedPortalHealth(uedFallbackBanner);
  res.json({
    demoEnabled: config.demoEnabled,
    microsoftEnabled: !!(config.microsoft.clientId && config.microsoft.clientSecret),
    googleEnabled: !!(config.google.clientId && config.google.clientSecret),
    uedEnabled: uedReadiness().loginReady,
    localAuthEnabled: true,
    registrationMode,
    allowedEmailDomains,
    uedPortalHealth: uedHealth.status,
    uedFallbackBanner,
    telegramBotUsername: config.telegram.botUsername || null,
    smtpConfigured: isSmtpConfigured(),
    telegramConfigured: isTelegramConfigured(),
    webPushConfigured: isWebPushConfigured(),
    vapidPublicKey: getVapidPublicKey(),
    aiSecretaryEnabled: true,
    aiProvider: config.ai.geminiApiKey ? 'GEMINI' : 'LOCAL_NLP',
  });
});

router.get('/auth/me', requireUser, (req, res) => res.json({ user: publicUser(req.user!) }));

router.post('/auth/demo', rateLimit({ windowMs: 3_600_000, limit: 15, standardHeaders: 'draft-8', legacyHeaders: false }), async (_req, res) => {
  if (!config.demoEnabled) throw new ApiError(404, 'DEMO_DISABLED');
  const user = await createDemoStudent();
  await issueSession(user.id, res, 'DEMO');
  res.status(201).json({ user: publicUser(user) });
});

router.post('/auth/logout', async (req, res) => {
  if (req.sessionId) await db().session.deleteMany({ where: { id: req.sessionId } });
  res.clearCookie(SESSION_COOKIE, cookieOptions).json({ loggedOut: true });
});

router.use(requireUser);

router.get('/bootstrap', bootstrapLimit, async (req, res) => {
  const userId = req.user!.id;
  const userDb = scopedDb(userId);
  const now = new Date();
  const range = horizonInput.parse({ fromDate: req.query.fromDate || now.toISOString(), toDate: req.query.toDate || new Date(+now + 7 * 86_400_000).toISOString() });
  const time = { startTime: { lt: range.toDate }, endTime: { gt: range.fromDate } };
  const [events, blocks, taskResult, suggestions, notifications, integrations, academicRecords, agendaOverview, automationRuns] = await Promise.all([
    userDb.event.findMany({ where: time, orderBy: { startTime: 'asc' } }),
    userDb.taskScheduleBlock.findMany({ where: { status: { not: 'CANCELLED' }, ...time }, include: { task: true }, orderBy: { startTime: 'asc' } } as any),
    getBootstrapTasks(userId),
    Promise.all([
      userDb.suggestion.findMany({ where: { status: 'PENDING', expiresAt: { gt: now } }, orderBy: { createdAt: 'desc' }, take: 500 }),
      userDb.suggestion.findMany({ where: { OR: [{ status: { not: 'PENDING' } }, { expiresAt: { lte: now } }] }, orderBy: { createdAt: 'desc' }, take: 100 }),
    ]).then(([pending, history]) => [...pending, ...history]),
    userDb.notification.findMany({
      include: { deliveries: { select: { channel: true, status: true, sentAt: true, lastError: true } } },
      orderBy: { createdAt: 'desc' },
      take: 100,
    } as any),
    userDb.integration.findMany({ select: { provider: true, status: true, lastSyncAt: true, nextSyncAt: true, lastError: true, cursor: true } }),
    userDb.academicRecord.findMany({ orderBy: { syncedAt: 'desc' }, take: 200 }),
    getAgendaOverview(userId, req.user!.timezone, now),
    db().automationRun.findMany({ where: { userId }, orderBy: { createdAt: 'desc' }, take: 15 }),
  ]);
  res.json({
    user: publicUser(req.user!),
    events,
    blocks,
    tasks: taskResult.tasks,
    taskHistoryPage: taskResult.page,
    taskStats: taskResult.stats,
    suggestions,
    notifications,
    integrations: publicIntegrations(integrations),
    academicRecords,
    agendaOverview,
    automationRuns,
  });
});

router.get('/tasks/history', async (req, res) => {
  const query = z.object({
    cursor: z.string().max(512).optional(),
    limit: z.coerce.number().int().min(1).max(MAX_TASK_HISTORY_PAGE_SIZE).default(50),
  }).strict().parse(req.query);
  res.json(await getTaskHistoryPage(req.user!.id, query.cursor, query.limit));
});

router.get('/tasks/:id/schedule-blocks', async (req, res) => {
  const taskId = idSchema.parse(req.params.id);
  const query = z.object({
    cursor: z.string().max(512).optional(),
    limit: z.coerce.number().int().min(1).max(MAX_TASK_BLOCK_PAGE_SIZE).default(50),
  }).strict().parse(req.query);
  res.json(await getTaskBlockPage(req.user!.id, taskId, query.cursor, query.limit));
});

router.post('/tasks', async (req, res) => {
  const input = taskInput.parse(req.body), userId = req.user!.id;
  if (+input.deadline <= Date.now()) throw new ApiError(400, 'DEADLINE_PASSED');
  const task = await withUser(userId, async tx => {
    const value = await tx.task.create({ data: { ...input, userId } });
    await bumpVersion(tx, userId);
    return value;
  });

  let automationRun = null;
  if (req.user!.automationMode === 'FULL_AUTO') {
    automationRun = await new AutomationService().autoScheduleUser(userId, 'TASK_CREATED').catch(() => null);
  }
  const latestTask = automationRun ? (await db().task.findUnique({ where: { id: task.id } })) ?? task : task;
  res.status(201).json({ ...latestTask, automationRun });
});

router.patch('/tasks/:id', async (req, res) => {
  const id = idSchema.parse(req.params.id), userId = req.user!.id;
  const task = await withUser(userId, async tx => {
    const previous = await tx.task.findFirst({ where: { id, userId }, include: { scheduleBlocks: { where: { status: 'SCHEDULED' } } } });
    if (!previous) throw new ApiError(404, 'NOT_FOUND');
    const input = taskInput.parse({ ...previous, deadline: previous.deadline.toISOString(), ...req.body });
    if (req.body.deadline !== undefined && +input.deadline <= Date.now()) throw new ApiError(400, 'DEADLINE_PASSED');
    if (previous.status !== 'PENDING' && previous.status !== 'IN_PROGRESS') throw new ApiError(409, 'TASK_NOT_EDITABLE');
    if (previous.scheduleBlocks.length && (input.durationMinutes !== previous.durationMinutes || +input.deadline !== +previous.deadline || input.isSplittable !== previous.isSplittable || (input.location || null) !== previous.location)) throw new ApiError(409, 'UNSCHEDULE_FIRST');
    const value = await tx.task.update({ where: { id }, data: input });
    await bumpVersion(tx, userId);
    return value;
  });
  let automationRun = null;
  if (!task.isScheduled && req.user!.automationMode === 'FULL_AUTO') {
    automationRun = await new AutomationService().autoScheduleUser(userId, 'TASK_UPDATED').catch(() => null);
  }
  const latestTask = automationRun ? (await db().task.findUnique({ where: { id: task.id } })) ?? task : task;
  res.json({ ...latestTask, automationRun });
});

router.patch('/tasks/:id/status', async (req, res) => {
  const id = idSchema.parse(req.params.id), userId = req.user!.id;
  const { status } = z.object({ status: z.enum(['PENDING', 'IN_PROGRESS', 'COMPLETED', 'CANCELLED']) }).parse(req.body);
  let previousStatus = '';
  const result = await withUser(userId, async tx => {
    const task = await tx.task.findFirst({ where: { id, userId } });
    if (!task) throw new ApiError(404, 'NOT_FOUND');
    previousStatus = task.status;
    const now = new Date();
    if (status === 'COMPLETED' || status === 'CANCELLED') {
      await tx.taskScheduleBlock.updateMany({ where: { userId, taskId: id, status: 'SCHEDULED', endTime: { lte: now } }, data: { status: 'COMPLETED' } });
      await tx.taskScheduleBlock.updateMany({ where: { userId, taskId: id, status: 'SCHEDULED', startTime: { lt: now }, endTime: { gt: now } }, data: { status: 'COMPLETED', endTime: now } });
      await tx.taskScheduleBlock.updateMany({ where: { userId, taskId: id, status: 'SCHEDULED', startTime: { gte: now } }, data: { status: 'CANCELLED' } });
    }
    const value = await tx.task.update({ where: { id }, data: { status, completedAt: status === 'COMPLETED' ? now : null, ...(['COMPLETED', 'CANCELLED'].includes(task.status) || ['COMPLETED', 'CANCELLED'].includes(status) ? { isScheduled: false } : {}) } });
    await bumpVersion(tx, userId);
    return value;
  });
  const reopened = ['COMPLETED', 'CANCELLED'].includes(previousStatus) && ['PENDING', 'IN_PROGRESS'].includes(status);
  if ((status === 'COMPLETED' || status === 'CANCELLED' || reopened) && req.user!.automationMode === 'FULL_AUTO') {
    await new AutomationService().autoScheduleUser(userId, 'TASK_UPDATED').catch(() => undefined);
  }
  res.json(result);
});

router.post('/tasks/:id/unschedule', async (req, res) => {
  const id = idSchema.parse(req.params.id), userId = req.user!.id;
  const task = await withUser(userId, async tx => {
    if (!await tx.task.findFirst({ where: { id, userId, status: { in: ['PENDING', 'IN_PROGRESS'] } } })) throw new ApiError(404, 'NOT_FOUND');
    const now = new Date();
    // Settle elapsed/in-progress scheduled blocks so editing duration/deadline never deadlocks with UNSCHEDULE_FIRST.
    await tx.taskScheduleBlock.updateMany({ where: { userId, taskId: id, status: 'SCHEDULED', endTime: { lte: now } }, data: { status: 'COMPLETED' } });
    await tx.taskScheduleBlock.updateMany({ where: { userId, taskId: id, status: 'SCHEDULED', startTime: { lt: now }, endTime: { gt: now } }, data: { status: 'COMPLETED', endTime: now } });
    await tx.taskScheduleBlock.updateMany({ where: { userId, taskId: id, status: 'SCHEDULED', startTime: { gte: now } }, data: { status: 'CANCELLED' } });
    const value = await tx.task.update({ where: { id }, data: { isScheduled: false } });
    await bumpVersion(tx, userId);
    return value;
  });
  res.json(task);
});

router.post('/events', async (req, res) => {
  const input = eventInput.parse(req.body), userId = req.user!.id;
  const automation = new AutomationService();
  const outcome = await withUser(userId, async tx => {
    const { movedBlocks } = await automation.resolveEventConflictsAndReschedule(tx, userId, input);
    const event = await tx.event.create({ data: { ...input, userId } });
    await bumpVersion(tx, userId);
    return { event, movedBlocks };
  });

  if (outcome.movedBlocks.length > 0) {
    await automation.autoScheduleUser(userId, 'CONFLICT_RECOVERY', {
      movedCount: outcome.movedBlocks.length,
      movedBlocks: outcome.movedBlocks,
    }).catch(() => undefined);
  }
  res.status(201).json(outcome.event);
});

router.patch('/events/:id', async (req, res) => {
  const id = idSchema.parse(req.params.id), userId = req.user!.id;
  const automation = new AutomationService();
  const outcome = await withUser(userId, async tx => {
    const previous = await tx.event.findFirst({ where: { id, userId } });
    if (previous && previous.source !== 'MANUAL') throw new ApiError(403, 'OFFICIAL_EVENT_IMMUTABLE', 'Không thể chỉnh sửa hoặc hủy lịch học chính khóa từ cổng thông tin trường.');
    if (!previous) throw new ApiError(404, 'NOT_FOUND');
    const input = eventInput.parse({ ...previous, startTime: previous.startTime.toISOString(), endTime: previous.endTime.toISOString(), ...req.body });
    let movedBlocks: Array<{ id: string; taskId: string; startTime: Date; endTime: Date; location: string | null }> = [];
    if (previous.status !== 'CANCELLED') {
      const resolved = await automation.resolveEventConflictsAndReschedule(tx, userId, input, id);
      movedBlocks = resolved.movedBlocks;
    }
    const event = await tx.event.update({ where: { id }, data: input });
    await bumpVersion(tx, userId);
    return { event, movedBlocks };
  });

  if (outcome.movedBlocks.length > 0) {
    await automation.autoScheduleUser(userId, 'CONFLICT_RECOVERY', {
      movedCount: outcome.movedBlocks.length,
      movedBlocks: outcome.movedBlocks,
    }).catch(() => undefined);
  }
  res.json(outcome.event);
});

router.patch('/events/:id/status', async (req, res) => {
  const id = idSchema.parse(req.params.id), userId = req.user!.id;
  const { status } = z.object({ status: z.enum(['SCHEDULED', 'CANCELLED', 'COMPLETED']) }).parse(req.body);
  const automation = new AutomationService();
  const outcome = await withUser(userId, async tx => {
    const previous = await tx.event.findFirst({ where: { id, userId } });
    if (previous && previous.source !== 'MANUAL') throw new ApiError(403, 'OFFICIAL_EVENT_IMMUTABLE', 'Không thể chỉnh sửa hoặc hủy lịch học chính khóa từ cổng thông tin trường.');
    if (!previous) throw new ApiError(404, 'NOT_FOUND');
    let movedBlocks: Array<{ id: string; taskId: string; startTime: Date; endTime: Date; location: string | null }> = [];
    if (status !== 'CANCELLED') {
      const resolved = await automation.resolveEventConflictsAndReschedule(tx, userId, previous, id);
      movedBlocks = resolved.movedBlocks;
    }
    const event = await tx.event.update({ where: { id }, data: { status } });
    await bumpVersion(tx, userId);
    return { event, movedBlocks };
  });
  if (status === 'CANCELLED') {
    if (req.user!.automationMode === 'FULL_AUTO') {
      await automation.autoScheduleUser(userId, 'EVENT_CHANGED').catch(() => undefined);
    } else {
      await proposeAfterCalendarChange(userId);
    }
  } else if (outcome.movedBlocks.length > 0) {
    await automation.autoScheduleUser(userId, 'CONFLICT_RECOVERY', {
      movedCount: outcome.movedBlocks.length,
      movedBlocks: outcome.movedBlocks,
    }).catch(() => undefined);
  }
  res.json(outcome.event);
});

// Fallback Timetable Import (ICS / CSV) when UED school portal is blocked or unavailable.
router.post('/events/import-timetable', mutationLimit, async (req, res) => {
  const input = z.object({
    format: z.enum(['ics', 'csv']),
    content: z.string().min(1).max(1_000_000),
  }).strict().parse(req.body);

  const parsed = parseTimetableImport(input.format, input.content, req.user!.timezone || 'Asia/Ho_Chi_Minh');
  if (parsed.events.length === 0) {
    throw new ApiError(400, 'IMPORT_EMPTY', parsed.errors[0] || 'Không tìm thấy buổi học hợp lệ trong dữ liệu tải lên.');
  }

  const userId = req.user!.id;
  const automation = new AutomationService();
  let imported = 0;
  let skipped = parsed.skipped;
  let totalMoved = 0;
  const errors = [...parsed.errors];

  await withUser(userId, async tx => {
    for (const item of parsed.events) {
      const existing = await tx.event.findFirst({
        where: {
          userId,
          source: 'MANUAL',
          externalId: item.externalKey,
        },
      });
      if (existing) {
        skipped++;
        continue;
      }
      try {
        const { movedBlocks } = await automation.resolveEventConflictsAndReschedule(
          tx,
          userId,
          { startTime: item.startTime, endTime: item.endTime },
          undefined,
          true,
        );
        totalMoved += movedBlocks.length;
      } catch (err) {
        if (err instanceof ApiError && err.code === 'TIME_CONFLICT') {
          skipped++;
          errors.push(`Bỏ qua “${item.title}” (${item.startTime.toISOString()}): trùng lịch cố định hiện có.`);
          continue;
        }
        throw err;
      }
      await tx.event.create({
        data: {
          userId,
          title: item.title,
          startTime: item.startTime,
          endTime: item.endTime,
          location: item.location,
          eventType: item.eventType,
          status: 'SCHEDULED',
          source: 'MANUAL',
          externalId: item.externalKey,
          sourceMetadata: { importedFormat: input.format, importedAt: new Date().toISOString() },
        },
      });
      imported++;
    }
    if (imported > 0) await bumpVersion(tx, userId);
  });

  await recordAuditLog({
    actorId: userId,
    actorRole: req.user!.role,
    action: 'TIMETABLE_IMPORTED',
    targetType: 'EVENT',
    ipAddress: requestIp(req),
    metadata: { format: input.format, imported, skipped, movedBlocks: totalMoved },
  });

  let automationRun = null;
  if ((imported > 0 && req.user!.automationMode === 'FULL_AUTO') || totalMoved > 0) {
    automationRun = await automation.autoScheduleUser(userId, 'TIMETABLE_IMPORTED', {
      movedCount: totalMoved,
      ...(totalMoved > 0 ? { forceFullAuto: true } : {}),
    }).catch(err => {
      console.warn('[import-timetable] autoScheduleUser failed:', err instanceof Error ? err.message : err);
      return null;
    });
  }

  res.status(201).json({ imported, skipped, errors, automationRun });
});

router.patch('/settings', async (req, res) => {
  const input = settingsInput.parse(req.body), userId = req.user!.id;
  const wall = (time: string) => new Date(`1970-01-01T${time}:00Z`);
  const { contactEmail, ...rest } = input;
  const normalizedContactEmail = contactEmail !== undefined
    ? (contactEmail ? contactEmail.trim().toLowerCase() : null)
    : undefined;
  if (normalizedContactEmail) assertGmailEmail(normalizedContactEmail, 'general');
  const user = await withUser(userId, async tx => {
    const value = await tx.user.update({
      where: { id: userId },
      data: {
        ...rest,
        ...(normalizedContactEmail !== undefined ? { contactEmail: normalizedContactEmail } : {}),
        activeStartTime: wall(input.activeStartTime),
        activeEndTime: wall(input.activeEndTime),
        breakStartTime: wall(input.breakStartTime),
        breakEndTime: wall(input.breakEndTime),
      },
    });
    await bumpVersion(tx, userId);
    return value;
  });

  if (user.automationMode === 'FULL_AUTO') {
    await new AutomationService().autoScheduleUser(userId, 'SETTINGS_UPDATED', { silent: true }).catch(() => undefined);
  }
  res.json({ user: publicUser(user) });
});

// Automation Engine endpoints
router.get('/automation/runs', async (req, res) => {
  const runs = await db().automationRun.findMany({
    where: { userId: req.user!.id },
    orderBy: { createdAt: 'desc' },
    take: 30,
  });
  res.json(runs);
});

router.post('/automation/run', mutationLimit, async (req, res) => {
  const run = await new AutomationService().autoScheduleUser(req.user!.id, 'MANUAL_AUTO', {
    forceFullAuto: true,
    notifyOnNoChanges: true,
  });
  res.status(201).json({ run });
});

router.post('/automation/runs/:id/undo', mutationLimit, async (req, res) => {
  const id = idSchema.parse(req.params.id);
  res.json(await new AutomationService().undoAutomationRun(req.user!.id, id));
});

router.post('/scheduling/proposals', mutationLimit, async (req, res) => {
  const range = horizonInput.parse(req.body);
  res.status(201).json(await new SchedulingService().runAutoRescheduler(req.user!.id, range.fromDate, range.toDate));
});

router.post('/suggestions/:id/accept', mutationLimit, async (req, res) => {
  const id = idSchema.parse(req.params.id), userId = req.user!.id;
  const suggestion = await db().suggestion.findFirst({ where: { id, userId } });
  if (!suggestion) throw new ApiError(404, 'NOT_FOUND');
  const result = suggestion.kind === 'TASK_PLAN' ? await new SchedulingService().accept(userId, id) : await acceptEventChange(userId, id);
  if (suggestion.kind === 'EVENT_CHANGE' && !('alreadyAccepted' in result && result.alreadyAccepted)) {
    if (req.user!.automationMode === 'FULL_AUTO') {
      await new AutomationService().autoScheduleUser(userId, 'EVENT_CHANGED').catch(() => undefined);
    } else {
      await proposeAfterCalendarChange(userId);
    }
  }
  res.json(result);
});

router.post('/suggestions/:id/reject', async (req, res) => {
  const id = idSchema.parse(req.params.id), userId = req.user!.id;
  res.json(await withUser(userId, async tx => {
    const current = await tx.suggestion.findFirst({ where: { id, userId } });
    if (!current) throw new ApiError(404, 'NOT_FOUND');
    if (current.status === 'REJECTED') return current;
    if (current.status !== 'PENDING') throw new ApiError(409, 'SUGGESTION_EXPIRED');
    return tx.suggestion.update({ where: { id }, data: { status: 'REJECTED', decidedAt: new Date() } });
  }));
});

router.post('/notifications/read-all', async (req, res) => {
  await scopedDb(req.user!.id).notification.updateMany({ where: { readAt: null }, data: { readAt: new Date() } });
  res.json({ read: true });
});

router.post('/notifications/:id/read', async (req, res) => {
  const result = await scopedDb(req.user!.id).notification.updateMany({ where: { id: idSchema.parse(req.params.id) }, data: { readAt: new Date() } });
  if (!result.count) throw new ApiError(404, 'NOT_FOUND');
  res.json({ read: true });
});

router.get('/notifications/deliveries', async (req, res) => {
  const deliveries = await db().notificationDelivery.findMany({
    where: { userId: req.user!.id },
    include: { notification: { select: { titleVi: true, titleEn: true, category: true } } },
    orderBy: { createdAt: 'desc' },
    take: 50,
  });
  res.json(deliveries);
});

router.post('/notifications/test', mutationLimit, async (req, res) => {
  const result = await dispatchNotification({
    userId: req.user!.id,
    category: 'SYSTEM_ANNOUNCEMENT',
    titleVi: 'Kiểm tra hệ thống thông báo SchedUED',
    titleEn: 'SchedUED notification test',
    bodyVi: 'Nếu bạn thấy thông báo này, các kênh nhắc hạn và lịch học đang hoạt động bình thường.',
    bodyEn: 'If you see this message, your deadline and schedule reminder channels are working.',
    actionUrl: '#notifications',
    channels: ['IN_APP', 'BROWSER', 'EMAIL', 'TELEGRAM'],
    force: true,
  });
  res.status(201).json(result);
});

router.get('/notifications/push/status', async (req, res) => {
  const subscriptionCount = await db().pushSubscription.count({ where: { userId: req.user!.id } });
  res.json({
    configured: isWebPushConfigured(),
    publicKey: getVapidPublicKey(),
    subscriptionCount,
  });
});

router.post('/notifications/push/subscribe', mutationLimit, async (req, res) => {
  const payload = z.object({
    endpoint: z.string().trim().url().max(2048),
    keys: z.object({
      p256dh: z.string().trim().min(10).max(512),
      auth: z.string().trim().min(8).max(256),
    }).strict(),
  }).strict().parse(req.body);

  const parsedEndpoint = new URL(payload.endpoint);
  const allowLocalHttp = !config.production && (parsedEndpoint.hostname === 'localhost' || parsedEndpoint.hostname === '127.0.0.1');
  if (parsedEndpoint.protocol !== 'https:' && !(allowLocalHttp && parsedEndpoint.protocol === 'http:')) {
    throw new ApiError(400, 'INVALID_PUSH_ENDPOINT', 'Địa chỉ nhận thông báo thiết bị không hợp lệ.');
  }

  const userAgent = String(req.headers['user-agent'] || '').slice(0, 255) || null;
  await db().pushSubscription.upsert({
    where: { endpoint: payload.endpoint },
    create: {
      userId: req.user!.id,
      endpoint: payload.endpoint,
      p256dh: payload.keys.p256dh,
      auth: payload.keys.auth,
      userAgent,
      lastUsedAt: new Date(),
    },
    update: {
      userId: req.user!.id,
      p256dh: payload.keys.p256dh,
      auth: payload.keys.auth,
      userAgent,
      lastUsedAt: new Date(),
    },
  });
  await db().user.update({
    where: { id: req.user!.id },
    data: { browserNotificationsEnabled: true },
  });
  const subscriptionCount = await db().pushSubscription.count({ where: { userId: req.user!.id } });
  res.status(201).json({ subscribed: true, subscriptionCount });
});

router.delete('/notifications/push/subscribe', async (req, res) => {
  const parsed = z.object({ endpoint: z.string().trim().url().max(2048).optional() }).optional().parse(req.body);
  if (parsed?.endpoint) {
    await db().pushSubscription.deleteMany({ where: { userId: req.user!.id, endpoint: parsed.endpoint } });
  } else {
    await db().pushSubscription.deleteMany({ where: { userId: req.user!.id } });
  }
  const subscriptionCount = await db().pushSubscription.count({ where: { userId: req.user!.id } });
  res.json({ subscribed: subscriptionCount > 0, subscriptionCount });
});

router.post('/notifications/telegram/link', mutationLimit, async (req, res) => {
  const { chatId } = z.object({ chatId: z.string().trim().regex(/^-?\d{5,20}$/) }).strict().parse(req.body);
  const existing = await db().user.findFirst({ where: { telegramChatId: chatId, id: { not: req.user!.id } } });
  if (existing) throw new ApiError(409, 'TELEGRAM_ALREADY_LINKED', 'Telegram Chat ID này đã gắn với tài khoản khác.');
  const updated = await db().user.update({
    where: { id: req.user!.id },
    data: { telegramChatId: chatId, telegramNotificationsEnabled: true },
  });
  res.json({ linked: true, user: publicUser(updated) });
});

router.delete('/notifications/telegram/unlink', async (req, res) => {
  const updated = await db().user.update({
    where: { id: req.user!.id },
    data: { telegramChatId: null, telegramNotificationsEnabled: false },
  });
  res.json({ unlinked: true, user: publicUser(updated) });
});

router.get('/integrations', async (req, res) => res.json(await scopedDb(req.user!.id).integration.findMany({ select: { provider: true, status: true, lastSyncAt: true, nextSyncAt: true, lastError: true } })));

router.patch('/integrations/ued/term', async (req, res) => {
  const selection = z.union([
    z.object({ mode: z.literal('CURRENT') }).strict(),
    z.object({ academicYear: z.number().int().min(2009).max(new Date().getFullYear() + 1), semester: z.number().int().min(1).max(3) }).strict(),
  ]).parse(req.body);
  const currentMode = 'mode' in selection;
  const term = currentMode ? null : selection;
  res.json(await withUser(req.user!.id, async tx => {
    const integration = await tx.integration.findUnique({ where: { userId_provider: { userId: req.user!.id, provider: 'UED' } } });
    if (!integration || integration.status !== 'CONNECTED') throw new ApiError(409, 'INTEGRATION_NOT_CONNECTED');
    await tx.integration.update({
      where: { id: integration.id },
      data: {
        cursor: {
          ...(integration.cursor as Record<string, never>),
          uedTermMode: currentMode ? 'CURRENT' : 'SELECTED',
          uedTerm: term,
        },
        nextSyncAt: new Date(),
      },
    });
    void workerTick().catch(() => undefined);
    return { queued: true, term, mode: currentMode ? 'CURRENT' : 'SELECTED' };
  }));
});

router.post('/integrations/:provider/sync', mutationLimit, async (req, res) => {
  const provider = z.enum(['UED', 'OUTLOOK']).parse(String(req.params.provider).toUpperCase());
  const result = await db().integration.updateMany({ where: { userId: req.user!.id, provider, status: 'CONNECTED' }, data: { nextSyncAt: new Date(), lockedUntil: null, failures: 0, lastError: null } });
  if (!result.count) throw new ApiError(409, 'INTEGRATION_NOT_CONNECTED');
  void workerTick().catch(() => undefined);
  res.status(202).json({ queued: true });
});

router.delete('/integrations/:provider', async (req, res) => {
  const provider = z.enum(['UED', 'OUTLOOK']).parse(String(req.params.provider).toUpperCase());
  res.json(await withUser(req.user!.id, async tx => {
    if (provider === 'OUTLOOK') await tx.oAuthAttempt.deleteMany({ where: { userId: req.user!.id } });
    await tx.integration.updateMany({ where: { userId: req.user!.id, provider }, data: { status: 'DISCONNECTED', encryptedSecret: null, cursor: {}, lastError: null } });
    return { disconnected: true };
  }));
});
