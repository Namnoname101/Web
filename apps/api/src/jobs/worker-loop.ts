import { randomUUID } from 'node:crypto';
import { getPrismaClient } from '@personal-schedule/database';
import { formatInTimeZone } from 'date-fns-tz';
import { syncOutlook } from '../modules/integrations/outlook/outlook.service.js';
import { syncUed } from '../modules/integrations/ued/ued.service.js';
import { ApiError } from '../lib/errors.js';
import { safeErrorSummary } from '../lib/safe-error.js';
import { dispatchNotification, retryFailedDeliveries } from '../modules/notifications/notification.service.js';
import { AutomationService } from '../modules/scheduling/automation.service.js';
import { processStudyRoomLifecycle } from '../modules/study-rooms/study-rooms.service.js';
import { recordUedPortalFailure, recordUedPortalSuccess } from '../modules/system/policy.service.js';

const LEASE_MS = 5 * 60_000;
const AUTH_CLEANUP_INTERVAL_MS = 5 * 60_000;
const AUTOMATION_SWEEP_INTERVAL_MS = 2 * 60_000;
const ROOM_SWEEP_INTERVAL_MS = 60_000;
const RETRY_INTERVAL_MS = 2 * 60_000;

let reminderLastRun = 0;
let authCleanupLastRun = 0;
let automationSweepLastRun = 0;
let roomSweepLastRun = 0;
let retryLastRun = 0;

export interface WorkerHealthState {
  running: boolean;
  lastTickAt: string | null;
  lastTickDurationMs: number;
  ticksCount: number;
  lastSummary: Record<string, number>;
}

const workerHealth: WorkerHealthState = {
  running: false,
  lastTickAt: null,
  lastTickDurationMs: 0,
  ticksCount: 0,
  lastSummary: {},
};

export function getWorkerHealth(): WorkerHealthState {
  return { ...workerHealth, lastSummary: { ...workerHealth.lastSummary } };
}

/** Keep worker diagnostics useful without ever serializing secrets or content. */
export const workerErrorSummary = safeErrorSummary;

async function claimAndSyncIntegration(candidate: {
  id: string;
  provider: 'UED' | 'OUTLOOK';
  encryptedSecret: string | null;
  failures: number;
}): Promise<boolean> {
  const db = getPrismaClient();
  const now = new Date();
  const leaseToken = randomUUID();
  const claimed = await db.integration.updateMany({
    where: { id: candidate.id, status: 'CONNECTED', nextSyncAt: { lte: now }, OR: [{ lockedUntil: null }, { lockedUntil: { lt: now } }] },
    data: { leaseToken, lockedUntil: new Date(+now + LEASE_MS) },
  });
  if (!claimed.count) return false;

  const heartbeat = setInterval(() => {
    void db.integration.updateMany({ where: { id: candidate.id, leaseToken }, data: { lockedUntil: new Date(Date.now() + LEASE_MS) } })
      .catch(() => console.error('Worker heartbeat unavailable'));
  }, 30_000);
  heartbeat.unref();

  let succeeded = false;
  try {
    if (candidate.provider === 'OUTLOOK') {
      await syncOutlook(candidate.id);
    } else {
      await syncUed(candidate.id);
      recordUedPortalSuccess();
    }
    succeeded = true;
  } catch (error) {
    const code = error instanceof ApiError ? error.code : 'SYNC_FAILED';
    if (candidate.provider === 'UED') recordUedPortalFailure(code);
    console.warn('Integration sync deferred', { provider: candidate.provider, code });
    if (candidate.provider === 'UED') {
      await db.integration.updateMany({
        where: { id: candidate.id, leaseToken, status: 'CONNECTED', encryptedSecret: candidate.encryptedSecret },
        data: { lastError: code, failures: { increment: 1 }, nextSyncAt: new Date(Date.now() + Math.min(3_600_000, 60_000 * 2 ** Math.min(candidate.failures, 6))) },
      });
    }
  } finally {
    clearInterval(heartbeat);
    await db.integration.updateMany({ where: { id: candidate.id, leaseToken }, data: { lockedUntil: null, leaseToken: null } });
  }
  return succeeded;
}

