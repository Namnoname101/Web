import { describe, expect, it } from 'vitest';
import {
  allowedWindows,
  buildPlan,
  buildPlanBacktracking,
  buildPlanGreedy,
  conflicts,
  evaluateScheduleScore,
  overlaps,
  type BuildPlanInput,
  type Interval,
  type Plan,
  type PlanningSettings,
  type PlanningTask,
} from '../../src/modules/scheduling/planner.js';

const MINUTE = 60_000;
const at = (time: string, day = '2030-09-12') => new Date(`${day}T${time}:00+07:00`);

const baseUser: PlanningSettings = {
  activeStartTime: '07:00',
  activeEndTime: '22:00',
  breakStartTime: '12:00',
  breakEndTime: '13:00',
  timezone: 'Asia/Ho_Chi_Minh',
  minBlockMinutes: 30,
  travelMinutes: 0,
};

const makeTask = (
  id: string,
  durationMinutes: number,
  extra: Partial<PlanningTask> = {},
): PlanningTask => ({
  id,
  title: id,
  durationMinutes,
  deadline: at('22:00'),
  priority: 'MEDIUM',
  isSplittable: true,
  createdAt: at('06:00'),
  ...extra,
});

const range = (start: string, end: string, location: string | null = null, day = '2030-09-12'): Interval => ({
  startTime: at(start, day),
  endTime: at(end, day),
  location,
});

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Verify all hard CSP invariants on a generated schedule when existingBlocks is empty. */
function assertScheduleInvariants(input: BuildPlanInput, plan: Plan): void {
  const windows = allowedWindows(input.user, input.from, input.to);
  const taskMap = new Map(input.tasks.map(t => [t.id, t]));
  const blocksByTask = new Map<string, Plan['blocks']>();

  for (let i = 0; i < plan.blocks.length; i++) {
    const block = plan.blocks[i];
    const durationMin = (+block.endTime - +block.startTime) / MINUTE;
    const task = taskMap.get(block.taskId);

    expect(task).toBeDefined();
    expect(+block.endTime).toBeGreaterThan(+block.startTime);
    expect(durationMin).toBeGreaterThanOrEqual(input.user.minBlockMinutes);
    expect(+block.endTime).toBeLessThanOrEqual(+task!.deadline);

    const insideAllowedWindow = windows.some(
      w => +block.startTime >= +w.startTime && +block.endTime <= +w.endTime,
    );
    expect(insideAllowedWindow).toBe(true);

    if (i > 0) {
      expect(+plan.blocks[i - 1].startTime).toBeLessThanOrEqual(+block.startTime);
    }

    for (let j = i + 1; j < plan.blocks.length; j++) {
      const other = plan.blocks[j];
      expect(overlaps(block, other)).toBe(false);
      expect(conflicts(block, other, input.user.travelMinutes)).toBe(false);
    }

    for (const occ of input.occupied) {
      expect(overlaps(block, occ)).toBe(false);
      expect(conflicts(block, occ, input.user.travelMinutes)).toBe(false);
    }

    const list = blocksByTask.get(block.taskId) ?? [];
    list.push(block);
    blocksByTask.set(block.taskId, list);
  }

  const unscheduledIds = new Set(plan.unscheduled.map(u => u.taskId));
  expect(unscheduledIds.size).toBe(plan.unscheduled.length);

  for (const task of input.tasks) {
    const taskBlocks = blocksByTask.get(task.id) ?? [];
    const isScheduled = taskBlocks.length > 0;
    const isUnscheduled = unscheduledIds.has(task.id);

    expect(isScheduled !== isUnscheduled).toBe(true);

    if (isScheduled) {
      const totalDuration = taskBlocks.reduce(
        (sum, b) => sum + (+b.endTime - +b.startTime) / MINUTE,
        0,
      );
      expect(totalDuration).toBe(task.durationMinutes);
      if (!task.isSplittable) {
        expect(taskBlocks).toHaveLength(1);
      }
    }
  }
}

