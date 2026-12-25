import nodemailer, { type Transporter } from 'nodemailer';
import { config } from '../../config.js';

export interface EmailSendResult {
  status: 'SENT' | 'FAILED' | 'SKIPPED';
  recipient: string | null;
  error?: string;
  preview?: boolean;
}

let cachedTransport: Transporter | null = null;
let cachedTransportKey = '';

function getTransport(): Transporter | null {
  if (!config.smtp.host) return null;
  const key = `${config.smtp.host}:${config.smtp.port}:${config.smtp.secure}:${config.smtp.user}`;
  if (cachedTransport && cachedTransportKey === key) return cachedTransport;
  cachedTransport = nodemailer.createTransport({
    host: config.smtp.host,
    port: config.smtp.port,
    secure: config.smtp.secure,
    ...(config.smtp.user ? { auth: { user: config.smtp.user, pass: config.smtp.pass } } : {}),
    connectionTimeout: 8_000,
    greetingTimeout: 8_000,
    socketTimeout: 10_000,
  });
  cachedTransportKey = key;
  return cachedTransport;
}

export function isRealEmailAddress(email: string | null | undefined): email is string {
  if (!email) return false;
  const normalized = email.trim().toLowerCase();
  if (!normalized || !normalized.includes('@')) return false;
  if (normalized.endsWith('.invalid') || normalized.endsWith('.example')) return false;
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalized);
}

export function isSmtpConfigured(): boolean {
  return Boolean(config.smtp.host);
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export async function sendEmailReminder(input: {
  to: string | null | undefined;
  subject: string;
  bodyText: string;
  actionUrl?: string | null;
}): Promise<EmailSendResult> {
  if (!isRealEmailAddress(input.to)) {
    return { status: 'SKIPPED', recipient: input.to ?? null, error: 'NO_VALID_EMAIL' };
  }

  const transport = getTransport();
  if (!transport) {
    if (config.smtp.previewMode) {
      console.info('[Email Preview]', {
        to: input.to,
        subject: input.subject,
        hasActionUrl: Boolean(input.actionUrl),
      });
      return { status: 'SENT', recipient: input.to, preview: true };
    }
    return { status: 'SKIPPED', recipient: input.to, error: 'SMTP_NOT_CONFIGURED' };
  }

  const fullActionUrl = input.actionUrl
    ? (input.actionUrl.startsWith('http') ? input.actionUrl : `${config.webOrigin}${input.actionUrl.startsWith('/') ? '' : '/'}${input.actionUrl}`)
    : config.webOrigin;

  const html = `
    <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 560px; margin: 0 auto; padding: 24px; color: #0f172a;">
      <div style="border: 1px solid #e2e8f0; border-radius: 12px; padding: 24px; background: #ffffff;">
        <div style="font-size: 12px; font-weight: 700; color: #1d4ed8; letter-spacing: 0.06em; text-transform: uppercase;">SchedUED · ĐH Sư phạm – ĐH Đà Nẵng</div>
        <h2 style="margin: 10px 0 8px; font-size: 18px; color: #0f172a;">${escapeHtml(input.subject)}</h2>
        <p style="margin: 0 0 20px; font-size: 14px; line-height: 1.6; color: #334155;">${escapeHtml(input.bodyText)}</p>
        <a href="${escapeHtml(fullActionUrl)}" style="display: inline-block; background: #1d4ed8; color: #ffffff; text-decoration: none; font-size: 13px; font-weight: 600; padding: 10px 18px; border-radius: 8px;">Mở SchedUED</a>
      </div>
      <p style="margin-top: 12px; font-size: 11px; color: #64748b; text-align: center;">Bạn có thể tùy chỉnh hoặc tắt nhắc nhở email trong mục Cài đặt của SchedUED.</p>
    </div>
  `;

  try {
    await transport.sendMail({
      from: config.smtp.from,
      to: input.to,
      subject: `[SchedUED] ${input.subject}`,
      text: `${input.bodyText}\n\nMở ứng dụng: ${fullActionUrl}`,
      html,
    });
    return { status: 'SENT', recipient: input.to };
  } catch (err) {
    const code = (err as { code?: string; responseCode?: number })?.code
      || String((err as { responseCode?: number })?.responseCode || 'SMTP_SEND_FAILED');
    return { status: 'FAILED', recipient: input.to, error: code.slice(0, 120) };
  }
}