export async function syncUserIntegrationNow(userId: string, provider: 'UED' | 'OUTLOOK'): Promise<boolean> {
  const db = getPrismaClient();
  const now = new Date();
  const candidate = await db.integration.findFirst({
    where: { userId, provider, status: 'CONNECTED', user: { status: 'ACTIVE' }, nextSyncAt: { lte: now }, OR: [{ lockedUntil: null }, { lockedUntil: { lt: now } }] },
  });
  if (!candidate) return false;
  return claimAndSyncIntegration(candidate);
}

/**
 * Multi-stage deadline reminders per user (default 24h, 3h, 1h before deadline) plus OVERDUE alerts.
 * Dispatched through the 4-channel notification engine (In-App WS, Browser Push, Email, Telegram).
 */
export async function createDeadlineReminders(now = new Date()): Promise<number> {
  const db = getPrismaClient();
  const pageSize = 500;
  let cursorId: string | undefined;
  let createdCount = 0;

  while (true) {
    const tasks = await db.task.findMany({
      where: {
        status: { in: ['PENDING', 'IN_PROGRESS'] },
        deadline: { gt: new Date(+now - 24 * 3_600_000), lte: new Date(+now + 48 * 3_600_000) },
        user: { notificationsEnabled: true, status: 'ACTIVE' },
      },
      include: { user: true },
      orderBy: [{ deadline: 'asc' }, { id: 'asc' }],
      take: pageSize,
      ...(cursorId ? { skip: 1, cursor: { id: cursorId } } : {}),
    });
    if (!tasks.length) break;

    const pageUserIds = [...new Set(tasks.map(t => t.userId))];
    const pushRows = await db.pushSubscription.findMany({
      where: { userId: { in: pageUserIds } },
      select: { userId: true },
      distinct: ['userId'],
    });
    const usersWithPush = new Set(pushRows.map(r => r.userId));

    const handleTask = async (task: (typeof tasks)[number]): Promise<number> => {
      const rawHours = Array.isArray(task.user.deadlineAlertHours) ? task.user.deadlineAlertHours : [24, 3, 1];
      const thresholds = [...new Set(
        rawHours
          .map(v => Number(v))
          .filter(v => Number.isFinite(v) && v >= 1 && v <= 168),
      )].sort((a, b) => a - b);

      const remainingMs = +task.deadline - +now;
      const deadlineIso = task.deadline.toISOString();
      const deadlineLabel = formatInTimeZone(task.deadline, task.user.timezone || 'Asia/Ho_Chi_Minh', 'dd/MM HH:mm');

      if (remainingMs <= 0) {
        const res = await dispatchNotification({
          userId: task.userId,
          category: 'DEADLINE_REMINDER',
          titleVi: 'Công việc đã quá hạn',
          titleEn: 'Task deadline overdue',
          bodyVi: `“${task.title}” đã quá hạn lúc ${deadlineLabel}. Hãy hoàn thành hoặc cập nhật lại hạn chót.`,
          bodyEn: `“${task.title}” passed its deadline at ${deadlineLabel}. Complete it or update its deadline.`,
          dedupeKey: `overdue:${task.id}:${deadlineIso}`,
          actionUrl: '#tasks',
          channels: ['IN_APP', 'BROWSER', 'EMAIL', 'TELEGRAM'],
          hasPushSubscriptions: usersWithPush.has(task.userId),
        }).catch(() => ({ created: false }));
        return res.created ? 1 : 0;
      }

      // Trigger the tightest threshold that currently applies (e.g., 1h beats 3h beats 24h)
      const remainingHours = remainingMs / 3_600_000;
      const matchedHour = thresholds.find(h => remainingHours <= h);
      if (matchedHour === undefined) return 0;

      const urgencyLabelVi = matchedHour <= 1
        ? 'chưa đầy 1 giờ'
        : `còn chưa đầy ${matchedHour} giờ`;
      const urgencyLabelEn = matchedHour <= 1
        ? 'in less than 1 hour'
        : `in less than ${matchedHour} hours`;

      const res = await dispatchNotification({
        userId: task.userId,
        category: 'DEADLINE_REMINDER',
        titleVi: matchedHour <= 3 ? 'Khẩn: Công việc sắp đến hạn' : 'Công việc sắp đến hạn',
        titleEn: matchedHour <= 3 ? 'Urgent: Deadline approaching' : 'An upcoming deadline',
        bodyVi: `“${task.title}” ${urgencyLabelVi} (hạn ${deadlineLabel}). Kiểm tra lịch và tiến độ ngay.`,
        bodyEn: `“${task.title}” is due ${urgencyLabelEn} (${deadlineLabel}). Review your schedule and progress.`,
        dedupeKey: `deadline:${task.id}:${matchedHour}h:${deadlineIso}`,
        actionUrl: '#tasks',
        channels: matchedHour <= 3 ? ['IN_APP', 'BROWSER', 'EMAIL', 'TELEGRAM'] : ['IN_APP', 'BROWSER', 'EMAIL'],
        hasPushSubscriptions: usersWithPush.has(task.userId),
      }).catch(() => ({ created: false }));
      return res.created ? 1 : 0;
    };

    const concurrency = 25;
    for (let i = 0; i < tasks.length; i += concurrency) {
      const results = await Promise.all(tasks.slice(i, i + concurrency).map(handleTask));
      for (const delta of results) createdCount += delta;
    }

    if (tasks.length < pageSize) break;
    cursorId = tasks[tasks.length - 1].id;
  }

  return createdCount;
}

