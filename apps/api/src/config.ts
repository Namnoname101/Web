import { config as loadEnv } from 'dotenv';
import { fileURLToPath } from 'node:url';
loadEnv({ path: fileURLToPath(new URL('../../../.env', import.meta.url)), quiet: true });

export const config = {
  production: process.env.NODE_ENV === 'production',
  port: Number(process.env.PORT || 3000),
  webOrigin: process.env.WEB_ORIGIN || (process.env.RENDER_EXTERNAL_URL ? process.env.RENDER_EXTERNAL_URL.replace(/\/$/, '') : 'http://localhost:5173'),
  demoEnabled: process.env.DEMO_ENABLED === 'true' && process.env.NODE_ENV !== 'production',
  encryptionKey: process.env.ENCRYPTION_KEY || '',
  microsoft: {
    clientId: process.env.MICROSOFT_CLIENT_ID || '',
    clientSecret: process.env.MICROSOFT_CLIENT_SECRET || '',
    tenant: process.env.MICROSOFT_TENANT_ID || 'organizations',
    redirectUri: process.env.MICROSOFT_REDIRECT_URI || 'http://localhost:3000/api/v1/auth/microsoft/callback',
  },
  google: {
    clientId: process.env.GOOGLE_CLIENT_ID || '',
    clientSecret: process.env.GOOGLE_CLIENT_SECRET || '',
    redirectUri: process.env.GOOGLE_REDIRECT_URI || 'http://localhost:3000/api/v1/auth/google/callback',
  },
  smtp: {
    host: process.env.SMTP_HOST || '',
    port: Number(process.env.SMTP_PORT || 587),
    secure: process.env.SMTP_SECURE === 'true',
    user: process.env.SMTP_USER || '',
    pass: process.env.SMTP_PASS || '',
    from: process.env.SMTP_FROM || process.env.SMTP_USER || 'SchedUED <no-reply@sched-ued.local>',
    previewMode: process.env.SMTP_PREVIEW_MODE === 'true' || process.env.NODE_ENV !== 'production',
  },
  telegram: {
    botToken: process.env.TELEGRAM_BOT_TOKEN || '',
    botUsername: process.env.TELEGRAM_BOT_USERNAME || '',
  },
  webPush: {
    publicKey: process.env.VAPID_PUBLIC_KEY || '',
    privateKey: process.env.VAPID_PRIVATE_KEY || '',
    subject: process.env.VAPID_SUBJECT || 'mailto:no-reply@ued.udn.vn',
  },
  ai: {
    geminiApiKey: process.env.GEMINI_API_KEY || '',
    geminiModel: process.env.GEMINI_MODEL || 'gemini-2.5-flash',
    timeoutMs: Number(process.env.AI_TIMEOUT_MS || 10_000),
  },
};

function parsedUrl(value: string, name: string): URL {
  try { return new URL(value); } catch { throw new Error(`${name} must be a valid absolute URL.`); }
}

