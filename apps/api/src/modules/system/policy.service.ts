import { getPrismaClient, type AutomationMode, type Prisma, type RegistrationPolicy, type SystemPolicy } from '@personal-schedule/database';
import { ApiError } from '../../lib/errors.js';

export type UedPortalHealth = 'HEALTHY' | 'DEGRADED' | 'BLOCKED';

interface PortalCircuitState {
  consecutiveFailures: number;
  lastErrorCode: string | null;
  lastFailureAt: number | null;
  lastSuccessAt: number | null;
}

const circuit: PortalCircuitState = {
  consecutiveFailures: 0,
  lastErrorCode: null,
  lastFailureAt: null,
  lastSuccessAt: null,
};

const BLOCKING_ERROR_CODES = new Set([
  'UED_TIMEOUT',
  'UED_PAGE_ENTRY_FAILED',
  'UED_BROWSER_UNAVAILABLE',
  'UED_PORTAL_UNAVAILABLE',
  'UED_BLOCKED',
]);

export function recordUedPortalSuccess(): void {
  circuit.consecutiveFailures = 0;
  circuit.lastErrorCode = null;
  circuit.lastSuccessAt = Date.now();
}

export function recordUedPortalFailure(code: string): void {
  // Invalid credentials or identity mismatches are user errors, not portal outages.
  if (code === 'UED_LOGIN_FAILED' || code === 'UED_INVALID_CREDENTIALS' || code === 'UED_IDENTITY_MISMATCH' || code === 'UED_CAPTCHA_INVALID') {
    return;
  }
  circuit.consecutiveFailures += 1;
  circuit.lastErrorCode = code;
  circuit.lastFailureAt = Date.now();
  if (BLOCKING_ERROR_CODES.has(code) && circuit.consecutiveFailures < 2) {
    // Surface outage awareness quickly for known portal blocks.
    circuit.consecutiveFailures = Math.max(circuit.consecutiveFailures, 2);
  }
}

export function resetUedPortalCircuitForTest(): void {
  circuit.consecutiveFailures = 0;
  circuit.lastErrorCode = null;
  circuit.lastFailureAt = null;
  circuit.lastSuccessAt = null;
}

export function computeUedPortalHealth(manualFallbackBanner = false): {
  status: UedPortalHealth;
  consecutiveFailures: number;
  lastErrorCode: string | null;
  lastFailureAt: string | null;
  lastSuccessAt: string | null;
  manualFallbackBanner: boolean;
} {
  let status: UedPortalHealth = 'HEALTHY';
  const recentFailure = circuit.lastFailureAt !== null && Date.now() - circuit.lastFailureAt < 30 * 60_000;
  if (manualFallbackBanner || (recentFailure && circuit.consecutiveFailures >= 3)) {
    status = 'BLOCKED';
  } else if (recentFailure && circuit.consecutiveFailures >= 1) {
    status = 'DEGRADED';
  }
  return {
    status,
    consecutiveFailures: circuit.consecutiveFailures,
    lastErrorCode: circuit.lastErrorCode,
    lastFailureAt: circuit.lastFailureAt ? new Date(circuit.lastFailureAt).toISOString() : null,
    lastSuccessAt: circuit.lastSuccessAt ? new Date(circuit.lastSuccessAt).toISOString() : null,
    manualFallbackBanner,
  };
}

export interface PolicyUpdateInput {
  registrationMode?: RegistrationPolicy;
  allowedEmailDomains?: string[];
  uedPortalFallbackBanner?: boolean;
  roomAllowedStartHour?: number;
  roomAllowedEndHour?: number;
  roomMaxDurationMinutes?: number;
  roomMaxActivePerStudent?: number;
  roomIdleTimeoutMinutes?: number;
  roomRequireApproval?: boolean;
  defaultAutomationMode?: AutomationMode;
}

const DEFAULT_ALLOWED_DOMAINS = ['ued.udn.vn'];

