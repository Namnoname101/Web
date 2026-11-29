import { describe, expect, it } from 'vitest';
import {
  allowedWindows,
  buildPlan,
  buildPlanBacktracking,
  buildPlanBasicBacktracking,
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
  activeStartTime: '08:00',
  activeEndTime: '17:00',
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
  deadline: at('17:00'),
  priority: 'MEDIUM',
  isSplittable: true,
  createdAt: at('06:00'),
  ...extra,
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

/** Verify hard CSP invariants locally within this suite. */
function assertPlanInvariants(input: BuildPlanInput, plan: Plan): number {
  const windows = allowedWindows(input.user, input.from, input.to);
  const taskMap = new Map(input.tasks.map(t => [t.id, t]));
  const blocksByTask = new Map<string, Plan['blocks']>();
  let totalMinutes = 0;

  for (let i = 0; i < plan.blocks.length; i++) {
    const block = plan.blocks[i];
    const durationMin = (+block.endTime - +block.startTime) / MINUTE;
    const task = taskMap.get(block.taskId);

    expect(task).toBeDefined();
    expect(+block.endTime).toBeGreaterThan(+block.startTime);
    expect(durationMin).toBeGreaterThanOrEqual(input.user.minBlockMinutes);
    expect(+block.endTime).toBeLessThanOrEqual(+task!.deadline);

    const inAllowed = windows.some(
      w => +block.startTime >= +w.startTime && +block.endTime <= +w.endTime,
    );
    expect(inAllowed).toBe(true);

    if (i > 0) {
      expect(+plan.blocks[i - 1].startTime).toBeLessThanOrEqual(+block.startTime);
    }

    for (let j = i + 1; j < plan.blocks.length; j++) {
      expect(overlaps(block, plan.blocks[j])).toBe(false);
      expect(conflicts(block, plan.blocks[j], input.user.travelMinutes)).toBe(false);
    }

    for (const occ of input.occupied) {
      expect(overlaps(block, occ)).toBe(false);
      expect(conflicts(block, occ, input.user.travelMinutes)).toBe(false);
    }

    totalMinutes += durationMin;
    const list = blocksByTask.get(block.taskId) ?? [];
    list.push(block);
    blocksByTask.set(block.taskId, list);
  }

  const unscheduledIds = new Set(plan.unscheduled.map(u => u.taskId));
  expect(unscheduledIds.size).toBe(plan.unscheduled.length);

  for (const task of input.tasks) {
    const taskBlocks = blocksByTask.get(task.id) ?? [];
    const scheduled = taskBlocks.length > 0;
    const unscheduled = unscheduledIds.has(task.id);
    expect(scheduled !== unscheduled).toBe(true);

    if (scheduled) {
      const sumMin = taskBlocks.reduce(
        (sum, b) => sum + (+b.endTime - +b.startTime) / MINUTE,
        0,
      );
      expect(sumMin).toBe(task.durationMinutes);
      if (!task.isSplittable) {
        expect(taskBlocks).toHaveLength(1);
      }
    }
  }

  return totalMinutes;
}

function createOverconstrained10TaskInput(): BuildPlanInput {
  const tasks: PlanningTask[] = [
    makeTask('oc-h1', 90, { priority: 'HIGH', deadline: at('12:00'), isSplittable: false }),
    makeTask('oc-h2', 90, { priority: 'HIGH', deadline: at('17:00'), isSplittable: false }),
    makeTask('oc-h3', 60, { priority: 'HIGH', deadline: at('11:00'), isSplittable: false }),
    makeTask('oc-m1', 120, { priority: 'MEDIUM', deadline: at('16:00'), isSplittable: true }),
    makeTask('oc-m2', 90, { priority: 'MEDIUM', deadline: at('11:30'), isSplittable: false }),
    makeTask('oc-m3', 90, { priority: 'MEDIUM', deadline: at('17:00'), isSplittable: false }),
    makeTask('oc-m4', 90, { priority: 'MEDIUM', deadline: at('15:00'), isSplittable: true }),
    makeTask('oc-l1', 90, { priority: 'LOW', deadline: at('10:00'), isSplittable: false }),
    makeTask('oc-l2', 90, { priority: 'LOW', deadline: at('14:30'), isSplittable: false }),
    makeTask('oc-l3', 90, { priority: 'LOW', deadline: at('17:00'), isSplittable: true }),
  ];

  return {
    user: baseUser,
    from: at('08:00'),
    to: at('17:00'),
    tasks,
    occupied: [],
    existingBlocks: [],
  };
}

describe('Challenger M1-2: Counterexample & Backtracking Mechanics', () => {
  it('Verifies mathematical genuineness of counterexample (Greedy deterministically fails, Backtracking succeeds)', () => {
    const flexHigh = makeTask('flex-high', 60, {
      priority: 'HIGH',
      deadline: at('10:00'),
      isSplittable: false,
    });
    const tightMed = makeTask('tight-med', 60, {
      priority: 'MEDIUM',
      deadline: at('09:00'),
      isSplittable: false,
    });

    const permutations = [
      [flexHigh, tightMed],
      [tightMed, flexHigh],
    ];

    for (const tasks of permutations) {
      const input: BuildPlanInput = {
        user: baseUser,
        from: at('08:00'),
        to: at('10:00'),
        tasks,
        occupied: [],
        existingBlocks: [],
      };

      const greedy = buildPlan(input, { strategy: 'GREEDY' });
      assertPlanInvariants(input, greedy);
      expect(greedy.blocks).toHaveLength(1);
      expect(greedy.blocks[0].taskId).toBe('flex-high');
      expect(greedy.unscheduled).toMatchObject([
        { taskId: 'tight-med', reason: 'INSUFFICIENT_TIME' },
      ]);

      const greedyScore = evaluateScheduleScore(
        tasks,
        new Set(greedy.blocks.map(b => b.taskId)),
        greedy.blocks,
        input.user,
      );

      for (const strategy of ['BACKTRACKING', 'BASIC_BACKTRACKING'] as const) {
        const bt = buildPlan(input, { strategy });
        assertPlanInvariants(input, bt);
        expect(bt.unscheduled).toEqual([]);
        expect(bt.blocks.map(b => [b.taskId, b.startTime, b.endTime])).toEqual([
          ['tight-med', at('08:00'), at('09:00')],
          ['flex-high', at('09:00'), at('10:00')],
        ]);
        expect(bt.backtracks).toBeGreaterThanOrEqual(1);

        const btScore = evaluateScheduleScore(
          tasks,
          new Set(bt.blocks.map(b => b.taskId)),
          bt.blocks,
          input.user,
        );
        expect(btScore.scheduledTaskCount).toBeGreaterThan(greedyScore.scheduledTaskCount);
        expect(btScore.priorityScore).toBeGreaterThan(greedyScore.priorityScore);
      }
    }
  });
});

describe('Challenger M1-2: Stress Test Overconstrained Scenarios (10 tasks, 15h in 8h window)', () => {
  it('Supplies 10 tasks requiring 15 hours in an 8-hour window (480 mins total capacity)', () => {
    const input = createOverconstrained10TaskInput();
    const totalRequestedMinutes = input.tasks.reduce((sum, t) => sum + t.durationMinutes, 0);
    const windows = allowedWindows(input.user, input.from, input.to);
    const totalCapacityMinutes = windows.reduce(
      (sum, w) => sum + (+w.endTime - +w.startTime) / MINUTE,
      0,
    );

    expect(totalRequestedMinutes).toBe(15 * 60);
    expect(totalCapacityMinutes).toBe(480);

    const plan = buildPlan(input);
    const scheduledMinutes = assertPlanInvariants(input, plan);

    expect(scheduledMinutes).toBeLessThanOrEqual(480);
    expect(plan.blocks.length).toBeGreaterThan(0);
    expect(plan.unscheduled.length).toBeGreaterThan(0);
    for (const item of plan.unscheduled) {
      expect(item.reason).toBe('INSUFFICIENT_TIME');
    }

    const scheduledIds = new Set(plan.blocks.map(b => b.taskId));
    expect(scheduledIds.size + plan.unscheduled.length).toBe(10);
    expect(scheduledIds.has('oc-h1')).toBe(true);
    expect(scheduledIds.has('oc-h2')).toBe(true);
    expect(scheduledIds.has('oc-h3')).toBe(true);
  });

  it('Respects maxBacktracks strictly across varying limits (0, 10, 50, 100, 2000)', () => {
    const input = createOverconstrained10TaskInput();
    const limits = [0, 10, 50, 100, 2000];

    for (const strategy of ['BACKTRACKING', 'BASIC_BACKTRACKING'] as const) {
      const observedByLimit = new Map<number, number>();

      for (const limit of limits) {
        const plan = buildPlan(input, { strategy, maxBacktracks: limit });
        const scheduledMinutes = assertPlanInvariants(input, plan);

        expect(scheduledMinutes).toBeLessThanOrEqual(480);
        expect(plan.backtracks).toBeDefined();
        expect(plan.backtracks!).toBeGreaterThanOrEqual(0);
        expect(plan.backtracks!).toBeLessThanOrEqual(limit);
        observedByLimit.set(limit, plan.backtracks!);

        if (limit === 0) {
          expect(plan.backtracks).toBe(0);
        }
      }

      expect(observedByLimit.get(2000)!).toBeGreaterThan(0);
      if (strategy === 'BASIC_BACKTRACKING') {
        for (const limit of limits) {
          expect(observedByLimit.get(limit)).toBe(limit);
        }
      } else {
        expect(observedByLimit.get(10)).toBe(10);
        expect(observedByLimit.get(2000)!).toBeGreaterThan(10);
      }
    }
  });

  it('Stress tests deep recursion and memory stability with 30 competing tasks', () => {
    const rng = mulberry32(20261129);
    const priorities: Array<PlanningTask['priority']> = ['HIGH', 'MEDIUM', 'LOW'];
    const locations: Array<string | null> = ['Room 101', 'Library', 'Home', null];
    const stressUser: PlanningSettings = { ...baseUser, travelMinutes: 10 };

    const tasks: PlanningTask[] = [];
    for (let i = 0; i < 30; i++) {
      const durationMinutes = 30 + Math.floor(rng() * 3) * 30;
      const deadlineHour = 9 + Math.floor(rng() * 9);
      const deadlineStr = `${String(Math.min(17, deadlineHour)).padStart(2, '0')}:00`;
      tasks.push(
        makeTask(`stress-${i}`, durationMinutes, {
          priority: priorities[i % 3],
          isSplittable: i % 2 === 0,
          deadline: at(deadlineStr),
          location: locations[i % locations.length],
          createdAt: new Date(+at('06:00') + i * MINUTE),
        }),
      );
    }

    const occupied: Interval[] = [
      { startTime: at('09:30'), endTime: at('10:00'), location: 'Room 101' },
      { startTime: at('14:30'), endTime: at('15:15'), location: 'Library' },
    ];
    const input: BuildPlanInput = {
      user: stressUser,
      from: at('08:00'),
      to: at('17:00'),
      tasks,
      occupied,
      existingBlocks: [],
    };
    const snapshot = JSON.stringify({ tasks, occupied });

    const plan = buildPlan(input);
    const scheduledMinutes = assertPlanInvariants(input, plan);

    expect(scheduledMinutes).toBeGreaterThan(0);
    expect(plan.blocks.length).toBeGreaterThan(0);
    expect(plan.backtracks).toBeDefined();
    expect(plan.backtracks!).toBeLessThanOrEqual(2000);
    expect(JSON.stringify({ tasks, occupied })).toBe(snapshot);
  });

  it('Verifies dispatcher strategy parameter defaulting to BACKTRACKING and fallback to GREEDY', () => {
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

    const defaultPlan = buildPlan(input);
    const explicitBacktracking = buildPlan(input, { strategy: 'BACKTRACKING' });
    const directBacktracking = buildPlanBacktracking(input);

    expect(defaultPlan).toEqual(explicitBacktracking);
    expect(defaultPlan).toEqual(directBacktracking);
    expect(defaultPlan.unscheduled).toEqual([]);
    expect(defaultPlan.blocks.map(b => b.taskId)).toEqual(['tight-med', 'flex-high']);
    expect(defaultPlan.backtracks).toBeGreaterThanOrEqual(1);
    assertPlanInvariants(input, defaultPlan);

    const basicBacktracking = buildPlan(input, { strategy: 'BASIC_BACKTRACKING' });
    const directBasic = buildPlanBasicBacktracking(input);
    expect(basicBacktracking).toEqual(directBasic);
    expect(basicBacktracking.unscheduled).toEqual([]);
    expect(basicBacktracking.blocks.map(b => b.taskId)).toEqual(['tight-med', 'flex-high']);
    expect(basicBacktracking.backtracks).toBeGreaterThanOrEqual(1);
    assertPlanInvariants(input, basicBacktracking);

    const greedyPlan = buildPlan(input, { strategy: 'GREEDY' });
    const directGreedy = buildPlanGreedy(input);
    expect(greedyPlan).toEqual(directGreedy);
    expect(greedyPlan.backtracks).toBeUndefined();
    expect(greedyPlan.blocks.map(b => b.taskId)).toEqual(['flex-high']);
    expect(greedyPlan.unscheduled).toMatchObject([
      { taskId: 'tight-med', reason: 'INSUFFICIENT_TIME' },
    ]);
    assertPlanInvariants(input, greedyPlan);
  });
});
