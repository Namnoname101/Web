import { formatInTimeZone, fromZonedTime } from 'date-fns-tz';

export interface Interval { startTime: Date; endTime: Date; location?: string | null }
export interface PlanningTask {
  id: string; title: string; durationMinutes: number; deadline: Date;
  priority: 'HIGH' | 'MEDIUM' | 'LOW'; isSplittable: boolean;
  createdAt: Date; location?: string | null;
}
export interface PlanningSettings {
  activeStartTime: Date | string; activeEndTime: Date | string;
  breakStartTime: Date | string; breakEndTime: Date | string;
  timezone: string; minBlockMinutes: number; travelMinutes: number;
  studyLocation?: string | null;
}
export interface PlanBlock extends Interval { taskId: string; taskTitle: string }
export interface UnscheduledTask {
  taskId: string;
  title: string;
  reason: 'DEADLINE_PASSED' | 'BELOW_MINIMUM' | 'INSUFFICIENT_TIME' | 'PARTIAL_UNSPLITTABLE';
}
export interface Plan { blocks: PlanBlock[]; unscheduled: UnscheduledTask[]; backtracks?: number }

export type PlanningStrategy = 'BACKTRACKING' | 'BASIC_BACKTRACKING' | 'GREEDY';

export interface PlanningOptions {
  strategy?: PlanningStrategy;
  maxBacktracks?: number;
}

export interface BuildPlanInput {
  user: PlanningSettings;
  from: Date;
  to: Date;
  tasks: PlanningTask[];
  occupied: Interval[];
  existingBlocks: Array<Interval & { taskId: string }>;
}

export interface ScheduleScoreBreakdown {
  scheduledTaskCount: number;
  priorityScore: number;
  softScore: number;
  fragmentCount: number;
  largeGapCount: number;
  longStreakCount: number;
}

const MINUTE = 60_000;
const DAY = 86_400_000;
const priority = { HIGH: 0, MEDIUM: 1, LOW: 2 };
const PRIORITY_WEIGHTS: Record<PlanningTask['priority'], number> = {
  HIGH: 1000,
  MEDIUM: 100,
  LOW: 10,
};

interface PreparedTask {
  task: PlanningTask;
  remaining: number;
  location: string | null;
}

interface SearchState {
  taskById: Map<string, PlanningTask>;
  user: PlanningSettings;
  maxBacktracks: number;
  bestAssigned: PlanBlock[];
  bestScore: ScheduleScoreBreakdown | null;
  backtrackCount: number;
  dayFormatter: Intl.DateTimeFormat;
  breakCache: Map<string, { start: number; end: number }>;
}

export function clock(value: Date | string): string {
  return value instanceof Date ? value.toISOString().slice(11, 16) : value.slice(0, 5);
}

export function validateSettings(settings: PlanningSettings): void {
  const times = [settings.activeStartTime, settings.activeEndTime, settings.breakStartTime, settings.breakEndTime].map(clock);
  if (times.some(t => !/^([01]\d|2[0-3]):[0-5]\d$/.test(t))) throw new Error('INVALID_TIME');
  const [start, end, restStart, restEnd] = times;
  if (!(start < end && restStart >= start && restEnd <= end && restStart < restEnd)) throw new Error('INVALID_HOURS');
  if (!Number.isInteger(settings.minBlockMinutes) || settings.minBlockMinutes < 15 || settings.minBlockMinutes > 120) throw new Error('INVALID_MINIMUM');
  if (!Number.isInteger(settings.travelMinutes) || settings.travelMinutes < 0 || settings.travelMinutes > 120) throw new Error('INVALID_BUFFER');
  new Intl.DateTimeFormat('en', { timeZone: settings.timezone }).format();
}

