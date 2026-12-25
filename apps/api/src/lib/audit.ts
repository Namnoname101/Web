import { getPrismaClient, type Prisma } from '@personal-schedule/database';

export interface AuditLogInput {
  actorId?: string | null;
  actorRole?: string | null;
  action: string;
  targetType: string;
  targetId?: string | null;
  ipAddress?: string | null;
  metadata?: Record<string, unknown>;
}

/** Records an immutable audit event without failing the caller on transient log errors. */
export async function recordAuditLog(
  input: AuditLogInput,
  client?: Prisma.TransactionClient | ReturnType<typeof getPrismaClient>,
): Promise<void> {
  try {
    const db = client ?? getPrismaClient();
    await db.auditLog.create({
      data: {
        actorId: input.actorId ?? null,
        actorRole: input.actorRole || 'SYSTEM',
        action: input.action.slice(0, 64),
        targetType: input.targetType.slice(0, 64),
        targetId: input.targetId ? input.targetId.slice(0, 128) : null,
        ipAddress: input.ipAddress ? input.ipAddress.slice(0, 64) : null,
        metadata: (input.metadata ?? {}) as Prisma.InputJsonValue,
      },
    });
  } catch (err) {
    console.warn('Audit log write skipped', { action: input.action, code: (err as { code?: string })?.code });
  }
}

export function requestIp(req: { ip?: string; headers?: Record<string, string | string[] | undefined> }): string | null {
  const forwarded = req.headers?.['x-forwarded-for'];
  const raw = Array.isArray(forwarded) ? forwarded[0] : forwarded?.split(',')[0];
  return (raw || req.ip || '').trim().slice(0, 64) || null;
}
