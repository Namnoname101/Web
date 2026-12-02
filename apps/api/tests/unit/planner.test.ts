import { describe, expect, it } from 'vitest';
import {
  allowedWindows,
  buildPlan,
  conflicts,
  evaluateScheduleScore,
  type PlanningSettings,
  type PlanningTask,
} from '../../src/modules/scheduling/planner.js';

const at = (time: string) => new Date(`2030-09-12T${time}:00+07:00`);
const user: PlanningSettings = { activeStartTime: '07:00', activeEndTime: '22:00', breakStartTime: '11:30', breakEndTime: '13:00', timezone: 'Asia/Ho_Chi_Minh', minBlockMinutes: 30, travelMinutes: 0 };
const task = (id: string, durationMinutes: number, extra: Partial<PlanningTask> = {}): PlanningTask => ({ id, title: id, durationMinutes, deadline: at('22:00'), priority: 'MEDIUM', isSplittable: true, createdAt: at('06:00'), ...extra });
const plan = (tasks: PlanningTask[], options: Partial<Parameters<typeof buildPlan>[0]> = {}) => buildPlan({ user, from: at('07:00'), to: at('22:00'), tasks, occupied: [], existingBlocks: [], ...options });
const range = (start: string, end: string, location: string | null = null) => ({ startTime: at(start), endTime: at(end), location });