/** Build wall-clock windows one local calendar day at a time, independent of server TZ. */
export function allowedWindows(settings: PlanningSettings, from: Date, to: Date): Interval[] {
  validateSettings(settings);
  if (!Number.isFinite(+from) || !Number.isFinite(+to) || +to <= +from || +to - +from > 366 * DAY) throw new Error('INVALID_RANGE');
  let key = formatInTimeZone(from, settings.timezone, 'yyyy-MM-dd');
  const last = formatInTimeZone(new Date(+to - 1), settings.timezone, 'yyyy-MM-dd');
  const result: Interval[] = [];
  while (key <= last) {
    const local = (value: Date | string) => {
      const text = `${key}T${clock(value)}:00`;
      const instant = fromZonedTime(text, settings.timezone);
      if (formatInTimeZone(instant, settings.timezone, "yyyy-MM-dd'T'HH:mm:ss") !== text) throw new Error('NONEXISTENT_LOCAL_TIME');
      return instant;
    };
    for (const [s, e] of [[settings.activeStartTime, settings.breakStartTime], [settings.breakEndTime, settings.activeEndTime]]) {
      // Round inward so a block never begins before the requested instant.
      const startTime = new Date(Math.ceil(Math.max(+from, +local(s)) / MINUTE) * MINUTE);
      const endTime = new Date(Math.min(+to, +local(e)));
      if (+endTime > +startTime) result.push({ startTime, endTime });
    }
    key = new Date(Date.parse(`${key}T12:00:00Z`) + DAY).toISOString().slice(0, 10);
  }
  return result;
}

const normalized = (location?: string | null) => location?.normalize('NFKC').trim().toLocaleLowerCase().replace(/\s+/g, ' ') || null;
export function bufferBetween(a: Interval, b: Interval, travelMinutes: number): number {
  const location = normalized(a.location);
  return location && location === normalized(b.location) ? 0 : travelMinutes;
}

export function overlaps(a: Interval, b: Interval): boolean {
  return +a.startTime < +b.endTime && +b.startTime < +a.endTime;
}

export function conflicts(a: Interval, b: Interval, travelMinutes: number): boolean {
  const buffer = bufferBetween(a, b, travelMinutes) * MINUTE;
  return +a.startTime < +b.endTime + buffer && +b.startTime < +a.endTime + buffer;
}

function freeIntervalsMs(
  windows: Interval[],
  occupied: Interval[],
  location: string | null,
  travelMinutes: number,
  maxEndMs = Infinity,
): Array<{ startMs: number; endMs: number }> {
  const targetLocation = normalized(location);
  const padded = occupied.map(item => {
    const itemLocation = normalized(item.location);
    const delta = (itemLocation && itemLocation === targetLocation ? 0 : travelMinutes) * MINUTE;
    return { startMs: +item.startTime - delta, endMs: +item.endTime + delta };
  }).sort((a, b) => a.startMs - b.startMs);

  const result: Array<{ startMs: number; endMs: number }> = [];
  for (const window of windows) {
    let cursor = +window.startTime;
    const windowEnd = Math.min(+window.endTime, maxEndMs);
    if (windowEnd <= cursor) continue;
    for (const item of padded) {
      if (item.endMs <= cursor || item.startMs >= windowEnd) continue;
      if (item.startMs > cursor) {
        result.push({ startMs: cursor, endMs: Math.min(windowEnd, item.startMs) });
      }
      cursor = Math.max(cursor, item.endMs);
      if (cursor >= windowEnd) break;
    }
    if (cursor < windowEnd) {
      result.push({ startMs: cursor, endMs: windowEnd });
    }
  }
  return result;
}

export function freeWindows(windows: Interval[], occupied: Interval[], location: string | null, travelMinutes: number): Interval[] {
  return freeIntervalsMs(windows, occupied, location, travelMinutes).map(({ startMs, endMs }) => ({
    startTime: new Date(startMs),
    endTime: new Date(endMs),
    location,
  }));
}

function createDayFormatter(timezone: string): Intl.DateTimeFormat {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
}

