/**
 * 3-Way Multi-Seed Benchmark Suite: Greedy vs. Basic Backtracking vs. Heuristic Backtracking (MRV + FC)
 * Part A: Deterministic T1-T5 workloads (apples-to-apples with 05/11 baseline) with per-run latency percentiles.
 * Part B: 10 deterministic seeds x 3 constrained/overconstrained scenarios.
 * Directly executable: npm run benchmark:csp --workspace @personal-schedule/api
 */

import { performance } from 'node:perf_hooks';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildPlanBacktracking,
  buildPlanBasicBacktracking,
  buildPlanGreedy,
  evaluateScheduleScore,
  type BuildPlanInput,
  type Interval,
  type Plan,
  type PlanningSettings,
  type PlanningTask,
} from '../src/modules/scheduling/planner.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export type StrategyKey = 'GREEDY' | 'BASIC_BACKTRACKING' | 'BACKTRACKING';

export interface StrategyConfig {
  key: StrategyKey;
  label: string;
  run: (input: BuildPlanInput) => Plan;
}

export interface LatencyStats {
  mean_ms: number;
  min_ms: number;
  p50_ms: number;
  p95_ms: number;
  max_ms: number;
}

export interface StrategyRunMetrics extends LatencyStats {
  scheduled_tasks: number;
  total_tasks: number;
  success_rate_pct: number;
  total_blocks: number;
  unscheduled_count: number;
  backtracks: number;
  priority_score: number;
  soft_score: number;
}

export interface TierComparison {
  tier: string;
  name: string;
  count: number;
  strategies: Record<StrategyKey, StrategyRunMetrics>;
  comparison: {
    backtracking_vs_greedy: {
      additional_tasks: number;
      success_rate_diff_pct: number;
      priority_score_diff: number;
      slowdown_factor_mean: number;
    };
    backtracking_vs_basic: {
      additional_tasks: number;
      backtrack_diff: number;
      backtrack_reduction_pct: number;
      p50_speedup_factor: number;
    };
  };
}

export interface WinTieLossSummary {
  wins: number;
  ties: number;
  losses: number;
}

export interface MultiSeedStrategyAggregate {
  latency: LatencyStats;
  avg_scheduled_tasks: number;
  avg_success_rate_pct: number;
  avg_total_blocks: number;
  avg_backtracks: number;
  avg_priority_score: number;
  avg_soft_score: number;
}

export interface MultiSeedSeedSnapshot {
  seed: number;
  strategies: Record<StrategyKey, {
    scheduled_tasks: number;
    priority_score: number;
    soft_score: number;
    backtracks: number;
    p50_ms: number;
    p95_ms: number;
    max_ms: number;
  }>;
}

export interface MultiSeedScenarioResult {
  id: 'tight_12' | 'mixed_20' | 'overconstrained_30';
  name: string;
  task_count: number;
  seed_count: number;
  iterations_per_seed: number;
  strategies: Record<StrategyKey, MultiSeedStrategyAggregate>;
  comparison: {
    backtracking_vs_greedy: {
      scheduled_tasks: WinTieLossSummary & {
        total_additional_tasks: number;
        avg_additional_tasks: number;
      };
      priority_score: WinTieLossSummary & {
        avg_diff: number;
      };
    };
    backtracking_vs_basic: {
      avg_backtracks_basic: number;
      avg_backtracks_backtracking: number;
      backtrack_reduction_pct: number;
      p50_speedup_factor: number;
      p95_speedup_factor: number;
    };
  };
  seed_runs: MultiSeedSeedSnapshot[];
}

export interface BenchmarkEnvironment {
  nodeVersion: string;
  platform: NodeJS.Platform;
  arch: string;
  cpuModel: string;
  generatedAt: string;
}

export interface BenchmarkReport {
  generatedAt: string;
  environment: BenchmarkEnvironment;
  settings: {
    calendar: PlanningSettings;
    occupied: Interval[];
    maxBacktracks: number;
    partA: {
      warmupRuns: number;
      measuredIterations: number;
    };
    partB: {
      seeds: readonly number[];
      warmupRuns: number;
      measuredIterations: number;
    };
  };
  tiers: TierComparison[];
  multi_seed: {
    scenarios: MultiSeedScenarioResult[];
    summary: {
      total_instances: number;
      backtracking_vs_greedy: {
        scheduled_tasks: WinTieLossSummary & { total_additional_tasks: number };
        priority_score: WinTieLossSummary;
      };
      backtracking_vs_basic: {
        avg_backtracks_basic: number;
        avg_backtracks_backtracking: number;
        backtrack_reduction_pct: number;
      };
      overall_latency: Record<StrategyKey, LatencyStats>;
    };
  };
  analysis: {
    summary: string;
    observed_peak_latency: Record<StrategyKey, { max_p95_ms: number; max_ms: number }>;
  };
}

