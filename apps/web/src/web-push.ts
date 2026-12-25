import { api } from './lib';
import type { View } from './types';

export const WEB_PUSH_DISMISS_KEY = 'sched-ued-push-banner-dismissed';
export const DEFAULT_DOCUMENT_TITLE = 'SchedUED — Thời khóa biểu & Kế hoạch học tập sinh viên UED';

const ACTION_VIEW_MAP: Record<string, View> = {
  dashboard: 'dashboard',
  calendar: 'calendar',
  tasks: 'tasks',
  suggestions: 'suggestions',
  notifications: 'notifications',
  integrations: 'integrations',
  settings: 'settings',
  chat: 'chat',
  'study-rooms': 'study-rooms',
  admin: 'admin',
};

/** Converts a base64url VAPID public key into the Uint8Array required by PushManager.subscribe. */
export function urlBase64ToUint8Array(base64String: string): Uint8Array<ArrayBuffer> {
  const cleaned = base64String.trim();
  const padding = '='.repeat((4 - (cleaned.length % 4)) % 4);
  const base64 = (cleaned + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData = typeof atob === 'function'
    ? atob(base64)
    : Buffer.from(base64, 'base64').toString('binary');
  const buffer = new ArrayBuffer(rawData.length);
  const output = new Uint8Array(buffer);
  for (let i = 0; i < rawData.length; i += 1) {
    output[i] = rawData.charCodeAt(i);
  }
  return output;
}

/** Maps a notification actionUrl (`#tasks`, `/#calendar`, etc.) to a safe app view. */
export function parseActionUrlToView(actionUrl: string | null | undefined): View | null {
  if (!actionUrl || typeof actionUrl !== 'string') return null;
  const trimmed = actionUrl.trim();
  if (!trimmed) return null;
  const hashIdx = trimmed.indexOf('#');
  const rawSlug = hashIdx >= 0
    ? trimmed.slice(hashIdx + 1)
    : (trimmed.startsWith('/') ? trimmed.slice(1) : trimmed);
  const slug = rawSlug.split(/[/?]/)[0].trim().toLowerCase();
  return ACTION_VIEW_MAP[slug] || null;
}

export function isWebPushSupported(): boolean {
  return (
    typeof window !== 'undefined'
    && 'Notification' in window
    && 'serviceWorker' in navigator
    && 'PushManager' in window
  );
}

export function getBrowserNotificationPermission(): NotificationPermission | 'unsupported' {
  if (typeof window === 'undefined' || !('Notification' in window)) return 'unsupported';
  return window.Notification.permission;
}

export function readPushBannerDismissed(): boolean {
  try {
    return localStorage.getItem(WEB_PUSH_DISMISS_KEY) === '1';
  } catch {
    return false;
  }
}

export function setPushBannerDismissed(): void {
  try {
    localStorage.setItem(WEB_PUSH_DISMISS_KEY, '1');
  } catch {
    // Ignore storage quota / privacy mode errors
  }
}

export async function getCurrentPushSubscription(): Promise<PushSubscription | null> {
  if (!isWebPushSupported()) return null;
  try {
    const registration = await navigator.serviceWorker.getRegistration('/sw.js')
      || await navigator.serviceWorker.getRegistration();
    if (!registration) return null;
    return await registration.pushManager.getSubscription();
  } catch {
    return null;
  }
}

function serializeSubscription(sub: PushSubscription): {
  endpoint: string;
  keys: { p256dh: string; auth: string };
} | null {
  const json = sub.toJSON();
  const endpoint = json.endpoint || sub.endpoint;
  const p256dh = json.keys?.p256dh;
  const auth = json.keys?.auth;
  if (!endpoint || !p256dh || !auth) return null;
  return { endpoint, keys: { p256dh, auth } };
}

export async function syncExistingPushSubscription(vapidPublicKey?: string | null): Promise<boolean> {
  if (!vapidPublicKey || !isWebPushSupported()) return false;
  if (window.Notification.permission !== 'granted') return false;
  try {
    const registration = await navigator.serviceWorker.register('/sw.js', { scope: '/' });
    await navigator.serviceWorker.ready;
    let subscription = await registration.pushManager.getSubscription();
    if (!subscription) {
      subscription = await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(vapidPublicKey),
      });
    }
    const serialized = serializeSubscription(subscription);
    if (!serialized) return false;
    await api('/notifications/push/subscribe', 'POST', serialized);
    return true;
  } catch {
    return false;
  }
}

export async function subscribeToWebPush(vapidPublicKey?: string | null): Promise<{
  ok: boolean;
  permission: NotificationPermission | 'unsupported';
  reason?: string;
}> {
  if (typeof window === 'undefined' || !('Notification' in window)) {
    return { ok: false, permission: 'unsupported', reason: 'UNSUPPORTED' };
  }
  const permission = await window.Notification.requestPermission();
  if (permission !== 'granted') {
    return { ok: false, permission, reason: permission === 'denied' ? 'DENIED' : 'DISMISSED' };
  }
  if (!vapidPublicKey || !isWebPushSupported()) {
    return { ok: true, permission, reason: 'LOCAL_ONLY' };
  }
  try {
    const registration = await navigator.serviceWorker.register('/sw.js', { scope: '/' });
    await navigator.serviceWorker.ready;
    const existing = await registration.pushManager.getSubscription();
    const subscription = existing || await registration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToUint8Array(vapidPublicKey),
    });
    const serialized = serializeSubscription(subscription);
    if (!serialized) {
      return { ok: false, permission, reason: 'INVALID_SUBSCRIPTION' };
    }
    await api('/notifications/push/subscribe', 'POST', serialized);
    return { ok: true, permission };
  } catch {
    return { ok: false, permission, reason: 'SUBSCRIBE_FAILED' };
  }
}

export async function showDeviceNotification(
  title: string,
  body: string,
  url = '#notifications',
  tag?: string,
): Promise<boolean> {
  if (typeof window === 'undefined' || !('Notification' in window)) return false;
  if (window.Notification.permission !== 'granted') return false;
  try {
    if ('serviceWorker' in navigator) {
      const registration = await navigator.serviceWorker.getRegistration('/sw.js')
        || await navigator.serviceWorker.getRegistration();
      if (registration && typeof registration.showNotification === 'function') {
        await registration.showNotification(title, {
          body,
          icon: '/icon.svg',
          badge: '/icon.svg',
          tag,
          data: { url },
        });
        return true;
      }
    }
    new window.Notification(title, { body, icon: '/icon.svg', tag });
    return true;
  } catch {
    return false;
  }
}

export async function unsubscribeFromWebPush(): Promise<boolean> {
  if (!isWebPushSupported()) return false;
  try {
    const subscription = await getCurrentPushSubscription();
    const endpoint = subscription?.endpoint;
    if (subscription) {
      await subscription.unsubscribe().catch(() => undefined);
    }
    await api('/notifications/push/subscribe', 'DELETE', endpoint ? { endpoint } : {});
    return true;
  } catch {
    return false;
  }
}