function evaluateScheduleScoreWithMap(
  taskById: Map<string, PlanningTask>,
  assignedTaskIds: Set<string>,
  blocks: PlanBlock[],
  settings: PlanningSettings,
  dayFormatter = createDayFormatter(settings.timezone),
  breakCache = new Map<string, { start: number; end: number }>(),
): ScheduleScoreBreakdown {
  const lastBlockEndByTask = new Map<string, number>();
  for (const block of blocks) {
    const endMs = +block.endTime;
    const prevEnd = lastBlockEndByTask.get(block.taskId);
    if (prevEnd === undefined || endMs > prevEnd) {
      lastBlockEndByTask.set(block.taskId, endMs);
    }
  }

  let priorityScore = 0;
  let slackRatioSum = 0;
  let slackTaskCount = 0;
  for (const taskId of assignedTaskIds) {
    const task = taskById.get(taskId);
    if (!task) continue;
    priorityScore += PRIORITY_WEIGHTS[task.priority];
    const lastEnd = lastBlockEndByTask.get(taskId);
    if (lastEnd !== undefined) {
      const denom = Math.max(MINUTE, task.durationMinutes * MINUTE);
      const ratio = Math.min(1, Math.max(0, (+task.deadline - lastEnd) / denom));
      slackRatioSum += ratio;
      slackTaskCount++;
    }
  }

  const scheduledTaskCount = assignedTaskIds.size;
  const fragmentCount = Math.max(0, blocks.length - scheduledTaskCount);

  const sortedBlocks = [...blocks].sort((a, b) => +a.startTime - +b.startTime || +a.endTime - +b.endTime);
  const getBreakRange = (dayKey: string) => {
    let cached = breakCache.get(dayKey);
    if (!cached) {
      cached = {
        start: +fromZonedTime(`${dayKey}T${clock(settings.breakStartTime)}:00`, settings.timezone),
        end: +fromZonedTime(`${dayKey}T${clock(settings.breakEndTime)}:00`, settings.timezone),
      };
      breakCache.set(dayKey, cached);
    }
    return cached;
  };

  let largeGapCount = 0;
  let longStreakCount = 0;

  if (sortedBlocks.length > 0) {
    let streakMinutes = (+sortedBlocks[0].endTime - +sortedBlocks[0].startTime) / MINUTE;

    for (let i = 1; i < sortedBlocks.length; i++) {
      const prev = sortedBlocks[i - 1];
      const curr = sortedBlocks[i];
      const gapMinutes = (+curr.startTime - +prev.endTime) / MINUTE;
      const currMinutes = (+curr.endTime - +curr.startTime) / MINUTE;

      if (gapMinutes > 60) {
        const prevDay = dayFormatter.format(prev.endTime);
        const currDay = dayFormatter.format(curr.startTime);
        if (prevDay === currDay) {
          const breakRange = getBreakRange(currDay);
          const spansBreak = +prev.endTime <= breakRange.start && +curr.startTime >= breakRange.end;
          if (!spansBreak) {
            largeGapCount++;
          }
        }
      }

      if (gapMinutes < 10) {
        streakMinutes += currMinutes;
      } else {
        if (streakMinutes > 120) {
          longStreakCount++;
        }
        streakMinutes = currMinutes;
      }
    }

    if (streakMinutes > 120) {
      longStreakCount++;
    }
  }

  const slackBonus = slackTaskCount > 0 ? (slackRatioSum / slackTaskCount) * 0.5 : 0;
  const softScore = Number(
    (-1.5 * fragmentCount - 0.5 * largeGapCount - 1.0 * longStreakCount + slackBonus).toFixed(4),
  );

  return {
    scheduledTaskCount,
    priorityScore,
    softScore,
    fragmentCount,
    largeGapCount,
    longStreakCount,
  };
}

/**
 * Evaluate a candidate schedule using task-level priority weights (counted once per unique task)
 * and bounded soft-constraint quality metrics.
 */
export function evaluateScheduleScore(
  tasks: PlanningTask[],
  assignedTaskIds: Set<string>,
  blocks: PlanBlock[],
  settings: PlanningSettings,
): ScheduleScoreBreakdown {
  const taskById = new Map<string, PlanningTask>();
  for (const task of tasks) {
    taskById.set(task.id, task);
  }
  return evaluateScheduleScoreWithMap(taskById, assignedTaskIds, blocks, settings);
}

function isBetterSchedule(candidate: ScheduleScoreBreakdown, best: ScheduleScoreBreakdown | null): boolean {
  if (!best) return true;
  if (candidate.scheduledTaskCount !== best.scheduledTaskCount) {
    return candidate.scheduledTaskCount > best.scheduledTaskCount;
  }
  if (candidate.priorityScore !== best.priorityScore) {
    return candidate.priorityScore > best.priorityScore;
  }
  return candidate.softScore > best.softScore;
}

function compareTasksStatic(a: PlanningTask, b: PlanningTask): number {
  return (
    priority[a.priority] - priority[b.priority] ||
    +a.deadline - +b.deadline ||
    +a.createdAt - +b.createdAt ||
    a.id.localeCompare(b.id)
  );
}