/** Reminds students before upcoming scheduled classes/events and study blocks. */
export async function createUpcomingSessionReminders(now = new Date()): Promise<number> {
  const db = getPrismaClient();
  const maxLeadMs = 120 * 60_000;
  const horizon = new Date(+now + maxLeadMs);

  const [events, blocks] = await Promise.all([
    db.event.findMany({
      where: {
        status: 'SCHEDULED',
        startTime: { gt: now, lte: horizon },
        user: { notificationsEnabled: true, status: 'ACTIVE' },
      },
      include: { user: true },
      take: 300,
    }),
    db.taskScheduleBlock.findMany({
      where: {
        status: 'SCHEDULED',
        startTime: { gt: now, lte: horizon },
        task: { status: { in: ['PENDING', 'IN_PROGRESS'] } },
      },
      include: { task: { include: { user: true } } },
      take: 300,
    }),
  ]);

  let sent = 0;

  for (const event of events) {
    const leadMs = (event.user.reminderLeadMinutes ?? 15) * 60_000;
    const diffMs = +event.startTime - +now;
    if (diffMs > leadMs) continue;
    const minsLeft = Math.max(1, Math.round(diffMs / 60_000));
    const startLabel = formatInTimeZone(event.startTime, event.user.timezone || 'Asia/Ho_Chi_Minh', 'HH:mm');
    const isClass = event.eventType === 'CLASS';
    const res = await dispatchNotification({
      userId: event.userId,
      category: isClass ? 'CLASS_REMINDER' : 'SESSION_REMINDER',
      titleVi: isClass ? 'Sắp tới giờ học' : 'Sắp tới sự kiện',
      titleEn: isClass ? 'Class starting soon' : 'Event starting soon',
      bodyVi: `“${event.title}” bắt đầu lúc ${startLabel} (còn ~${minsLeft} phút)${event.location ? ` tại ${event.location}` : ''}.`,
      bodyEn: `“${event.title}” starts at ${startLabel} (~${minsLeft} min)${event.location ? ` at ${event.location}` : ''}.`,
      dedupeKey: `event-remind:${event.id}:${event.startTime.toISOString()}`,
      actionUrl: '#calendar',
      channels: ['IN_APP', 'BROWSER', 'EMAIL', 'TELEGRAM'],
    }).catch(() => ({ created: false }));
    if (res.created) sent++;
  }

  for (const block of blocks) {
    const user = block.task.user;
    if (!user.notificationsEnabled || user.status !== 'ACTIVE') continue;
    const leadMs = (user.reminderLeadMinutes ?? 15) * 60_000;
    const diffMs = +block.startTime - +now;
    if (diffMs > leadMs) continue;
    const minsLeft = Math.max(1, Math.round(diffMs / 60_000));
    const startLabel = formatInTimeZone(block.startTime, user.timezone || 'Asia/Ho_Chi_Minh', 'HH:mm');
    const res = await dispatchNotification({
      userId: block.userId,
      category: 'SESSION_REMINDER',
      titleVi: 'Đến giờ phiên tự học',
      titleEn: 'Study session starting soon',
      bodyVi: `Phiên tự học “${block.task.title}” bắt đầu lúc ${startLabel} (còn ~${minsLeft} phút)${block.location ? ` tại ${block.location}` : ''}.`,
      bodyEn: `Study session “${block.task.title}” starts at ${startLabel} (~${minsLeft} min)${block.location ? ` at ${block.location}` : ''}.`,
      dedupeKey: `block-remind:${block.id}:${block.startTime.toISOString()}`,
      actionUrl: '#calendar',
      channels: ['IN_APP', 'BROWSER', 'TELEGRAM'],
    }).catch(() => ({ created: false }));
    if (res.created) sent++;
  }

  return sent;
}