describe('Challenge 1: Tight Horizon with Competing Tasks & Strict Deadlines', () => {
  it('1.1: 4-task cascading deadline inversion where greedy fails but backtracking succeeds 100%', () => {
    const input: BuildPlanInput = {
      user: baseUser,
      from: at('08:00'),
      to: at('12:00'),
      tasks: [
        makeTask('T1-flex-high', 60, { priority: 'HIGH', deadline: at('12:00'), isSplittable: false }),
        makeTask('T4-tight-high', 60, { priority: 'HIGH', deadline: at('11:00'), isSplittable: false }),
        makeTask('T2-tight-med', 60, { priority: 'MEDIUM', deadline: at('09:00'), isSplittable: false }),
        makeTask('T3-mid-low', 60, { priority: 'LOW', deadline: at('10:00'), isSplittable: false }),
      ],
      occupied: [],
      existingBlocks: [],
    };

    const greedy = buildPlanGreedy(input);
    expect(greedy.blocks).toHaveLength(2);
    expect(greedy.unscheduled.map(u => u.taskId).sort()).toEqual(['T2-tight-med', 'T3-mid-low']);
    for (const item of greedy.unscheduled) {
      expect(item.reason).toBe('INSUFFICIENT_TIME');
    }
    assertScheduleInvariants(input, greedy);

    const bt = buildPlanBacktracking(input);
    expect(bt.unscheduled).toEqual([]);
    expect(bt.blocks).toHaveLength(4);
    expect(bt.blocks.map(b => [b.taskId, b.startTime, b.endTime])).toEqual([
      ['T2-tight-med', at('08:00'), at('09:00')],
      ['T3-mid-low', at('09:00'), at('10:00')],
      ['T4-tight-high', at('10:00'), at('11:00')],
      ['T1-flex-high', at('11:00'), at('12:00')],
    ]);
    expect(bt.backtracks).toBeGreaterThan(0);
    assertScheduleInvariants(input, bt);
  });

  it('1.1-working: 2-task competing deadline inversion succeeds in backtracking (counterexample baseline)', () => {
    const input: BuildPlanInput = {
      user: baseUser,
      from: at('08:00'),
      to: at('10:00'),
      tasks: [
        makeTask('flex-high', 60, { priority: 'HIGH', deadline: at('10:00'), isSplittable: false }),
        makeTask('tight-med', 60, { priority: 'MEDIUM', deadline: at('09:00'), isSplittable: false }),
      ],
      occupied: [],
      existingBlocks: [],
    };

    const greedy = buildPlan(input, { strategy: 'GREEDY' });
    expect(greedy.blocks.map(b => b.taskId)).toEqual(['flex-high']);
    expect(greedy.unscheduled).toMatchObject([{ taskId: 'tight-med', reason: 'INSUFFICIENT_TIME' }]);
    assertScheduleInvariants(input, greedy);

    const bt = buildPlan(input, { strategy: 'BACKTRACKING' });
    expect(bt.unscheduled).toEqual([]);
    expect(bt.blocks.map(b => [b.taskId, b.startTime, b.endTime])).toEqual([
      ['tight-med', at('08:00'), at('09:00')],
      ['flex-high', at('09:00'), at('10:00')],
    ]);
    assertScheduleInvariants(input, bt);
  });

  it('1.2: Boundary deadline enforcement: tasks with deadlines clipping slot boundaries', () => {
    const input: BuildPlanInput = {
      user: baseUser,
      from: at('08:00'),
      to: at('10:30'),
      tasks: [
        makeTask('clip-miss-1m', 60, {
          priority: 'HIGH',
          deadline: at('08:59'),
          isSplittable: false,
        }),
        makeTask('exact-slot-1', 60, {
          priority: 'HIGH',
          deadline: at('09:00'),
          isSplittable: false,
        }),
        makeTask('clip-partial-blocked', 90, {
          priority: 'MEDIUM',
          deadline: at('10:15'),
          isSplittable: true,
        }),
        makeTask('exact-slot-2', 45, {
          priority: 'LOW',
          deadline: at('10:15'),
          isSplittable: false,
        }),
      ],
      occupied: [range('09:00', '09:30')],
      existingBlocks: [],
    };

    for (const strategy of ['BACKTRACKING', 'GREEDY'] as const) {
      const plan = buildPlan(input, { strategy });
      assertScheduleInvariants(input, plan);
      expect(plan.blocks.map(b => [b.taskId, b.startTime, b.endTime])).toEqual([
        ['exact-slot-1', at('08:00'), at('09:00')],
        ['exact-slot-2', at('09:30'), at('10:15')],
      ]);
      expect(plan.unscheduled).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ taskId: 'clip-miss-1m', reason: 'INSUFFICIENT_TIME' }),
          expect.objectContaining({ taskId: 'clip-partial-blocked', reason: 'INSUFFICIENT_TIME' }),
        ]),
      );
    }
  });

  it('1.3: Overconstrained Max-CSP fallback prioritizes higher priority tasks', () => {
    const input: BuildPlanInput = {
      user: baseUser,
      from: at('08:00'),
      to: at('10:00'),
      tasks: [
        makeTask('low-tight', 60, { priority: 'LOW', deadline: at('09:00'), isSplittable: false }),
        makeTask('med-flex', 60, { priority: 'MEDIUM', deadline: at('10:00'), isSplittable: false }),
        makeTask('high-1', 60, { priority: 'HIGH', deadline: at('10:00'), isSplittable: false }),
        makeTask('high-2', 60, { priority: 'HIGH', deadline: at('10:00'), isSplittable: false }),
      ],
      occupied: [],
      existingBlocks: [],
    };

    const plan = buildPlanBacktracking(input);
    assertScheduleInvariants(input, plan);

    expect(plan.blocks.map(b => b.taskId).sort()).toEqual(['high-1', 'high-2']);
    expect(plan.unscheduled.map(u => u.taskId).sort()).toEqual(['low-tight', 'med-flex']);
    for (const item of plan.unscheduled) {
      expect(item.reason).toBe('INSUFFICIENT_TIME');
    }

    const score = evaluateScheduleScore(
      input.tasks,
      new Set(plan.blocks.map(b => b.taskId)),
      plan.blocks,
      input.user,
    );
    expect(score.scheduledTaskCount).toBe(2);
    expect(score.priorityScore).toBe(2000);
  });
});

