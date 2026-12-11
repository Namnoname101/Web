import { Router } from 'express';
import { z } from 'zod';
import {
  createStudyRoom,
  joinStudyRoom,
  leaveStudyRoom,
  inviteStudentToRoom,
  getMyInvites,
  closeStudyRoom,
  listActiveStudyRooms,
  getStudyRoomDetails,
} from './study-rooms.service.js';
import { ApiError } from '../../lib/errors.js';
import { idSchema } from '../../lib/validation.js';

export const studyRoomsRouter = Router();

const createRoomSchema = z.object({
  title: z.string().min(1).max(120),
  description: z.string().max(255).optional(),
  passcode: z.string().max(32).optional(),
  maxParticipants: z.number().int().min(2).max(8).default(6),
  focusMinutes: z.number().int().min(10).max(60).default(25),
  breakMinutes: z.number().int().min(1).max(30).default(5),
}).strict();

const joinRoomSchema = z.object({
  passcode: z.string().max(32).optional(),
  currentTask: z.string().max(120).optional(),
}).strict();

const inviteSchema = z.object({
  targetStudentId: z.string().trim().min(3).max(64),
}).strict();

studyRoomsRouter.get('/study-rooms', async (_req, res) => {
  res.json(await listActiveStudyRooms());
});

studyRoomsRouter.get('/study-rooms/invites/my', async (req, res) => {
  if (!req.user) throw new ApiError(401, 'AUTH_REQUIRED');
  res.json(await getMyInvites(req.user.studentId));
});

let meteredCache: { expiresAt: number; servers: Array<{ urls: string | string[]; username?: string; credential?: string }> } | null = null;

studyRoomsRouter.get('/study-rooms/rtc-config', async (req, res) => {
  if (!req.user) throw new ApiError(401, 'AUTH_REQUIRED');
  const iceServers: Array<{ urls: string | string[]; username?: string; credential?: string }> = [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
    { urls: 'stun:stun2.l.google.com:19302' },
    { urls: 'stun:stun.cloudflare.com:3478' },
  ];

  const turnUrls = (process.env.TURN_URLS || '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);
  if (turnUrls.length > 0 && process.env.TURN_USERNAME && process.env.TURN_CREDENTIAL) {
    iceServers.push({
      urls: turnUrls,
      username: process.env.TURN_USERNAME,
      credential: process.env.TURN_CREDENTIAL,
    });
  }

  const rawMeteredDomain = (process.env.METERED_TURN_DOMAIN || '').trim().replace(/^["']|["']$/g, '');
  const meteredDomain = rawMeteredDomain
    .replace(/^https?:\/\//i, '')
    .split('/')[0]
    ?.trim();
  const meteredKey = (process.env.METERED_TURN_API_KEY || '').trim().replace(/^["']|["']$/g, '');
  if (meteredDomain && meteredKey) {
    if (meteredCache && meteredCache.expiresAt > Date.now()) {
      iceServers.push(...meteredCache.servers);
    } else {
      try {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 3000);
        const response = await fetch(
          `https://${meteredDomain}/api/v1/turn/credentials?apiKey=${encodeURIComponent(meteredKey)}`,
          { signal: controller.signal },
        );
        clearTimeout(timeout);
        if (response.ok) {
          const dynamicServers = await response.json();
          if (Array.isArray(dynamicServers) && dynamicServers.length > 0) {
            meteredCache = {
              expiresAt: Date.now() + 5 * 60_000,
              servers: dynamicServers,
            };
            iceServers.push(...dynamicServers);
          }
        } else {
          console.warn(`Metered TURN credentials fetch returned HTTP ${response.status} for domain ${meteredDomain}`);
        }
      } catch (err: any) {
        console.warn('Metered TURN credentials fetch failed:', err?.message || err);
      }
    }
  }

  res.json({ iceServers });
});

studyRoomsRouter.get('/study-rooms/:id', async (req, res) => {
  const roomId = idSchema.parse(req.params.id);
  res.json(await getStudyRoomDetails(roomId, req.user?.id));
});

studyRoomsRouter.post('/study-rooms', async (req, res) => {
  if (!req.user) throw new ApiError(401, 'AUTH_REQUIRED');
  const input = createRoomSchema.parse(req.body);
  const room = await createStudyRoom(req.user.id, input);
  res.status(201).json(room);
});

studyRoomsRouter.post('/study-rooms/:id/join', async (req, res) => {
  if (!req.user) throw new ApiError(401, 'AUTH_REQUIRED');
  const roomId = idSchema.parse(req.params.id);
  const input = joinRoomSchema.parse(req.body);
  const result = await joinStudyRoom(req.user.id, roomId, input.passcode, input.currentTask);
  res.json(result);
});

studyRoomsRouter.post('/study-rooms/:id/leave', async (req, res) => {
  if (!req.user) throw new ApiError(401, 'AUTH_REQUIRED');
  const roomId = idSchema.parse(req.params.id);
  await leaveStudyRoom(req.user.id, roomId);
  res.json({ success: true });
});

studyRoomsRouter.post('/study-rooms/:id/invite', async (req, res) => {
  if (!req.user) throw new ApiError(401, 'AUTH_REQUIRED');
  const roomId = idSchema.parse(req.params.id);
  const input = inviteSchema.parse(req.body);
  const invite = await inviteStudentToRoom(req.user.id, roomId, input.targetStudentId);
  res.status(201).json(invite);
});

studyRoomsRouter.delete('/study-rooms/:id', async (req, res) => {
  if (!req.user) throw new ApiError(401, 'AUTH_REQUIRED');
  const roomId = idSchema.parse(req.params.id);
  await closeStudyRoom(req.user.id, roomId);
  res.json({ success: true });
});