function prepareTasks(input: BuildPlanInput): {
  candidateTasks: PreparedTask[];
  unscheduled: UnscheduledTask[];
} {
  const { user, from } = input;
  const sortedTasks = [...input.tasks].sort(compareTasksStatic);
  const existingByTask = new Map<string, Array<Interval & { taskId: string }>>();
  for (const block of input.existingBlocks) {
    const list = existingByTask.get(block.taskId);
    if (list) {
      list.push(block);
    } else {
      existingByTask.set(block.taskId, [block]);
    }
  }

  const candidateTasks: PreparedTask[] = [];
  const unscheduled: UnscheduledTask[] = [];

  for (const task of sortedTasks) {
    const existing = existingByTask.get(task.id) ?? [];
    const already = existing.reduce((total, b) => total + (+b.endTime - +b.startTime) / MINUTE, 0);
    const remaining = Math.max(0, task.durationMinutes - already);
    if (remaining === 0) continue;

    if (+task.deadline <= +from) {
      unscheduled.push({ taskId: task.id, title: task.title, reason: 'DEADLINE_PASSED' });
      continue;
    }
    if (remaining < user.minBlockMinutes) {
      unscheduled.push({ taskId: task.id, title: task.title, reason: 'BELOW_MINIMUM' });
      continue;
    }
    if (!task.isSplittable && existing.length > 0) {
      unscheduled.push({ taskId: task.id, title: task.title, reason: 'PARTIAL_UNSPLITTABLE' });
      continue;
    }
    const location = task.location || user.studyLocation || null;
    candidateTasks.push({ task, remaining, location });
  }

  return { candidateTasks, unscheduled };
}

function placeTaskAcrossSlots(
  item: PreparedTask,
  free: Interval[],
  startIndex: number,
  user: PlanningSettings,
): PlanBlock[] | null {
  const { task, location } = item;
  let rem = item.remaining;
  const tentative: PlanBlock[] = [];
  const internalBufferMs = (normalized(location) ? 0 : user.travelMinutes) * MINUTE;
  let lastEndMs = -Infinity;

  for (let j = startIndex; j < free.length; j++) {
    const slot = free[j];
    // `free` was calculated before any pieces of this task existed. Keep
    // later pieces consistent with the acceptance-time conflict check too:
    // an unknown location still needs the configured travel buffer. This
    // matters when a short custom break creates two otherwise-adjacent
    // allowed windows. A known, matching location correctly needs no gap.
    const previousEndWithBuffer = lastEndMs === -Infinity ? -Infinity : lastEndMs + internalBufferMs;
    const startMs = Math.max(+slot.startTime, previousEndWithBuffer);
    const available = Math.floor((Math.min(+slot.endTime, +task.deadline) - startMs) / MINUTE);
    if (available < user.minBlockMinutes || (!task.isSplittable && available < rem)) continue;

    let chunk = Math.min(rem, available);
    // Leave enough work for the final block: 70 minutes in two 60-minute
    // slots with a 30-minute minimum becomes 40 + 30, never 60 + 10.
    if (rem > chunk && rem - chunk < user.minBlockMinutes) {
      chunk = rem - user.minBlockMinutes;
    }
    if (chunk < user.minBlockMinutes) continue;

    const endMs = startMs + chunk * MINUTE;
    tentative.push({
      taskId: task.id,
      taskTitle: task.title,
      startTime: new Date(startMs),
      endTime: new Date(endMs),
      location,
    });
    lastEndMs = endMs;
    rem -= chunk;
    if (rem === 0) return tentative;
  }

  return null;
}

function hasCandidateValue(
  item: PreparedTask,
  free: Interval[],
  user: PlanningSettings,
): boolean {
  const { task, remaining } = item;
  if (!task.isSplittable) {
    for (const slot of free) {
      const totalAvailable = Math.floor((Math.min(+slot.endTime, +task.deadline) - +slot.startTime) / MINUTE);
      if (totalAvailable >= remaining) return true;
    }
    return false;
  }
  for (let i = 0; i < free.length; i++) {
    if (placeTaskAcrossSlots(item, free, i, user)) return true;
  }
  return false;
}

