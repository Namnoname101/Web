import { getPrismaClient, type NotificationCategory, type NotificationChannel, type Prisma } from '@personal-schedule/database';
import { globalRoomHub } from '../realtime/room-hub.js';
import { isRealEmailAddress, sendEmailReminder } from './email.channel.js';
import { isWebPushConfigured, sendWebPushToUser } from './web-push.channel.js';
import { formatTelegramReminder, isTelegramConfigured, sendTelegramMessage } from '../../integrations/telegram/telegram.service.js';

export interface DispatchNotificationInput {
  userId: string;
  category: NotificationCategory;
  titleVi: string;
  titleEn: string;
  bodyVi: string;
  bodyEn: string;
  dedupeKey?: string;
  actionUrl?: string | null;
  metadata?: Record<string, unknown>;
  channels?: NotificationChannel[];
  force?: boolean;
  /** Optional batch hint from worker sweeps to skip redundant push_subscriptions queries when false. */
  hasPushSubscriptions?: boolean;
}

export interface DeliveryOutcome {
  channel: NotificationChannel;
  status: 'SENT' | 'FAILED' | 'SKIPPED' | 'PENDING';
  recipient: string | null;
  error?: string | null;
}

export interface DispatchNotificationResult {
  created: boolean;
  notificationId: string | null;
  deliveries: DeliveryOutcome[];
}

const ALWAYS_DELIVER_CATEGORIES = new Set<NotificationCategory>(['SECURITY', 'SYSTEM_ANNOUNCEMENT']);

