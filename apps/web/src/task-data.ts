import { dayStart, localDay, minutes, shiftDay, timeSetting, toInput, toInstant } from './lib';
import type { CalendarEvent, Locale, ScheduleBlock, Task, TaskBlocksResponse, User } from './types';

export const isActiveTask = (task: Task) => task.status === 'PENDING' || task.status === 'IN_PROGRESS';
export type TaskFilter = 'active' | 'scheduled' | 'COMPLETED' | 'all';

export interface SmartPriorityResult {
  priority: 'HIGH' | 'MEDIUM' | 'LOW';
  reasonVi: string;
  reasonEn: string;
}

export interface FeasibilityResult {
  status: 'COMFORTABLE' | 'TIGHT' | 'OVERLOADED';
  freeMinutes: number;
  neededMinutes: number;
  deficitMinutes: number;
}

export interface CoursePrompt {
  courseTitle: string;
  nextClassStart: string;
  deadlineInput: string;
  prefillTitleVi: string;
  prefillTitleEn: string;
}

export interface MilestoneDraft {
  title: string;
  durationMinutes: number;
  deadline: string;
}

/**
 * Infers task priority from urgency keywords, deadline proximity, and slack ratio.
 * Keeps users from having to classify priority manually on every task.
 */
export function inferSmartPriority(
  title: string,
  deadlineMs: number,
  now: number,
  durationMinutes = 60,
): SmartPriorityResult {
  const normalized = title.toLowerCase();
  const urgentRe = /gấp|khẩn|ưu tiên|thi\b|kiểm tra|bảo vệ|đồ án|nộp ngay|cuối kỳ|giữa kỳ|urgent|exam|defense|critical/i;
  const lowRe = /thong thả|rảnh|từ từ|đọc thêm|tham khảo|later|optional/i;

  if (urgentRe.test(normalized)) {
    return { priority: 'HIGH', reasonVi: 'Có từ khóa quan trọng / gấp', reasonEn: 'Urgent or exam keyword' };
  }
  const remainingHours = (deadlineMs - now) / 3_600_000;
  if (Number.isFinite(remainingHours) && remainingHours <= 48) {
    return { priority: 'HIGH', reasonVi: 'Hạn trong 48 giờ tới', reasonEn: 'Due within 48 hours' };
  }
  const durationHours = Math.max(0.25, durationMinutes / 60);
  if (Number.isFinite(remainingHours) && remainingHours > 0 && remainingHours / durationHours <= 6) {
    return { priority: 'HIGH', reasonVi: 'Quỹ thời gian khá sát', reasonEn: 'Tight time slack' };
  }
  if (lowRe.test(normalized)) {
    return { priority: 'LOW', reasonVi: 'Công việc không gấp', reasonEn: 'Marked as non-urgent' };
  }
  if (Number.isFinite(remainingHours) && remainingHours > 240) {
    return { priority: 'LOW', reasonVi: 'Còn hơn 10 ngày', reasonEn: 'More than 10 days left' };
  }
  return { priority: 'MEDIUM', reasonVi: 'Tiến độ tiêu chuẩn', reasonEn: 'Standard deadline window' };
}

/** Suggests a realistic starting duration based on common academic task keywords. */
export function suggestDurationMinutes(title: string): number {
  const normalized = title.toLowerCase();
  if (/đồ án|tiểu luận|báo cáo|bài tập lớn|project|thesis/i.test(normalized)) return 180;
  if (/ôn thi|thuyết trình|slide|lab|thực hành|exam/i.test(normalized)) return 120;
  if (/đọc|xem|tóm tắt|note|review/i.test(normalized)) return 45;
  return 60;
}

function parseWallMinutes(value: string): number {
  const [h, m] = timeSetting(value).split(':').map(Number);
  return (h || 0) * 60 + (m || 0);
}

/**
 * Computes approximate free study minutes between now and deadlineMs (capped to 14 days),
 * subtracting active events, scheduled study blocks (with travel buffer), and user break hours.
 */