export const MAX_BACKTRACKS = 2000;
export const PART_A_WARMUP_RUNS = 3;
export const PART_A_MEASURED_ITERATIONS = 20;
export const PART_B_WARMUP_RUNS = 1;
export const PART_B_MEASURED_ITERATIONS = 4;
export const MULTI_SEED_LIST = [1001, 1002, 1003, 1004, 1005, 1006, 1007, 1008, 1009, 1010] as const;

export const STRATEGIES: readonly StrategyConfig[] = [
  {
    key: 'GREEDY',
    label: 'Greedy',
    run: (input) => buildPlanGreedy(input),
  },
  {
    key: 'BASIC_BACKTRACKING',
    label: 'Basic BT',
    run: (input) => buildPlanBasicBacktracking(input, { maxBacktracks: MAX_BACKTRACKS }),
  },
  {
    key: 'BACKTRACKING',
    label: 'Heuristic BT (MRV+FC)',
    run: (input) => buildPlanBacktracking(input, { maxBacktracks: MAX_BACKTRACKS }),
  },
] as const;

export const studentSettings: PlanningSettings = {
  activeStartTime: '07:00',
  activeEndTime: '22:00',
  breakStartTime: '11:30',
  breakEndTime: '13:00',
  timezone: 'Asia/Ho_Chi_Minh',
  minBlockMinutes: 30,
  travelMinutes: 15,
};

export const baseDate = '2026-10-20';
export const horizonFrom = new Date(`${baseDate}T07:00:00+07:00`);
export const horizonTo = new Date(`${baseDate}T22:00:00+07:00`);

export const studentOccupied: Interval[] = [
  {
    startTime: new Date(`${baseDate}T07:00:00+07:00`),
    endTime: new Date(`${baseDate}T09:30:00+07:00`),
    location: 'UED_Room_A',
  },
  {
    startTime: new Date(`${baseDate}T14:00:00+07:00`),
    endTime: new Date(`${baseDate}T16:00:00+07:00`),
    location: 'UED_Room_B',
  },
];

export const TIERS = [
  { id: 'T1', name: 'Tải nhẹ (Light)', count: 5 },
  { id: 'T2', name: 'Tải cơ bản (Basic)', count: 10 },
  { id: 'T3', name: 'Tải trung bình (Medium)', count: 20 },
  { id: 'T4', name: 'Tải cao (High)', count: 35 },
  { id: 'T5', name: 'Tải quá tải (Stress)', count: 50 },
] as const;

interface MultiSeedScenarioSpec {
  id: 'tight_12' | 'mixed_20' | 'overconstrained_30';
  name: string;
  taskCount: number;
  durations: readonly number[];
  deadlines: readonly string[];
  locations: ReadonlyArray<string | null>;
  splittableRate: number;
  priorities: ReadonlyArray<'HIGH' | 'MEDIUM' | 'LOW'>;
}

const MULTI_SEED_SCENARIOS: readonly MultiSeedScenarioSpec[] = [
  {
    id: 'tight_12',
    name: '12 tasks tight (deadline đan xen & không chia nhỏ xen kẽ)',
    taskCount: 12,
    durations: [45, 60, 60, 90, 120],
    deadlines: ['11:30', '14:00', '17:30', '19:00', '20:30', '21:30'],
    locations: ['Home', 'Library', 'UED_Room_A', 'UED_Room_B'],
    splittableRate: 0.45,
    priorities: ['HIGH', 'MEDIUM', 'LOW', 'MEDIUM', 'HIGH'],
  },
  {
    id: 'mixed_20',
    name: '20 tasks mixed (tải cạnh tranh hỗn hợp đa địa điểm)',
    taskCount: 20,
    durations: [30, 45, 60, 90],
    deadlines: ['11:30', '14:00', '16:30', '18:00', '20:00', '21:00', '22:00'],
    locations: ['Home', 'Library', 'UED_Room_A', null],
    splittableRate: 0.6,
    priorities: ['HIGH', 'MEDIUM', 'LOW'],
  },
  {
    id: 'overconstrained_30',
    name: '30 tasks overconstrained (vô nghiệm toàn phần, ép Max-CSP)',
    taskCount: 30,
    durations: [45, 60, 90, 120],
    deadlines: ['09:30', '11:30', '14:00', '17:30', '18:30', '21:00', '22:00'],
    locations: ['Home', 'Library', 'UED_Room_A', 'UED_Room_B'],
    splittableRate: 0.5,
    priorities: ['HIGH', 'MEDIUM', 'LOW'],
  },
] as const;

