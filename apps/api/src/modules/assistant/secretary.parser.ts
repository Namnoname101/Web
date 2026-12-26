import { formatInTimeZone, fromZonedTime } from 'date-fns-tz';
import { z } from 'zod';
import { config } from '../../config.js';

export const secretaryActionSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('CREATE_PRIORITY_EVENT'),
    title: z.string().trim().min(1).max(200),
    startTimeIso: z.string().min(10),
    endTimeIso: z.string().min(10),
    location: z.string().trim().max(200).nullable().optional(),
    reason: z.string().trim().max(300).optional(),
  }),
  z.object({
    kind: z.literal('CREATE_TASK'),
    title: z.string().trim().min(1).max(200),
    deadlineIso: z.string().min(10),
    durationMinutes: z.number().int().min(15).max(1440),
    priority: z.enum(['HIGH', 'MEDIUM', 'LOW']),
    isSplittable: z.boolean().optional(),
    location: z.string().trim().max(200).nullable().optional(),
    notes: z.string().trim().max(1000).optional(),
  }),
  z.object({
    kind: z.literal('CLEAR_WINDOW'),
    title: z.string().trim().min(1).max(200),
    startTimeIso: z.string().min(10),
    endTimeIso: z.string().min(10),
  }),
  z.object({
    kind: z.literal('REOPTIMIZE_WEEK'),
  }),
  z.object({
    kind: z.literal('BRIEFING'),
    scope: z.enum(['TODAY', 'TOMORROW', 'WEEK']).default('TODAY'),
  }),
]);

export type SecretaryAction = z.infer<typeof secretaryActionSchema>;

export const geminiOutputSchema = z.object({
  actions: z.array(secretaryActionSchema).min(1).max(5),
  assistantReplyVi: z.string().trim().min(1).max(800),
  assistantReplyEn: z.string().trim().min(1).max(800),
});

export interface ParsedSecretaryPlan {
  actions: SecretaryAction[];
  assistantReplyVi: string;
  assistantReplyEn: string;
  provider: 'GEMINI' | 'LOCAL_NLP';
  model: string;
}

export interface SecretaryContext {
  now: Date;
  timezone: string;
  userName: string;
  activeStartTime: string;
  activeEndTime: string;
  breakStartTime: string;
  breakEndTime: string;
  upcomingEvents: Array<{
    title: string;
    startTime: string;
    endTime: string;
    eventType: string;
    source: string;
  }>;
  activeTasks: Array<{
    title: string;
    deadline: string;
    durationMinutes: number;
    priority: string;
    isScheduled: boolean;
  }>;
}

/**
 * Deterministic priority inference combining urgency keywords, time-to-deadline,
 * and remaining slack ratio so users don't have to manually classify priority.
 */
export function inferTaskPriority(
  title: string,
  deadline: Date,
  now: Date,
  durationMinutes = 60,
): 'HIGH' | 'MEDIUM' | 'LOW' {
  const normalized = title.toLowerCase();
  const urgentRe = /gấp|khẩn|ưu tiên|hàng đầu|thi\b|kiểm tra|bảo vệ|đồ án|nộp ngay|cuối kỳ|giữa kỳ|urgent|asap|exam|final|defense|critical/i;
  const lowRe = /thong thả|rảnh|từ từ|không gấp|đọc thêm|tham khảo|later|optional|low/i;

  if (urgentRe.test(normalized)) return 'HIGH';
  const remainingHours = (+deadline - +now) / 3_600_000;
  if (remainingHours <= 48) return 'HIGH';
  const durationHours = Math.max(0.25, durationMinutes / 60);
  if (remainingHours / durationHours <= 6) return 'HIGH';
  if (lowRe.test(normalized) || remainingHours > 240) return 'LOW';
  return 'MEDIUM';
}

function localDateParts(date: Date, timezone: string) {
  const dateStr = formatInTimeZone(date, timezone, 'yyyy-MM-dd');
  const [year, month, day] = dateStr.split('-').map(Number);
  const hour = Number(formatInTimeZone(date, timezone, 'H'));
  const minute = Number(formatInTimeZone(date, timezone, 'm'));
  const isoDay = Number(formatInTimeZone(date, timezone, 'i')); // 1=Mon .. 7=Sun
  return { dateStr, year, month, day, hour, minute, isoDay };
}