export function estimateFeasibility(
  user: Pick<User, 'timezone' | 'activeStartTime' | 'activeEndTime' | 'breakStartTime' | 'breakEndTime' | 'travelMinutes'>,
  events: CalendarEvent[],
  blocks: ScheduleBlock[],
  now: number,
  deadlineMs: number,
  durationMinutes: number,
  excludeTaskId?: string,
): FeasibilityResult {
  const needed = Math.max(15, Math.round(durationMinutes || 0));
  if (!Number.isFinite(deadlineMs) || deadlineMs <= now) {
    return { status: 'OVERLOADED', freeMinutes: 0, neededMinutes: needed, deficitMinutes: needed };
  }

  const horizonEnd = Math.min(deadlineMs, now + 14 * 86_400_000);
  const tz = user.timezone || 'Asia/Ho_Chi_Minh';
  const activeStartMin = parseWallMinutes(user.activeStartTime);
  const activeEndMin = parseWallMinutes(user.activeEndTime);
  const breakStartMin = parseWallMinutes(user.breakStartTime);
  const breakEndMin = parseWallMinutes(user.breakEndTime);
  const padMs = Math.max(0, user.travelMinutes || 0) * 60_000;

  const busyIntervals: Array<[number, number]> = [];
  for (const ev of events) {
    if (ev.status === 'CANCELLED') continue;
    const s = Date.parse(ev.startTime) - padMs;
    const e = Date.parse(ev.endTime) + padMs;
    if (e > now && s < horizonEnd) busyIntervals.push([s, e]);
  }
  for (const blk of blocks) {
    if (blk.status === 'CANCELLED') continue;
    if (excludeTaskId && blk.taskId === excludeTaskId) continue;
    const s = Date.parse(blk.startTime) - padMs;
    const e = Date.parse(blk.endTime) + padMs;
    if (e > now && s < horizonEnd) busyIntervals.push([s, e]);
  }

  // Merge overlapping busy intervals so overlapping events/blocks are never double-subtracted.
  const subtractIntervals = (windowStart: number, windowEnd: number, extra: Array<[number, number]>): number => {
    const clipped: Array<[number, number]> = [];
    for (const [s, e] of [...busyIntervals, ...extra]) {
      const cs = Math.max(windowStart, s);
      const ce = Math.min(windowEnd, e);
      if (ce > cs) clipped.push([cs, ce]);
    }
    clipped.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    let busyMs = 0;
    let curStart = -1;
    let curEnd = -1;
    for (const [s, e] of clipped) {
      if (s > curEnd) {
        if (curEnd > curStart) busyMs += curEnd - curStart;
        curStart = s;
        curEnd = e;
      } else {
        curEnd = Math.max(curEnd, e);
      }
    }
    if (curEnd > curStart) busyMs += curEnd - curStart;
    return Math.max(0, windowEnd - windowStart - busyMs) / 60_000;
  };

  let freeMinutes = 0;
  let day = localDay(tz, now);
  const lastDay = localDay(tz, horizonEnd);
  for (let guard = 0; guard < 16; guard++) {
    const dayStartMs = Date.parse(dayStart(day, tz));
    const winStart = Math.max(now, dayStartMs + activeStartMin * 60_000);
    const winEnd = Math.min(horizonEnd, dayStartMs + activeEndMin * 60_000);
    if (winEnd > winStart) {
      const breakInterval: Array<[number, number]> = breakEndMin > breakStartMin
        ? [[dayStartMs + breakStartMin * 60_000, dayStartMs + breakEndMin * 60_000]]
        : [];
      freeMinutes += subtractIntervals(winStart, winEnd, breakInterval);
    }
    if (day === lastDay) break;
    day = shiftDay(day, 1);
  }

  const roundedFree = Math.round(freeMinutes);
  const deficit = Math.max(0, needed - roundedFree);
  const status: FeasibilityResult['status'] = roundedFree < needed
    ? 'OVERLOADED'
    : roundedFree < Math.round(needed * 1.5)
      ? 'TIGHT'
      : 'COMFORTABLE';

  return { status, freeMinutes: roundedFree, neededMinutes: needed, deficitMinutes: deficit };
}

/** Extracts up to 3 distinct upcoming classes in the next 7 days to offer 1-click study prep tasks. */
export function extractUpcomingCoursePrompts(
  events: CalendarEvent[],
  now: number,
  timezone: string,
): CoursePrompt[] {
  const limitMs = now + 7 * 86_400_000;
  const seen = new Set<string>();
  const prompts: CoursePrompt[] = [];

  const sorted = [...events]
    .filter(ev => ev.status !== 'CANCELLED' && (ev.eventType === 'CLASS' || ev.source === 'SCHOOL_PORTAL'))
    .map(ev => ({ ev, startMs: Date.parse(ev.startTime) }))
    .filter(entry => entry.startMs > now + 30 * 60_000 && entry.startMs <= limitMs)
    .sort((a, b) => a.startMs - b.startMs);

  for (const { ev, startMs } of sorted) {
    const key = ev.title.trim().toLocaleLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    prompts.push({
      courseTitle: ev.title.trim(),
      nextClassStart: ev.startTime,
      deadlineInput: toInput(new Date(startMs).toISOString(), timezone),
      prefillTitleVi: `Ôn bài trước buổi ${ev.title.trim()}`,
      prefillTitleEn: `Prepare for ${ev.title.trim()}`,
    });
    if (prompts.length >= 3) break;
  }
  return prompts;
}