describe('Challenge 2: Travel Time Buffer Stress Test', () => {
  it('2.1: Multi-location sequence with travel buffers between different venues', () => {
    const travelUser: PlanningSettings = { ...baseUser, travelMinutes: 15 };
    const input: BuildPlanInput = {
      user: travelUser,
      from: at('08:00'),
      to: at('12:00'),
      tasks: [
        makeTask('venue-b', 45, { priority: 'HIGH', location: 'Campus B', isSplittable: false }),
        makeTask('venue-c', 45, { priority: 'MEDIUM', location: 'Campus C', isSplittable: false }),
        makeTask('venue-unknown', 30, { priority: 'LOW', location: null, isSplittable: false }),
      ],
      occupied: [range('08:00', '09:00', 'Campus A')],
      existingBlocks: [],
    };

    const plan = buildPlan(input);
    assertScheduleInvariants(input, plan);
    expect(plan.unscheduled).toEqual([]);
    expect(plan.blocks.map(b => [b.taskId, b.startTime, b.endTime])).toEqual([
      ['venue-b', at('09:15'), at('10:00')],
      ['venue-c', at('10:15'), at('11:00')],
      ['venue-unknown', at('11:15'), at('11:45')],
    ]);
  });

  it('2.2: Occupied interval sandwich: task cannot squeeze into gap narrower than travel buffer + duration', () => {
    const travelUser: PlanningSettings = { ...baseUser, travelMinutes: 15 };
    const input: BuildPlanInput = {
      user: travelUser,
      from: at('08:00'),
      to: at('11:30'),
      tasks: [
        // Gap 09:00..09:45 is 45m, but Room C requires 15m before + 30m task + 15m after = 60m.
        makeTask('sandwich-impossible', 30, {
          priority: 'HIGH',
          location: 'Room C',
          deadline: at('10:45'),
          isSplittable: false,
        }),
        makeTask('after-sandwich', 30, {
          priority: 'MEDIUM',
          location: 'Room C',
          deadline: at('11:30'),
          isSplittable: false,
        }),
      ],
      occupied: [range('08:00', '09:00', 'Room A'), range('09:45', '10:30', 'Room B')],
      existingBlocks: [],
    };

    const plan = buildPlan(input);
    assertScheduleInvariants(input, plan);
    expect(plan.unscheduled).toMatchObject([
      { taskId: 'sandwich-impossible', reason: 'INSUFFICIENT_TIME' },
    ]);
    expect(plan.blocks.map(b => [b.taskId, b.startTime, b.endTime])).toEqual([
      ['after-sandwich', at('10:45'), at('11:15')],
    ]);
  });

  it('2.3: Same location eliminates travel buffer across occupied intervals', () => {
    const travelUser: PlanningSettings = { ...baseUser, travelMinutes: 20 };
    const input: BuildPlanInput = {
      user: travelUser,
      from: at('08:00'),
      to: at('11:30'),
      tasks: [
        makeTask('same-loc-gap', 60, {
          priority: 'HIGH',
          location: 'Library Main',
          isSplittable: false,
        }),
        makeTask('same-loc-after', 30, {
          priority: 'MEDIUM',
          location: '  library   main ',
          isSplittable: false,
        }),
      ],
      occupied: [
        range('08:00', '09:00', '  Library  Main '),
        range('10:00', '11:00', 'library main'),
      ],
      existingBlocks: [],
    };

    const plan = buildPlan(input);
    assertScheduleInvariants(input, plan);
    expect(plan.unscheduled).toEqual([]);
    expect(plan.blocks.map(b => [b.taskId, b.startTime, b.endTime])).toEqual([
      ['same-loc-gap', at('09:00'), at('10:00')],
      ['same-loc-after', at('11:00'), at('11:30')],
    ]);
  });
});