function roundTo(value: number, decimals: number): number {
  return Number(value.toFixed(decimals));
}

function interpolateQuantile(sorted: readonly number[], q: number): number {
  const pos = (sorted.length - 1) * q;
  const lower = Math.floor(pos);
  const upper = Math.ceil(pos);
  if (lower === upper) return sorted[lower];
  const weight = pos - lower;
  return sorted[lower] + (sorted[upper] - sorted[lower]) * weight;
}

/**
 * Compute mean and linear-interpolated quantile latency statistics in milliseconds.
 * Throws EMPTY_SAMPLES if `samplesMs` is empty.
 */
export function computeLatencyStats(samplesMs: readonly number[]): LatencyStats {
  if (samplesMs.length === 0) {
    throw new Error('EMPTY_SAMPLES');
  }
  for (const sample of samplesMs) {
    if (!Number.isFinite(sample)) {
      throw new Error('INVALID_SAMPLE');
    }
  }
  const sorted = [...samplesMs].sort((a, b) => a - b);
  const total = sorted.reduce((acc, value) => acc + value, 0);
  return {
    mean_ms: roundTo(total / sorted.length, 3),
    min_ms: roundTo(sorted[0], 3),
    p50_ms: roundTo(interpolateQuantile(sorted, 0.5), 3),
    p95_ms: roundTo(interpolateQuantile(sorted, 0.95), 3),
    max_ms: roundTo(sorted[sorted.length - 1], 3),
  };
}

/** Deterministic PRNG (Mulberry32) for reproducible multi-seed benchmark scenarios. */
export function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pickRandom<T>(rng: () => number, items: readonly T[]): T {
  return items[Math.floor(rng() * items.length)];
}

/** Deterministic T1-T5 task generator matching the 05/11 benchmark baseline. */
export function generateDeterministicTasks(count: number): PlanningTask[] {
  const priorities: Array<'HIGH' | 'MEDIUM' | 'LOW'> = ['HIGH', 'MEDIUM', 'LOW', 'MEDIUM', 'HIGH'];
  const locations = ['Home', 'Library', 'UED_Room_A'];
  const durations = [30, 30, 60, 30, 60, 90];
  const deadlines = ['18:00', '21:00', '21:30', '22:00'];

  const tasks: PlanningTask[] = [];
  for (let i = 1; i <= count; i++) {
    const durationMinutes = durations[(i - 1) % durations.length];
    const priority = priorities[(i - 1) % priorities.length];
    const isSplittable = i % 2 === 0;
    const location = locations[(i - 1) % locations.length];
    const deadlineTime = deadlines[(i - 1) % deadlines.length];

    tasks.push({
      id: `task-${i}`,
      title: `Nhiệm vụ ${i}`,
      durationMinutes,
      deadline: new Date(`${baseDate}T${deadlineTime}:00+07:00`),
      priority,
      isSplittable,
      createdAt: new Date(`${baseDate}T06:00:00+07:00`),
      location,
    });
  }
  return tasks;
}

function buildSeededOccupied(scenarioId: MultiSeedScenarioSpec['id'], rng: () => number): Interval[] {
  if (scenarioId === 'tight_12') {
    const extraSlots: Interval[] = [
      { startTime: new Date(`${baseDate}T16:30:00+07:00`), endTime: new Date(`${baseDate}T17:30:00+07:00`), location: 'Library' },
      { startTime: new Date(`${baseDate}T17:00:00+07:00`), endTime: new Date(`${baseDate}T18:30:00+07:00`), location: 'UED_Room_A' },
      { startTime: new Date(`${baseDate}T19:00:00+07:00`), endTime: new Date(`${baseDate}T20:00:00+07:00`), location: 'Library' },
    ];
    return [...studentOccupied, pickRandom(rng, extraSlots)];
  }

  if (scenarioId === 'mixed_20') {
    if (rng() < 0.5) {
      return [
        ...studentOccupied,
        { startTime: new Date(`${baseDate}T18:00:00+07:00`), endTime: new Date(`${baseDate}T19:00:00+07:00`), location: 'Library' },
      ];
    }
    return [...studentOccupied];
  }

  const eveningSlot: Interval = rng() < 0.5
    ? { startTime: new Date(`${baseDate}T17:30:00+07:00`), endTime: new Date(`${baseDate}T19:00:00+07:00`), location: 'Library' }
    : { startTime: new Date(`${baseDate}T18:30:00+07:00`), endTime: new Date(`${baseDate}T20:00:00+07:00`), location: 'UED_Room_A' };

  return [
    ...studentOccupied,
    { startTime: new Date(`${baseDate}T10:00:00+07:00`), endTime: new Date(`${baseDate}T11:30:00+07:00`), location: 'UED_Room_B' },
    { startTime: new Date(`${baseDate}T16:00:00+07:00`), endTime: new Date(`${baseDate}T16:30:00+07:00`), location: 'UED_Room_B' },
    eveningSlot,
  ];
}