describe('student-controlled scheduling invariants', () => {
  it('U1: excludes the break and outside active hours in the student timezone', () => {
    expect(allowedWindows(user, at('00:00'), at('23:59'))).toEqual([range('07:00', '11:30'), range('13:00', '22:00')].map(({ location, ...r }) => r));
  });
  it('U2: clips occupied intervals crossing the horizon and break', () => {
    const result = plan([task('a', 180)], { occupied: [range('06:00','08:00'), range('10:00','14:00')] });
    expect(result.blocks.map(b => [b.startTime,b.endTime])).toEqual([[at('08:00'),at('10:00')],[at('14:00'),at('15:00')]]);
  });
  it('U3: uses HIGH then MEDIUM then LOW and earliest deadline within each group', () => {
    const result = plan([task('low',30,{priority:'LOW',deadline:at('10:00')}),task('h2',30,{priority:'HIGH'}),task('m',30),task('h1',30,{priority:'HIGH',deadline:at('10:00')})]);
    expect(result.blocks.map(b => b.taskId)).toEqual(['h1','h2','m','low']);
  });
  it('U4: does not commit an incomplete task and lets a smaller task use the gap', () => {
    const result = plan([task('large',90,{priority:'HIGH'}), task('small',30)], { to: at('08:00') });
    expect(result.blocks.map(b => b.taskId)).toEqual(['small']);
    expect(result.unscheduled[0]).toMatchObject({taskId:'large',reason:'INSUFFICIENT_TIME'});
  });
  it('U5: splits 70 as 40+30 instead of producing a 10-minute tail', () => {
    const result = plan([task('a',70)], { to: at('10:00'), occupied: [range('08:00','09:00')] });
    expect(result.blocks.map(b => (+b.endTime-+b.startTime)/60000)).toEqual([40,30]);
  });
  it('U6: honors a custom minimum and never places work after deadline', () => {
    const result = plan([task('a',30,{deadline:at('07:30')}), task('short',15,{deadline:at('07:45')})], { user:{...user,minBlockMinutes:15} });
    expect(result.blocks.map(b => b.endTime)).toEqual([at('07:30'),at('07:45')]);
  });
  it('U7: keeps unsplittable tasks whole and fills the earlier small gap', () => {
    const result = plan([task('large',90,{priority:'HIGH',isSplittable:false}),task('small',30)], { to:at('10:30'),occupied:[range('07:30','09:00')] });
    expect(result.blocks.map(b => [b.taskId,b.startTime])).toEqual([['small',at('07:00')],['large',at('09:00')]]);
  });
  it('U8: respects all existing allocations including blocks outside the horizon', () => {
    const result = plan([task('a',90)], { existingBlocks:[{...range('05:00','06:00'),taskId:'a'}] });
    expect(result.blocks).toHaveLength(1);
    expect(result.blocks[0].endTime).toEqual(at('07:30'));
  });
  it('U9: reserves travel time, omitting it only for known matching locations', () => {
    const result = plan([task('a',30,{location:'Library'})], { user:{...user,travelMinutes:15},occupied:[range('07:00','08:00','Building A')] });
    expect(result.blocks[0].startTime).toEqual(at('08:15'));
    const same = plan([task('a',30,{location:' library '})], { user:{...user,travelMinutes:15},occupied:[range('07:00','08:00','Library')] });
    expect(same.blocks[0].startTime).toEqual(at('08:00'));
    expect(conflicts(range('07:00','08:00'),range('08:00','09:00'),15)).toBe(true);
  });
  it('U10: keeps split pieces acceptance-safe across a break shorter than the travel buffer', () => {
    const shortBreak = { ...user, activeEndTime:'10:00', breakStartTime:'08:00', breakEndTime:'08:05', travelMinutes:15 };
    const unknown = plan([task('unknown',120)], { user:shortBreak, to:at('10:00') });
    expect(unknown.blocks.map(b => [b.startTime,b.endTime])).toEqual([
      [at('07:00'),at('08:00')], [at('08:15'),at('09:15')],
    ]);
    expect(conflicts(unknown.blocks[0], unknown.blocks[1], shortBreak.travelMinutes)).toBe(false);

    const known = plan([task('known',120,{location:'Library'})], { user:shortBreak, to:at('10:00') });
    expect(known.blocks.map(b => [b.startTime,b.endTime])).toEqual([
      [at('07:00'),at('08:00')], [at('08:05'),at('09:05')],
    ]);
    expect(conflicts(known.blocks[0], known.blocks[1], shortBreak.travelMinutes)).toBe(false);
  });
  it('U11: rounds the start inward and cannot allocate past the clipped end', () => {
    const result = plan([task('a',30)],{from:new Date(+at('07:00')+1000),to:at('07:31')});
    expect(result.blocks[0].startTime).toEqual(at('07:01'));
    expect(result.blocks[0].endTime).toEqual(at('07:31'));
  });
  it('U12: rejects invalid settings and nonexistent DST wall times', () => {
    expect(()=>allowedWindows({...user,breakEndTime:'23:00'},at('07:00'),at('22:00'))).toThrow();
    expect(()=>allowedWindows({...user,timezone:'America/New_York',activeStartTime:'02:30'},new Date('2030-03-10T00:00:00-05:00'),new Date('2030-03-11T00:00:00-04:00'))).toThrow('NONEXISTENT_LOCAL_TIME');
  });
  it('U13: never mutates input occupied intervals or tasks', () => {
    const tasks=[task('a',60)], occupied=[range('08:00','09:00')];
    const before=JSON.stringify({tasks,occupied}); plan(tasks,{occupied});
    expect(JSON.stringify({tasks,occupied})).toBe(before);
  });
  it('counterexample: greedy fails due to myopic choice while backtracking achieves 100% schedule', () => {
    const fromTime = at('08:00');
    const toTime = at('10:00');
    const tasks: PlanningTask[] = [
      task('task-flexible', 60, { priority: 'HIGH', deadline: at('10:00'), isSplittable: false }),
      task('task-tight', 60, { priority: 'MEDIUM', deadline: at('09:00'), isSplittable: false }),
    ];

    // 1. Greedy baseline fails due to myopic placement
    const greedyResult = buildPlan(
      { user, from: fromTime, to: toTime, tasks, occupied: [], existingBlocks: [] },
      { strategy: 'GREEDY' }
    );
    expect(greedyResult.blocks).toHaveLength(1);
    expect(greedyResult.blocks[0].taskId).toBe('task-flexible');
    expect(greedyResult.unscheduled).toHaveLength(1);
    expect(greedyResult.unscheduled[0]).toMatchObject({ taskId: 'task-tight', reason: 'INSUFFICIENT_TIME' });

    // 2. CSP Backtracking + MRV schedules 100%
    const btResult = buildPlan(
      { user, from: fromTime, to: toTime, tasks, occupied: [], existingBlocks: [] },
      { strategy: 'BACKTRACKING' }
    );
    expect(btResult.blocks).toHaveLength(2);
    expect(btResult.unscheduled).toHaveLength(0);
    expect(btResult.blocks.map(b => b.taskId).sort()).toEqual(['task-flexible', 'task-tight']);
    const tightBlock = btResult.blocks.find(b => b.taskId === 'task-tight')!;
    expect(+tightBlock.endTime).toBeLessThanOrEqual(+at('09:00'));
  });
  it('U14: BASIC_BACKTRACKING resolves counterexample without MRV or forward checking', () => {
    const result = buildPlan(
      { user, from: at('08:00'), to: at('10:00'), tasks: [
        task('task-flexible', 60, { priority: 'HIGH', deadline: at('10:00'), isSplittable: false }),
        task('task-tight', 60, { priority: 'MEDIUM', deadline: at('09:00'), isSplittable: false }),
      ], occupied: [], existingBlocks: [] },
      { strategy: 'BASIC_BACKTRACKING' },
    );
    expect(result.blocks).toHaveLength(2);
    expect(result.unscheduled).toHaveLength(0);
    expect(result.backtracks).toBeGreaterThanOrEqual(1);
  });
  it('U15: evaluateScheduleScore counts priority once per unique task and scores soft quality', () => {
    const tLow = task('low-split', 90, { priority: 'LOW', deadline: at('22:00') });
    const tHigh = task('high-whole', 90, { priority: 'HIGH', deadline: at('22:00') });
    const splitBlocks = [
      { taskId: 'low-split', taskTitle: 'low', startTime: at('07:00'), endTime: at('07:30'), location: null },
      { taskId: 'low-split', taskTitle: 'low', startTime: at('08:00'), endTime: at('08:30'), location: null },
      { taskId: 'low-split', taskTitle: 'low', startTime: at('10:30'), endTime: at('11:00'), location: null },
    ];
    const wholeBlocks = [
      { taskId: 'low-split', taskTitle: 'low', startTime: at('07:00'), endTime: at('08:30'), location: null },
    ];
    const splitScore = evaluateScheduleScore([tLow, tHigh], new Set(['low-split']), splitBlocks, user);
    const wholeScore = evaluateScheduleScore([tLow, tHigh], new Set(['low-split']), wholeBlocks, user);
    expect(splitScore.priorityScore).toBe(10);
    expect(wholeScore.priorityScore).toBe(10);
    expect(splitScore.fragmentCount).toBe(2);
    expect(wholeScore.fragmentCount).toBe(0);
    expect(wholeScore.softScore).toBeGreaterThan(splitScore.softScore);
  });
  it('U16: enforces exact maxBacktracks budget for 0 (forward pass) and 1 (second alternative)', () => {
    for (const strategy of ['BACKTRACKING', 'BASIC_BACKTRACKING'] as const) {
      const zeroBudget = buildPlan(
        {
          user,
          from: at('08:00'),
          to: at('10:00'),
          tasks: [task('solo', 60, { priority: 'HIGH', deadline: at('10:00'), isSplittable: false })],
          occupied: [],
          existingBlocks: [],
        },
        { strategy, maxBacktracks: 0 },
      );
      expect(zeroBudget.blocks).toHaveLength(1);
      expect(zeroBudget.unscheduled).toHaveLength(0);
      expect(zeroBudget.backtracks).toBe(0);

      const oneBudget = buildPlan(
        {
          user,
          from: at('08:00'),
          to: at('10:00'),
          tasks: [
            task('task-flexible', 60, { priority: 'HIGH', deadline: at('10:00'), isSplittable: false }),
            task('task-tight', 60, { priority: 'MEDIUM', deadline: at('09:00'), isSplittable: false }),
          ],
          occupied: [],
          existingBlocks: [],
        },
        { strategy, maxBacktracks: 1 },
      );
      expect(oneBudget.blocks).toHaveLength(2);
      expect(oneBudget.unscheduled).toHaveLength(0);
      expect(oneBudget.backtracks).toBe(1);
    }
  });
  it('U17: BACKTRACKING skips blocking intra-tier task to maximize scheduledTaskCount and priorityScore', () => {
    const result = buildPlan(
      {
        user,
        from: at('08:00'),
        to: at('10:00'),
        tasks: [
          task('big', 120, { priority: 'HIGH', deadline: at('10:00'), isSplittable: false }),
          task('s1', 60, { priority: 'HIGH', deadline: at('10:00'), isSplittable: false }),
          task('s2', 60, { priority: 'HIGH', deadline: at('10:00'), isSplittable: false }),
        ],
        occupied: [],
        existingBlocks: [],
      },
      { strategy: 'BACKTRACKING' },
    );
    expect(result.blocks.map(b => b.taskId).sort()).toEqual(['s1', 's2']);
    expect(result.unscheduled).toMatchObject([{ taskId: 'big', reason: 'INSUFFICIENT_TIME' }]);
  });
  it('U18: evaluateScheduleScore counts same-day non-break large gaps and long streaks > 120m', () => {
    const t1 = task('t1', 30, { priority: 'HIGH', deadline: at('22:00') });
    const t2 = task('t2', 30, { priority: 'MEDIUM', deadline: at('22:00') });
    const t3 = task('t3', 60, { priority: 'HIGH', deadline: at('22:00') });
    const t4 = task('t4', 60, { priority: 'MEDIUM', deadline: at('22:00') });

    // Non-break 90m morning gap (07:30 -> 09:00) counts as 1 largeGapCount
    const morningGapScore = evaluateScheduleScore(
      [t1, t2],
      new Set(['t1', 't2']),
      [
        { taskId: 't1', taskTitle: 't1', startTime: at('07:00'), endTime: at('07:30'), location: null },
        { taskId: 't2', taskTitle: 't2', startTime: at('09:00'), endTime: at('09:30'), location: null },
      ],
      user,
    );
    expect(morningGapScore.largeGapCount).toBe(1);
    expect(morningGapScore.longStreakCount).toBe(0);

    // 90m gap spanning configured break 11:30..13:00 counts as 0 largeGapCount
    const lunchGapScore = evaluateScheduleScore(
      [t1, t2],
      new Set(['t1', 't2']),
      [
        { taskId: 't1', taskTitle: 't1', startTime: at('11:00'), endTime: at('11:30'), location: null },
        { taskId: 't2', taskTitle: 't2', startTime: at('13:00'), endTime: at('13:30'), location: null },
      ],
      user,
    );
    expect(lunchGapScore.largeGapCount).toBe(0);

    // Consecutive blocks with < 10m gaps totaling 150m (> 120m) count as 1 longStreakCount
    const streakScore = evaluateScheduleScore(
      [t3, t4, t1],
      new Set(['t3', 't4', 't1']),
      [
        { taskId: 't3', taskTitle: 't3', startTime: at('07:00'), endTime: at('08:00'), location: null },
        { taskId: 't4', taskTitle: 't4', startTime: at('08:05'), endTime: at('09:05'), location: null },
        { taskId: 't1', taskTitle: 't1', startTime: at('09:10'), endTime: at('09:40'), location: null },
      ],
      user,
    );
    expect(streakScore.longStreakCount).toBe(1);
    expect(streakScore.largeGapCount).toBe(0);

    // 10m break resets streak so 60m + 90m stays <= 120m per run
    const brokenStreakScore = evaluateScheduleScore(
      [t3, t4, t1],
      new Set(['t3', 't4', 't1']),
      [
        { taskId: 't3', taskTitle: 't3', startTime: at('07:00'), endTime: at('08:00'), location: null },
        { taskId: 't4', taskTitle: 't4', startTime: at('08:10'), endTime: at('09:10'), location: null },
        { taskId: 't1', taskTitle: 't1', startTime: at('09:15'), endTime: at('09:45'), location: null },
      ],
      user,
    );
    expect(brokenStreakScore.longStreakCount).toBe(0);
  });
});