/** Creates a notification idempotently and dispatches across In-App WS, Browser Push flag, Email, and Telegram. */
export async function dispatchNotification(input: DispatchNotificationInput): Promise<DispatchNotificationResult> {
  const db = getPrismaClient();
  const user = await db.user.findUnique({ where: { id: input.userId } });
  if (!user) return { created: false, notificationId: null, deliveries: [] };

  if (!input.force && !user.notificationsEnabled && !ALWAYS_DELIVER_CATEGORIES.has(input.category)) {
    return { created: false, notificationId: null, deliveries: [] };
  }

  let notification;
  let created = false;
  if (input.dedupeKey) {
    const existing = await db.notification.findUnique({
      where: { userId_dedupeKey: { userId: user.id, dedupeKey: input.dedupeKey } },
    });
    if (existing) {
      return { created: false, notificationId: existing.id, deliveries: [] };
    }
    try {
      notification = await db.notification.create({
        data: {
          userId: user.id,
          category: input.category,
          titleVi: input.titleVi.slice(0, 255),
          titleEn: input.titleEn.slice(0, 255),
          bodyVi: input.bodyVi,
          bodyEn: input.bodyEn,
          dedupeKey: input.dedupeKey.slice(0, 512),
          actionUrl: input.actionUrl?.slice(0, 255) ?? null,
          metadata: (input.metadata ?? {}) as Prisma.InputJsonValue,
        },
      });
      created = true;
    } catch (err) {
      if ((err as { code?: string })?.code === 'P2002') {
        const dupe = await db.notification.findUnique({
          where: { userId_dedupeKey: { userId: user.id, dedupeKey: input.dedupeKey } },
        });
        return { created: false, notificationId: dupe?.id ?? null, deliveries: [] };
      }
      throw err;
    }
  } else {
    notification = await db.notification.create({
      data: {
        userId: user.id,
        category: input.category,
        titleVi: input.titleVi.slice(0, 255),
        titleEn: input.titleEn.slice(0, 255),
        bodyVi: input.bodyVi,
        bodyEn: input.bodyEn,
        actionUrl: input.actionUrl?.slice(0, 255) ?? null,
        metadata: (input.metadata ?? {}) as Prisma.InputJsonValue,
      },
    });
    created = true;
  }

  const wantedChannels = new Set<NotificationChannel>(
    input.channels ?? ['IN_APP', 'BROWSER', 'EMAIL', 'TELEGRAM'],
  );
  const deliveries: DeliveryOutcome[] = [];
  const now = new Date();
  const preferredTitle = user.locale === 'en' ? input.titleEn : input.titleVi;
  const preferredBody = user.locale === 'en' ? input.bodyEn : input.bodyVi;

  const recordDelivery = async (
    channel: NotificationChannel,
    status: DeliveryOutcome['status'],
    recipient: string | null,
    error?: string | null,
    attempts = 1,
  ) => {
    await db.notificationDelivery.upsert({
      where: { notificationId_channel: { notificationId: notification.id, channel } },
      create: {
        notificationId: notification.id,
        userId: user.id,
        channel,
        status,
        recipient: recipient?.slice(0, 320) ?? null,
        attempts,
        lastError: error?.slice(0, 255) ?? null,
        sentAt: status === 'SENT' ? now : null,
      },
      update: {
        status,
        recipient: recipient?.slice(0, 320) ?? null,
        attempts,
        lastError: error?.slice(0, 255) ?? null,
        sentAt: status === 'SENT' ? now : undefined,
      },
    });
    deliveries.push({ channel, status, recipient, error: error ?? null });
  };

  // Channel 2: Background Web Push (Service Worker + VAPID) with live-tab fallback.
  // Evaluated before emitting WS `notification:new` so open tabs do not show duplicate OS popups.
  let shouldClientBrowserNotify = false;
  if (wantedChannels.has('BROWSER')) {
    if (!user.browserNotificationsEnabled && !input.force) {
      await recordDelivery('BROWSER', 'SKIPPED', null, 'USER_DISABLED', 0);
    } else if (isWebPushConfigured()) {
      const pushRes = input.hasPushSubscriptions === false
        ? { attempted: 0, delivered: 0, failed: 0, expiredRemoved: 0, lastError: null }
        : await sendWebPushToUser(user.id, {
            id: notification.id,
            title: preferredTitle,
            body: preferredBody,
            actionUrl: input.actionUrl,
            category: input.category,
          });
      if (pushRes.delivered > 0) {
        await recordDelivery('BROWSER', 'SENT', 'WEB_PUSH', null, pushRes.attempted);
      } else if (pushRes.attempted > 0) {
        if (globalRoomHub.hasUserSocket(user.id)) {
          await recordDelivery('BROWSER', 'SENT', 'WEB_NOTIFICATION_API', null);
          shouldClientBrowserNotify = true;
        } else {
          await recordDelivery('BROWSER', 'FAILED', 'WEB_PUSH', pushRes.lastError || 'WEB_PUSH_FAILED', pushRes.attempted);
        }
      } else {
        await recordDelivery('BROWSER', 'SKIPPED', null, 'NO_PUSH_SUBSCRIPTION', 0);
        shouldClientBrowserNotify = globalRoomHub.hasUserSocket(user.id);
      }
    } else if (globalRoomHub.hasUserSocket(user.id)) {
      await recordDelivery('BROWSER', 'SENT', 'WEB_NOTIFICATION_API', null);
      shouldClientBrowserNotify = true;
    } else {
      await recordDelivery('BROWSER', 'SKIPPED', null, 'USER_OFFLINE', 0);
    }
  }

  // Channel 1: In-App realtime WebSocket push
  if (wantedChannels.has('IN_APP')) {
    const deliveredLive = globalRoomHub.hasUserSocket(user.id);
    await recordDelivery('IN_APP', 'SENT', user.id, deliveredLive ? null : 'QUEUED_FOR_NEXT_LOAD');
    globalRoomHub.sendToUser(user.id, 'notification:new', {
      notification: { ...notification, deliveries: [] },
      browserNotify: shouldClientBrowserNotify,
    });
  }

  // Channel 3: Email SMTP
  if (wantedChannels.has('EMAIL')) {
    const emailRecipient = isRealEmailAddress(user.contactEmail)
      ? user.contactEmail
      : (isRealEmailAddress(user.email) ? user.email : null);
    if (!user.emailNotificationsEnabled && !input.force) {
      await recordDelivery('EMAIL', 'SKIPPED', emailRecipient, 'USER_DISABLED', 0);
    } else if (!emailRecipient) {
      await recordDelivery('EMAIL', 'SKIPPED', user.contactEmail || user.email, 'NO_VALID_EMAIL', 0);
    } else {
      const result = await sendEmailReminder({
        to: emailRecipient,
        subject: preferredTitle,
        bodyText: preferredBody,
        actionUrl: input.actionUrl,
      });
      await recordDelivery(
        'EMAIL',
        result.status,
        result.recipient,
        result.preview ? 'PREVIEW_MODE_LOGGED' : (result.error ?? null),
      );
    }
  }

  // Channel 4: Telegram Bot
  if (wantedChannels.has('TELEGRAM')) {
    if (!user.telegramNotificationsEnabled && !input.force) {
      await recordDelivery('TELEGRAM', 'SKIPPED', user.telegramChatId, 'USER_DISABLED', 0);
    } else if (!user.telegramChatId) {
      await recordDelivery('TELEGRAM', 'SKIPPED', null, 'TELEGRAM_NOT_LINKED', 0);
    } else if (!isTelegramConfigured()) {
      await recordDelivery('TELEGRAM', 'SKIPPED', user.telegramChatId, 'TELEGRAM_NOT_CONFIGURED', 0);
    } else {
      const text = formatTelegramReminder(preferredTitle, preferredBody, input.actionUrl);
      const result = await sendTelegramMessage(user.telegramChatId, text);
      await recordDelivery(
        'TELEGRAM',
        result.ok ? 'SENT' : 'FAILED',
        user.telegramChatId,
        result.ok ? null : (result.error ?? 'TELEGRAM_SEND_FAILED'),
      );
    }
  }

  return { created, notificationId: notification.id, deliveries };
}