function getCandidateValues(
  item: PreparedTask,
  free: Interval[],
  user: PlanningSettings,
): PlanBlock[][] {
  const { task, remaining, location } = item;
  const values: PlanBlock[][] = [];

  if (!task.isSplittable) {
    const step = Math.max(user.minBlockMinutes, remaining);
    const durationMs = remaining * MINUTE;
    for (const slot of free) {
      const slotStartMs = +slot.startTime;
      const limitMs = Math.min(+slot.endTime, +task.deadline);
      const totalAvailable = Math.floor((limitMs - slotStartMs) / MINUTE);
      if (totalAvailable < remaining) continue;
      const maxOffset = totalAvailable - remaining;
      for (let offset = 0; offset <= maxOffset; offset += step) {
        const startMs = slotStartMs + offset * MINUTE;
        const endMs = startMs + durationMs;
        if (endMs <= limitMs) {
          values.push([{
            taskId: task.id,
            taskTitle: task.title,
            startTime: new Date(startMs),
            endTime: new Date(endMs),
            location,
          }]);
        }
      }
    }
    return values;
  }

  for (let i = 0; i < free.length; i++) {
    const tentative = placeTaskAcrossSlots(item, free, i, user);
    // Only keep placements that actually begin in free[i]; skipped slots are emitted at later i.
    if (tentative && +tentative[0].startTime < +free[i].endTime) {
      values.push(tentative);
    }
  }
  return values;
}

function filterViableTasks(
  candidateTasks: PreparedTask[],
  windows: Interval[],
  occupied: Interval[],
  user: PlanningSettings,
  unscheduled: UnscheduledTask[],
): PreparedTask[] {
  const freeCache = new Map<string, Interval[]>();
  const activeTasks: PreparedTask[] = [];
  for (const item of candidateTasks) {
    const key = normalized(item.location) ?? '';
    let free = freeCache.get(key);
    if (!free) {
      free = freeWindows(windows, occupied, item.location, user.travelMinutes);
      freeCache.set(key, free);
    }
    if (getCandidateValues(item, free, user).length === 0) {
      unscheduled.push({ taskId: item.task.id, title: item.task.title, reason: 'INSUFFICIENT_TIME' });
    } else {
      activeTasks.push(item);
    }
  }
  return activeTasks;
}

function createSearchState(
  tasks: PlanningTask[],
  user: PlanningSettings,
  maxBacktracks: number,
): SearchState {
  const taskById = new Map<string, PlanningTask>();
  for (const task of tasks) {
    taskById.set(task.id, task);
  }
  return {
    taskById,
    user,
    maxBacktracks,
    bestAssigned: [],
    bestScore: null,
    backtrackCount: 0,
    dayFormatter: createDayFormatter(user.timezone),
    breakCache: new Map(),
  };
}

function sumAssignedPriority(taskById: Map<string, PlanningTask>, assignedTaskIds: Set<string>): number {
  let total = 0;
  for (const taskId of assignedTaskIds) {
    const task = taskById.get(taskId);
    if (task) total += PRIORITY_WEIGHTS[task.priority];
  }
  return total;
}

function recordIfBetter(
  state: SearchState,
  assigned: PlanBlock[],
  assignedTaskIds: Set<string>,
): void {
  if (state.bestScore !== null) {
    if (assignedTaskIds.size < state.bestScore.scheduledTaskCount) return;
    if (
      assignedTaskIds.size === state.bestScore.scheduledTaskCount &&
      sumAssignedPriority(state.taskById, assignedTaskIds) < state.bestScore.priorityScore
    ) {
      return;
    }
  }
  const score = evaluateScheduleScoreWithMap(
    state.taskById,
    assignedTaskIds,
    assigned,
    state.user,
    state.dayFormatter,
    state.breakCache,
  );
  if (isBetterSchedule(score, state.bestScore)) {
    state.bestAssigned = [...assigned];
    state.bestScore = score;
  }
}

function applyBlocks(
  assigned: PlanBlock[],
  assignedTaskIds: Set<string>,
  occupied: Interval[],
  taskId: string,
  val: PlanBlock[],
): void {
  assigned.push(...val);
  assignedTaskIds.add(taskId);
  occupied.push(...val);
}

function revertBlocks(
  assigned: PlanBlock[],
  assignedTaskIds: Set<string>,
  occupied: Interval[],
  taskId: string,
  count: number,
): void {
  for (let k = 0; k < count; k++) {
    assigned.pop();
    occupied.pop();
  }
  assignedTaskIds.delete(taskId);
}

function finalizeBacktrackingPlan(
  activeTasks: PreparedTask[],
  state: SearchState,
  unscheduled: UnscheduledTask[],
): Plan {
  const assignedIds = new Set(state.bestAssigned.map(b => b.taskId));
  for (const item of activeTasks) {
    if (!assignedIds.has(item.task.id)) {
      unscheduled.push({ taskId: item.task.id, title: item.task.title, reason: 'INSUFFICIENT_TIME' });
    }
  }
  return {
    blocks: state.bestAssigned.sort((a, b) => +a.startTime - +b.startTime),
    unscheduled,
    backtracks: state.backtrackCount,
  };
}

