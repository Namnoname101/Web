import { expect, test, type Page } from '@playwright/test';
import type { Bootstrap, User } from '../../apps/web/src/types';

const asOf = '2026-09-14T05:00:00.000Z';
const user: User = {
  id: 'student-study-1',
  name: 'Sinh viên UED',
  email: 'study@example.test',
  isDemo: true,
  locale: 'vi',
  timezone: 'Asia/Ho_Chi_Minh',
  activeStartTime: '07:00',
  activeEndTime: '22:00',
  breakStartTime: '11:30',
  breakEndTime: '13:00',
  minBlockMinutes: 30,
  travelMinutes: 15,
  studyLocation: 'Thư viện UED',
  notificationsEnabled: true,
};

const bootstrapFixture: Bootstrap = {
  user,
  tasks: [],
  events: [],
  blocks: [],
  taskStats: { active: 0, completed: 0, cancelled: 0 },
  taskHistoryPage: { hasMore: false, nextCursor: null },
  suggestions: [],
  notifications: [],
  integrations: [],
  academicRecords: [],
  agendaOverview: {
    asOf,
    localDate: '2026-09-14',
    dayStart: '2026-09-13T17:00:00Z',
    dayEnd: '2026-09-14T17:00:00Z',
    limit: 12,
    today: { events: [], blocks: [] },
    upcoming: { events: [], blocks: [] },
    past: { events: [], blocks: [] },
  },
};

async function mountStudyRoomFixtures(page: Page, initialPeers: any[] = []) {
  const sentFrames: Array<{ event: string; payload: any }> = [];
  const createdRooms: any[] = [];

  await page.route('**/api/v1/auth/config', (route) =>
    route.fulfill({ json: { demoEnabled: true, uedEnabled: true, microsoftEnabled: false } }),
  );
  await page.route('**/api/v1/auth/me', (route) => route.fulfill({ json: { user } }));
  await page.route('**/api/v1/bootstrap?*', (route) => route.fulfill({ json: bootstrapFixture }));
  await page.route('**/api/v1/study-rooms/invites/my', (route) => route.fulfill({ json: [] }));
  await page.route('**/api/v1/study-rooms/rtc-config', (route) =>
    route.fulfill({ json: { iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] } }),
  );
  await page.route('**/api/v1/study-rooms', async (route) => {
    if (route.request().method() === 'POST') {
      const body = route.request().postDataJSON();
      const created = {
        id: `room-${createdRooms.length + 1}`,
        title: body.title,
        description: body.description ?? null,
        hasPasscode: Boolean(body.passcode),
        maxParticipants: body.maxParticipants ?? 6,
        focusMinutes: body.focusMinutes ?? 25,
        breakMinutes: body.breakMinutes ?? 5,
        pomodoroState: 'IDLE',
        timerEndsAt: null,
        host: { id: user.id, name: user.name, studentId: '3120220001' },
        participants: [{ userId: user.id, name: user.name, isCamOn: false, isMicOn: false }],
        participantCount: 1,
      };
      createdRooms.push(created);
      return route.fulfill({ status: 201, json: created });
    }
    return route.fulfill({ json: createdRooms });
  });

  await page.routeWebSocket(/\/ws$/, (ws) => {
    ws.onMessage((raw) => {
      const msg = JSON.parse(String(raw));
      sentFrames.push(msg);
      if (msg.event === 'room:join') {
        const room = createdRooms.find((r) => r.id === msg.payload.roomId) ?? createdRooms[0];
        ws.send(JSON.stringify({ event: 'room:peers', payload: { peers: initialPeers } }));
        ws.send(JSON.stringify({ event: 'room:joined', payload: { room, participant: { userId: user.id, isCamOn: false, isMicOn: false } } }));
      }
    });
  });

  return { sentFrames };
}

