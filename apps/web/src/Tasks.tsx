import { useEffect, useId, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  AlertCircle,
  ArrowDownToLine,
  CalendarCheck2,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock3,
  CornerDownLeft,
  ListTodo,
  MapPin,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Undo2,
} from 'lucide-react';
import { PageHeader, Panel } from './AppShell';
import { ConfirmDialog, Empty, ErrorNotice, Field, Modal, PriorityBadge, Spinner, type Translate } from './components';
import { api, ApiError, errorMessage, formatDate, localDay, minutes, shiftDay, toInput } from './lib';
import { temporalState } from './agenda';
import { useTaskSessions } from './use-task-sessions';
import {
  blockMinutes,
  buildMilestoneBreakdown,
  estimateFeasibility,
  extractUpcomingCoursePrompts,
  filterTasks,
  inferSmartPriority,
  isActiveTask,
  sessionDurationLabel,
  suggestDurationMinutes,
  taskDeadlineInput,
  taskMetrics,
  taskSessionSummary,
  type TaskFilter,
} from './task-data';
import type { CalendarEvent, Locale, ScheduleBlock, Task, TaskHistoryPage, TaskStats, User } from './types';
import './tasks.css';

type Context = { now: number; user: User; locale: Locale; t: Translate };
export type TaskPrefill = { title?: string; deadline?: string; durationMinutes?: number };

const statusLabel = (task: Task, t: Translate) => ({
  PENDING: t('Cần làm', 'To do'),
  IN_PROGRESS: t('Đang thực hiện', 'In progress'),
  COMPLETED: t('Đã hoàn thành', 'Completed'),
  CANCELLED: t('Đã hủy', 'Cancelled'),
})[task.status];

const priorityLabel = (priority: Task['priority'], t: Translate) => (
  priority === 'HIGH' ? t('Cao', 'High') : priority === 'LOW' ? t('Thấp', 'Low') : t('Vừa', 'Medium')
);

function nextWeekendDay(day: string, timezone: string): string {
  const dow = Number(formatDate(`${day}T12:00:00Z`, timezone, 'i')); // 1=Mon .. 7=Sun
  const delta = dow === 7 ? 7 : 7 - dow;
  return shiftDay(day, delta);
}