function makeZonedDate(year: number, month: number, day: number, hour: number, minute: number, timezone: string): Date {
  const pad = (n: number) => String(n).padStart(2, '0');
  return fromZonedTime(`${year}-${pad(month)}-${pad(day)}T${pad(hour)}:${pad(minute)}:00`, timezone);
}

function addDaysLocal(year: number, month: number, day: number, delta: number) {
  const d = new Date(Date.UTC(year, month - 1, day + delta));
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
}

function ceilToQuarterHour(date: Date, minBufferMinutes = 5): Date {
  const ms = 15 * 60_000;
  return new Date(Math.ceil((+date + minBufferMinutes * 60_000) / ms) * ms);
}

function extractDurationMinutes(text: string, defaultMinutes: number): number {
  const lower = text.toLowerCase();
  const hMatch = lower.match(/(\d+(?:[.,]\d+)?)\s*(?:tiếng|giờ|h\b|hours?|hrs?)/i);
  const mMatch = lower.match(/(\d+)\s*(?:phút|p\b|mins?|minutes?)/i);
  let total = 0;
  if (hMatch) {
    total += Math.round(Number(hMatch[1].replace(',', '.')) * 60);
  }
  if (mMatch) {
    const val = Number(mMatch[1]);
    // Avoid double-counting "19h30" minutes when matched as plain time.
    if (!hMatch || !lower.includes(`${hMatch[1]}h${mMatch[1]}`)) {
      total += val;
    }
  }
  if (total >= 15 && total <= 1440) return total;
  return defaultMinutes;
}

function adjustPeriodHour(hour: number, period?: string): number {
  if (!period) return hour;
  const p = period.toLowerCase();
  if ((p === 'chiều' || p === 'tối' || p === 'đêm') && hour >= 1 && hour < 12) {
    return hour + 12;
  }
  if (p === 'trưa' && hour >= 1 && hour <= 3) {
    return hour + 12;
  }
  return hour;
}

/**
 * Normalizes Vietnamese half-hour shorthand ("4r", "7 rưỡi", "1r-3r") into
 * unambiguous "4h30" / "7h30" / "1h30-3h30" before LLM or local NLP parsing.
 */
export function normalizeVietnameseTimeShorthand(input: string): string {
  return input.replace(
    /(^|[\s,(–—-])(2[0-3]|1?\d)\s*(?:rưỡi|r)(?=$|[\s.,!?;:\-–—)])/gi,
    '$1$2h30',
  );
}

function extractTimeRange(text: string): { startH: number; startM: number; endH: number; endM: number } | null {
  const lower = normalizeVietnameseTimeShorthand(text).toLowerCase();
  const clausePeriod = lower.match(/\b(sáng|trưa|chiều|tối|đêm)\b/i)?.[1];
  // Match "14h-17h", "14:30 - 17:00", "từ 19h đến 22h", "19h30 tới 21h", "4h30 đến 6h"
  const rangeMatch = lower.match(
    /(?:từ\s*)?(\d{1,2})\s*(?:(r\b|rưỡi)|(?:h|:|giờ)\s*(\d{1,2})?)\s*(sáng|trưa|chiều|tối|đêm)?\s*(?:-|–|—|đến|tới|to)\s*(\d{1,2})\s*(?:(r\b|rưỡi)|(?:h|:|giờ)\s*(\d{1,2})?)\s*(sáng|trưa|chiều|tối|đêm)?/i,
  );
  if (rangeMatch) {
    const inferredPeriod = rangeMatch[4] || rangeMatch[8] || clausePeriod;
    const startH = adjustPeriodHour(Number(rangeMatch[1]), inferredPeriod);
    const startM = rangeMatch[2] ? 30 : Number(rangeMatch[3] || '0');
    const endH = adjustPeriodHour(Number(rangeMatch[5]), rangeMatch[8] || rangeMatch[4] || clausePeriod);
    const endM = rangeMatch[6] ? 30 : Number(rangeMatch[7] || '0');
    if (startH <= 23 && endH <= 23 && startM < 60 && endM < 60) {
      return { startH, startM, endH, endM };
    }
  }
  // Match Vietnamese half-hour shorthand: "7r sáng", "7 rưỡi", "2r chiều", "8r tối", "lúc 7r"
  const halfMatch = lower.match(/(?:lúc|vào|at)?\s*\b(\d{1,2})\s*(?:r\b|rưỡi)\s*(sáng|trưa|chiều|tối|đêm)?/i);
  if (halfMatch) {
    const startH = adjustPeriodHour(Number(halfMatch[1]), halfMatch[2] || clausePeriod);
    if (startH <= 23) {
      return { startH, startM: 30, endH: Math.min(23, startH + 2), endM: 30 };
    }
  }
  // Single time: "lúc 20h", "20:30", "7h30 sáng"
  const singleMatch = lower.match(/(?:lúc|vào|at)\s*(\d{1,2})\s*(?:h|:|giờ)\s*(\d{1,2})?\s*(sáng|trưa|chiều|tối|đêm)?/i)
    || lower.match(/\b(\d{1,2})\s*(?:h|:|giờ)\s*(\d{1,2})?\s*(sáng|trưa|chiều|tối|đêm)\b/i);
  if (singleMatch) {
    const startH = adjustPeriodHour(Number(singleMatch[1]), singleMatch[3] || clausePeriod);
    const startM = Number(singleMatch[2] || '0');
    if (startH <= 23 && startM < 60) {
      return { startH, startM, endH: Math.min(23, startH + 2), endM: startM };
    }
  }
  return null;
}