export function normalizeAllowedDomains(raw: unknown): string[] {
  if (!Array.isArray(raw)) return DEFAULT_ALLOWED_DOMAINS;
  const cleaned = [...new Set(raw.map(item => String(item).trim().toLowerCase().replace(/^@/, '')).filter(Boolean))];
  return cleaned.length > 0 ? cleaned : DEFAULT_ALLOWED_DOMAINS;
}

export async function getSystemPolicy(
  client?: Prisma.TransactionClient | ReturnType<typeof getPrismaClient>,
): Promise<SystemPolicy> {
  const db = client ?? getPrismaClient();
  const existing = await db.systemPolicy.findUnique({ where: { id: 'default' } });
  if (existing) return existing;
  return db.systemPolicy.upsert({
    where: { id: 'default' },
    update: {},
    create: { id: 'default' },
  });
}

export async function updateSystemPolicy(
  actorId: string,
  input: PolicyUpdateInput,
): Promise<SystemPolicy> {
  const db = getPrismaClient();
  const current = await getSystemPolicy(db);
  const startHour = input.roomAllowedStartHour ?? current.roomAllowedStartHour;
  const endHour = input.roomAllowedEndHour ?? current.roomAllowedEndHour;
  if (startHour >= endHour) {
    throw new ApiError(400, 'INVALID_ROOM_HOURS', 'Giờ bắt đầu phải nhỏ hơn giờ kết thúc.');
  }
  const domains = input.allowedEmailDomains !== undefined
    ? normalizeAllowedDomains(input.allowedEmailDomains)
    : undefined;

  return db.systemPolicy.upsert({
    where: { id: 'default' },
    create: {
      id: 'default',
      registrationMode: input.registrationMode ?? 'OPEN_DOMAIN',
      allowedEmailDomains: (domains ?? DEFAULT_ALLOWED_DOMAINS) as Prisma.InputJsonValue,
      uedPortalFallbackBanner: input.uedPortalFallbackBanner ?? false,
      roomAllowedStartHour: startHour,
      roomAllowedEndHour: endHour,
      roomMaxDurationMinutes: input.roomMaxDurationMinutes ?? 180,
      roomMaxActivePerStudent: input.roomMaxActivePerStudent ?? 1,
      roomIdleTimeoutMinutes: input.roomIdleTimeoutMinutes ?? 30,
      roomRequireApproval: input.roomRequireApproval ?? false,
      defaultAutomationMode: input.defaultAutomationMode ?? 'FULL_AUTO',
      updatedById: actorId,
    },
    update: {
      ...(input.registrationMode !== undefined ? { registrationMode: input.registrationMode } : {}),
      ...(domains !== undefined ? { allowedEmailDomains: domains as Prisma.InputJsonValue } : {}),
      ...(input.uedPortalFallbackBanner !== undefined ? { uedPortalFallbackBanner: input.uedPortalFallbackBanner } : {}),
      ...(input.roomAllowedStartHour !== undefined ? { roomAllowedStartHour: input.roomAllowedStartHour } : {}),
      ...(input.roomAllowedEndHour !== undefined ? { roomAllowedEndHour: input.roomAllowedEndHour } : {}),
      ...(input.roomMaxDurationMinutes !== undefined ? { roomMaxDurationMinutes: input.roomMaxDurationMinutes } : {}),
      ...(input.roomMaxActivePerStudent !== undefined ? { roomMaxActivePerStudent: input.roomMaxActivePerStudent } : {}),
      ...(input.roomIdleTimeoutMinutes !== undefined ? { roomIdleTimeoutMinutes: input.roomIdleTimeoutMinutes } : {}),
      ...(input.roomRequireApproval !== undefined ? { roomRequireApproval: input.roomRequireApproval } : {}),
      ...(input.defaultAutomationMode !== undefined ? { defaultAutomationMode: input.defaultAutomationMode } : {}),
      updatedById: actorId,
    },
  });
}

export function isEmailDomainAllowed(email: string, allowedDomains: string[]): boolean {
  const domain = email.trim().toLowerCase().split('@')[1] || '';
  if (!domain) return false;
  return allowedDomains.some(allowed => domain === allowed || domain.endsWith(`.${allowed}`));
}