describe('Challenge 3: Anti-Tail & minBlock Enforcement', () => {
  it('3.1: 70m task splits into 40m + 30m instead of 60m + 10m tail', () => {
    const input: BuildPlanInput = {
      user: baseUser,
      from: at('08:00'),
      to: at('11:00'),
      tasks: [makeTask('task-70', 70, { isSplittable: true })],
      occupied: [range('09:00', '10:00')],
      existingBlocks: [],
    };

    const plan = buildPlan(input);
    assertScheduleInvariants(input, plan);
    expect(plan.unscheduled).toEqual([]);
    expect(plan.blocks.map(b => (+b.endTime - +b.startTime) / MINUTE)).toEqual([40, 30]);
    expect(plan.blocks.map(b => [b.startTime, b.endTime])).toEqual([
      [at('08:00'), at('08:40')],
      [at('10:00'), at('10:30')],
    ]);
  });

  it('3.2: 85m task splits into 55m + 30m instead of 60m + 25m tail', () => {
    const input: BuildPlanInput = {
      user: baseUser,
      from: at('08:00'),
      to: at('11:00'),
      tasks: [makeTask('task-85', 85, { isSplittable: true })],
      occupied: [range('09:00', '10:00')],
      existingBlocks: [],
    };

    const plan = buildPlan(input);
    assertScheduleInvariants(input, plan);
    expect(plan.unscheduled).toEqual([]);
    expect(plan.blocks.map(b => (+b.endTime - +b.startTime) / MINUTE)).toEqual([55, 30]);
    expect(plan.blocks.map(b => [b.startTime, b.endTime])).toEqual([
      [at('08:00'), at('08:55')],
      [at('10:00'), at('10:30')],
    ]);
  });

  it('3.3: 50m task cannot be split into two 30m slots (no pieces < 30m permitted)', () => {
    const soloInput: BuildPlanInput = {
      user: baseUser,
      from: at('08:00'),
      to: at('10:00'),
      tasks: [makeTask('task-50-unsplit', 50, { priority: 'HIGH', isSplittable: true })],
      occupied: [range('08:30', '09:30')],
      existingBlocks: [],
    };

    const soloPlan = buildPlan(soloInput);
    assertScheduleInvariants(soloInput, soloPlan);
    expect(soloPlan.blocks).toEqual([]);
    expect(soloPlan.unscheduled).toMatchObject([
      { taskId: 'task-50-unsplit', reason: 'INSUFFICIENT_TIME' },
    ]);

    const mixedInput: BuildPlanInput = {
      ...soloInput,
      tasks: [
        ...soloInput.tasks,
        makeTask('filler-30', 30, { priority: 'LOW', isSplittable: false }),
      ],
    };

    const mixedPlan = buildPlan(mixedInput);
    assertScheduleInvariants(mixedInput, mixedPlan);
    expect(mixedPlan.unscheduled).toMatchObject([
      { taskId: 'task-50-unsplit', reason: 'INSUFFICIENT_TIME' },
    ]);
    expect(mixedPlan.blocks.map(b => [b.taskId, b.startTime, b.endTime])).toEqual([
      ['filler-30', at('08:00'), at('08:30')],
    ]);
  });

  it('3.4: Unsplittable task is never broken across slots', () => {
    const cannotSplitInput: BuildPlanInput = {
      user: baseUser,
      from: at('08:00'),
      to: at('10:00'),
      tasks: [makeTask('whole-60', 60, { isSplittable: false })],
      occupied: [range('08:45', '09:15')],
      existingBlocks: [],
    };

    const blockedPlan = buildPlan(cannotSplitInput);
    assertScheduleInvariants(cannotSplitInput, blockedPlan);
    expect(blockedPlan.blocks).toEqual([]);
    expect(blockedPlan.unscheduled).toMatchObject([
      { taskId: 'whole-60', reason: 'INSUFFICIENT_TIME' },
    ]);

    const fitsSecondSlotInput: BuildPlanInput = {
      user: baseUser,
      from: at('08:00'),
      to: at('10:15'),
      tasks: [
        makeTask('whole-60', 60, { priority: 'HIGH', isSplittable: false }),
        makeTask('small-30', 30, { priority: 'MEDIUM', isSplittable: false }),
      ],
      occupied: [range('08:45', '09:15')],
      existingBlocks: [],
    };

    const fitPlan = buildPlan(fitsSecondSlotInput);
    assertScheduleInvariants(fitsSecondSlotInput, fitPlan);
    expect(fitPlan.unscheduled).toEqual([]);
    expect(fitPlan.blocks.map(b => [b.taskId, b.startTime, b.endTime])).toEqual([
      ['small-30', at('08:00'), at('08:30')],
      ['whole-60', at('09:15'), at('10:15')],
    ]);
  });
});

