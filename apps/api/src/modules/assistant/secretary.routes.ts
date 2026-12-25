import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { z } from 'zod';
import { config } from '../../config.js';
import { requestIp } from '../../lib/audit.js';
import { requireUser } from '../auth/session.js';
import { executeSecretaryCommand, getSecretaryBriefing } from './secretary.service.js';

export const assistantRouter = Router();

const commandLimiter = rateLimit({
  windowMs: 60_000,
  limit: 20,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { error: { code: 'RATE_LIMITED', message: 'Bạn thao tác hơi nhanh, vui lòng thử lại sau vài giây.' } },
});

const commandInput = z.object({
  message: z.string().trim().min(2, 'Vui lòng nhập yêu cầu ít nhất 2 ký tự.').max(600, 'Yêu cầu tối đa 600 ký tự.'),
});

assistantRouter.get('/assistant/status', requireUser, (_req, res) => {
  const hasGemini = Boolean(config.ai.geminiApiKey.trim());
  res.json({
    enabled: true,
    provider: hasGemini ? 'GEMINI' : 'LOCAL_NLP',
    model: hasGemini ? config.ai.geminiModel : 'vietnamese-nlp-v1',
  });
});

assistantRouter.get('/assistant/briefing', requireUser, async (req, res) => {
  const rawScope = String(req.query.scope || 'TODAY').toUpperCase();
  const scope = rawScope === 'WEEK' ? 'WEEK' : rawScope === 'TOMORROW' ? 'TOMORROW' : 'TODAY';
  const briefing = await getSecretaryBriefing(req.user!.id, scope);
  res.json(briefing);
});

assistantRouter.post('/assistant/command', requireUser, commandLimiter, async (req, res) => {
  const input = commandInput.parse(req.body);
  const receipt = await executeSecretaryCommand(req.user!.id, input.message, {
    ipAddress: requestIp(req) ?? undefined,
  });
  res.json(receipt);
});