test.describe('Study Rooms camera and microphone controls', () => {
  test('queues WebSocket room:join, lazily toggles camera/mic with live preview, and stops hardware on disable', async ({ page }) => {
    await page.addInitScript(() => {
      const stats = {
        getUserMediaCalls: [] as Array<{ video: boolean; audio: boolean }>,
        videoTracks: [] as MediaStreamTrack[],
        audioTracks: [] as MediaStreamTrack[],
      };
      (window as any).__studyMediaStats = stats;

      Object.defineProperty(navigator, 'mediaDevices', {
        configurable: true,
        value: {
          getUserMedia: async (constraints: MediaStreamConstraints = {}) => {
            stats.getUserMediaCalls.push({
              video: Boolean(constraints.video),
              audio: Boolean(constraints.audio),
            });
            const stream = new MediaStream();

            if (constraints.video) {
              const canvas = document.createElement('canvas');
              canvas.width = 320;
              canvas.height = 240;
              const ctx = canvas.getContext('2d');
              if (ctx) {
                ctx.fillStyle = '#2563eb';
                ctx.fillRect(0, 0, canvas.width, canvas.height);
              }
              const videoStream = canvas.captureStream(15);
              for (const track of videoStream.getVideoTracks()) {
                stats.videoTracks.push(track);
                stream.addTrack(track);
              }
            }

            if (constraints.audio) {
              const audioCtx = new (window.AudioContext || (window as any).webkitAudioContext)();
              const dest = audioCtx.createMediaStreamDestination();
              const osc = audioCtx.createOscillator();
              const gain = audioCtx.createGain();
              gain.gain.value = 0.001;
              osc.connect(gain);
              gain.connect(dest);
              osc.start();
              for (const track of dest.stream.getAudioTracks()) {
                stats.audioTracks.push(track);
                stream.addTrack(track);
              }
            }

            return stream;
          },
        },
      });
    });

    const { sentFrames } = await mountStudyRoomFixtures(page);
    await page.goto('/#study-rooms');
    await expect(page.getByRole('button', { name: 'Tạo phòng học mới' })).toBeVisible();

    const roomTitle = 'Phòng Test Media Live';
    await page.getByRole('button', { name: 'Tạo phòng học mới' }).click();
    await page.getByLabel('Tên phòng học *').fill(roomTitle);
    await page.getByRole('button', { name: 'Tạo phòng ngay' }).click();

    await expect(page.getByRole('heading', { level: 2, name: roomTitle })).toBeVisible();
    await expect(page.getByText('Bạn là Chủ phòng (Host)')).toBeVisible();
    expect(sentFrames.some((frame) => frame.event === 'room:join')).toBe(true);

    // Entering room with cam/mic off must NOT invoke getUserMedia
    const initialCalls = await page.evaluate(() => (window as any).__studyMediaStats.getUserMediaCalls.length);
    expect(initialCalls).toBe(0);

    // Enable camera -> acquires video stream and attaches to mirrored local <video>
    const camBtn = page.getByRole('button', { name: 'Bật camera' });
    await expect(camBtn).toHaveAttribute('aria-pressed', 'false');
    await camBtn.click();

    const stopCamBtn = page.getByRole('button', { name: 'Tắt camera' });
    await expect(stopCamBtn).toHaveAttribute('aria-pressed', 'true');
    const localVideoActive = await page.evaluate(() => {
      const video = document.querySelector('video.peer-video-local') as HTMLVideoElement | null;
      const stream = video?.srcObject as MediaStream | null;
      return Boolean(video && video.style.display === 'block' && stream && stream.getVideoTracks()[0]?.readyState === 'live');
    });
    expect(localVideoActive).toBe(true);

    // Disable camera -> stops hardware video track and detaches preview
    await stopCamBtn.click();
    await expect(page.getByRole('button', { name: 'Bật camera' })).toHaveAttribute('aria-pressed', 'false');
    const videoStopped = await page.evaluate(() => {
      const stats = (window as any).__studyMediaStats;
      const video = document.querySelector('video.peer-video-local') as HTMLVideoElement | null;
      return stats.videoTracks[0]?.readyState === 'ended' && video?.srcObject === null;
    });
    expect(videoStopped).toBe(true);

    // Enable mic -> acquires live audio track, then mute cleanly
    await page.getByRole('button', { name: 'Bật micro' }).click();
    const muteMicBtn = page.getByRole('button', { name: 'Tắt micro' });
    await expect(muteMicBtn).toHaveAttribute('aria-pressed', 'true');
    const micLive = await page.evaluate(() => {
      const track = (window as any).__studyMediaStats.audioTracks[0] as MediaStreamTrack | undefined;
      return Boolean(track && track.readyState === 'live' && track.enabled === true);
    });
    expect(micLive).toBe(true);

    await muteMicBtn.click();
    await expect(page.getByRole('button', { name: 'Bật micro' })).toHaveAttribute('aria-pressed', 'false');
    const micMuted = await page.evaluate(() => {
      const track = (window as any).__studyMediaStats.audioTracks[0] as MediaStreamTrack | undefined;
      return Boolean(track && track.enabled === false);
    });
    expect(micMuted).toBe(true);

    await page.getByRole('button', { name: 'Rời phòng' }).click();
    await expect(page.getByRole('button', { name: 'Tạo phòng học mới' })).toBeVisible();
  });

  test('shows actionable error notice and never falsely activates controls when permission is denied', async ({ page }) => {
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'mediaDevices', {
        configurable: true,
        value: {
          getUserMedia: async () => {
            throw new DOMException('Permission denied', 'NotAllowedError');
          },
        },
      });
    });

    const { sentFrames } = await mountStudyRoomFixtures(page);
    await page.goto('/#study-rooms');
    await page.getByRole('button', { name: 'Tạo phòng học mới' }).click();
    await page.getByLabel('Tên phòng học *').fill('Phòng Test Quyền');
    await page.getByRole('button', { name: 'Tạo phòng ngay' }).click();
    await expect(page.getByRole('heading', { level: 2, name: 'Phòng Test Quyền' })).toBeVisible();

    const camBtn = page.getByRole('button', { name: 'Bật camera' });
    await camBtn.click();
    await expect(camBtn).toHaveAttribute('aria-pressed', 'false');
    await expect(page.locator('.focus-alert-banner.error')).toContainText('chặn quyền Camera');

    const micBtn = page.getByRole('button', { name: 'Bật micro' });
    await micBtn.click();
    await expect(micBtn).toHaveAttribute('aria-pressed', 'false');
    await expect(page.locator('.focus-alert-banner.error')).toContainText('chặn quyền Micro');

    // Never broadcast false isCamOn: true or isMicOn: true
    expect(sentFrames.some((frame) => frame.event === 'media:toggle' && (frame.payload.isCamOn || frame.payload.isMicOn))).toBe(false);

    await page.getByRole('button', { name: 'Rời phòng' }).click();
  });

  test('renders 3-peer grid with active 1280x720 local webcam without overlapping peer cards or hiding overlays', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'mediaDevices', {
        configurable: true,
        value: {
          getUserMedia: async () => {
            const canvas = document.createElement('canvas');
            canvas.width = 1280;
            canvas.height = 720;
            const ctx = canvas.getContext('2d');
            if (ctx) {
              ctx.fillStyle = '#0ea5e9';
              ctx.fillRect(0, 0, canvas.width, canvas.height);
            }
            return canvas.captureStream(15);
          },
        },
      });
    });

    await mountStudyRoomFixtures(page, [
      { userId: 'peer-linh', name: 'Nguyễn Văn Linh', studentId: '3120220002', isCamOn: true, isMicOn: true, currentTask: 'Ôn bài kíp học' },
      { userId: 'peer-tuan', name: 'Trần Minh Tuấn', studentId: '3120220003', isCamOn: false, isMicOn: false, currentTask: 'Đọc tài liệu' },
    ]);

    await page.goto('/#study-rooms');
    await page.getByRole('button', { name: 'Tạo phòng học mới' }).click();
    await page.getByLabel('Tên phòng học *').fill('Phòng 3 Người');
    await page.getByRole('button', { name: 'Tạo phòng ngay' }).click();
    await expect(page.locator('.peer-card')).toHaveCount(3);

    // Turn on 1280x720 local camera and confirm zero card overlap across rows/columns
    await page.getByRole('button', { name: 'Bật camera' }).click();
    await expect(page.getByRole('button', { name: 'Tắt camera' })).toHaveAttribute('aria-pressed', 'true');

    // Remote peer with isCamOn=true before frames decode shows loading camera pill instead of silent black void
    await expect(page.getByText('Đang tải camera…')).toBeVisible();

    const layoutCheck = await page.evaluate(() => {
      const cards = Array.from(document.querySelectorAll('.peer-card')).map((el) => {
        const rect = el.getBoundingClientRect();
        const overlay = el.querySelector('.peer-info-overlay')?.getBoundingClientRect();
        return {
          top: rect.top,
          bottom: rect.bottom,
          left: rect.left,
          right: rect.right,
          overlayInside: Boolean(overlay && overlay.top >= rect.top - 1 && overlay.bottom <= rect.bottom + 1),
        };
      });
      // Row 1 (cards[0], cards[1]) must not overlap horizontally; Row 2 (cards[2]) must start strictly below Row 1
      return {
        count: cards.length,
        noHorizOverlap: cards[0].right <= cards[1].left + 1,
        noVertOverlap: cards[0].bottom <= cards[2].top + 1 && cards[1].bottom <= cards[2].top + 1,
        allOverlaysInside: cards.every((c) => c.overlayInside),
      };
    });

    expect(layoutCheck).toEqual({
      count: 3,
      noHorizOverlap: true,
      noVertOverlap: true,
      allOverlaysInside: true,
    });
  });
});