function generateSeededScenarioInput(spec: MultiSeedScenarioSpec, seed: number): BuildPlanInput {
  const rng = mulberry32(seed);
  const occupied = buildSeededOccupied(spec.id, rng);
  const tasks: PlanningTask[] = [];

  for (let i = 1; i <= spec.taskCount; i++) {
    const durationMinutes = pickRandom(rng, spec.durations);
    const deadlineTime = pickRandom(rng, spec.deadlines);
    const priority = pickRandom(rng, spec.priorities);
    const location = pickRandom(rng, spec.locations);
    const isSplittable = rng() < spec.splittableRate;
    const createdMinute = String(Math.floor(rng() * 59)).padStart(2, '0');

    tasks.push({
      id: `${spec.id}-s${seed}-t${i}`,
      title: `Seed ${seed} Task ${i}`,
      durationMinutes,
      deadline: new Date(`${baseDate}T${deadlineTime}:00+07:00`),
      priority,
      isSplittable,
      createdAt: new Date(`${baseDate}T06:${createdMinute}:00+07:00`),
      location,
    });
  }

  return {
    user: studentSettings,
    from: horizonFrom,
    to: horizonTo,
    tasks,
    occupied,
    existingBlocks: [],
  };
}

/** Execute warmup and per-iteration latency measurements for one strategy on one input. */
export function measureStrategy(
  strategy: StrategyConfig,
  input: BuildPlanInput,
  warmupRuns: number,
  measuredIterations: number,
): { metrics: StrategyRunMetrics; samplesMs: number[] } {
  for (let w = 0; w < warmupRuns; w++) {
    strategy.run(input);
  }

  const samplesMs: number[] = [];
  let lastPlan: Plan = { blocks: [], unscheduled: [], backtracks: 0 };

  for (let i = 0; i < measuredIterations; i++) {
    const start = performance.now();
    lastPlan = strategy.run(input);
    samplesMs.push(performance.now() - start);
  }

  const latency = computeLatencyStats(samplesMs);
  const assignedTaskIds = new Set(lastPlan.blocks.map(b => b.taskId));
  const score = evaluateScheduleScore(input.tasks, assignedTaskIds, lastPlan.blocks, input.user);
  const totalTasks = input.tasks.length;
  const scheduledTasks = totalTasks - lastPlan.unscheduled.length;
  const successRatePct = totalTasks > 0 ? roundTo((scheduledTasks / totalTasks) * 100, 1) : 0;

  return {
    metrics: {
      ...latency,
      scheduled_tasks: scheduledTasks,
      total_tasks: totalTasks,
      success_rate_pct: successRatePct,
      total_blocks: lastPlan.blocks.length,
      unscheduled_count: lastPlan.unscheduled.length,
      backtracks: lastPlan.backtracks ?? 0,
      priority_score: score.priorityScore,
      soft_score: score.softScore,
    },
    samplesMs,
  };
}

function measureAllStrategies(
  input: BuildPlanInput,
  warmupRuns: number,
  measuredIterations: number,
): {
  metricsByStrategy: Record<StrategyKey, StrategyRunMetrics>;
  samplesByStrategy: Record<StrategyKey, number[]>;
} {
  const metricsByStrategy = {} as Record<StrategyKey, StrategyRunMetrics>;
  const samplesByStrategy = {} as Record<StrategyKey, number[]>;

  for (const strategy of STRATEGIES) {
    const measured = measureStrategy(strategy, input, warmupRuns, measuredIterations);
    metricsByStrategy[strategy.key] = measured.metrics;
    samplesByStrategy[strategy.key] = measured.samplesMs;
  }

  return { metricsByStrategy, samplesByStrategy };
}

function warmUpJitCompiler(): void {
  for (const tier of TIERS) {
    const input: BuildPlanInput = {
      user: studentSettings,
      from: horizonFrom,
      to: horizonTo,
      tasks: generateDeterministicTasks(tier.count),
      occupied: studentOccupied,
      existingBlocks: [],
    };
    for (const strategy of STRATEGIES) {
      for (let w = 0; w < 2; w++) {
        strategy.run(input);
      }
    }
  }
}

