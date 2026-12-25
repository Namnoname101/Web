import { Router } from 'express';
import { z } from 'zod';
import { idSchema } from '../../lib/validation.js';
import { requestIp } from '../../lib/audit.js';
import { requireRole, requireUser } from '../auth/session.js';
import { workerTick } from '../../jobs/worker-loop.js';
import {
  broadcastAnnouncement,
  createAdminUser,
  deleteWhitelistEntry,
  getAdminOverview,
  listAdminStudyRooms,
  listAdminUsers,
  listAuditLogs,
  listNotificationDeliveries,
  listWhitelist,
  saveAdminPolicy,
  updateAdminUser,
  upsertWhitelistEntries,
} from './admin.service.js';
import { getSystemPolicy, normalizeAllowedDomains } from '../system/policy.service.js';

export const adminRouter = Router();

adminRouter.use('/admin', requireUser);

adminRouter.get('/admin/overview', requireRole('ADMIN', 'LECTURER'), async (_req, res) => {
  res.json(await getAdminOverview());
});

adminRouter.get('/admin/study-rooms', requireRole('ADMIN', 'LECTURER'), async (req, res) => {
  const status = typeof req.query.status === 'string' ? req.query.status : undefined;
  const q = typeof req.query.q === 'string' ? req.query.q : undefined;
  res.json(await listAdminStudyRooms({ status, q }));
});

adminRouter.get('/admin/users', requireRole('ADMIN'), async (req, res) => {
  const role = z.enum(['STUDENT', 'LECTURER', 'ADMIN']).optional().parse(req.query.role || undefined);
  const status = z.enum(['ACTIVE', 'PENDING_APPROVAL', 'SUSPENDED']).optional().parse(req.query.status || undefined);
  const q = typeof req.query.q === 'string' ? req.query.q : undefined;
  res.json(await listAdminUsers({ role, status, q }));
});

adminRouter.post('/admin/users', requireRole('ADMIN'), async (req, res) => {
  const input = z.object({
    name: z.string().trim().min(2).max(120),
    email: z.string().trim().email().max(320),
    studentId: z.string().trim().max(64).optional().nullable(),
    password: z.string().min(8).max(128),
    role: z.enum(['STUDENT', 'LECTURER', 'ADMIN']).default('STUDENT'),
    status: z.enum(['ACTIVE', 'PENDING_APPROVAL', 'SUSPENDED']).optional(),
  }).strict().parse(req.body);
  res.status(201).json(await createAdminUser(req.user!, input, requestIp(req)));
});

adminRouter.patch('/admin/users/:id', requireRole('ADMIN'), async (req, res) => {
  const id = idSchema.parse(req.params.id);
  const input = z.object({
    role: z.enum(['STUDENT', 'LECTURER', 'ADMIN']).optional(),
    status: z.enum(['ACTIVE', 'PENDING_APPROVAL', 'SUSPENDED']).optional(),
    suspendedReason: z.string().trim().max(255).optional().nullable(),
    newPassword: z.string().min(8).max(128).optional(),
  }).strict().parse(req.body);
  res.json(await updateAdminUser(req.user!, id, input, requestIp(req)));
});

adminRouter.get('/admin/whitelist', requireRole('ADMIN'), async (_req, res) => {
  res.json(await listWhitelist());
});

adminRouter.post('/admin/whitelist', requireRole('ADMIN'), async (req, res) => {
  const entrySchema = z.object({
    studentId: z.string().trim().max(64).optional().nullable(),
    email: z.string().trim().email().max(320).optional().nullable(),
    fullName: z.string().trim().max(120).optional().nullable(),
    role: z.enum(['STUDENT', 'LECTURER', 'ADMIN']).optional(),
    note: z.string().trim().max(255).optional().nullable(),
  }).strict();
  const body = z.object({ entries: z.array(entrySchema).min(1).max(500) }).strict().parse(
    Array.isArray(req.body?.entries) ? req.body : { entries: [req.body] },
  );
  res.status(201).json(await upsertWhitelistEntries(req.user!, body.entries, requestIp(req)));
});

adminRouter.delete('/admin/whitelist/:id', requireRole('ADMIN'), async (req, res) => {
  const id = idSchema.parse(req.params.id);
  res.json(await deleteWhitelistEntry(req.user!, id, requestIp(req)));
});

adminRouter.get('/admin/policy', requireRole('ADMIN'), async (_req, res) => {
  const policy = await getSystemPolicy();
  res.json({
    ...policy,
    allowedEmailDomains: normalizeAllowedDomains(policy.allowedEmailDomains),
  });
});

adminRouter.patch('/admin/policy', requireRole('ADMIN'), async (req, res) => {
  const input = z.object({
    registrationMode: z.enum(['OPEN_DOMAIN', 'ADMIN_APPROVAL', 'WHITELIST_ONLY', 'CLOSED']).optional(),
    allowedEmailDomains: z.array(z.string().trim().min(1).max(120)).min(1).max(20).optional(),
    uedPortalFallbackBanner: z.boolean().optional(),
    roomAllowedStartHour: z.number().int().min(0).max(23).optional(),
    roomAllowedEndHour: z.number().int().min(1).max(24).optional(),
    roomMaxDurationMinutes: z.number().int().min(15).max(480).optional(),
    roomMaxActivePerStudent: z.number().int().min(1).max(10).optional(),
    roomIdleTimeoutMinutes: z.number().int().min(5).max(240).optional(),
    roomRequireApproval: z.boolean().optional(),
    defaultAutomationMode: z.enum(['FULL_AUTO', 'SEMI_AUTO']).optional(),
  }).strict().parse(req.body);
  res.json(await saveAdminPolicy(req.user!, input, requestIp(req)));
});

adminRouter.get('/admin/audit-logs', requireRole('ADMIN'), async (req, res) => {
  const action = typeof req.query.action === 'string' && req.query.action.trim() ? req.query.action.trim() : undefined;
  const targetType = typeof req.query.targetType === 'string' && req.query.targetType.trim() ? req.query.targetType.trim() : undefined;
  res.json(await listAuditLogs({ action, targetType }));
});

adminRouter.get('/admin/deliveries', requireRole('ADMIN'), async (_req, res) => {
  res.json(await listNotificationDeliveries());
});

adminRouter.post('/admin/broadcast', requireRole('ADMIN'), async (req, res) => {
  const input = z.object({
    targetRole: z.enum(['ALL', 'STUDENT', 'LECTURER']).default('ALL'),
    titleVi: z.string().trim().min(2).max(200),
    titleEn: z.string().trim().max(200).optional(),
    bodyVi: z.string().trim().min(2).max(2000),
    bodyEn: z.string().trim().max(2000).optional(),
  }).strict().parse(req.body);
  res.status(201).json(await broadcastAnnouncement(req.user!, input, requestIp(req)));
});

adminRouter.post('/admin/worker/trigger', requireRole('ADMIN'), async (_req, res) => {
  const summary = await workerTick(true);
  res.json({ triggered: true, summary });
});
