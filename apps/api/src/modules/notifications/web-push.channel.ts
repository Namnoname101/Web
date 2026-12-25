import * as webpush from 'web-push';
import { getPrismaClient } from '@personal-schedule/database';

export interface WebPushPayload {
  id: string;
  title: string;
  body: string;
  actionUrl?: string | null;
  category?: string;
}

export interface WebPushDeliverySummary {
  attempted: number;
  delivered: number;
  failed: number;
  expiredRemoved: number;
  lastError: string | null;
}

let cachedVapidKeyTuple = '';

function readVapidConfig(): { publicKey: string; privateKey: string; subject: string } {
  return {
    publicKey: (process.env.VAPID_PUBLIC_KEY || '').trim(),
    privateKey: (process.env.VAPID_PRIVATE_KEY || '').trim(),
    subject: (process.env.VAPID_SUBJECT || 'mailto:no-reply@ued.udn.vn').trim(),
  };
}

export function isWebPushConfigured(): boolean {
  const { publicKey, privateKey } = readVapidConfig();
  return publicKey.length > 0 && privateKey.length > 0;
}

export function getVapidPublicKey(): string | null {
  const { publicKey, privateKey } = readVapidConfig();
  return publicKey && privateKey ? publicKey : null;
}

function ensureVapidDetails(): boolean {
  const { publicKey, privateKey, subject } = readVapidConfig();
  if (!publicKey || !privateKey) return false;
  const tuple = `${subject}|${publicKey}|${privateKey}`;
  if (cachedVapidKeyTuple !== tuple) {
    webpush.setVapidDetails(subject, publicKey, privateKey);
    cachedVapidKeyTuple = tuple;
  }
  return true;
}

function safeActionUrl(value: string | null | undefined): string {
  if (!value || typeof value !== 'string') return '#notifications';
  const trimmed = value.trim();
  if (trimmed.startsWith('#') || (trimmed.startsWith('/') && !trimmed.startsWith('//'))) {
    return trimmed;
  }
  return '#notifications';
}

export async function sendWebPushToUser(
  userId: string,
  payload: WebPushPayload,
): Promise<WebPushDeliverySummary> {
  if (!ensureVapidDetails()) {
    return { attempted: 0, delivered: 0, failed: 0, expiredRemoved: 0, lastError: 'WEB_PUSH_NOT_CONFIGURED' };
  }

  const db = getPrismaClient();
  const subscriptions = await db.pushSubscription.findMany({
    where: { userId },
    select: { id: true, endpoint: true, p256dh: true, auth: true },
  });
  if (!subscriptions.length) {
    return { attempted: 0, delivered: 0, failed: 0, expiredRemoved: 0, lastError: null };
  }

  const serialized = JSON.stringify({
    id: payload.id,
    title: payload.title.slice(0, 120),
    body: payload.body.slice(0, 400),
    url: safeActionUrl(payload.actionUrl),
    category: payload.category || 'SYSTEM_ANNOUNCEMENT',
  });

  let delivered = 0;
  let failed = 0;
  let expiredRemoved = 0;
  let lastError: string | null = null;
  const now = new Date();

  await Promise.all(
    subscriptions.map(async (sub) => {
      try {
        await webpush.sendNotification(
          { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
          serialized,
          { TTL: 3600, timeout: 8_000 },
        );
        delivered += 1;
        await db.pushSubscription.update({
          where: { id: sub.id },
          data: { lastUsedAt: now },
        }).catch(() => undefined);
      } catch (err) {
        const statusCode = (err as { statusCode?: number })?.statusCode;
        if (statusCode === 404 || statusCode === 410) {
          expiredRemoved += 1;
          await db.pushSubscription.deleteMany({ where: { id: sub.id } }).catch(() => undefined);
        } else {
          failed += 1;
          const code = typeof statusCode === 'number'
            ? `WEB_PUSH_HTTP_${statusCode}`
            : 'WEB_PUSH_SEND_FAILED';
          lastError = code;
        }
      }
    }),
  );

  return { attempted: subscriptions.length, delivered, failed, expiredRemoved, lastError };
}