export async function cleanupExpiredAuthentication(now = new Date()): Promise<{ sessions: number; oauthAttempts: number }> {
  const db = getPrismaClient();
  const [sessions, oauthAttempts] = await Promise.all([
    db.session.deleteMany({ where: { expiresAt: { lte: now } } }),
    db.oAuthAttempt.deleteMany({ where: { expiresAt: { lte: now } } }),
  ]);
  return { sessions: sessions.count, oauthAttempts: oauthAttempts.count };
}

export async function cleanupExpiredSuggestions(now = new Date()): Promise<number> {
  const db = getPrismaClient();
  const result = await db.suggestion.updateMany({ where: { status: 'PENDING', expiresAt: { lte: now } }, data: { status: 'EXPIRED' } });
  return result.count;
}

export async function workerTick(forceAll = false): Promise<Record<string, number>> {
  const started = Date.now();
  const db = getPrismaClient();
  const now = new Date();
  const summary: Record<string, number> = {
    syncedIntegrations: 0,
    deadlineReminders: 0,
    sessionReminders: 0,
    completedEvents: 0,
    rescheduledRuns: 0,
    roomsActivated: 0,
    roomsAutoClosed: 0,
    roomsReminded: 0,
    retriedDeliveries: 0,
  };

  const candidate = await db.integration.findFirst({
    where: { status: 'CONNECTED', user: { status: 'ACTIVE' }, nextSyncAt: { lte: now }, OR: [{ lockedUntil: null }, { lockedUntil: { lt: now } }] },
    orderBy: { nextSyncAt: 'asc' },
  });
  if (candidate && await claimAndSyncIntegration(candidate)) {
    summary.syncedIntegrations = 1;
  }

  if (forceAll || Date.now() - reminderLastRun > 60_000) {
    summary.deadlineReminders = await createDeadlineReminders(now);
    summary.sessionReminders = await createUpcomingSessionReminders(now);
    reminderLastRun = Date.now();
  }

  if (forceAll || Date.now() - automationSweepLastRun > AUTOMATION_SWEEP_INTERVAL_MS) {
    const auto = await new AutomationService(db).runBackgroundSweep(now);
    summary.completedEvents = auto.completedEvents;
    summary.rescheduledRuns = auto.rescheduledRuns;
    automationSweepLastRun = Date.now();
  }

  if (forceAll || Date.now() - roomSweepLastRun > ROOM_SWEEP_INTERVAL_MS) {
    const rooms = await processStudyRoomLifecycle(now);
    summary.roomsActivated = rooms.activated;
    summary.roomsAutoClosed = rooms.autoClosed;
    summary.roomsReminded = rooms.reminded;
    roomSweepLastRun = Date.now();
  }

  if (forceAll || Date.now() - retryLastRun > RETRY_INTERVAL_MS) {
    summary.retriedDeliveries = await retryFailedDeliveries();
    retryLastRun = Date.now();
  }

  if (forceAll || Date.now() - authCleanupLastRun > AUTH_CLEANUP_INTERVAL_MS) {
    await cleanupExpiredAuthentication(now);
    await cleanupExpiredSuggestions(now);
    authCleanupLastRun = Date.now();
  }

  workerHealth.lastTickAt = new Date().toISOString();
  workerHealth.lastTickDurationMs = Date.now() - started;
  workerHealth.ticksCount += 1;
  workerHealth.lastSummary = summary;
  return summary;
}

export function startWorkerLoop(): () => Promise<void> {
  let stopping = false;
  let active: Promise<unknown> = Promise.resolve();
  let timer: ReturnType<typeof setTimeout> | undefined;
  workerHealth.running = true;
  const tick = () => {
    if (stopping) return;
    active = workerTick().catch(error => console.error('Worker tick deferred', workerErrorSummary(error))).finally(() => {
      if (!stopping) { timer = setTimeout(tick, 10_000); timer.unref(); }
    });
  };
  tick();
  return async () => {
    stopping = true;
    workerHealth.running = false;
    if (timer) clearTimeout(timer);
    await active;
  };
}
