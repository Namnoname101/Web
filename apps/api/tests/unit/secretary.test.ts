import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockDb = {
  user: { findUnique: vi.fn(), findUniqueOrThrow: vi.fn() },
  event: { findMany: vi.fn(), create: vi.fn(), updateMany: vi.fn() },
  task: { findMany: vi.fn(), create: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
  taskScheduleBlock: { findMany: vi.fn(), create: vi.fn(), updateMany: vi.fn(), deleteMany: vi.fn() },
  automationRun: { create: vi.fn() },
  auditLog: { create: vi.fn() },
  $executeRaw: vi.fn(),
  $transaction: vi.fn(async (cb: (tx: typeof mockDb) => unknown) => cb(mockDb)),
};

const mockAutoScheduleUser = vi.fn();
const mockResolveConflicts = vi.fn();

vi.mock('@personal-schedule/database', () => ({
  getPrismaClient: () => mockDb,
}));

vi.mock('../../src/lib/transaction.js', () => ({
  bumpVersion: vi.fn().mockResolvedValue(undefined),
  lockUser: vi.fn().mockResolvedValue(undefined),
  withUser: vi.fn(async (_userId: string, cb: (tx: typeof mockDb) => unknown) => cb(mockDb)),
}));

vi.mock('../../src/lib/audit.js', () => ({
  recordAuditLog: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../src/modules/scheduling/automation.service.js', () => ({
  AutomationService: class {
    autoScheduleUser = mockAutoScheduleUser;
    resolveEventConflictsAndReschedule = mockResolveConflicts;
  },
}));

import { config } from '../../src/config.js';
import {
  inferTaskPriority,
  normalizeVietnameseTimeShorthand,
  parseSecretaryCommand,
  parseWithLocalNlp,
  type SecretaryContext,
} from '../../src/modules/assistant/secretary.parser.js';
import { executeSecretaryCommand } from '../../src/modules/assistant/secretary.service.js';

describe('AI Secretary parser & service', () => {
  const baseContext: SecretaryContext = {
    now: new Date('2026-12-25T08:00:00+07:00'),
    timezone: 'Asia/Ho_Chi_Minh',
    userName: 'Sinh viên UED',
    activeStartTime: '07:00',
    activeEndTime: '22:00',
    breakStartTime: '11:30',
    breakEndTime: '13:00',
    upcomingEvents: [],
    activeTasks: [],
  };

  beforeEach(() => {
    vi.clearAllMocks();
    config.ai.geminiApiKey = '';
  });

  it('parses "Tối nay tao đi chơi Noel, ưu tiên hàng đầu nghe" as CREATE_PRIORITY_EVENT', () => {
    const plan = parseWithLocalNlp('Tối nay tao đi chơi Noel, ưu tiên hàng đầu nghe!', baseContext);
    expect(plan.provider).toBe('LOCAL_NLP');
    expect(plan.actions[0].kind).toBe('CREATE_PRIORITY_EVENT');
    if (plan.actions[0].kind === 'CREATE_PRIORITY_EVENT') {
      expect(plan.actions[0].title.toLowerCase()).toContain('noel');
      expect(+new Date(plan.actions[0].endTimeIso)).toBeGreaterThan(+new Date(plan.actions[0].startTimeIso));
      expect(+new Date(plan.actions[0].startTimeIso)).toBeGreaterThan(+baseContext.now);
    }
  });

  it('never schedules "tối nay" in the past during late evening', () => {
    const lateContext: SecretaryContext = {
      ...baseContext,
      now: new Date('2026-12-25T21:58:00+07:00'),
    };
    const plan = parseWithLocalNlp('Tối nay đi chơi Noel ưu tiên hàng đầu', lateContext);
    expect(plan.actions[0].kind).toBe('CREATE_PRIORITY_EVENT');
    if (plan.actions[0].kind === 'CREATE_PRIORITY_EVENT') {
      const startMs = +new Date(plan.actions[0].startTimeIso);
      const endMs = +new Date(plan.actions[0].endTimeIso);
      expect(startMs).toBeGreaterThanOrEqual(+lateContext.now);
      expect(endMs).toBeGreaterThan(startMs);
    }
  });

  it('parses task submission command with inferred HIGH priority and duration', () => {
    const plan = parseWithLocalNlp('Thứ 6 nộp bài tập lớn AI cần 3 tiếng, làm gấp', baseContext);
    expect(plan.actions[0].kind).toBe('CREATE_TASK');
    if (plan.actions[0].kind === 'CREATE_TASK') {
      expect(plan.actions[0].durationMinutes).toBe(180);
      expect(plan.actions[0].priority).toBe('HIGH');
    }
  });

  it('parses busy window command as CLEAR_WINDOW with explicit range', () => {
    const plan = parseWithLocalNlp('Chiều mai 14h-17h bận đi làm thêm, dời hết lịch học', baseContext);
    expect(plan.actions[0].kind).toBe('CLEAR_WINDOW');
    if (plan.actions[0].kind === 'CLEAR_WINDOW') {
      const durationMin = (+new Date(plan.actions[0].endTimeIso) - +new Date(plan.actions[0].startTimeIso)) / 60_000;
      expect(durationMin).toBe(180);
    }
  });

  it('parses briefing command as BRIEFING', () => {
    const plan = parseWithLocalNlp('Hôm nay còn việc gì gấp không?', baseContext);
    expect(plan.actions[0]).toEqual({ kind: 'BRIEFING', scope: 'TODAY' });
  });

  it('parses Vietnamese exam shorthand "mai t thi lúc 7r sáng đó" as CREATE_PRIORITY_EVENT at 07:30-09:30 tomorrow', () => {
    const plan = parseWithLocalNlp('mai t thi lúc 7r sáng đó', baseContext);
    expect(plan.actions[0].kind).toBe('CREATE_PRIORITY_EVENT');
    if (plan.actions[0].kind === 'CREATE_PRIORITY_EVENT') {
      expect(plan.actions[0].startTimeIso).toBe('2026-12-26T00:30:00.000Z'); // 07:30 +07:00
      expect(plan.actions[0].endTimeIso).toBe('2026-12-26T02:30:00.000Z');   // 09:30 +07:00
      expect(plan.actions[0].title.toLowerCase()).toContain('thi');
    }
  });

  it('normalizes Vietnamese half-hour shorthand accurately without corrupting words', () => {
    expect(normalizeVietnameseTimeShorthand('Chiều mai tôi đi đá bóng từ 4r đến 6h')).toBe('Chiều mai tôi đi đá bóng từ 4h30 đến 6h');
    expect(normalizeVietnameseTimeShorthand('1r-3r chiều')).toBe('1h30-3h30 chiều');
    expect(normalizeVietnameseTimeShorthand('7 rưỡi sáng')).toBe('7h30 sáng');
    expect(normalizeVietnameseTimeShorthand('4ram và 3rd floor')).toBe('4ram và 3rd floor');
  });

  it('parses "Chiều mai tôi đi đá bóng từ 4r đến 6h" as 16:30–18:00 tomorrow', () => {
    const plan = parseWithLocalNlp('Chiều mai tôi đi đá bóng từ 4r đến 6h', baseContext);
    expect(plan.actions).toHaveLength(1);
    expect(plan.actions[0].kind).toBe('CREATE_PRIORITY_EVENT');
    if (plan.actions[0].kind === 'CREATE_PRIORITY_EVENT') {
      expect(plan.actions[0].startTimeIso).toBe('2026-12-26T09:30:00.000Z');
      expect(plan.actions[0].endTimeIso).toBe('2026-12-26T11:00:00.000Z');
    }
  });

  it('sends pre-normalized 4h30 text to Gemini so half-hour times are never rounded down', async () => {
    config.ai.geminiApiKey = 'fake-test-key';
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        candidates: [{
          content: {
            parts: [{
              text: JSON.stringify({
                actions: [{
                  kind: 'CREATE_PRIORITY_EVENT',
                  title: 'Đá bóng',
                  startTimeIso: '2026-12-26T16:30:00+07:00',
                  endTimeIso: '2026-12-26T18:00:00+07:00',
                  location: null,
                }],
                assistantReplyVi: 'Đã ghi nhận lịch đá bóng 16:30–18:00.',
                assistantReplyEn: 'Recorded football from 16:30 to 18:00.',
              }),
            }],
          },
        }],
      }),
    } as Response);

    const plan = await parseSecretaryCommand('Chiều mai tôi đi đá bóng từ 4r đến 6h', baseContext);
    const bodyArg = JSON.parse(String(fetchSpy.mock.calls[0]?.[1]?.body));
    expect(bodyArg.contents[0].parts[0].text).toContain('từ 4h30 đến 6h');
    expect(plan.actions[0].kind).toBe('CREATE_PRIORITY_EVENT');
    fetchSpy.mockRestore();
  });

  it('overrides lazy Gemini BRIEFING response when prompt is a concrete exam announcement', async () => {
    config.ai.geminiApiKey = 'fake-test-key';
    const lazyBriefingResponse = {
      candidates: [
        {
          content: {
            parts: [
              {
                text: JSON.stringify({
                  actions: [{ kind: 'BRIEFING', scope: 'TOMORROW' }],
                  assistantReplyVi: 'Tóm tắt lịch ngày mai.',
                  assistantReplyEn: 'Tomorrow summary.',
                }),
              },
            ],
          },
        },
      ],
    };
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
      ok: true,
      json: async () => lazyBriefingResponse,
    } as Response);

    const plan = await parseSecretaryCommand('mai t thi lúc 7r sáng đó', baseContext);
    expect(plan.actions[0].kind).toBe('CREATE_PRIORITY_EVENT');
    if (plan.actions[0].kind === 'CREATE_PRIORITY_EVENT') {
      expect(plan.actions[0].startTimeIso).toBe('2026-12-26T00:30:00.000Z');
    }
    fetchSpy.mockRestore();
  });

  it('infers priority accurately based on urgency keywords and deadline proximity', () => {
    const now = new Date('2026-12-25T10:00:00+07:00');
    expect(inferTaskPriority('Ôn thi CSDL', new Date(+now + 10 * 86_400_000), now, 60)).toBe('HIGH');
    expect(inferTaskPriority('Đọc thêm tài liệu', new Date(+now + 14 * 86_400_000), now, 60)).toBe('LOW');
    expect(inferTaskPriority('Làm slide nhóm', new Date(+now + 4 * 86_400_000), now, 60)).toBe('MEDIUM');
  });

  it('uses Gemini structured JSON when configured and falls back cleanly on error', async () => {
    config.ai.geminiApiKey = 'fake-test-key';
    const validResponse = {
      candidates: [
        {
          content: {
            parts: [
              {
                text: JSON.stringify({
                  actions: [
                    {
                      kind: 'CREATE_PRIORITY_EVENT',
                      title: 'Đi chơi Noel',
                      startTimeIso: '2026-12-25T19:00:00+07:00',
                      endTimeIso: '2026-12-25T22:00:00+07:00',
                      location: null,
                      reason: 'USER_TOP_PRIORITY',
                    },
                  ],
                  assistantReplyVi: 'Em đã chốt lịch đi chơi Noel cho bạn.',
                  assistantReplyEn: 'I scheduled your Christmas hangout.',
                }),
              },
            ],
          },
        },
      ],
    };

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
      ok: true,
      json: async () => validResponse,
    } as Response);

    const gemPlan = await parseSecretaryCommand('Tối nay đi chơi Noel', baseContext);
    expect(gemPlan.provider).toBe('GEMINI');
    expect(gemPlan.actions[0].kind).toBe('CREATE_PRIORITY_EVENT');
    expect(fetchSpy).toHaveBeenCalledOnce();

    fetchSpy.mockRejectedValueOnce(new Error('network timeout'));
    const fallbackPlan = await parseSecretaryCommand('Tối nay đi chơi Noel ưu tiên hàng đầu', baseContext);
    expect(fallbackPlan.provider).toBe('LOCAL_NLP');
    expect(fallbackPlan.actions[0].kind).toBe('CREATE_PRIORITY_EVENT');
    fetchSpy.mockRestore();
  });

  it('executes conflict recovery and returns Change Receipt + automationRunId without crashing on UED class conflicts', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-25T10:00:00+07:00'));
    try {
      mockDb.user.findUnique.mockResolvedValue({
        id: 'u1',
        name: 'SV Test',
        status: 'ACTIVE',
        role: 'STUDENT',
        timezone: 'Asia/Ho_Chi_Minh',
        travelMinutes: 15,
        activeStartTime: new Date('1970-01-01T07:00:00Z'),
        activeEndTime: new Date('1970-01-01T22:00:00Z'),
        breakStartTime: new Date('1970-01-01T11:30:00Z'),
        breakEndTime: new Date('1970-01-01T13:00:00Z'),
      });
      mockDb.event.findMany
        .mockResolvedValueOnce([]) // context
        .mockResolvedValueOnce([
          {
            title: 'Lập trình Web (UED)',
            startTime: new Date('2026-12-26T14:00:00+07:00'),
            endTime: new Date('2026-12-26T17:00:00+07:00'),
            location: 'A5.203',
            source: 'SCHOOL_PORTAL',
          },
        ]); // collision check
      mockDb.task.findMany.mockResolvedValue([]);

      const conflictReceipt = await executeSecretaryCommand('u1', 'Chiều mai 14h-17h bận đi làm thêm');
      expect(conflictReceipt.conflicts).toHaveLength(1);
      expect(conflictReceipt.conflicts[0].conflictingTitle).toBe('Lập trình Web (UED)');
      expect(conflictReceipt.createdEvents).toHaveLength(0);

      // Now test clean execution with a displaced AUTO study session
      mockDb.event.findMany.mockResolvedValueOnce([]).mockResolvedValueOnce([]);
      const movedStart = new Date('2026-12-26T14:00:00+07:00');
      const movedEnd = new Date('2026-12-26T15:30:00+07:00');
      mockResolveConflicts.mockResolvedValueOnce({
        movedBlocks: [{ id: 'b1', taskId: 't1', startTime: movedStart, endTime: movedEnd, location: 'Thư viện' }],
      });
      mockDb.event.create.mockResolvedValueOnce({
        id: 'ev1',
        title: 'Đi chơi Noel',
        startTime: movedStart,
        endTime: new Date('2026-12-26T17:00:00+07:00'),
        location: null,
      });
      mockAutoScheduleUser.mockResolvedValueOnce({
        id: 'run-ai-1',
        durationMs: 4,
        backtracks: 0,
        blocksCreated: 1,
        blocksMoved: 1,
        unscheduledCount: 0,
      });
      mockDb.task.findMany
        .mockResolvedValueOnce([]) // context
        .mockResolvedValueOnce([{ id: 't1', title: 'Ôn thi CSDL', isScheduled: true }]); // receipt hydrate
      mockDb.taskScheduleBlock.findMany.mockResolvedValueOnce([
        {
          taskId: 't1',
          startTime: new Date('2026-12-27T08:00:00+07:00'),
          endTime: new Date('2026-12-27T09:30:00+07:00'),
          location: 'Thư viện',
        },
      ]);

      const okReceipt = await executeSecretaryCommand('u1', 'Chiều mai 14h-17h đi chơi Noel ưu tiên hàng đầu');
      expect(okReceipt.createdEvents).toHaveLength(1);
      expect(okReceipt.movedSessions).toHaveLength(1);
      expect(okReceipt.automationRunId).toBe('run-ai-1');
      expect(okReceipt.cspStats?.durationMs).toBe(4);
    } finally {
      vi.useRealTimers();
    }
  });
});