/** Pure planning (Greedy baseline): no persistence, no mutation of existing blocks, no partial task commits. */
export function buildPlanGreedy(input: BuildPlanInput): Plan {
  const { user, from, to } = input;
  const windows = allowedWindows(user, from, to);
  const occupied = [...input.occupied];
  const blocks: PlanBlock[] = [];
  const { candidateTasks, unscheduled } = prepareTasks(input);

  for (const item of candidateTasks) {
    const free = freeWindows(windows, occupied, item.location, user.travelMinutes);
    const tentative = placeTaskAcrossSlots(item, free, 0, user);
    if (!tentative) {
      unscheduled.push({ taskId: item.task.id, title: item.task.title, reason: 'INSUFFICIENT_TIME' });
      continue;
    }
    blocks.push(...tentative);
    occupied.push(...tentative);
  }

  return { blocks: blocks.sort((a, b) => +a.startTime - +b.startTime), unscheduled };
}

/**
 * Pure planning (Basic Backtracking baseline): static variable ordering
 * (`priority -> deadline -> createdAt -> id`) with NO dynamic MRV sorting and
 * NO forward checking / upper-bound branch pruning, plus skip branching for Max-CSP.
 * Stops at the first complete schedule or once `maxBacktracks` is reached.
 */
export function buildPlanBasicBacktracking(
  input: BuildPlanInput,
  options?: { maxBacktracks?: number },
): Plan {
  const { user, from, to } = input;
  const windows = allowedWindows(user, from, to);
  const maxBacktracks = Math.max(0, options?.maxBacktracks ?? 2000);
  const { candidateTasks, unscheduled } = prepareTasks(input);
  const activeTasks = filterViableTasks(candidateTasks, windows, input.occupied, user, unscheduled);
  const state = createSearchState(input.tasks, user, maxBacktracks);

  function search(
    idx: number,
    assigned: PlanBlock[],
    assignedTaskIds: Set<string>,
    occupied: Interval[],
  ): boolean {
    recordIfBetter(state, assigned, assignedTaskIds);

    if (assignedTaskIds.size === activeTasks.length) {
      return true;
    }
    if (idx >= activeTasks.length) {
      return false;
    }

    const item = activeTasks[idx];
    const free = freeWindows(windows, occupied, item.location, user.travelMinutes);
    const candidateVals = getCandidateValues(item, free, user);

    for (let i = 0; i < candidateVals.length; i++) {
      if (i > 0) {
        if (state.backtrackCount >= state.maxBacktracks) break;
        state.backtrackCount++;
      }

      const val = candidateVals[i];
      applyBlocks(assigned, assignedTaskIds, occupied, item.task.id, val);
      const success = search(idx + 1, assigned, assignedTaskIds, occupied);
      if (success) return true;

      revertBlocks(assigned, assignedTaskIds, occupied, item.task.id, val.length);
    }

    // Max-CSP fallback: advance without budget cost if no candidates exist at this state;
    // otherwise consume 1 backtrack to try skipping this task (cannot form a complete schedule).
    if (candidateVals.length === 0) {
      search(idx + 1, assigned, assignedTaskIds, occupied);
    } else if (state.backtrackCount < state.maxBacktracks) {
      state.backtrackCount++;
      search(idx + 1, assigned, assignedTaskIds, occupied);
    }

    return false;
  }

  if (activeTasks.length > 0) {
    search(0, [], new Set(), [...input.occupied]);
  }

  return finalizeBacktrackingPlan(activeTasks, state, unscheduled);
}

/**
 * Pure planning (CSP Heuristic Backtracking): priority-tiered MRV variable selection
 * (`HIGH > MEDIUM > LOW`, then MRV `|D(x)|` -> EDF -> remaining DESC -> createdAt -> id`),
 * EDF value ordering, Forward Checking, admissible capacity upper-bound pruning, and
 * lexicographic Max-CSP fallback (including intra-tier skip branching) via `evaluateScheduleScore`.
 *
 * Stopping contract: stops immediately upon finding the first complete schedule
 * (`assignedTaskIds.size === activeTasks.length`) or when `backtrackCount >= maxBacktracks`.
 * This makes the solver satisficing first-complete / bounded Max-CSP; it does NOT claim
 * global `softScore` optimality across all complete schedules.
 */