function runPartADeterministicTiers(): TierComparison[] {
  const tiers: TierComparison[] = [];

  for (const tier of TIERS) {
    const input: BuildPlanInput = {
      user: studentSettings,
      from: horizonFrom,
      to: horizonTo,
      tasks: generateDeterministicTasks(tier.count),
      occupied: studentOccupied,
      existingBlocks: [],
    };

    const { metricsByStrategy } = measureAllStrategies(input, PART_A_WARMUP_RUNS, PART_A_MEASURED_ITERATIONS);
    const greedy = metricsByStrategy.GREEDY;
    const basic = metricsByStrategy.BASIC_BACKTRACKING;
    const bt = metricsByStrategy.BACKTRACKING;

    tiers.push({
      tier: tier.id,
      name: tier.name,
      count: tier.count,
      strategies: metricsByStrategy,
      comparison: {
        backtracking_vs_greedy: {
          additional_tasks: bt.scheduled_tasks - greedy.scheduled_tasks,
          success_rate_diff_pct: roundTo(bt.success_rate_pct - greedy.success_rate_pct, 1),
          priority_score_diff: bt.priority_score - greedy.priority_score,
          slowdown_factor_mean: roundTo(bt.mean_ms / Math.max(0.001, greedy.mean_ms), 1),
        },
        backtracking_vs_basic: {
          additional_tasks: bt.scheduled_tasks - basic.scheduled_tasks,
          backtrack_diff: bt.backtracks - basic.backtracks,
          backtrack_reduction_pct: basic.backtracks > 0
            ? roundTo(((basic.backtracks - bt.backtracks) / basic.backtracks) * 100, 1)
            : 0,
          p50_speedup_factor: roundTo(basic.p50_ms / Math.max(0.001, bt.p50_ms), 2),
        },
      },
    });
  }

  return tiers;
}

function recordWinTieLoss(summary: WinTieLossSummary, delta: number): void {
  if (delta > 0) summary.wins++;
  else if (delta < 0) summary.losses++;
  else summary.ties++;
}

function averageField(items: readonly StrategyRunMetrics[], field: keyof StrategyRunMetrics): number {
  const sum = items.reduce((acc, item) => acc + Number(item[field]), 0);
  return sum / items.length;
}