/** Splits a large task (>= 180 min) into 3 progressive milestones before its final deadline. */
export function buildMilestoneBreakdown(
  title: string,
  deadlineIso: string,
  now: number,
  totalMinutes: number,
  minBlockMinutes = 30,
  locale: Locale = 'vi',
): MilestoneDraft[] {
  const deadlineMs = Date.parse(deadlineIso);
  const floor = Math.max(30, minBlockMinutes || 30);
  const round15 = (val: number) => Math.max(floor, Math.round(val / 15) * 15);

  const p1 = round15(totalMinutes * 0.25);
  const p3 = round15(totalMinutes * 0.25);
  const p2 = Math.max(floor, totalMinutes - p1 - p3);

  const minLead = now + 2 * 3_600_000;
  const span = Math.max(3 * 3_600_000, deadlineMs - minLead);
  const d1 = new Date(Math.min(deadlineMs - 2 * 3_600_000, Math.round(minLead + span * 0.3)));
  const d2 = new Date(Math.min(deadlineMs - 3_600_000, Math.round(minLead + span * 0.7)));
  const d3 = new Date(deadlineMs);

  const safeD1 = +d1 > now + 30 * 60_000 ? d1 : new Date(Math.min(deadlineMs, now + 3_600_000));
  const safeD2 = +d2 > +safeD1 ? d2 : new Date(Math.min(deadlineMs, +safeD1 + 30 * 60_000));

  const clean = title.trim();
  const labels = locale === 'vi'
    ? ['Khảo sát & dàn ý', 'Triển khai nội dung chính', 'Hoàn thiện & rà soát']
    : ['Outline & research', 'Core implementation', 'Final review & submit'];

  return [
    { title: `${clean} (1/3: ${labels[0]})`.slice(0, 255), durationMinutes: p1, deadline: safeD1.toISOString() },
    { title: `${clean} (2/3: ${labels[1]})`.slice(0, 255), durationMinutes: p2, deadline: safeD2.toISOString() },
    { title: `${clean} (3/3: ${labels[2]})`.slice(0, 255), durationMinutes: p3, deadline: d3.toISOString() },
  ];
}

/** Bootstrap includes every active task. Historical tasks are explicitly paginated. */
export function taskMetrics(tasks: Task[], now: number) {
  const active = tasks.filter(isActiveTask);
  return {
    near: active.filter(task => Date.parse(task.deadline) >= now && Date.parse(task.deadline) <= now + 48 * 3_600_000).length,
    overdue: active.filter(task => Date.parse(task.deadline) < now).length,
    scheduled: active.filter(task => task.isScheduled).length,
  };
}

export function filterTasks(tasks: Task[], filter: TaskFilter, search: string, priority: string) {
  const rank = { HIGH: 0, MEDIUM: 1, LOW: 2 };
  const query = search.trim().toLocaleLowerCase();
  return tasks.filter(task => (filter === 'all' || (filter === 'active' ? isActiveTask(task)
    : filter === 'scheduled' ? isActiveTask(task) && task.isScheduled : task.status === 'COMPLETED'))
    && (priority === 'all' || task.priority === priority)
    && `${task.title} ${task.notes}`.toLocaleLowerCase().includes(query))
    .sort((a, b) => Date.parse(a.deadline) - Date.parse(b.deadline) || rank[a.priority] - rank[b.priority] || a.id.localeCompare(b.id));
}

export function blockMinutes(block: ScheduleBlock) {
  return Math.max(0, (Date.parse(block.endTime) - Date.parse(block.startTime)) / 60_000);
}

/** Completion may truncate a session between whole minutes. Round only for
 * display and avoid passing decimal remainders to the integer duration helper.
 */
export function sessionDurationLabel(value: number, locale: Locale) {
  const rounded = Math.round(value * 10) / 10;
  const unit = locale === 'vi' ? 'phút' : 'min';
  if (value > 0 && rounded === 0) return locale === 'vi' ? '<0,1 phút' : '<0.1 min';
  if (Number.isInteger(rounded)) return minutes(rounded, locale);
  return `${new Intl.NumberFormat(locale === 'vi' ? 'vi-VN' : 'en-US', { maximumFractionDigits: 1 }).format(rounded)} ${unit}`;
}

/** Only the task-specific endpoint can establish a complete session total.
 * Never use weekly bootstrap blocks or suggestion payloads as an all-time total.
 * COMPLETED blocks are history, not remaining allocated work after reopening.
 */
export function taskSessionSummary(taskId: string, result: TaskBlocksResponse) {
  const blocks = [...new Map(result.blocks.map(block => [block.id, block])).values()]
    .filter(block => block.taskId === taskId && block.status !== 'CANCELLED');
  const scheduledMinutes = blocks.filter(block => block.status === 'SCHEDULED').reduce((sum, block) => sum + blockMinutes(block), 0);
  const completedMinutes = blocks.filter(block => block.status === 'COMPLETED').reduce((sum, block) => sum + blockMinutes(block), 0);
  return { blocks, scheduledMinutes, completedMinutes, complete: !result.page.hasMore };
}

/** Preserve untouched timestamp precision (and DST offset) in a minute-resolution editor. */
export function taskDeadlineInput(wallTime: string, timezone: string, existing?: Task) {
  return existing && wallTime === toInput(existing.deadline, timezone) ? existing.deadline : toInstant(wallTime, timezone);
}