describe('Adversarial Stress Harness: Fuzzing & Property-Based Verification', () => {
  it('executes 30 randomized competitive instances with zero constraint violations', () => {
    const rng = mulberry32(20261129);
    const minBlockChoices = [15, 30, 45];
    const travelChoices = [0, 10, 15, 20];
    const locations: Array<string | null> = ['Library', 'Home', 'Lab A', null];
    const priorities: Array<PlanningTask['priority']> = ['HIGH', 'MEDIUM', 'LOW'];

    const pick = <T,>(arr: readonly T[]): T => arr[Math.floor(rng() * arr.length)];
    const randInt = (min: number, max: number) => min + Math.floor(rng() * (max - min + 1));

    let totalScheduledBlocks = 0;
    let totalUnscheduledTasks = 0;

    for (let instance = 0; instance < 30; instance++) {
      const minBlockMinutes = pick(minBlockChoices);
      const travelMinutes = pick(travelChoices);
      const user: PlanningSettings = {
        activeStartTime: '07:00',
        activeEndTime: '22:00',
        breakStartTime: '11:30',
        breakEndTime: '13:00',
        timezone: 'Asia/Ho_Chi_Minh',
        minBlockMinutes,
        travelMinutes,
      };

      const from = at('07:00');
      const to = at('22:00');
      const occupiedCount = randInt(1, 4);
      const occupied: Interval[] = [];
      let cursorMin = 7 * 60 + randInt(0, 60);
      for (let o = 0; o < occupiedCount; o++) {
        const occStart = cursorMin + randInt(15, 90);
        const occDur = randInt(30, 90);
        const occEnd = occStart + occDur;
        if (occEnd >= 21 * 60) break;
        const fmt = (m: number) =>
          `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
        occupied.push(range(fmt(occStart), fmt(occEnd), pick(locations)));
        cursorMin = occEnd;
      }

      const taskCount = randInt(6, 12);
      const tasks: PlanningTask[] = [];
      for (let t = 0; t < taskCount; t++) {
        const dur = minBlockMinutes + randInt(0, 4) * 15;
        const deadlineHour = randInt(9, 22);
        const deadlineMin = deadlineHour === 22 ? 0 : pick([0, 15, 30, 45]);
        const deadlineStr = `${String(deadlineHour).padStart(2, '0')}:${String(deadlineMin).padStart(2, '0')}`;
        tasks.push(
          makeTask(`fuzz-${instance}-${t}`, dur, {
            priority: pick(priorities),
            isSplittable: rng() > 0.4,
            deadline: at(deadlineStr),
            location: pick(locations),
            createdAt: new Date(+at('06:00') + t * MINUTE),
          }),
        );
      }

      const input: BuildPlanInput = { user, from, to, tasks, occupied, existingBlocks: [] };

      for (const strategy of ['BACKTRACKING', 'BASIC_BACKTRACKING', 'GREEDY'] as const) {
        const plan = buildPlan(input, { strategy, maxBacktracks: 250 });
        assertScheduleInvariants(input, plan);
        totalScheduledBlocks += plan.blocks.length;
        totalUnscheduledTasks += plan.unscheduled.length;
        if (strategy !== 'GREEDY') {
          expect(plan.backtracks).toBeDefined();
          expect(plan.backtracks!).toBeLessThanOrEqual(250);
        }
      }
    }

    expect(totalScheduledBlocks).toBeGreaterThan(0);
    expect(totalUnscheduledTasks).toBeGreaterThan(0);
  });
});