function runPartBMultiSeedSuite(): {
  scenarios: MultiSeedScenarioResult[];
  summary: BenchmarkReport['multi_seed']['summary'];
} {
  const scenarios: MultiSeedScenarioResult[] = [];
  const totalScheduledWtl: WinTieLossSummary = { wins: 0, ties: 0, losses: 0 };
  const totalPriorityWtl: WinTieLossSummary = { wins: 0, ties: 0, losses: 0 };
  let totalAdditionalTasksAll = 0;
  let totalBasicBacktracksAll = 0;
  let totalBtBacktracksAll = 0;
  let totalSeedRuns = 0;

  const globalSamplesByStrategy: Record<StrategyKey, number[]> = {
    GREEDY: [],
    BASIC_BACKTRACKING: [],
    BACKTRACKING: [],
  };

  for (const spec of MULTI_SEED_SCENARIOS) {
    const scenarioSamples: Record<StrategyKey, number[]> = {
      GREEDY: [],
      BASIC_BACKTRACKING: [],
      BACKTRACKING: [],
    };
    const scenarioSeedMetrics: Record<StrategyKey, StrategyRunMetrics[]> = {
      GREEDY: [],
      BASIC_BACKTRACKING: [],
      BACKTRACKING: [],
    };
    const seedRuns: MultiSeedSeedSnapshot[] = [];

    const scheduledWtl: WinTieLossSummary = { wins: 0, ties: 0, losses: 0 };
    const priorityWtl: WinTieLossSummary = { wins: 0, ties: 0, losses: 0 };
    let additionalTasksSum = 0;
    let priorityDiffSum = 0;

    for (const seed of MULTI_SEED_LIST) {
      const input = generateSeededScenarioInput(spec, seed);
      const { metricsByStrategy, samplesByStrategy } = measureAllStrategies(
        input,
        PART_B_WARMUP_RUNS,
        PART_B_MEASURED_ITERATIONS,
      );

      const snapshotStrategies = {} as MultiSeedSeedSnapshot['strategies'];
      for (const strategy of STRATEGIES) {
        const m = metricsByStrategy[strategy.key];
        scenarioSamples[strategy.key].push(...samplesByStrategy[strategy.key]);
        globalSamplesByStrategy[strategy.key].push(...samplesByStrategy[strategy.key]);
        scenarioSeedMetrics[strategy.key].push(m);
        snapshotStrategies[strategy.key] = {
          scheduled_tasks: m.scheduled_tasks,
          priority_score: m.priority_score,
          soft_score: m.soft_score,
          backtracks: m.backtracks,
          p50_ms: m.p50_ms,
          p95_ms: m.p95_ms,
          max_ms: m.max_ms,
        };
      }
      seedRuns.push({ seed, strategies: snapshotStrategies });

      const greedy = metricsByStrategy.GREEDY;
      const bt = metricsByStrategy.BACKTRACKING;
      const basic = metricsByStrategy.BASIC_BACKTRACKING;

      const taskDelta = bt.scheduled_tasks - greedy.scheduled_tasks;
      const priorityDelta = bt.priority_score - greedy.priority_score;

      recordWinTieLoss(scheduledWtl, taskDelta);
      recordWinTieLoss(priorityWtl, priorityDelta);
      recordWinTieLoss(totalScheduledWtl, taskDelta);
      recordWinTieLoss(totalPriorityWtl, priorityDelta);

      additionalTasksSum += taskDelta;
      priorityDiffSum += priorityDelta;
      totalAdditionalTasksAll += taskDelta;
      totalBasicBacktracksAll += basic.backtracks;
      totalBtBacktracksAll += bt.backtracks;
      totalSeedRuns++;
    }

    const strategiesAgg = {} as Record<StrategyKey, MultiSeedStrategyAggregate>;
    for (const strategy of STRATEGIES) {
      const list = scenarioSeedMetrics[strategy.key];
      strategiesAgg[strategy.key] = {
        latency: computeLatencyStats(scenarioSamples[strategy.key]),
        avg_scheduled_tasks: roundTo(averageField(list, 'scheduled_tasks'), 2),
        avg_success_rate_pct: roundTo(averageField(list, 'success_rate_pct'), 1),
        avg_total_blocks: roundTo(averageField(list, 'total_blocks'), 2),
        avg_backtracks: roundTo(averageField(list, 'backtracks'), 1),
        avg_priority_score: roundTo(averageField(list, 'priority_score'), 1),
        avg_soft_score: roundTo(averageField(list, 'soft_score'), 4),
      };
    }

    const basicAgg = strategiesAgg.BASIC_BACKTRACKING;
    const btAgg = strategiesAgg.BACKTRACKING;
    const backtrackReductionPct = basicAgg.avg_backtracks > 0
      ? roundTo(((basicAgg.avg_backtracks - btAgg.avg_backtracks) / basicAgg.avg_backtracks) * 100, 1)
      : 0;

    scenarios.push({
      id: spec.id,
      name: spec.name,
      task_count: spec.taskCount,
      seed_count: MULTI_SEED_LIST.length,
      iterations_per_seed: PART_B_MEASURED_ITERATIONS,
      strategies: strategiesAgg,
      comparison: {
        backtracking_vs_greedy: {
          scheduled_tasks: {
            ...scheduledWtl,
            total_additional_tasks: additionalTasksSum,
            avg_additional_tasks: roundTo(additionalTasksSum / MULTI_SEED_LIST.length, 2),
          },
          priority_score: {
            ...priorityWtl,
            avg_diff: roundTo(priorityDiffSum / MULTI_SEED_LIST.length, 1),
          },
        },
        backtracking_vs_basic: {
          avg_backtracks_basic: basicAgg.avg_backtracks,
          avg_backtracks_backtracking: btAgg.avg_backtracks,
          backtrack_reduction_pct: backtrackReductionPct,
          p50_speedup_factor: roundTo(basicAgg.latency.p50_ms / Math.max(0.001, btAgg.latency.p50_ms), 2),
          p95_speedup_factor: roundTo(basicAgg.latency.p95_ms / Math.max(0.001, btAgg.latency.p95_ms), 2),
        },
      },
      seed_runs: seedRuns,
    });
  }

  const overallLatency = {} as Record<StrategyKey, LatencyStats>;
  for (const strategy of STRATEGIES) {
    overallLatency[strategy.key] = computeLatencyStats(globalSamplesByStrategy[strategy.key]);
  }

  const avgBasicBt = roundTo(totalBasicBacktracksAll / totalSeedRuns, 1);
  const avgBtBt = roundTo(totalBtBacktracksAll / totalSeedRuns, 1);
  const overallBtReductionPct = avgBasicBt > 0
    ? roundTo(((avgBasicBt - avgBtBt) / avgBasicBt) * 100, 1)
    : 0;

  return {
    scenarios,
    summary: {
      total_instances: totalSeedRuns,
      backtracking_vs_greedy: {
        scheduled_tasks: {
          ...totalScheduledWtl,
          total_additional_tasks: totalAdditionalTasksAll,
        },
        priority_score: totalPriorityWtl,
      },
      backtracking_vs_basic: {
        avg_backtracks_basic: avgBasicBt,
        avg_backtracks_backtracking: avgBtBt,
        backtrack_reduction_pct: overallBtReductionPct,
      },
      overall_latency: overallLatency,
    },
  };
}