export function TasksPage({
  now,
  tasks,
  stats,
  historyPage,
  historyLoading,
  loadMoreHistory,
  user,
  locale,
  t,
  open,
  create,
  createWithPrefill,
  planner,
  loading,
  error,
  retry,
  events = [],
  onQuickAdded,
  onNotify,
}: Context & {
  tasks: Task[];
  stats: TaskStats;
  historyPage: TaskHistoryPage;
  historyLoading: boolean;
  loadMoreHistory: () => Promise<void>;
  open: (task: Task) => void;
  create: () => void;
  createWithPrefill?: (prefill: TaskPrefill) => void;
  planner: () => void;
  loading: boolean;
  error: string;
  retry: () => void;
  events?: CalendarEvent[];
  blocks?: ScheduleBlock[];
  onQuickAdded?: () => Promise<void> | void;
  onNotify?: (msg: string) => void;
}) {
  const [filter, setFilter] = useState<TaskFilter>('active');
  const [search, setSearch] = useState('');
  const [priority, setPriority] = useState('all');
  const [quickInput, setQuickInput] = useState('');
  const [quickBusy, setQuickBusy] = useState(false);
  const [quickError, setQuickError] = useState('');
  const [quickReceipt, setQuickReceipt] = useState<{
    reply: string;
    runId: string | null;
    undone?: boolean;
  } | null>(null);
  const [undoBusy, setUndoBusy] = useState(false);

  const filtered = useMemo(() => filterTasks(tasks, filter, search, priority), [tasks, filter, search, priority]);
  const metrics = useMemo(() => taskMetrics(tasks, now), [tasks, now]);
  const coursePrompts = useMemo(() => extractUpcomingCoursePrompts(events, now, user.timezone), [events, now, user.timezone]);
  const narrowed = Boolean(search.trim()) || priority !== 'all';
  const isSemiAuto = user.automationMode === 'SEMI_AUTO';

  const submitQuickAdd = async (e: FormEvent) => {
    e.preventDefault();
    const message = quickInput.trim();
    if (message.length < 2 || quickBusy) return;
    setQuickBusy(true);
    setQuickError('');
    setQuickReceipt(null);
    try {
      const res = await api<{
        replyVi: string;
        replyEn: string;
        automationRunId: string | null;
      }>('/assistant/command', 'POST', { message });
      setQuickInput('');
      setQuickReceipt({
        reply: locale === 'vi' ? res.replyVi : res.replyEn,
        runId: res.automationRunId,
      });
      await onQuickAdded?.();
      onNotify?.(locale === 'vi' ? res.replyVi.slice(0, 120) : res.replyEn.slice(0, 120));
    } catch (err) {
      setQuickError(errorMessage(err, locale));
    } finally {
      setQuickBusy(false);
    }
  };

  const undoQuickAdd = async () => {
    if (!quickReceipt?.runId || undoBusy) return;
    setUndoBusy(true);
    setQuickError('');
    try {
      await api(`/automation/runs/${quickReceipt.runId}/undo`, 'POST', {});
      setQuickReceipt(prev => prev ? { ...prev, undone: true } : prev);
      await onQuickAdded?.();
      onNotify?.(t('Đã hoàn tác công việc vừa thêm.', 'Undo complete.'));
    } catch (err) {
      setQuickError(errorMessage(err, locale));
    } finally {
      setUndoBusy(false);
    }
  };

  return (
    <div className="tasks-workspace">
      <PageHeader
        eyebrow={t('CÔNG VIỆC', 'TASKS')}
        title={t('Việc cần làm', 'Tasks to do')}
        description={isSemiAuto
          ? t('Quản lý hạn nộp, thời lượng và độ ưu tiên. Bạn đang bật chế độ duyệt đề xuất trước khi áp dụng vào lịch.', 'Manage deadlines, duration and priority. Manual approval is enabled before calendar updates.')
          : t('Nhập việc cần làm — hệ thống tự đánh giá độ ưu tiên và xếp khung giờ tự học trước hạn nộp.', 'Add your work — priorities and study sessions before each deadline are arranged automatically.')}
        actions={
          <button className="button button-primary" onClick={create}>
            <Plus size={17} aria-hidden="true" />
            {t('Thêm công việc', 'Add a task')}
          </button>
        }
      />

      {/* Inline Natural-Language Quick Add + Course Prep Suggestions */}
      <section className="tasks-quick-add" aria-label={t('Thêm nhanh công việc', 'Quick add task')}>
        <form className="tasks-quick-form" onSubmit={submitQuickAdd}>
          <input
            type="text"
            className="tasks-quick-input"
            value={quickInput}
            onChange={e => setQuickInput(e.target.value)}
            placeholder={t('Thêm nhanh: “Thứ 6 nộp bài tập lớn CSDL cần 3 tiếng, làm gấp”…', 'Quick add: “Submit SQL project by Friday, 3 hours, urgent”…')}
            disabled={quickBusy}
            maxLength={400}
            aria-label={t('Nhập nhanh công việc cần làm', 'Quick add a task')}
          />
          <button type="submit" className="button button-primary tasks-quick-btn" disabled={quickBusy || quickInput.trim().length < 2}>
            {quickBusy ? <Spinner /> : <CornerDownLeft size={15} aria-hidden="true" />}
            <span>{t('Thêm & xếp', 'Add & schedule')}</span>
          </button>
        </form>

        {coursePrompts.length > 0 && (
          <div className="tasks-course-chips" aria-label={t('Gợi ý ôn tập theo môn sắp học', 'Upcoming class study suggestions')}>
            <span className="tasks-course-label">{t('Gợi ý từ lịch học:', 'From timetable:')}</span>
            {coursePrompts.map(cp => (
              <button
                key={cp.courseTitle}
                type="button"
                className="tasks-course-chip"
                onClick={() => (createWithPrefill ?? create)({
                  title: locale === 'vi' ? cp.prefillTitleVi : cp.prefillTitleEn,
                  deadline: cp.deadlineInput,
                  durationMinutes: 60,
                })}
              >
                <Plus size={12} aria-hidden="true" />
                <span>{t(`Ôn bài: ${cp.courseTitle}`, `Prep: ${cp.courseTitle}`)}</span>
              </button>
            ))}
          </div>
        )}

        {quickError && <div className="tasks-quick-error" role="alert">{quickError}</div>}

        {quickReceipt && (
          <div className="tasks-quick-receipt" role="status">
            <span>{quickReceipt.reply}</span>
            {quickReceipt.runId && !quickReceipt.undone && (
              <button type="button" className="tasks-quick-undo" disabled={undoBusy} onClick={() => void undoQuickAdd()}>
                {undoBusy ? <Spinner /> : <Undo2 size={13} aria-hidden="true" />}
                {t('Hoàn tác', 'Undo')}
              </button>
            )}
            {quickReceipt.undone && (
              <span className="tasks-quick-undone">{t('Đã hoàn tác', 'Undone')}</span>
            )}
          </div>
        )}
      </section>

      <div className="tasks-summary">
        <article>
          <h2>{t('Cần làm', 'To do')}</h2>
          <strong>{stats.active}</strong>
          <p>{t(`${metrics.scheduled} việc đã xếp đủ lịch`, `${metrics.scheduled} tasks fully scheduled`)}</p>
        </article>
        <article>
          <h2>{t('Deadline gần', 'Near deadlines')}</h2>
          <strong>{metrics.near}</strong>
          <p>
            {t('Trong 48 giờ tới', 'Within the next 48 hours')}
            {metrics.overdue > 0 && <span className="tasks-overdue"> · {metrics.overdue} {t('việc quá hạn', 'overdue tasks')}</span>}
          </p>
        </article>
        <article>
          <h2>{t('Đã hoàn thành', 'Completed')}</h2>
          <strong>{stats.completed}</strong>
          <p>{t('Tổng toàn bộ lịch sử', 'Across all history')}</p>
        </article>
      </div>

      <div className="tasks-planner-link">
        <p>
          <CalendarCheck2 size={16} aria-hidden="true" />
          {isSemiAuto
            ? t('Đang ở chế độ bán tự động: công việc mới chờ bạn xem và duyệt đề xuất trước khi đưa vào lịch.', 'Semi-automatic mode: new tasks wait for your approval before entering the calendar.')
            : t('Công việc mới được tự động xếp khung giờ tự học trước hạn nộp. Bạn có thể xem lại hoặc hoàn tác bất kỳ lúc nào.', 'New tasks are automatically placed into free slots before their deadline. You can review or undo anytime.')}
        </p>
        <button className="button button-secondary small-button" onClick={planner}>
          {t('Đề xuất xếp lịch', 'Schedule suggestions')}
          <ChevronRight size={14} aria-hidden="true" />
        </button>
      </div>

      <Panel
        title={t('Deadline sớm trước', 'Earliest deadlines first')}
        description={t('Cùng deadline: ưu tiên Cao → Vừa → Thấp.', 'Same deadline: High → Medium → Low priority.')}
      >
        <div className="tasks-toolbar">
          <div className="tasks-filters" role="group" aria-label={t('Lọc trạng thái công việc', 'Filter task status')}>
            {([
              ['active', t('Cần làm', 'To do')],
              ['scheduled', t('Đã xếp lịch', 'Scheduled')],
              ['COMPLETED', t('Hoàn thành', 'Completed')],
              ['all', t('Tất cả', 'All')],
            ] as const).map(([value, label]) => (
              <button key={value} aria-pressed={filter === value} onClick={() => setFilter(value)}>{label}</button>
            ))}
          </div>
          <div className="tasks-search-controls">
            <label className="tasks-search">
              <Search size={15} aria-hidden="true" />
              <input
                aria-label={t('Tìm công việc', 'Search tasks')}
                placeholder={t('Tìm công việc…', 'Search tasks…')}
                value={search}
                onChange={event => setSearch(event.target.value)}
              />
            </label>
            <select aria-label={t('Lọc độ ưu tiên', 'Filter priority')} value={priority} onChange={event => setPriority(event.target.value)}>
              <option value="all">{t('Mọi ưu tiên', 'All priorities')}</option>
              <option value="HIGH">{t('Cao', 'High')}</option>
              <option value="MEDIUM">{t('Vừa', 'Medium')}</option>
              <option value="LOW">{t('Thấp', 'Low')}</option>
            </select>
          </div>
        </div>
        {error && (
          <div className="tasks-load-error" role="status">
            <p>{t('Chưa cập nhật được dữ liệu. Đang hiển thị danh sách đã tải.', 'Refresh failed. Showing previously loaded tasks.')}</p>
            <button className="button button-secondary small-button" disabled={loading} onClick={retry}>{t('Thử lại', 'Retry')}</button>
          </div>
        )}
        {loading && <p className="tasks-loading" role="status"><Spinner />{t('Đang tải công việc…', 'Loading tasks…')}</p>}
        <div aria-busy={loading}>
          {filtered.length ? (
            <div className="tasks-list">
              {filtered.map(task => {
                const overdue = isActiveTask(task) && Date.parse(task.deadline) < now;
                return (
                  <button key={task.id} className={`tasks-row tasks-${task.status.toLowerCase()}`} onClick={() => open(task)}>
                    <span className="tasks-check" aria-hidden="true">
                      {task.status === 'COMPLETED' ? <Check size={14} /> : task.status === 'CANCELLED' ? '−' : null}
                    </span>
                    <span className="tasks-copy">
                      <strong>{task.title}</strong>
                      <span className={`tasks-deadline ${overdue ? 'tasks-overdue' : ''}`}>
                        Deadline {formatDate(task.deadline, user.timezone, 'dd/MM/yyyy · HH:mm', locale)}
                        {overdue && ` · ${t('Quá hạn', 'Overdue')}`}
                      </span>
                      <span className="tasks-row-meta">
                        <span><Clock3 size={12} aria-hidden="true" />{minutes(task.durationMinutes, locale)}</span>
                        <span>{statusLabel(task, t)}</span>
                      </span>
                      <span className={`tasks-plan-state ${task.isScheduled ? 'scheduled' : ''}`}>
                        <CalendarCheck2 size={12} aria-hidden="true" />
                        {isActiveTask(task)
                          ? task.isScheduled
                            ? t('Đã xếp lịch · Xem chi tiết các phiên', 'Scheduled · View session details')
                            : t('Chưa xếp đủ lịch', 'Not fully scheduled')
                          : t('Xem lịch sử phiên học', 'View session history')}
                      </span>
                    </span>
                    <PriorityBadge priority={task.priority} t={t} />
                    <ChevronRight size={16} aria-hidden="true" />
                  </button>
                );
              })}
            </div>
          ) : !loading && (
            <Empty
              icon={<ListTodo size={24} />}
              title={
                narrowed
                  ? t('Không có công việc phù hợp với bộ lọc.', 'No tasks match these filters.')
                  : filter === 'COMPLETED'
                    ? t('Chưa có công việc hoàn thành trong danh sách đã tải.', 'No completed tasks in the loaded list.')
                    : filter === 'scheduled'
                      ? t('Chưa có công việc được xếp đủ lịch.', 'No fully scheduled tasks.')
                      : t('Chưa có công việc nào.', 'No tasks yet.')
              }
              description={
                narrowed
                  ? t('Thử từ khóa hoặc độ ưu tiên khác.', 'Try another search or priority.')
                  : filter === 'COMPLETED'
                    ? t('Công việc hoàn thành được giữ lại trong lịch sử.', 'Completed tasks stay in history.')
                    : t('Thêm nhanh ở thanh phía trên hoặc bấm Thêm công việc.', 'Use the quick-add bar above or click Add a task.')
              }
            />
          )}
        </div>
        {historyPage.hasMore && (filter === 'COMPLETED' || filter === 'all') && (
          <div className="tasks-history">
            <p>{t('Bộ lọc và tìm kiếm chỉ áp dụng cho lịch sử đã tải. Tải thêm để xem các công việc cũ hơn.', 'Search and filters cover loaded history only. Load more for older tasks.')}</p>
            <button className="button button-quiet" disabled={historyLoading || loading} onClick={() => void loadMoreHistory()}>
              {historyLoading ? <Spinner /> : <ArrowDownToLine size={16} aria-hidden="true" />}
              {t('Tải thêm lịch sử công việc', 'Load more task history')}
            </button>
          </div>
        )}
      </Panel>
    </div>
  );
}

