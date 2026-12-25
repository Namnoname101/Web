const TELEGRAM_API_BASE_URL = 'https://api.telegram.org';
const TELEGRAM_REQUEST_TIMEOUT_MS = 8_000;
const TELEGRAM_MAX_TEXT_LENGTH = 4000;
const TELEGRAM_CHAT_ID_PATTERN = /^-?\d{5,20}$/;
const TELEGRAM_TOKEN_PATTERN = /^[A-Za-z0-9:_-]+$/;

export interface TelegramSendResult {
  ok: boolean;
  error?: string;
  messageId?: number;
}

function readTelegramToken(): string {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  return typeof token === 'string' ? token.trim() : '';
}

export function isTelegramConfigured(): boolean {
  const token = readTelegramToken();
  return token.length > 0 && TELEGRAM_TOKEN_PATTERN.test(token);
}

/** Truncates to at most `maxLength` UTF-16 units without splitting a surrogate pair. */
function truncateTelegramText(value: string, maxLength: number = TELEGRAM_MAX_TEXT_LENGTH): string {
  if (value.length <= maxLength) return value;
  let endIndex = Math.max(0, maxLength - 1);
  if (endIndex > 0) {
    const previous = value.charCodeAt(endIndex - 1);
    if (previous >= 0xd800 && previous <= 0xdbff) endIndex -= 1;
  }
  return `${value.slice(0, endIndex)}…`;
}

function normalizeActionUrl(value: string | null | undefined): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed || /[\s\u0000-\u001f\u007f]/.test(trimmed)) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') return trimmed;
  } catch {
    // Allow app-relative or hash routes.
  }
  if (trimmed.startsWith('#')) return trimmed;
  return trimmed.startsWith('/') && !trimmed.startsWith('//') ? trimmed : undefined;
}

function extractMessageId(payload: unknown): number | undefined {
  if (!payload || typeof payload !== 'object') return undefined;
  const candidate = payload as { ok?: unknown; result?: unknown };
  if (candidate.ok !== true || !candidate.result || typeof candidate.result !== 'object') return undefined;
  const messageId = (candidate.result as { message_id?: unknown }).message_id;
  return typeof messageId === 'number' && Number.isSafeInteger(messageId) && messageId > 0
    ? messageId
    : undefined;
}

export async function sendTelegramMessage(chatId: string, text: string): Promise<TelegramSendResult> {
  if (typeof chatId !== 'string' || !TELEGRAM_CHAT_ID_PATTERN.test(chatId)) {
    return { ok: false, error: 'TELEGRAM_INVALID_CHAT_ID' };
  }

  const token = readTelegramToken();
  if (!token) {
    return { ok: false, error: 'TELEGRAM_NOT_CONFIGURED' };
  }
  if (!TELEGRAM_TOKEN_PATTERN.test(token)) {
    return { ok: false, error: 'TELEGRAM_INVALID_TOKEN' };
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), TELEGRAM_REQUEST_TIMEOUT_MS);

  try {
    const response = await fetch(`${TELEGRAM_API_BASE_URL}/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        text: truncateTelegramText(typeof text === 'string' ? text : String(text)),
        disable_web_page_preview: true,
      }),
      signal: controller.signal,
    });

    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      payload = undefined;
    }

    if (controller.signal.aborted) {
      return { ok: false, error: 'TELEGRAM_TIMEOUT' };
    }
    if (!response.ok) {
      return { ok: false, error: `TELEGRAM_HTTP_${response.status}` };
    }

    const messageId = extractMessageId(payload);
    if (messageId === undefined) {
      return { ok: false, error: 'TELEGRAM_INVALID_RESPONSE' };
    }
    return { ok: true, messageId };
  } catch {
    return { ok: false, error: controller.signal.aborted ? 'TELEGRAM_TIMEOUT' : 'TELEGRAM_NETWORK_ERROR' };
  } finally {
    clearTimeout(timeout);
  }
}

export function formatTelegramReminder(title: string, body: string, actionUrl?: string | null): string {
  const parts: string[] = [];
  const safeTitle = typeof title === 'string' ? title.trim() : '';
  const safeBody = typeof body === 'string' ? body.trim() : '';
  if (safeTitle) parts.push(safeTitle);
  if (safeBody) parts.push(safeBody);
  const url = normalizeActionUrl(actionUrl);
  if (url) parts.push(url);
  return truncateTelegramText(parts.join('\n\n'));
}