function resolveTargetDate(text: string, now: Date, timezone: string): { year: number; month: number; day: number; explicitDay: boolean } {
  const lower = text.toLowerCase();
  const parts = localDateParts(now, timezone);

  // Explicit dd/mm
  const dm = lower.match(/\b(\d{1,2})\/(\d{1,2})\b/);
  if (dm) {
    const d = Number(dm[1]);
    const m = Number(dm[2]);
    if (d >= 1 && d <= 31 && m >= 1 && m <= 12) {
      const candidateYear = m < parts.month || (m === parts.month && d < parts.day) ? parts.year + 1 : parts.year;
      return { year: candidateYear, month: m, day: d, explicitDay: true };
    }
  }

  if (/\b(?:ngày\s*)?mốt\b|day after tomorrow/i.test(lower)) {
    return { ...addDaysLocal(parts.year, parts.month, parts.day, 2), explicitDay: true };
  }
  if (/\b(?:sáng|trưa|chiều|tối|đêm|ngày)?\s*mai\b|tomorrow/i.test(lower)) {
    return { ...addDaysLocal(parts.year, parts.month, parts.day, 1), explicitDay: true };
  }
  if (/\b(?:hôm|tối|sáng|trưa|chiều|đêm)\s*nay\b|tonight|today/i.test(lower)) {
    return { year: parts.year, month: parts.month, day: parts.day, explicitDay: true };
  }

  // Vietnamese weekdays: "thứ 2".."thứ 7", "thứ hai".."thứ bảy", "chủ nhật" / "cn"
  const weekdayMap: Array<[RegExp, number]> = [
    [/thứ\s*(?:2|hai)\b|monday/i, 1],
    [/thứ\s*(?:3|ba)\b|tuesday/i, 2],
    [/thứ\s*(?:4|tư|bốn)\b|wednesday/i, 3],
    [/thứ\s*(?:5|năm)\b|thursday/i, 4],
    [/thứ\s*(?:6|sáu)\b|friday/i, 5],
    [/thứ\s*(?:7|bảy)\b|saturday/i, 6],
    [/chủ\s*nhật\b|\bcn\b|sunday/i, 7],
  ];
  for (const [regex, isoTarget] of weekdayMap) {
    if (regex.test(lower)) {
      let delta = isoTarget - parts.isoDay;
      if (delta <= 0) delta += 7;
      if (/tuần\s*sau|next\s*week/i.test(lower) && delta < 7) delta += 7;
      return { ...addDaysLocal(parts.year, parts.month, parts.day, delta), explicitDay: true };
    }
  }

  return { year: parts.year, month: parts.month, day: parts.day, explicitDay: false };
}