export function buildPlanBacktracking(
  input: BuildPlanInput,
  options?: { maxBacktracks?: number },
): Plan {
  const { user, from, to } = input;
  const windows = allowedWindows(user, from, to);
  const maxBacktracks = Math.max(0, options?.maxBacktracks ?? 2000);
  const { candidateTasks, unscheduled } = prepareTasks(input);
  const activeTasks = filterViableTasks(candidateTasks, windows, input.occupied, user, unscheduled);
  const state = createSearchState(input.tasks, user, maxBacktracks);

  function computeRawFreeMinutes(schedulable: PreparedTask[], occupied: Interval[]): number {
    let maxDeadline = -Infinity;
    for (const item of schedulable) {
      if (+item.task.deadline > maxDeadline) maxDeadline = +item.task.deadline;
    }
    let freeMinutes = 0;
    for (const slot of freeIntervalsMs(windows, occupied, null, 0, maxDeadline)) {
      freeMinutes += Math.floor((slot.endMs - slot.startMs) / MINUTE);
    }
    return freeMinutes;
  }

  function maxTasksInFreeMinutes(schedulable: PreparedTask[], freeMinutes: number): number {
    const durations = schedulable.map(item => item.remaining).sort((a, b) => a - b);
    let used = 0;
    let count = 0;
    for (const dur of durations) {
      if (used + dur > freeMinutes) break;
      used += dur;
      count++;
    }
    return count;
  }

  function canReachBest(
    candidates: PreparedTask[],
    assignedCount: number,
    assignedPriority: number,
    freeMinutes: number,
    best: ScheduleScoreBreakdown | null,
  ): boolean {
    if (!best || best.scheduledTaskCount === 0) return candidates.length > 0;
    if (assignedCount + candidates.length < best.scheduledTaskCount) return false;
    const maxTasks = Math.min(candidates.length, maxTasksInFreeMinutes(candidates, freeMinutes));
    const upperCount = assignedCount + maxTasks;
    if (upperCount < best.scheduledTaskCount) return false;
    if (upperCount === best.scheduledTaskCount) {
      // `candidates` preserves priority order (HIGH -> MEDIUM -> LOW), so summing the first
      // `maxTasks` weights gives a sound upper bound on any subset of size <= maxTasks.
      let maxAddPriority = 0;
      for (let i = 0; i < maxTasks; i++) {
        maxAddPriority += PRIORITY_WEIGHTS[candidates[i].task.priority];
      }
      if (assignedPriority + maxAddPriority < best.priorityScore) return false;
    }
    return true;
  }

  function search(
    assigned: PlanBlock[],
    assignedTaskIds: Set<string>,
    occupied: Interval[],
    unassigned: PreparedTask[],
  ): boolean {
    recordIfBetter(state, assigned, assignedTaskIds);

    if (assignedTaskIds.size === activeTasks.length) {
      return true;
    }

    // Forward Checking: compute full domains only for the highest non-empty priority tier,
    // and check O(slots) viability for lower tiers to keep upper-bound pruning exact.
    const freeByLocation = new Map<string, Interval[]>();
    const getFree = (location: string | null) => {
      const key = normalized(location) ?? '';
      let free = freeByLocation.get(key);
      if (!free) {
        free = freeWindows(windows, occupied, location, user.travelMinutes);
        freeByLocation.set(key, free);
      }
      return free;
    };

    const domainCache = new Map<string, PlanBlock[][]>();
    const domainTemplates = new Map<string, PlanBlock[][]>();
    const viabilityCache = new Map<string, boolean>();
    const tierCandidates: PreparedTask[] = [];
    const schedulable: PreparedTask[] = [];
    let activeTier: number | null = null;

    // `unassigned` stays sorted by priority tier because `prepareTasks` sorted statically
    // and `nextUnassigned` filters in place.
    for (const item of unassigned) {
      const tier = priority[item.task.priority];
      const free = getFree(item.location);
      const sig = `${item.location ?? ''}|${item.location === null ? '0' : '1'}|${item.remaining}|${item.task.isSplittable ? 1 : 0}|${+item.task.deadline}`;
      if (activeTier === null || tier === activeTier) {
        let domain = domainCache.get(sig);
        if (!domain) {
          domain = getCandidateValues(item, free, user);
          domainCache.set(sig, domain);
        }
        if (domain.length > 0) {
          activeTier = tier;
          domainTemplates.set(item.task.id, domain);
          tierCandidates.push(item);
          schedulable.push(item);
        }
      } else {
        let viable = viabilityCache.get(sig);
        if (viable === undefined) {
          viable = hasCandidateValue(item, free, user);
          viabilityCache.set(sig, viable);
        }
        if (viable) {
          schedulable.push(item);
        }
      }
    }

    if (tierCandidates.length === 0) {
      return false;
    }

    const assignedPriority = sumAssignedPriority(state.taskById, assignedTaskIds);
    let cachedFreeMinutes: number | null = null;
    if (state.bestScore !== null && state.bestScore.scheduledTaskCount > 0) {
      if (assignedTaskIds.size + schedulable.length < state.bestScore.scheduledTaskCount) {
        return false;
      }
      cachedFreeMinutes = computeRawFreeMinutes(schedulable, occupied);
      if (!canReachBest(schedulable, assignedTaskIds.size, assignedPriority, cachedFreeMinutes, state.bestScore)) {
        return false;
      }
    }

    // MRV inside the highest non-empty priority tier (preserves HIGH > MEDIUM > LOW).
    tierCandidates.sort((a, b) => {
      const domA = domainTemplates.get(a.task.id)!.length;
      const domB = domainTemplates.get(b.task.id)!.length;
      if (domA !== domB) return domA - domB;
      if (+a.task.deadline !== +b.task.deadline) {
        return +a.task.deadline - +b.task.deadline;
      }
      if (b.remaining !== a.remaining) {
        return b.remaining - a.remaining;
      }
      return +a.task.createdAt - +b.task.createdAt || a.task.id.localeCompare(b.task.id);
    });

    const chosen = tierCandidates[0];
    const templateVals = domainTemplates.get(chosen.task.id)!;
    const candidateVals = templateVals[0]?.[0]?.taskId === chosen.task.id
      ? templateVals
      : templateVals.map(blocks => blocks.map(b => ({ ...b, taskId: chosen.task.id, taskTitle: chosen.task.title })));
    const nextUnassigned = unassigned.filter(it => it.task.id !== chosen.task.id);

    for (let i = 0; i < candidateVals.length; i++) {
      if (i > 0) {
        if (state.backtrackCount >= state.maxBacktracks) break;
        state.backtrackCount++;
      }

      const val = candidateVals[i];
      applyBlocks(assigned, assignedTaskIds, occupied, chosen.task.id, val);
      const success = search(assigned, assignedTaskIds, occupied, nextUnassigned);
      if (success) return true;

      revertBlocks(assigned, assignedTaskIds, occupied, chosen.task.id, val.length);
    }

    // Max-CSP skip branch: try skipping `chosen` when its assignments yield no complete schedule,
    // provided backtrack budget remains and skipping can still tie or beat bestScore.
    if (state.backtrackCount < state.maxBacktracks) {
      const remainingAfterSkip = schedulable.filter(it => it.task.id !== chosen.task.id);
      if (remainingAfterSkip.length > 0) {
        const freeMinutes = cachedFreeMinutes ?? computeRawFreeMinutes(remainingAfterSkip, occupied);
        if (canReachBest(remainingAfterSkip, assignedTaskIds.size, assignedPriority, freeMinutes, state.bestScore)) {
          state.backtrackCount++;
          search(assigned, assignedTaskIds, occupied, remainingAfterSkip);
        }
      }
    }

    return false;
  }

  if (activeTasks.length > 0) {
    search([], new Set(), [...input.occupied], activeTasks);
  }

  return finalizeBacktrackingPlan(activeTasks, state, unscheduled);
}

/** Pure planning: default dispatcher delegating to BACKTRACKING, BASIC_BACKTRACKING, or GREEDY. */
export function buildPlan(
  input: BuildPlanInput,
  options: PlanningOptions = {},
): Plan {
  const strategy = options.strategy ?? 'BACKTRACKING';
  if (strategy === 'GREEDY') {
    return buildPlanGreedy(input);
  }
  if (strategy === 'BASIC_BACKTRACKING') {
    return buildPlanBasicBacktracking(input, options);
  }
  return buildPlanBacktracking(input, options);
}