export function TaskForm({
  now,
  task,
  prefill,
  events = [],
  blocks = [],
  user,
  locale,
  t,
  save,
  saveMany,
  close,
}: Context & {
  task?: Task;
  prefill?: TaskPrefill;
  events?: CalendarEvent[];
  blocks?: ScheduleBlock[];
  save: (body: Record<string, unknown>, id?: string) => Promise<void>;
  saveMany?: (items: Array<Record<string, unknown>>) => Promise<void>;
  close: () => void;
}) {
  const todayLocal = localDay(user.timezone, now);
  const initialDeadline = task
    ? toInput(task.deadline, user.timezone)
    : prefill?.deadline || `${shiftDay(todayLocal, 2)}T22:00`;

  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [title, setTitle] = useState(task?.title || prefill?.title || '');
  const [deadlineWall, setDeadlineWall] = useState(initialDeadline);
  const [duration, setDuration] = useState(String(task?.durationMinutes ?? prefill?.durationMinutes ?? 60));
  const [durationTouched, setDurationTouched] = useState(Boolean(task || prefill?.durationMinutes));
  const [priorityMode, setPriorityMode] = useState<'AUTO' | Task['priority']>(task ? task.priority : 'AUTO');
  const [splitMilestones, setSplitMilestones] = useState(false);
  const durationId = useId();
  const submitting = useRef(false);
  const errorBox = useRef<HTMLDivElement>(null);

  useEffect(() => { if (error) errorBox.current?.scrollIntoView({ block: 'nearest' }); }, [error]);

  // Auto-suggest duration when typing a new task until user picks one manually.
  const handleTitleChange = (value: string) => {
    setTitle(value);
    if (!task && !durationTouched && value.trim().length >= 3) {
      setDuration(String(suggestDurationMinutes(value)));
    }
  };

  const deadlineMs = useMemo(() => {
    try {
      return Date.parse(taskDeadlineInput(deadlineWall, user.timezone, task));
    } catch {
      return NaN;
    }
  }, [deadlineWall, user.timezone, task]);

  const numericDuration = Number(duration);
  const smartPriority = useMemo(
    () => inferSmartPriority(title, deadlineMs, now, Number.isFinite(numericDuration) ? numericDuration : 60),
    [title, deadlineMs, now, numericDuration],
  );
  const effectivePriority: Task['priority'] = priorityMode === 'AUTO' ? smartPriority.priority : priorityMode;

  const feasibility = useMemo(
    () => estimateFeasibility(
      user,
      events,
      blocks,
      now,
      deadlineMs,
      Number.isFinite(numericDuration) ? numericDuration : 60,
      task?.id,
    ),
    [user, events, blocks, now, deadlineMs, numericDuration, task?.id],
  );

  const canSplitMilestones = !task && Boolean(saveMany) && Number.isInteger(numericDuration) && numericDuration >= 180;
  const milestonePreview = useMemo(() => {
    if (!canSplitMilestones || !Number.isFinite(deadlineMs) || deadlineMs <= now) return [];
    return buildMilestoneBreakdown(
      title || t('Công việc', 'Task'),
      new Date(deadlineMs).toISOString(),
      now,
      numericDuration,
      user.minBlockMinutes,
      locale,
    );
  }, [canSplitMilestones, deadlineMs, now, title, numericDuration, user.minBlockMinutes, locale]);

  const deadlinePresets = useMemo(() => [
    { key: 'tonight', label: t('Tối nay', 'Tonight'), value: `${todayLocal}T23:00` },
    { key: 'tomorrow', label: t('Ngày mai', 'Tomorrow'), value: `${shiftDay(todayLocal, 1)}T22:00` },
    { key: '3days', label: t('+3 ngày', '+3 days'), value: `${shiftDay(todayLocal, 3)}T22:00` },
    { key: 'weekend', label: t('Cuối tuần', 'Weekend'), value: `${nextWeekendDay(todayLocal, user.timezone)}T22:00` },
  ], [todayLocal, user.timezone, locale]);

  const hasCustomAdvanced = Boolean(
    task && (task.notes || (task.location && task.location !== user.studyLocation) || !task.isSplittable),
  );

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (submitting.current) return;
    const fields = new FormData(event.currentTarget);
    submitting.current = true;
    setBusy(true);
    setError('');
    try {
      const cleanTitle = title.trim();
      const durationMinutes = Number(duration);
      if (!cleanTitle) throw new Error(t('Nhập tên công việc.', 'Enter a task name.'));
      if (!Number.isInteger(durationMinutes) || durationMinutes < 15 || durationMinutes > 43200) {
        throw new Error(t('Thời lượng phải là số nguyên từ 15 đến 43.200 phút.', 'Duration must be a whole number from 15 to 43,200 minutes.'));
      }
      const deadline = taskDeadlineInput(deadlineWall, user.timezone, task);
      if (Date.parse(deadline) <= now) {
        throw new Error(t('Deadline đã qua. Hãy chọn một thời điểm trong tương lai.', 'The deadline has passed. Choose a future time.'));
      }

      const location = fields.has('location')
        ? String(fields.get('location') || '').trim() || null
        : (task ? task.location ?? null : user.studyLocation ?? null);
      const notes = fields.has('notes') ? String(fields.get('notes') || '') : (task?.notes || '');
      const isSplittable = fields.has('isSplittable') ? fields.get('isSplittable') === 'on' : (task?.isSplittable ?? true);

      if (canSplitMilestones && splitMilestones && saveMany) {
        const drafts = buildMilestoneBreakdown(cleanTitle, deadline, now, durationMinutes, user.minBlockMinutes, locale);
        await saveMany(drafts.map(d => ({
          title: d.title,
          deadline: d.deadline,
          durationMinutes: d.durationMinutes,
          priority: inferSmartPriority(d.title, Date.parse(d.deadline), now, d.durationMinutes).priority,
          location,
          notes,
          isSplittable: true,
        })));
      } else {
        await save({ title: cleanTitle, deadline, durationMinutes, priority: effectivePriority, location, notes, isSplittable }, task?.id);
      }
      close();
    } catch (err) {
      setError(
        err instanceof ApiError && err.code === 'UNSCHEDULE_FIRST'
          ? t('Còn phiên học ở trạng thái Đã lên lịch, kể cả phiên đã qua. Máy chủ chưa cho đổi deadline, thời lượng, địa điểm hoặc cách chia phiên. Bạn vẫn có thể sửa tên, ghi chú và ưu tiên.', 'Scheduled sessions remain, including past sessions. The server blocks changes to deadline, duration, location or splitting. Title, notes and priority can still be edited.')
          : errorMessage(err, locale),
      );
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  };

  const submitLabel = task
    ? t('Lưu thay đổi', 'Save changes')
    : (canSplitMilestones && splitMilestones)
      ? t('Tạo lộ trình 3 chặng', 'Create 3-stage plan')
      : user.automationMode === 'SEMI_AUTO'
        ? t('Tạo công việc', 'Create task')
        : t('Tạo & tự xếp lịch', 'Create & auto-schedule');

  return (
    <Modal
      className="task-modal"
      title={task ? t('Chỉnh sửa công việc', 'Edit task') : t('Thêm công việc mới', 'Add new task')}
      subtitle={task
        ? t('Cập nhật thông tin công việc và hạn nộp.', 'Update task details and deadline.')
        : t('Chỉ cần nhập tên và hạn nộp — độ ưu tiên và khung giờ học được tự động tính toán.', 'Just enter title and deadline — priority and study slots are calculated automatically.')}
      onClose={close}
      busy={busy}
    >
      <form className="task-form-layout" onSubmit={submit}>
        <div className="task-form-body">
          {error && <div ref={errorBox}><ErrorNotice>{error}</ErrorNotice></div>}
          <fieldset disabled={busy} className="task-form-fields">
            <Field label={t('Tên công việc', 'Task name')}>
              <input
                name="title"
                required
                maxLength={255}
                value={title}
                onChange={e => handleTitleChange(e.target.value)}
                placeholder={t('Ví dụ: Hoàn thiện báo cáo học phần', 'e.g. Finish the course report')}
                autoFocus
              />
            </Field>

            <div className="task-form-grid">
              <div className="field">
                <div className="task-field-header">
                  <label htmlFor="task-deadline-input"><span>{t('Hạn nộp', 'Deadline')}</span></label>
                  <small className="task-field-muted">{user.timezone}</small>
                </div>
                <input
                  id="task-deadline-input"
                  name="deadline"
                  type="datetime-local"
                  required
                  value={deadlineWall}
                  onChange={e => setDeadlineWall(e.target.value)}
                />
                <div className="task-deadline-presets" role="group" aria-label={t('Chọn nhanh hạn nộp', 'Deadline presets')}>
                  {deadlinePresets.map(p => (
                    <button
                      type="button"
                      key={p.key}
                      className={`duration-pill ${deadlineWall === p.value ? 'active' : ''}`}
                      onClick={() => setDeadlineWall(p.value)}
                    >
                      {p.label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="field">
                <div className="task-field-header">
                  <label htmlFor={durationId}><span>{t('Thời lượng dự kiến', 'Estimated duration')}</span></label>
                  <small className="task-field-hint">{Number.isFinite(numericDuration) ? minutes(numericDuration, locale) : `${duration}p`}</small>
                </div>
                <input
                  id={durationId}
                  name="durationMinutes"
                  type="number"
                  min={15}
                  max={43200}
                  step={1}
                  required
                  value={duration}
                  onChange={event => {
                    setDurationTouched(true);
                    setDuration(event.target.value);
                  }}
                />
                <div className="task-duration-presets" role="group" aria-label={t('Chọn nhanh thời lượng', 'Duration presets')}>
                  {([[30, t('30p', '30m')], [60, t('1g', '1h')], [90, t('1,5g', '1.5h')], [120, t('2g', '2h')], [180, t('3g', '3h')]] as const).map(([value, label]) => (
                    <button
                      type="button"
                      key={value}
                      className={`duration-pill ${Number(duration) === value ? 'active' : ''}`}
                      aria-pressed={Number(duration) === value}
                      onClick={() => {
                        setDurationTouched(true);
                        setDuration(String(value));
                      }}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>
            </div>

            {/* Live Feasibility Check */}
            {Number.isFinite(deadlineMs) && Number.isFinite(numericDuration) && numericDuration >= 15 && (
              <div className={`task-feasibility is-${feasibility.status.toLowerCase()}`} role="status">
                {feasibility.status === 'COMFORTABLE' ? (
                  <CheckCircle2 size={15} aria-hidden="true" />
                ) : (
                  <AlertCircle size={15} aria-hidden="true" />
                )}
                <span>
                  {feasibility.status === 'COMFORTABLE' && t(
                    `Đủ thời gian: còn khoảng ${minutes(feasibility.freeMinutes, locale)} trống trước hạn — sẵn sàng tự động xếp lịch.`,
                    `Feasible: ~${minutes(feasibility.freeMinutes, locale)} free before deadline — ready to auto-schedule.`,
                  )}
                  {feasibility.status === 'TIGHT' && t(
                    `Quỹ giờ khá sát: còn khoảng ${minutes(feasibility.freeMinutes, locale)} trống trước hạn. Nên bật chia nhiều phiên.`,
                    `Tight window: ~${minutes(feasibility.freeMinutes, locale)} free before deadline. Splitting sessions is recommended.`,
                  )}
                  {feasibility.status === 'OVERLOADED' && (
                    deadlineMs <= now
                      ? t('Hạn nộp đã qua. Vui lòng chọn một thời điểm trong tương lai.', 'Deadline has passed. Choose a future time.')
                      : t(
                          `Thiếu khoảng ${minutes(feasibility.deficitMinutes, locale)} trước hạn (chỉ còn ${minutes(feasibility.freeMinutes, locale)} trống). Cân nhắc lùi hạn hoặc giảm thời lượng.`,
                          `Short by ~${minutes(feasibility.deficitMinutes, locale)} before deadline (only ${minutes(feasibility.freeMinutes, locale)} free). Consider extending the deadline.`,
                        )
                  )}
                </span>
              </div>
            )}

            {/* Priority: Default Auto */}
            <div className="field">
              <div className="task-field-header">
                <span>{t('Độ ưu tiên', 'Priority')}</span>
                {priorityMode === 'AUTO' && (
                  <small className="task-auto-prio-hint">
                    {t(`Tự động → ${priorityLabel(smartPriority.priority, t)} (${smartPriority.reasonVi})`, `Auto → ${priorityLabel(smartPriority.priority, t)} (${smartPriority.reasonEn})`)}
                  </small>
                )}
              </div>
              <div className="priority-segmented-group is-four" role="radiogroup" aria-label={t('Độ ưu tiên', 'Priority')}>
                <button
                  type="button"
                  className={`priority-seg-btn seg-auto ${priorityMode === 'AUTO' ? 'active' : ''}`}
                  onClick={() => setPriorityMode('AUTO')}
                  role="radio"
                  aria-checked={priorityMode === 'AUTO'}
                >
                  {t('Tự động', 'Auto')}
                </button>
                <button
                  type="button"
                  className={`priority-seg-btn seg-low ${priorityMode === 'LOW' ? 'active' : ''}`}
                  onClick={() => setPriorityMode('LOW')}
                  role="radio"
                  aria-checked={priorityMode === 'LOW'}
                >
                  <span className="priority-dot dot-low" /> {t('Thấp', 'Low')}
                </button>
                <button
                  type="button"
                  className={`priority-seg-btn seg-medium ${priorityMode === 'MEDIUM' ? 'active' : ''}`}
                  onClick={() => setPriorityMode('MEDIUM')}
                  role="radio"
                  aria-checked={priorityMode === 'MEDIUM'}
                >
                  <span className="priority-dot dot-medium" /> {t('Vừa', 'Medium')}
                </button>
                <button
                  type="button"
                  className={`priority-seg-btn seg-high ${priorityMode === 'HIGH' ? 'active' : ''}`}
                  onClick={() => setPriorityMode('HIGH')}
                  role="radio"
                  aria-checked={priorityMode === 'HIGH'}
                >
                  <span className="priority-dot dot-high" /> {t('Cao', 'High')}
                </button>
              </div>
            </div>

            {/* Optional 3-stage milestone breakdown for large tasks (>= 3h) */}
            {canSplitMilestones && (
              <label className="task-breakdown-card">
                <input
                  type="checkbox"
                  checked={splitMilestones}
                  onChange={e => setSplitMilestones(e.target.checked)}
                />
                <div className="task-split-text">
                  <strong>{t('Tự chia thành 3 chặng có mốc hạn tăng dần', 'Auto-split into 3 staged milestones')}</strong>
                  <small>
                    {milestonePreview.length === 3
                      ? milestonePreview.map((m, idx) => `${idx + 1}: ${minutes(m.durationMinutes, locale)}`).join(' · ')
                      : t('Phù hợp bài tập lớn hoặc đồ án từ 3 giờ trở lên.', 'Ideal for large assignments of 3+ hours.')}
                  </small>
                </div>
              </label>
            )}

            {/* Collapsible Advanced Options */}
            <details className="task-advanced-group" open={hasCustomAdvanced}>
              <summary>
                <span>{t('Tùy chọn nâng cao', 'Advanced options')}</span>
                <ChevronDown size={15} aria-hidden="true" />
              </summary>
              <div className="task-advanced-body">
                <Field label={t('Địa điểm học', 'Study location')} hint={t('Tùy chọn', 'Optional')}>
                  <input
                    name="location"
                    maxLength={255}
                    defaultValue={task ? task.location ?? '' : user.studyLocation ?? ''}
                    placeholder={t('Ví dụ: Thư viện UED', 'e.g. UED Library')}
                  />
                </Field>

                <Field label={t('Ghi chú', 'Notes')} hint={t('Tùy chọn', 'Optional')}>
                  <textarea
                    name="notes"
                    rows={2}
                    maxLength={5000}
                    defaultValue={task?.notes || ''}
                    placeholder={t('Thêm ghi chú, tài liệu ôn tập...', 'Add notes, study materials...')}
                  />
                </Field>

                <label className="task-split-card">
                  <input type="checkbox" name="isSplittable" defaultChecked={task?.isSplittable ?? true} />
                  <div className="task-split-text">
                    <strong>{t('Cho phép chia thành nhiều phiên', 'Allow multiple sessions')}</strong>
                    <small>{t(`Hệ thống sẽ phân bổ thành các buổi học phù hợp (tối thiểu ${user.minBlockMinutes} phút/phiên) trước hạn nộp.`, `The planner can split total duration into study sessions (min ${user.minBlockMinutes} mins) before the deadline.`)}</small>
                  </div>
                </label>
              </div>
            </details>

            {task?.isScheduled && (
              <div className="task-alert-callout">
                <p>{t('Công việc đã có lịch. Thay đổi thời lượng hoặc deadline cần hoàn thành hoặc bỏ lịch các phiên tương lai trước.', 'This task has existing sessions. Unschedule future sessions before changing duration or deadline.')}</p>
              </div>
            )}
          </fieldset>
        </div>
        <div className="task-modal-footer">
          <button type="button" className="button button-quiet" disabled={busy} onClick={close}>{t('Hủy', 'Cancel')}</button>
          <button type="submit" className="button button-primary" disabled={busy}>
            {busy ? <Spinner /> : <Check size={16} aria-hidden="true" />}
            {submitLabel}
          </button>
        </div>
      </form>
    </Modal>
  );
}

export function TaskDetails({ task, now, user, locale, t, close, edit, status, unschedule, planner }: Context & { task: Task; close: () => void; edit: (task: Task) => void; status: (task: Task, status: Task['status']) => Promise<void>; unschedule: (task: Task) => Promise<void>; planner: () => void }) {
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  const [confirmAction, setConfirmAction] = useState<'unschedule' | 'cancel' | null>(null);
  const submitting = useRef(false), errorBox = useRef<HTMLDivElement>(null);
  const sessions = useTaskSessions(task, locale);
  const summary = sessions.result ? taskSessionSummary(task.id, sessions.result) : null;
  const active = isActiveTask(task), overdue = active && Date.parse(task.deadline) < now;
  useEffect(() => { if (error) errorBox.current?.scrollIntoView({ block: 'nearest' }); }, [error]);
  const act = async (fn: () => Promise<void>) => { if (submitting.current) return; submitting.current = true; setBusy(true); setError(''); try { await fn(); } catch (err) { setError(errorMessage(err, locale)); } finally { submitting.current = false; setBusy(false); } };
  return <>
    <Modal className="task-modal task-detail-modal" title={task.title} subtitle={t('Thông tin công việc và các phiên tự học đã xếp.', 'Task details and scheduled study sessions.')} onClose={close} busy={busy}>
      <div className="task-form-body task-detail-body">
        {error && <div ref={errorBox}><ErrorNotice>{error}</ErrorNotice></div>}
        <dl className="task-detail-grid"><div><dt>Deadline:</dt><dd className={overdue ? 'tasks-overdue' : ''}>{formatDate(task.deadline, user.timezone, 'dd/MM/yyyy · HH:mm', locale)}{overdue && <small>{t('Quá hạn', 'Overdue')}</small>}</dd></div><div><dt>{t('Thời lượng dự kiến', 'Estimated duration')}</dt><dd>{minutes(task.durationMinutes, locale)}</dd></div><div><dt>{t('Độ ưu tiên', 'Priority')}</dt><dd><PriorityBadge priority={task.priority} t={t} /></dd></div><div><dt>{t('Trạng thái công việc', 'Task status')}</dt><dd>{statusLabel(task, t)}</dd></div></dl>
        <p className="task-detail-context">{user.timezone} · {task.isSplittable ? t('Cho phép chia thành nhiều phiên', 'Multiple sessions allowed') : t('Cần một phiên liên tục', 'One continuous session required')}</p>
        <section className="task-sessions" aria-label={t('Các phiên học đã lưu', 'Saved study sessions')}><h3>{t('Tiến độ xếp lịch', 'Scheduling progress')}</h3>
          {summary && <div className="task-explanation">
            {summary.complete ? <><strong>{active ? t(`Đã xếp ${summary.scheduledMinutes === task.durationMinutes ? 'đủ ' : ''}${Math.round(summary.scheduledMinutes * 10) / 10}/${task.durationMinutes} phút`, `Scheduled ${Math.round(summary.scheduledMinutes * 10) / 10}/${task.durationMinutes} minutes`) : t(`${summary.blocks.length} phiên học được giữ trong lịch sử`, `${summary.blocks.length} sessions kept in history`)}</strong><p>{t(`${summary.blocks.length} phiên tự học đã xếp`, `${summary.blocks.length} scheduled study sessions`)}</p></> : <><strong>{t(`Đã tải ${summary.blocks.length} phiên · Chưa phải tổng đầy đủ`, `${summary.blocks.length} sessions loaded · Not a complete total`)}</strong><p>{t(`${Math.round(summary.scheduledMinutes * 10) / 10} phút ở trạng thái Đã lên lịch trong phần đã tải.`, `${Math.round(summary.scheduledMinutes * 10) / 10} scheduled minutes in the loaded portion.`)}</p></>}
            {summary.completedMinutes > 0 && <p>{t(`${Math.round(summary.completedMinutes * 10) / 10} phút phiên đã hoàn thành${summary.complete ? '' : ' trong phần đã tải'}.`, `${Math.round(summary.completedMinutes * 10) / 10} completed session minutes${summary.complete ? '' : ' in the loaded portion'}.`)}</p>}
            <small>{t('Đây là thời lượng trên lịch, không phải phần trăm công việc đã làm. Đề xuất chưa xác nhận không được tính.', 'This is calendar time, not task completion progress. Pending proposals are not counted.')}</small>
          </div>}
          {summary?.blocks.length === 0 && !sessions.loading && !sessions.error && <p className="task-detail-context">{t('Chưa có phiên học được lưu.', 'No saved study sessions.')}</p>}
          <div className="task-session-list">{summary?.blocks.map(block => {
            const state = temporalState(block, now);
            return <article className="task-session-row" key={block.id}><span className="task-session-icon"><CalendarCheck2 size={17} /></span><div><strong>{formatDate(block.startTime, user.timezone, 'dd/MM/yyyy · HH:mm', locale)}–{formatDate(block.endTime, user.timezone, localDay(user.timezone, Date.parse(block.startTime)) === localDay(user.timezone, Date.parse(block.endTime)) ? 'HH:mm' : 'dd/MM/yyyy HH:mm', locale)}</strong><p>{sessionDurationLabel(blockMinutes(block), locale)} · {block.location || t('Chưa có địa điểm', 'No location')}</p><span className="task-session-state">{block.status === 'COMPLETED' ? t('Đã hoàn thành', 'Completed') : state === 'PAST' ? t('Đã qua', 'Past') : state === 'CURRENT' ? t('Đang diễn ra', 'In progress') : t('Đã lên lịch', 'Scheduled')}</span></div></article>;
          })}</div>
          {sessions.loading && <p className="tasks-loading" role="status"><Spinner />{t('Đang tải phiên học…', 'Loading sessions…')}</p>}
          {sessions.error && <><ErrorNotice>{sessions.error}</ErrorNotice><button className="button button-quiet" disabled={sessions.loading} onClick={() => void sessions.retry()}>{t('Thử lại', 'Retry')}</button></>}
          {sessions.result?.page.hasMore && !sessions.error && <button className="button button-quiet" disabled={sessions.loading} onClick={() => void sessions.loadMore()}>{t('Tải thêm phiên học', 'Load more sessions')}</button>}
        </section>
        <section className="task-detail-section"><h3><MapPin size={15} />{t('Địa điểm học', 'Study location')}</h3><p>{task.location || t('Chưa có địa điểm', 'No location')}</p></section>
        <section className="task-detail-section"><h3>{t('Ghi chú', 'Notes')}</h3><p>{task.notes || t('Chưa có ghi chú.', 'No notes.')}</p></section>
        {active && <><p className="task-explanation">{t('Hoàn thành hoặc hủy công việc sẽ giữ phần phiên đã diễn ra và giải phóng thời gian còn lại. Công việc vẫn được giữ trong lịch sử.', 'Completing or cancelling keeps elapsed session time and releases the remaining time. The task stays in history.')}</p><div className="task-detail-actions">
          <button className="button button-secondary" disabled={busy} onClick={planner}><CalendarCheck2 size={15} />{t('Đề xuất xếp lịch', 'Schedule suggestions')}</button>
          <p className="task-detail-context">{t('Mở trang đề xuất chung; không tự xóa lịch cũ hay chỉ xếp riêng công việc này.', 'Opens the shared suggestions page; it does not remove existing sessions or plan only this task.')}</p>
          <button className="button button-quiet" disabled={busy} onClick={() => act(() => status(task, task.status === 'PENDING' ? 'IN_PROGRESS' : 'PENDING'))}>{task.status === 'PENDING' ? t('Bắt đầu làm', 'Start task') : t('Chuyển về cần làm', 'Move back to to-do')}</button>
          {sessions.result?.hasFutureBlocks && <button className="button button-quiet" disabled={busy || sessions.loading} onClick={() => setConfirmAction('unschedule')}><ArrowDownToLine size={15} />{t('Bỏ lịch tương lai', 'Remove future sessions')}</button>}
          <button className="button button-danger" disabled={busy} onClick={() => setConfirmAction('cancel')}>{t('Hủy công việc', 'Cancel task')}</button>
        </div></>}
      </div>
      <div className="task-modal-footer"><button className="button button-quiet" disabled={busy} onClick={close}>{t('Đóng', 'Close')}</button>{task.status === 'PENDING' && <button className="button button-secondary" disabled={busy} onClick={() => edit(task)}><Pencil size={15} />{t('Sửa công việc', 'Edit task')}</button>}{active ? <button className="button button-primary" disabled={busy} onClick={() => act(() => status(task, 'COMPLETED'))}>{busy ? <Spinner /> : <Check size={16} />}{t('Hoàn thành', 'Complete')}</button> : <button className="button button-primary" disabled={busy} onClick={() => act(() => status(task, 'PENDING'))}>{busy ? <Spinner /> : <RefreshCw size={16} />}{t('Mở lại công việc', 'Reopen task')}</button>}</div>
    </Modal>
    {confirmAction === 'unschedule' && <ConfirmDialog title={t('Bỏ lịch tương lai', 'Remove future sessions')} message={t('Bỏ các phiên học chưa bắt đầu của công việc này? Các phiên đã bắt đầu vẫn giữ nguyên.', 'Remove future sessions for this task? Sessions already started stay unchanged.')} confirmLabel={t('Bỏ lịch', 'Remove sessions')} cancelLabel={t('Giữ lại', 'Keep')} busy={busy} onConfirm={async () => { setConfirmAction(null); await act(() => unschedule(task)); }} onCancel={() => setConfirmAction(null)} />}
    {confirmAction === 'cancel' && <ConfirmDialog title={t('Hủy công việc', 'Cancel task')} message={t('Hủy công việc và giải phóng thời gian học còn lại?', 'Cancel this task and release its remaining study time?')} confirmLabel={t('Hủy việc', 'Cancel task')} cancelLabel={t('Giữ lại', 'Keep')} danger busy={busy} onConfirm={async () => { setConfirmAction(null); await act(() => status(task, 'CANCELLED')); }} onCancel={() => setConfirmAction(null)} />}
  </>;
}