function cleanEventTitle(raw: string, fallback: string): string {
  const cleaned = ` ${raw} `
    .replace(/(?:^|\s)(?:ngày\s*mai|ngày\s*mốt|hôm\s*nay|tối\s*nay|sáng\s*nay|trưa\s*nay|chiều\s*nay|đêm\s*nay|tối\s*mai|sáng\s*mai|trưa\s*mai|chiều\s*mai|đêm\s*mai|mai|thứ\s*[2-7]|chủ\s*nhật|tuần\s*sau)(?=\s|$)/gi, ' ')
    .replace(/(?:^|\s)(?:tôi|tao|mình|em|tớ|t)(?:\s+(?:sẽ|muốn|cần|có|định|bị|phải))?(?=\s|$)/gi, ' ')
    .replace(/(?:^|\s)(?:lúc|vào\s*lúc|vào)\s*\d{1,2}\s*(?:r\b|rưỡi|(?:h|:|giờ)\s*\d{0,2})(?:\s*(?:sáng|trưa|chiều|tối|đêm))?(?=\s|$)/gi, ' ')
    .replace(/(?:^|\s)(?:sáng|trưa|chiều|tối|đêm)(?:\s+(?:đó|này|nay|mai))?(?=\s|$)/gi, ' ')
    .replace(/(?:^|\s)(?:ưu tiên hàng đầu|ưu tiên cao nhất|quan trọng lắm|gấp lắm|làm gấp|giúp tao|giúp mình|giúp em|được không|nha|nhé|nghe|đi|giúp|với|hộ|luôn|đó|không)(?=\s|[,.!?]|$)/gi, ' ')
    .replace(/(?:từ\s*)?\d{1,2}\s*(?:h|:|giờ)\s*\d{0,2}\s*(?:-|–|—|đến|tới|to)\s*\d{1,2}\s*(?:h|:|giờ)\s*\d{0,2}/gi, ' ')
    .replace(/(?:cần|khoảng|trong)\s*\d+(?:[.,]\d+)?\s*(?:tiếng|giờ|phút|h\b)/gi, ' ')
    .replace(/[,.;!?]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();

  if (cleaned.length < 2) return fallback;
  return cleaned.charAt(0).toUpperCase() + cleaned.slice(1).slice(0, 119);
}

const EXPLICIT_BRIEFING_QUERY_RE = /(?:tóm tắt|tổng hợp|lịch\s*(?:hôm nay|ngày mai|tuần này)\s*(?:có gì|thế nào|sao|\?)|có\s*(?:lịch|việc)\s*gì|còn\s*(?:việc|lịch|gì)(?:\s+gì)?\s*(?:gấp|không|cần làm)|briefing|summary|what.*schedule)/i;

/**
 * Deterministic Vietnamese + English fallback parser so scheduling never breaks
 * even if the AI provider is unconfigured, offline, or rate-limited.
 */
export function parseWithLocalNlp(prompt: string, context: SecretaryContext): ParsedSecretaryPlan {
  const text = normalizeVietnameseTimeShorthand(prompt.trim());
  const lower = text.toLowerCase();
  const tz = context.timezone || 'Asia/Ho_Chi_Minh';
  const nowParts = localDateParts(context.now, tz);

  const targetDate = resolveTargetDate(text, context.now, tz);
  const explicitRange = extractTimeRange(text);

  const hasStudyPrepWord = /(?:ôn\s*thi|học\s*ôn|chuẩn\s*bị\s*thi)/i.test(lower);
  const hasExamEventWord = !hasStudyPrepWord && /\b(?:đi\s*)?(?:thi|kiểm tra|vấn đáp|bảo vệ|exam|test)\b/i.test(lower);
  const hasReoptimizeWord = /(?:tối ưu|xếp lại|sắp xếp lại|reoptimize|re-?schedule all)/i.test(lower);
  const hasTaskWord = hasStudyPrepWord || /(?:nộp|bài tập|bài lớn|deadline|đồ án|tiểu luận|báo cáo|học bài|thuyết trình|project|assignment|homework|essay|report)/i.test(lower);
  const hasBusyWord = /(?:bận|đột xuất|dời\s*(?:hết\s*)?lịch|nghỉ ngơi|bị ốm|mệt|không học được|busy|unavailable|clear)/i.test(lower);
  const hasEventWord = /(?:đi chơi|noel|giáng sinh|hẹn|sinh nhật|họp|đám cưới|tiệc|cà phê|cafe|xem phim|du lịch|gặp bạn|đá bóng|chơi thể thao|gym|bơi|chạy bộ|party|dinner|date|meeting|hangout|christmas|football|soccer)/i.test(lower);

  // 1. Briefing intent — NEVER swallow concrete exams, events, busy windows, or tasks.
  if (
    EXPLICIT_BRIEFING_QUERY_RE.test(lower)
    && !hasEventWord
    && !hasExamEventWord
    && !hasBusyWord
    && !hasTaskWord
    && !explicitRange
  ) {
    const scope: 'TODAY' | 'TOMORROW' | 'WEEK' = /tuần|week/i.test(lower)
      ? 'WEEK'
      : /\bmai\b|tomorrow/i.test(lower)
        ? 'TOMORROW'
        : 'TODAY';
    return {
      actions: [{ kind: 'BRIEFING', scope }],
      assistantReplyVi: 'Tổng hợp lịch trình và các công việc cần ưu tiên.',
      assistantReplyEn: 'Summary of your schedule and priority tasks.',
      provider: 'LOCAL_NLP',
      model: 'vietnamese-nlp-v1',
    };
  }

  if (hasReoptimizeWord && !hasTaskWord && !hasBusyWord && !hasEventWord && !hasExamEventWord) {
    return {
      actions: [{ kind: 'REOPTIMIZE_WEEK' }],
      assistantReplyVi: 'Đã kích hoạt tối ưu lại toàn bộ lịch trình.',
      assistantReplyEn: 'Triggered a full schedule optimization.',
      provider: 'LOCAL_NLP',
      model: 'vietnamese-nlp-v1',
    };
  }

  // Helper for resolving start/end window while ensuring "tối nay" never schedules in the past.
  const buildEventWindow = (defaultStartH: number, defaultDurationMin: number) => {
    let start: Date;
    let end: Date;
    if (explicitRange) {
      start = makeZonedDate(targetDate.year, targetDate.month, targetDate.day, explicitRange.startH, explicitRange.startM, tz);
      end = makeZonedDate(targetDate.year, targetDate.month, targetDate.day, explicitRange.endH, explicitRange.endM, tz);
      if (+end <= +start) end = new Date(+start + 60 * 60_000);
    } else {
      const durationMin = extractDurationMinutes(text, defaultDurationMin);
      start = makeZonedDate(targetDate.year, targetDate.month, targetDate.day, defaultStartH, 0, tz);
      end = new Date(+start + durationMin * 60_000);
    }

    const isToday = targetDate.year === nowParts.year && targetDate.month === nowParts.month && targetDate.day === nowParts.day;
    if (isToday && +start < +context.now) {
      const durMs = Math.max(60 * 60_000, +end - +start);
      start = ceilToQuarterHour(context.now, 5);
      const endOfDay = makeZonedDate(targetDate.year, targetDate.month, targetDate.day, 23, 45, tz);
      end = new Date(Math.min(+start + durMs, +endOfDay));
      if (+end <= +start) {
        start = makeZonedDate(nowParts.year, nowParts.month, nowParts.day, 23, 0, tz);
        end = makeZonedDate(nowParts.year, nowParts.month, nowParts.day, 23, 55, tz);
      }
    }
    return { start, end };
  };

  // 2. Priority Event intent (exams, outings, Noel, appointments)
  if (hasExamEventWord || hasEventWord || (!hasTaskWord && !hasBusyWord && /(?:ưu tiên hàng đầu|ưu tiên cao nhất)/i.test(lower))) {
    let defaultStartH = 19;
    let defaultDur = 180;
    if (hasExamEventWord) {
      defaultDur = 120;
      if (/sáng/i.test(lower)) defaultStartH = 7;
      else if (/chiều/i.test(lower)) defaultStartH = 13;
      else if (/tối/i.test(lower)) defaultStartH = 18;
      else defaultStartH = 8;
    } else if (/sáng/i.test(lower)) { defaultStartH = 8; defaultDur = 120; }
    else if (/trưa/i.test(lower)) { defaultStartH = 11; defaultDur = 90; }
    else if (/chiều/i.test(lower)) { defaultStartH = 14; defaultDur = 150; }
    else if (/tối|đêm|noel|giáng sinh|dinner|tonight/i.test(lower)) { defaultStartH = 19; defaultDur = 180; }

    const { start, end } = buildEventWindow(defaultStartH, defaultDur);
    let title = cleanEventTitle(text, hasExamEventWord ? 'Lịch thi' : 'Sự kiện ưu tiên');
    if (hasExamEventWord && /^(?:thi|đi thi|kiểm tra)$/i.test(title)) {
      title = 'Lịch thi';
    } else if (/noel|giáng sinh/i.test(lower) && !/noel|giáng sinh/i.test(title)) {
      title = 'Đi chơi Noel';
    } else if (/^đi chơi noel/i.test(title)) {
      title = 'Đi chơi Noel';
    }
    const labelStart = formatInTimeZone(start, tz, 'HH:mm');
    const labelEnd = formatInTimeZone(end, tz, 'HH:mm');
    const labelDate = formatInTimeZone(start, tz, 'dd/MM');

    return {
      actions: [{
        kind: 'CREATE_PRIORITY_EVENT',
        title,
        startTimeIso: start.toISOString(),
        endTimeIso: end.toISOString(),
        reason: hasExamEventWord ? 'EXAM_TOP_PRIORITY' : (/ưu tiên|quan trọng|gấp/i.test(lower) ? 'USER_TOP_PRIORITY' : 'USER_REQUESTED'),
      }],
      assistantReplyVi: `Đã chốt lịch “${title}” (${labelStart}–${labelEnd} ngày ${labelDate}) và tự động xử lý xung đột.`,
      assistantReplyEn: `Scheduled “${title}” (${labelStart}–${labelEnd} on ${labelDate}) and resolved conflicts automatically.`,
      provider: 'LOCAL_NLP',
      model: 'vietnamese-nlp-v1',
    };
  }

  // 3. Busy / clear window intent
  if (hasBusyWord) {
    let defaultStartH = 14;
    if (/sáng/i.test(lower)) defaultStartH = 8;
    else if (/trưa/i.test(lower)) defaultStartH = 11;
    else if (/tối|đêm/i.test(lower)) defaultStartH = 18;

    const { start, end } = buildEventWindow(defaultStartH, 180);
    const title = cleanEventTitle(
      text.replace(/dời\s*(?:hết\s*)?(?:lịch|buổi).*$/i, ''),
      'Khung giờ bận',
    );
    const labelStart = formatInTimeZone(start, tz, 'HH:mm');
    const labelEnd = formatInTimeZone(end, tz, 'HH:mm');
    const labelDate = formatInTimeZone(start, tz, 'dd/MM');

    return {
      actions: [{
        kind: 'CLEAR_WINDOW',
        title,
        startTimeIso: start.toISOString(),
        endTimeIso: end.toISOString(),
      }],
      assistantReplyVi: `Đã khóa khung giờ bận “${title}” (${labelStart}–${labelEnd} ngày ${labelDate}) và tự động dời các phiên tự học bị trùng.`,
      assistantReplyEn: `Blocked “${title}” (${labelStart}–${labelEnd} on ${labelDate}) and automatically moved conflicting study sessions.`,
      provider: 'LOCAL_NLP',
      model: 'vietnamese-nlp-v1',
    };
  }

  // 4. Task intent
  const durationMinutes = extractDurationMinutes(text, 90);
  const deadlineDay = targetDate.explicitDay
    ? targetDate
    : addDaysLocal(nowParts.year, nowParts.month, nowParts.day, 2);
  let deadline = makeZonedDate(deadlineDay.year, deadlineDay.month, deadlineDay.day, explicitRange?.startH ?? 21, explicitRange?.startM ?? 0, tz);
  if (+deadline <= +context.now) {
    deadline = new Date(+ceilToQuarterHour(context.now, 60) + durationMinutes * 60_000);
  }
  const priority = inferTaskPriority(text, deadline, context.now, durationMinutes);
  const title = cleanEventTitle(
    text.replace(/^(?:hãy|vui lòng|giúp\s*\w+)?\s*(?:tạo|thêm|nhắc)?\s*/i, ''),
    'Nhiệm vụ học tập mới',
  );
  const deadlineLabel = formatInTimeZone(deadline, tz, 'dd/MM HH:mm');

  return {
    actions: [{
      kind: 'CREATE_TASK',
      title,
      deadlineIso: deadline.toISOString(),
      durationMinutes,
      priority,
      isSplittable: true,
    }],
    assistantReplyVi: `Đã tạo công việc “${title}” (${durationMinutes} phút, ưu tiên ${priority === 'HIGH' ? 'Cao' : priority === 'LOW' ? 'Thấp' : 'Trung bình'}, hạn ${deadlineLabel}) và kích hoạt xếp lịch tự động.`,
    assistantReplyEn: `Created task “${title}” (${durationMinutes} min, ${priority} priority, due ${deadlineLabel}) and triggered auto-scheduling.`,
    provider: 'LOCAL_NLP',
    model: 'vietnamese-nlp-v1',
  };
}

function buildGeminiSystemPrompt(context: SecretaryContext): string {
  const nowLocal = formatInTimeZone(context.now, context.timezone, "EEEE, yyyy-MM-dd HH:mm:ss (XXX)");
  const eventsText = context.upcomingEvents.length
    ? context.upcomingEvents.map(e => `- [${e.source}/${e.eventType}] ${e.title}: ${formatInTimeZone(new Date(e.startTime), context.timezone, 'yyyy-MM-dd HH:mm')} -> ${formatInTimeZone(new Date(e.endTime), context.timezone, 'HH:mm')}`).join('\n')
    : '(chưa có sự kiện)';
  const tasksText = context.activeTasks.length
    ? context.activeTasks.map(t => `- [${t.priority}${t.isScheduled ? '/SCHEDULED' : '/UNSCHEDULED'}] ${t.title} (${t.durationMinutes}m, hạn ${formatInTimeZone(new Date(t.deadline), context.timezone, 'yyyy-MM-dd HH:mm')})`).join('\n')
    : '(chưa có công việc)';

  return [
    `Bạn là bộ phân tích lệnh lịch trình tự động của SchedUED (ĐH Sư phạm - ĐH Đà Nẵng).`,
    `Trả lời ngắn gọn, chuyên nghiệp, trung lập theo phong cách phần mềm học thuật (KHÔNG xưng 'em'/'dạ', KHÔNG dùng emoji).`,
    `Người dùng: ${context.userName}.`,
    `Thời điểm HIỆN TẠI (${context.timezone}): ${nowLocal} (ISO UTC: ${context.now.toISOString()}).`,
    `Giờ sinh hoạt: ${context.activeStartTime}–${context.activeEndTime}, giờ nghỉ: ${context.breakStartTime}–${context.breakEndTime}.`,
    ``,
    `Lịch sắp tới (7 ngày):`,
    eventsText,
    ``,
    `Công việc đang mở:`,
    tasksText,
    ``,
    `NHIỆM VỤ: Phân tích yêu cầu tự nhiên tiếng Việt/Anh của sinh viên thành JSON ĐÚNG cấu trúc sau (chỉ trả JSON thuần, không markdown):`,
    `{`,
    `  "actions": [ ... ],`,
    `  "assistantReplyVi": "Câu thông báo ngắn gọn, chuyên nghiệp (tiếng Việt, không xưng em/dạ)",`,
    `  "assistantReplyEn": "Concise neutral system reply (English)"`,
    `}`,
    ``,
    `Các loại action hợp lệ:`,
    `1) { "kind": "CREATE_PRIORITY_EVENT", "title": "...", "startTimeIso": "<ISO-8601 có múi giờ +07:00 hoặc Z>", "endTimeIso": "<ISO-8601>", "location": null, "reason": "USER_TOP_PRIORITY" }`,
    `   - Dùng cho lịch thi/kiểm tra (vd: "mai t thi lúc 7r sáng đó"), đi chơi, Noel, sinh nhật, hẹn, họp, việc cá nhân ưu tiên cao.`,
    `2) { "kind": "CLEAR_WINDOW", "title": "...", "startTimeIso": "<ISO-8601>", "endTimeIso": "<ISO-8601>" }`,
    `   - Dùng khi người dùng báo bận/đột xuất/dời hết lịch học trong 1 khung giờ.`,
    `3) { "kind": "CREATE_TASK", "title": "...", "deadlineIso": "<ISO-8601>", "durationMinutes": 90, "priority": "HIGH" | "MEDIUM" | "LOW", "isSplittable": true, "location": null, "notes": "" }`,
    `   - Dùng cho bài tập, nộp báo cáo, đồ án, ôn thi. Tự suy luận mức priority ("HIGH" nếu gấp/thi/đồ án/<=48h).`,
    `4) { "kind": "REOPTIMIZE_WEEK" } — dùng khi chỉ yêu cầu tối ưu/xếp lại toàn bộ lịch.`,
    `5) { "kind": "BRIEFING", "scope": "TODAY" | "TOMORROW" | "WEEK" }`,
    `   - CHỈ dùng BRIEFING khi người dùng HỎI xem lịch/tóm tắt ("hôm nay có gì?", "tóm tắt lịch", "còn việc gấp không?").`,
    `   - TUYỆT ĐỐI KHÔNG dùng BRIEFING khi người dùng thông báo lịch thi, đi chơi, bận hay bài tập mới — kể cả khi khung giờ đó đã có lịch trùng (vẫn xuất CREATE_PRIORITY_EVENT để động cơ kiểm tra xung đột/CSP xử lý chính xác!).`,
    ``,
    `QUY ƯỚC VIẾT TẮT TIẾNG VIỆT:`,
    `- "4r" / "4 rưỡi" / "4h30" = :30 (KHÔNG làm tròn về :00!); "7r" = 07:30; "2r chiều" = 14:30; "8r tối" = 20:30; "t" = tôi; "k"/"ko" = không.`,
    ``,
    `QUY TẮC THỜI GIAN BẮT BUỘC:`,
    `- Với "tối nay" mà giờ hiện tại >= 19:00: BẮT ĐẦU từ thời điểm hiện tại làm tròn lên 15 phút (KHÔNG ĐƯỢC chọn giờ đã qua!), kéo dài 2–3 tiếng (tối đa 23:45).`,
    `- Với ngày mai / thứ 2..CN / dd/mm: tính chính xác dựa trên ngày hiện tại ${nowLocal}.`,
    `- "startTimeIso" và "endTimeIso" luôn phải có múi giờ +07:00 (ví dụ 2026-12-26T07:30:00+07:00) và endTimeIso > startTimeIso.`,
    `- KHÔNG tự bịa khung giờ tự học — thuật toán CSP của hệ thống sẽ tự xếp sau khi nhận JSON của bạn.`,
  ].join('\n');
}

export async function parseWithGemini(prompt: string, context: SecretaryContext): Promise<ParsedSecretaryPlan> {
  const apiKey = config.ai.geminiApiKey.trim();
  const model = config.ai.geminiModel || 'gemini-2.5-flash';
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY_NOT_CONFIGURED');
  }

  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(2000, config.ai.timeoutMs));
  try {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({
        systemInstruction: {
          parts: [{ text: buildGeminiSystemPrompt(context) }],
        },
        contents: [
          {
            role: 'user',
            parts: [{ text: normalizeVietnameseTimeShorthand(prompt.trim()) }],
          },
        ],
        generationConfig: {
          temperature: 0.15,
          responseMimeType: 'application/json',
        },
      }),
    });

    if (!response.ok) {
      throw new Error(`GEMINI_HTTP_${response.status}`);
    }

    const payload = await response.json() as {
      candidates?: Array<{
        content?: { parts?: Array<{ text?: string }> };
      }>;
    };
    const rawText = payload?.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
    if (!rawText) throw new Error('GEMINI_EMPTY_RESPONSE');

    const jsonText = rawText.replace(/^```json\s*/i, '').replace(/```$/i, '').trim();
    const parsed = geminiOutputSchema.parse(JSON.parse(jsonText));
    return {
      ...parsed,
      provider: 'GEMINI',
      model,
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function parseSecretaryCommand(prompt: string, context: SecretaryContext): Promise<ParsedSecretaryPlan> {
  if (config.ai.geminiApiKey.trim()) {
    try {
      const geminiPlan = await parseWithGemini(prompt, context);
      // Anti-lazy-BRIEFING guard: if Gemini swallowed a concrete exam/event/task statement into BRIEFING,
      // defer to the deterministic Vietnamese parser so conflict checks & CSP still run accurately.
      const onlyBriefing = geminiPlan.actions.length > 0 && geminiPlan.actions.every(a => a.kind === 'BRIEFING');
      if (onlyBriefing && !EXPLICIT_BRIEFING_QUERY_RE.test(prompt.trim().toLowerCase())) {
        const localPlan = parseWithLocalNlp(prompt, context);
        if (localPlan.actions.some(a => a.kind !== 'BRIEFING')) {
          return localPlan;
        }
      }
      return geminiPlan;
    } catch (err) {
      console.warn('[ai-secretary] Gemini unavailable, falling back to local NLP:', err instanceof Error ? err.message : 'UNKNOWN');
    }
  }
  return parseWithLocalNlp(prompt, context);
}