function buildObservedAnalysis(
  env: BenchmarkEnvironment,
  tiers: TierComparison[],
  multiSeed: BenchmarkReport['multi_seed'],
): BenchmarkReport['analysis'] {
  const observedPeakLatency = {} as Record<StrategyKey, { max_p95_ms: number; max_ms: number }>;

  for (const strategy of STRATEGIES) {
    const tierP95 = tiers.map(t => t.strategies[strategy.key].p95_ms);
    const tierMax = tiers.map(t => t.strategies[strategy.key].max_ms);
    const seedP95 = multiSeed.scenarios.map(s => s.strategies[strategy.key].latency.p95_ms);
    const seedMax = multiSeed.scenarios.map(s => s.strategies[strategy.key].latency.max_ms);
    observedPeakLatency[strategy.key] = {
      max_p95_ms: roundTo(Math.max(...tierP95, ...seedP95), 3),
      max_ms: roundTo(Math.max(...tierMax, ...seedMax), 3),
    };
  }

  const t3 = tiers.find(t => t.tier === 'T3');
  const t3Delta = t3 ? t3.comparison.backtracking_vs_greedy.success_rate_diff_pct : 0;
  const btPeak = observedPeakLatency.BACKTRACKING;
  const basicPeak = observedPeakLatency.BASIC_BACKTRACKING;
  const greedyPeak = observedPeakLatency.GREEDY;
  const wtl = multiSeed.summary.backtracking_vs_greedy.scheduled_tasks;
  const btReduce = multiSeed.summary.backtracking_vs_basic.backtrack_reduction_pct;

  const summary =
    `Trên môi trường ${env.cpuModel} (${env.nodeVersion}, ${env.platform} ${env.arch}), ` +
    `BACKTRACKING (MRV+FC) đạt T3 chênh +${t3Delta}% tỷ lệ xếp lịch so với GREEDY; ` +
    `trên ${multiSeed.summary.total_instances} tổ hợp đa hạt giống Part B đạt ${wtl.wins} thắng / ${wtl.ties} hòa / ${wtl.losses} thua ` +
    `theo số nhiệm vụ xếp được (${wtl.total_additional_tasks >= 0 ? '+' : ''}${wtl.total_additional_tasks} tasks) ` +
    `và giảm ${btReduce}% số lần quay lui trung bình so với BASIC_BACKTRACKING. ` +
    `Độ trễ đỉnh quan sát được (peak p95 / max): GREEDY ${greedyPeak.max_p95_ms} / ${greedyPeak.max_ms} ms, ` +
    `BASIC_BACKTRACKING ${basicPeak.max_p95_ms} / ${basicPeak.max_ms} ms, ` +
    `BACKTRACKING ${btPeak.max_p95_ms} / ${btPeak.max_ms} ms.`;

  return {
    summary,
    observed_peak_latency: observedPeakLatency,
  };
}

function printPartATable(tiers: TierComparison[]): void {
  const line = '='.repeat(134);
  const sep = '-'.repeat(134);
  console.log(line);
  console.log('                       PART A: BANG DOI CHUNG 3 CHIEN LUOC T1 - T5 (MEASURED ITERATIONS = 20)');
  console.log(line);
  console.log(
    ' Tier         | Strategy             | mean (ms) |  p50 (ms) |  p95 (ms) |  max (ms) | Rate (%) | Tasks  | Blocks | Backtracks | Priority',
  );
  console.log(sep);

  for (const tier of tiers) {
    for (let idx = 0; idx < STRATEGIES.length; idx++) {
      const strategy = STRATEGIES[idx];
      const m = tier.strategies[strategy.key];
      const tierCell = (idx === 0 ? `${tier.tier} (${tier.count})` : '').padEnd(12);
      const stratCell = strategy.label.padEnd(20);
      const meanCell = m.mean_ms.toFixed(3).padStart(9);
      const p50Cell = m.p50_ms.toFixed(3).padStart(9);
      const p95Cell = m.p95_ms.toFixed(3).padStart(9);
      const maxCell = m.max_ms.toFixed(3).padStart(9);
      const rateCell = `${m.success_rate_pct.toFixed(1)}%`.padStart(8);
      const taskCell = `${m.scheduled_tasks}/${m.total_tasks}`.padStart(6);
      const blockCell = String(m.total_blocks).padStart(6);
      const btCell = String(m.backtracks).padStart(10);
      const prioCell = String(m.priority_score).padStart(8);
      console.log(
        ` ${tierCell} | ${stratCell} | ${meanCell} | ${p50Cell} | ${p95Cell} | ${maxCell} | ${rateCell} | ${taskCell} | ${blockCell} | ${btCell} | ${prioCell}`,
      );
    }
    console.log(sep);
  }
  console.log(line);
}

