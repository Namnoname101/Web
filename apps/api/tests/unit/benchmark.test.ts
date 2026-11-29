import { describe, expect, it } from 'vitest';
import { performance } from 'node:perf_hooks';
import {
  buildPlan,
  evaluateScheduleScore,
  type Interval,
  type Plan,
  type PlanningSettings,
  type PlanningStrategy,
  type PlanningTask,
} from '../../src/modules/scheduling/planner.js';
import { computeLatencyStats } from '../../scripts/benchmark-csp.js';

const user: PlanningSettings = {
  activeStartTime: '07:00',
  activeEndTime: '22:00',
  breakStartTime: '11:30',
  breakEndTime: '13:00',
  timezone: 'Asia/Ho_Chi_Minh',
  minBlockMinutes: 30,
  travelMinutes: 15,
};

const baseDate = '2026-10-20';
const from = new Date(`${baseDate}T07:00:00+07:00`);
const to = new Date(`${baseDate}T22:00:00+07:00`);

const occupied: Interval[] = [
  { startTime: new Date(`${baseDate}T07:00:00+07:00`), endTime: new Date(`${baseDate}T09:30:00+07:00`), location: 'UED_Room_A' },
  { startTime: new Date(`${baseDate}T14:00:00+07:00`), endTime: new Date(`${baseDate}T16:00:00+07:00`), location: 'UED_Room_B' },
];

function generateTasks(count: number): PlanningTask[] {
  const priorities: Array<'HIGH' | 'MEDIUM' | 'LOW'> = ['HIGH', 'MEDIUM', 'LOW', 'MEDIUM', 'HIGH'];
  const locations = ['Home', 'Library', 'UED_Room_A'];
  const durations = [30, 30, 60, 30, 60, 90];
  const deadlines = ['18:00', '21:00', '21:30', '22:00'];
  const tasks: PlanningTask[] = [];
  for (let i = 1; i <= count; i++) {
    tasks.push({
      id: `task-${i}`,
      title: `Nhiệm vụ ${i}`,
      durationMinutes: durations[(i - 1) % durations.length],
      deadline: new Date(`${baseDate}T${deadlines[(i - 1) % deadlines.length]}:00+07:00`),
      priority: priorities[(i - 1) % priorities.length],
      isSplittable: i % 2 === 0,
      createdAt: new Date(`${baseDate}T06:00:00+07:00`),
      location: locations[(i - 1) % locations.length],
    });
  }
  return tasks;
}

describe('computeLatencyStats', () => {
  it('throws EMPTY_SAMPLES when given an empty array', () => {
    expect(() => computeLatencyStats([])).toThrow('EMPTY_SAMPLES');
  });

  it('returns identical percentiles for a single-element array', () => {
    expect(computeLatencyStats([12.3456])).toEqual({
      mean_ms: 12.346,
      min_ms: 12.346,
      p50_ms: 12.346,
      p95_ms: 12.346,
      max_ms: 12.346,
    });
  });

  it('computes exact min, p50, p95, max, and mean on unsorted input using linear interpolation', () => {
    expect(computeLatencyStats([40, 10, 30, 20])).toEqual({
      mean_ms: 25,
      min_ms: 10,
      p50_ms: 25,
      p95_ms: 38.5,
      max_ms: 40,
    });

    expect(computeLatencyStats([100, 10, 50, 20, 30])).toEqual({
      mean_ms: 42,
      min_ms: 10,
      p50_ms: 30,
      p95_ms: 90,
      max_ms: 100,
    });

    expect(computeLatencyStats([3.4564, 1.2349, 2.3451])).toEqual({
      mean_ms: 2.345,
      min_ms: 1.235,
      p50_ms: 2.345,
      p95_ms: 3.345,
      max_ms: 3.456,
    });
  });
});

describe('Benchmark thực nghiệm 3 chiến lược thuật toán buildPlan', () => {
  it('đo đạc hiệu năng với 5, 10, 20, 50 tasks trên GREEDY, BASIC_BACKTRACKING, BACKTRACKING', () => {
    const testCounts = [5, 10, 20, 50];
    const strategies: PlanningStrategy[] = ['GREEDY', 'BASIC_BACKTRACKING', 'BACKTRACKING'];
    const iterations = 3;
    const maxBacktracks = 2000;

    console.log('\n--- KET QUA THUC NGHIEM 3 CHIEN LUOC BUILDPLAN ---');
    for (const count of testCounts) {
      const tasks = generateTasks(count);
      const input = { user, from, to, tasks, occupied, existingBlocks: [] };

      for (const strategy of strategies) {
        const samplesMs: number[] = [];
        let lastPlan: Plan = { blocks: [], unscheduled: [] };

        for (let i = 0; i < iterations; i++) {
          const start = performance.now();
          lastPlan = buildPlan(input, { strategy, maxBacktracks });
          samplesMs.push(performance.now() - start);
        }

        const stats = computeLatencyStats(samplesMs);
        for (const value of Object.values(stats)) {
          expect(Number.isFinite(value)).toBe(true);
          expect(value).toBeGreaterThanOrEqual(0);
        }
        expect(stats.min_ms).toBeLessThanOrEqual(stats.p50_ms);
        expect(stats.p50_ms).toBeLessThanOrEqual(stats.p95_ms);
        expect(stats.p95_ms).toBeLessThanOrEqual(stats.max_ms);

        const assignedTaskIds = new Set(lastPlan.blocks.map(b => b.taskId));
        expect(assignedTaskIds.size + lastPlan.unscheduled.length).toBe(count);

        const score = evaluateScheduleScore(tasks, assignedTaskIds, lastPlan.blocks, user);
        expect(Number.isFinite(score.priorityScore)).toBe(true);
        expect(Number.isFinite(score.softScore)).toBe(true);

        if (strategy !== 'GREEDY') {
          expect(lastPlan.backtracks).toBeDefined();
          expect(Number.isFinite(lastPlan.backtracks)).toBe(true);
          expect(lastPlan.backtracks).toBeGreaterThanOrEqual(0);
          expect(lastPlan.backtracks).toBeLessThanOrEqual(maxBacktracks);
        }

        const successRate = ((assignedTaskIds.size / count) * 100).toFixed(1);
        console.log(
          `[N=${count} | ${strategy}] mean=${stats.mean_ms.toFixed(3)}ms p50=${stats.p50_ms.toFixed(3)}ms p95=${stats.p95_ms.toFixed(3)}ms | scheduled=${assignedTaskIds.size}/${count} (${successRate}%) | bt=${lastPlan.backtracks ?? 0}`,
        );
      }
    }
    console.log('--------------------------------------------------\n');
  });
});