export function validateEnvironment(environment: NodeJS.ProcessEnv): void {
  const databaseUrl = environment.DATABASE_URL || '';
  const database = parsedUrl(databaseUrl, 'DATABASE_URL');
  if (!['postgres:', 'postgresql:'].includes(database.protocol)) throw new Error('DATABASE_URL must use PostgreSQL.');

  const encryptionKey = environment.ENCRYPTION_KEY || '';
  const decodedKey = Buffer.from(encryptionKey, 'base64');
  if (decodedKey.length !== 32 || decodedKey.toString('base64') !== encryptionKey) {
    throw new Error('ENCRYPTION_KEY must be exactly 32 random bytes encoded as canonical base64.');
  }

  const port = Number(environment.PORT || 3000);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error('PORT must be an integer from 1 to 65535.');
  const proxyHops = Number(environment.TRUST_PROXY_HOPS || 0);
  if (!Number.isInteger(proxyHops) || proxyHops < 0 || proxyHops > 10) throw new Error('TRUST_PROXY_HOPS must be an integer from 0 to 10.');

  const production = environment.NODE_ENV === 'production';
  const webOriginValue = environment.WEB_ORIGIN || (environment.RENDER_EXTERNAL_URL ? environment.RENDER_EXTERNAL_URL.replace(/\/$/, '') : 'http://localhost:5173');
  const webOrigin = parsedUrl(webOriginValue, 'WEB_ORIGIN');
  if (webOrigin.username || webOrigin.password || webOrigin.pathname !== '/' || webOrigin.search || webOrigin.hash
    || webOriginValue.endsWith('/')) throw new Error('WEB_ORIGIN must contain only the application origin, without credentials, path, query, hash, or trailing slash.');
  if (production && webOrigin.protocol !== 'https:') throw new Error('Production WEB_ORIGIN must use HTTPS.');

  const clientId = environment.MICROSOFT_CLIENT_ID?.trim() || '';
  const clientSecret = environment.MICROSOFT_CLIENT_SECRET || '';
  if (Boolean(clientId) !== Boolean(clientSecret)) throw new Error('Microsoft client ID and client secret must be configured together.');
  if (clientId) {
    const tenant = environment.MICROSOFT_TENANT_ID || 'organizations';
    if (!/^[a-zA-Z0-9.-]+$/.test(tenant) || ['common', 'consumers'].includes(tenant.toLowerCase())) {
      throw new Error('MICROSOFT_TENANT_ID must target an organization tenant.');
    }
    const redirectValue = environment.MICROSOFT_REDIRECT_URI || 'http://localhost:3000/api/v1/auth/microsoft/callback';
    const redirect = parsedUrl(redirectValue, 'MICROSOFT_REDIRECT_URI');
    if (redirect.username || redirect.password || redirect.search || redirect.hash
      || redirect.pathname !== '/api/v1/auth/microsoft/callback') {
      throw new Error('MICROSOFT_REDIRECT_URI must point exactly to /api/v1/auth/microsoft/callback.');
    }
    if (production && (redirect.protocol !== 'https:' || redirect.origin !== webOrigin.origin)) {
      throw new Error('Production Microsoft redirect URI must use the WEB_ORIGIN HTTPS origin.');
    }
    const domains = (environment.MICROSOFT_ALLOWED_EMAIL_DOMAINS || 'ued.udn.vn').split(',').map(value => value.trim().toLowerCase()).filter(Boolean);
    if (!domains.length || domains.some(value => value.length > 253 || !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(value))) {
      throw new Error('MICROSOFT_ALLOWED_EMAIL_DOMAINS must be a comma-separated list of DNS domains.');
    }
  }

  const googleClientId = environment.GOOGLE_CLIENT_ID?.trim() || '';
  const googleClientSecret = environment.GOOGLE_CLIENT_SECRET || '';
  if (Boolean(googleClientId) !== Boolean(googleClientSecret)) {
    throw new Error('Google client ID and client secret must be configured together.');
  }
  if (googleClientId) {
    const googleRedirectValue = environment.GOOGLE_REDIRECT_URI || 'http://localhost:3000/api/v1/auth/google/callback';
    const googleRedirect = parsedUrl(googleRedirectValue, 'GOOGLE_REDIRECT_URI');
    if (googleRedirect.username || googleRedirect.password || googleRedirect.search || googleRedirect.hash
      || googleRedirect.pathname !== '/api/v1/auth/google/callback') {
      throw new Error('GOOGLE_REDIRECT_URI must point exactly to /api/v1/auth/google/callback.');
    }
    if (production && (googleRedirect.protocol !== 'https:' || googleRedirect.origin !== webOrigin.origin)) {
      throw new Error('Production Google redirect URI must use the WEB_ORIGIN HTTPS origin.');
    }
  }

  const vapidPublicKey = environment.VAPID_PUBLIC_KEY?.trim() || '';
  const vapidPrivateKey = environment.VAPID_PRIVATE_KEY?.trim() || '';
  if (Boolean(vapidPublicKey) !== Boolean(vapidPrivateKey)) {
    throw new Error('VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY must be configured together.');
  }
}

export function assertConfig(): void {
  validateEnvironment(process.env);
}