function printPartBTable(scenarios: MultiSeedScenarioResult[], summary: BenchmarkReport['multi_seed']['summary']): void {
  const line = '='.repeat(134);
  const sep = '-'.repeat(134);
  console.log('\n' + line);
  console.log('                    PART B: DA HAT GIONG (10 SEEDS x 3 SCENARIOS) — PHAN BO DO TRE & TY LE THANG/HOA');
  console.log(line);
  console.log(
    ' Scenario            | Strategy             | Avg Tasks |  p50 (ms) |  p95 (ms) |  max (ms) | Avg BT   | Avg Prio | BT vs Greedy (W/T/L)',
  );
  console.log(sep);

  for (const scenario of scenarios) {
    const wtl = scenario.comparison.backtracking_vs_greedy.scheduled_tasks;
    const wtlStr = `${wtl.wins}W/${wtl.ties}T/${wtl.losses}L (+${wtl.total_additional_tasks})`;

    for (let idx = 0; idx < STRATEGIES.length; idx++) {
      const strategy = STRATEGIES[idx];
      const agg = scenario.strategies[strategy.key];
      const scenCell = (idx === 0 ? scenario.id : '').padEnd(19);
      const stratCell = strategy.label.padEnd(20);
      const tasksCell = `${agg.avg_scheduled_tasks.toFixed(2)}/${scenario.task_count}`.padStart(9);
      const p50Cell = agg.latency.p50_ms.toFixed(3).padStart(9);
      const p95Cell = agg.latency.p95_ms.toFixed(3).padStart(9);
      const maxCell = agg.latency.max_ms.toFixed(3).padStart(9);
      const btCell = agg.avg_backtracks.toFixed(1).padStart(8);
      const prioCell = agg.avg_priority_score.toFixed(1).padStart(8);
      const wtlCell = (strategy.key === 'BACKTRACKING' ? wtlStr : '').padEnd(20);
      console.log(
        ` ${scenCell} | ${stratCell} | ${tasksCell} | ${p50Cell} | ${p95Cell} | ${maxCell} | ${btCell} | ${prioCell} | ${wtlCell}`,
      );
    }
    console.log(sep);
  }

  const totalWtl = summary.backtracking_vs_greedy.scheduled_tasks;
  console.log(
    ` Summary (${summary.total_instances} runs): BT vs Greedy tasks=${totalWtl.wins}W/${totalWtl.ties}T/${totalWtl.losses}L ` +
      `(+${totalWtl.total_additional_tasks}) | BT reduction vs Basic=${summary.backtracking_vs_basic.backtrack_reduction_pct}%`,
  );
  console.log(line);
}

/** Run the complete 3-way T1-T5 and multi-seed benchmark and persist JSON evidence. */
export function runBenchmark(): { report: BenchmarkReport; jsonPath: string } {
  const generatedAt = new Date().toISOString();
  const environment: BenchmarkEnvironment = {
    nodeVersion: process.version,
    platform: process.platform,
    arch: process.arch,
    cpuModel: os.cpus()[0]?.model ?? 'unknown',
    generatedAt,
  };

  console.log(
    `[Benchmark] Node ${environment.nodeVersion} | ${environment.platform} ${environment.arch} | CPU: ${environment.cpuModel}`,
  );
  console.log('[Benchmark] Warming up V8 JIT across T1-T5 and all 3 strategies...');
  warmUpJitCompiler();

  const tiers = runPartADeterministicTiers();
  const multiSeed = runPartBMultiSeedSuite();
  const analysis = buildObservedAnalysis(environment, tiers, multiSeed);

  printPartATable(tiers);
  printPartBTable(multiSeed.scenarios, multiSeed.summary);

  const report: BenchmarkReport = {
    generatedAt,
    environment,
    settings: {
      calendar: studentSettings,
      occupied: studentOccupied,
      maxBacktracks: MAX_BACKTRACKS,
      partA: {
        warmupRuns: PART_A_WARMUP_RUNS,
        measuredIterations: PART_A_MEASURED_ITERATIONS,
      },
      partB: {
        seeds: MULTI_SEED_LIST,
        warmupRuns: PART_B_WARMUP_RUNS,
        measuredIterations: PART_B_MEASURED_ITERATIONS,
      },
    },
    tiers,
    multi_seed: multiSeed,
    analysis,
  };

  const jsonPath = path.resolve(__dirname, '../../../docs/evidence/benchmark-results.json');
  fs.mkdirSync(path.dirname(jsonPath), { recursive: true });
  fs.writeFileSync(jsonPath, JSON.stringify(report, null, 2), 'utf-8');
  console.log(`\n[OK] Wrote benchmark evidence to: ${jsonPath}\n`);

  return { report, jsonPath };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runBenchmark();
}