/** Retries failed email/telegram deliveries up to 3 attempts total. */
export async function retryFailedDeliveries(): Promise<number> {
  const db = getPrismaClient();
  const failed = await db.notificationDelivery.findMany({
    where: {
      status: 'FAILED',
      attempts: { lt: 3 },
      channel: { in: ['EMAIL', 'TELEGRAM'] },
    },
    include: {
      notification: true,
      user: true,
    },
    orderBy: { updatedAt: 'asc' },
    take: 50,
  });

  let retried = 0;
  for (const row of failed) {
    if (row.user.status !== 'ACTIVE') {
      await db.notificationDelivery.update({
        where: { id: row.id },
        data: { status: 'SKIPPED', lastError: 'USER_INACTIVE' },
      });
      continue;
    }
    const isCritical = ALWAYS_DELIVER_CATEGORIES.has(row.notification.category);
    const title = row.user.locale === 'en' ? row.notification.titleEn : row.notification.titleVi;
    const body = row.user.locale === 'en' ? row.notification.bodyEn : row.notification.bodyVi;
    if (row.channel === 'EMAIL') {
      if (!row.user.emailNotificationsEnabled && !isCritical) {
        await db.notificationDelivery.update({
          where: { id: row.id },
          data: { status: 'SKIPPED', lastError: 'USER_DISABLED' },
        });
        continue;
      }
      const res = await sendEmailReminder({
        to: row.recipient,
        subject: title,
        bodyText: body,
        actionUrl: row.notification.actionUrl,
      });
      await db.notificationDelivery.update({
        where: { id: row.id },
        data: {
          status: res.status,
          attempts: { increment: 1 },
          lastError: res.preview ? 'PREVIEW_MODE_LOGGED' : (res.error ?? null),
          sentAt: res.status === 'SENT' ? new Date() : null,
        },
      });
      retried++;
    } else if (row.channel === 'TELEGRAM') {
      if ((!row.user.telegramNotificationsEnabled && !isCritical) || !row.user.telegramChatId) {
        await db.notificationDelivery.update({
          where: { id: row.id },
          data: { status: 'SKIPPED', lastError: !row.user.telegramChatId ? 'TELEGRAM_NOT_LINKED' : 'USER_DISABLED' },
        });
        continue;
      }
      const targetChatId = row.user.telegramChatId || row.recipient;
      if (!targetChatId) continue;
      const res = await sendTelegramMessage(targetChatId, formatTelegramReminder(title, body, row.notification.actionUrl));
      await db.notificationDelivery.update({
        where: { id: row.id },
        data: {
          status: res.ok ? 'SENT' : 'FAILED',
          recipient: targetChatId,
          attempts: { increment: 1 },
          lastError: res.ok ? null : (res.error ?? 'TELEGRAM_SEND_FAILED'),
          sentAt: res.ok ? new Date() : null,
        },
      });
      retried++;
    }
  }
  return retried;
}
