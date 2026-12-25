import { useEffect, useRef, useState, type FormEvent } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  CalendarClock,
  CalendarPlus,
  CheckCheck,
  Clock3,
  CornerDownLeft,
  ListTodo,
  Mic,
  MicOff,
  RotateCcw,
  Undo2,
  X,
} from 'lucide-react';
import { Spinner, type Translate } from './components';
import { api, errorMessage, formatDate } from './lib';
import type { Locale, User } from './types';
import './ai-secretary.css';

interface SecretaryBriefing {
  scope: 'TODAY' | 'TOMORROW' | 'WEEK';
  todayEventsCount: number;
  todaySessionsCount: number;
  dueWithin48hCount: number;
  unscheduledTasksCount: number;
  highlightsVi: string[];
  highlightsEn: string[];
  summaryVi: string;
  summaryEn: string;
}

export interface SecretaryReceipt {
  provider: 'GEMINI' | 'LOCAL_NLP';
  model: string;
  replyVi: string;
  replyEn: string;
  createdEvents: Array<{
    id: string;
    title: string;
    startTime: string;
    endTime: string;
    location: string | null;
    kind: 'PRIORITY_EVENT' | 'BUSY_WINDOW';
  }>;
  createdTasks: Array<{
    id: string;
    title: string;
    deadline: string;
    durationMinutes: number;
    priority: 'HIGH' | 'MEDIUM' | 'LOW';
    isScheduled: boolean;
  }>;
  movedSessions: Array<{
    taskId: string;
    taskTitle: string;
    oldStartTime: string;
    oldEndTime: string;
    newStartTime: string | null;
    newEndTime: string | null;
  }>;
  scheduledSessions: Array<{
    taskId: string;
    taskTitle: string;
    startTime: string;
    endTime: string;
    location: string | null;
  }>;
  conflicts: Array<{
    requestedTitle: string;
    reasonVi: string;
    reasonEn: string;
    conflictingTitle?: string;
  }>;
  briefing: SecretaryBriefing | null;
  automationRunId: string | null;
  cspStats: {
    durationMs: number;
    backtracks: number;
    blocksCreated: number;
    blocksMoved: number;
    unscheduledCount: number;
  } | null;
}

interface ChatEntry {
  id: string;
  prompt: string;
  receipt: SecretaryReceipt;
  undone?: boolean;
}

interface SpeechRecognitionLike {
  lang: string;
  interimResults: boolean;
  maxAlternatives: number;
  onresult: ((event: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void) | null;
  onerror: (() => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
}

function getSpeechRecognitionCtor(): (new () => SpeechRecognitionLike) | null {
  if (typeof window === 'undefined') return null;
  const w = window as unknown as {
    SpeechRecognition?: new () => SpeechRecognitionLike;
    webkitSpeechRecognition?: new () => SpeechRecognitionLike;
  };
  return w.SpeechRecognition || w.webkitSpeechRecognition || null;
}

function useVoiceInput(locale: Locale, onTranscript: (text: string) => void) {
  const [listening, setListening] = useState(false);
  const recognitionRef = useRef<SpeechRecognitionLike | null>(null);
  const supported = Boolean(getSpeechRecognitionCtor());

  useEffect(() => () => {
    try { recognitionRef.current?.stop(); } catch { /* ignore */ }
  }, []);

  const toggle = () => {
    if (listening) {
      try { recognitionRef.current?.stop(); } catch { /* ignore */ }
      setListening(false);
      return;
    }
    const Ctor = getSpeechRecognitionCtor();
    if (!Ctor) return;
    const rec = new Ctor();
    rec.lang = locale === 'vi' ? 'vi-VN' : 'en-US';
    rec.interimResults = false;
    rec.maxAlternatives = 1;
    rec.onresult = (event) => {
      const text = event.results?.[0]?.[0]?.transcript?.trim();
      if (text) onTranscript(text);
    };
    rec.onerror = () => setListening(false);
    rec.onend = () => setListening(false);
    recognitionRef.current = rec;
    setListening(true);
    try {
      rec.start();
    } catch {
      setListening(false);
    }
  };

  return { supported, listening, toggle };
}

function priorityText(priority: 'HIGH' | 'MEDIUM' | 'LOW', t: Translate) {
  if (priority === 'HIGH') return t('Ưu tiên cao', 'High');
  if (priority === 'LOW') return t('Thấp', 'Low');
  return t('Trung bình', 'Medium');
}

function ReceiptCard({
  entry,
  user,
  locale,
  t,
  undoBusy,
  onUndo,
}: {
  entry: ChatEntry;
  user: User;
  locale: Locale;
  t: Translate;
  undoBusy: boolean;
  onUndo: (entry: ChatEntry) => void;
}) {
  const { receipt } = entry;
  const reply = locale === 'vi' ? receipt.replyVi : receipt.replyEn;
  const tz = user.timezone || 'Asia/Ho_Chi_Minh';

  return (
    <div className="ai-sec-receipt">
      {!(receipt.conflicts.length > 0 && receipt.createdEvents.length === 0 && receipt.createdTasks.length === 0) && (
        <p className="ai-sec-reply">{reply}</p>
      )}

      {receipt.createdEvents.length > 0 && (
        <div className="ai-sec-section">
          <div className="ai-sec-section-title">
            <CalendarPlus size={13} aria-hidden="true" />
            {t('Đã chốt trên lịch', 'Added to calendar')}
          </div>
          {receipt.createdEvents.map(ev => (
            <div className="ai-sec-item is-event" key={ev.id}>
              <strong>{ev.title}</strong>
              <span>
                {formatDate(ev.startTime, tz, 'HH:mm', locale)}–{formatDate(ev.endTime, tz, 'HH:mm dd/MM', locale)}
                {ev.kind === 'PRIORITY_EVENT' ? ` · ${t('Ưu tiên cao nhất', 'Top priority')}` : ` · ${t('Khung giờ bận', 'Busy window')}`}
              </span>
            </div>
          ))}
        </div>
      )}

      {receipt.createdTasks.length > 0 && (
        <div className="ai-sec-section">
          <div className="ai-sec-section-title">
            <ListTodo size={13} aria-hidden="true" />
            {t('Công việc mới', 'New tasks')}
          </div>
          {receipt.createdTasks.map(task => (
            <div className="ai-sec-item is-task" key={task.id}>
              <div className="ai-sec-item-row">
                <strong>{task.title}</strong>
                <span className={`ai-sec-prio prio-${task.priority.toLowerCase()}`}>
                  {priorityText(task.priority, t)}
                </span>
              </div>
              <span>
                {task.durationMinutes} {t('phút', 'min')} · {t('Hạn', 'Due')} {formatDate(task.deadline, tz, 'HH:mm dd/MM', locale)}
                {task.isScheduled ? ` · ${t('Đã xếp tự động', 'Auto-scheduled')}` : ` · ${t('Chưa đủ giờ trống', 'Unscheduled')}`}
              </span>
            </div>
          ))}
        </div>
      )}

      {receipt.movedSessions.length > 0 && (
        <div className="ai-sec-section">
          <div className="ai-sec-section-title">
            <RotateCcw size={13} aria-hidden="true" />
            {t('Phiên tự học đã dời', 'Rescheduled study sessions')}
          </div>
          {receipt.movedSessions.map((ms, idx) => (
            <div className="ai-sec-item is-moved" key={`${ms.taskId}-${idx}`}>
              <strong>{ms.taskTitle}</strong>
              <span className="ai-sec-move-line">
                <span>{formatDate(ms.oldStartTime, tz, 'HH:mm dd/MM', locale)}</span>
                <ArrowRight size={12} aria-hidden="true" />
                <strong>{ms.newStartTime ? formatDate(ms.newStartTime, tz, 'HH:mm dd/MM', locale) : t('Cần xem lại', 'Needs review')}</strong>
              </span>
            </div>
          ))}
        </div>
      )}

      {receipt.scheduledSessions.length > 0 && receipt.movedSessions.length === 0 && (
        <div className="ai-sec-section">
          <div className="ai-sec-section-title">
            <Clock3 size={13} aria-hidden="true" />
            {t('Phiên tự học đã xếp', 'Scheduled study sessions')}
          </div>
          {receipt.scheduledSessions.slice(0, 4).map((ss, idx) => (
            <div className="ai-sec-item is-session" key={`${ss.taskId}-${idx}`}>
              <strong>{ss.taskTitle}</strong>
              <span>{formatDate(ss.startTime, tz, 'HH:mm', locale)}–{formatDate(ss.endTime, tz, 'HH:mm dd/MM', locale)}</span>
            </div>
          ))}
        </div>
      )}

      {receipt.conflicts.length > 0 && (
        <div className="ai-sec-conflict" role="status">
          <AlertTriangle size={15} aria-hidden="true" />
          <div>
            {receipt.conflicts.map((c, idx) => (
              <p key={idx}>{locale === 'vi' ? c.reasonVi : c.reasonEn}</p>
            ))}
          </div>
        </div>
      )}

      {receipt.briefing && (
        <ul className="ai-sec-briefing-list">
          {(locale === 'vi' ? receipt.briefing.highlightsVi : receipt.briefing.highlightsEn).map((line, i) => (
            <li key={i}>{line}</li>
          ))}
        </ul>
      )}

      {receipt.automationRunId && (
        <div className="ai-sec-receipt-footer">
          {entry.undone ? (
            <span className="ai-sec-undone-note">
              <CheckCheck size={14} aria-hidden="true" />
              {t('Đã hoàn tác thay đổi này', 'Undone')}
            </span>
          ) : (
            <button
              type="button"
              className="ai-sec-undo-btn"
              disabled={undoBusy}
              onClick={() => onUndo(entry)}
            >
              {undoBusy ? <Spinner /> : <Undo2 size={13} aria-hidden="true" />}
              {t('Hoàn tác', 'Undo')}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

const SUGGESTION_CHIPS_VI = [
  'Mai tôi thi lúc 7r sáng',
  'Tối nay đi chơi Noel, ưu tiên hàng đầu',
  'Thứ 6 nộp bài tập lớn AI cần 3 tiếng, làm gấp',
];

const SUGGESTION_CHIPS_EN = [
  'Exam tomorrow at 7:30 AM',
  'Christmas outing tonight, top priority',
  'Submit AI project by Friday, 3 hours, urgent',
];

export function AiSecretaryBar({
  user,
  locale,
  t,
  onApplied,
  onNotify,
}: {
  user: User;
  locale: Locale;
  t: Translate;
  providerHint?: 'GEMINI' | 'LOCAL_NLP';
  onApplied: () => Promise<void> | void;
  onNotify?: (msg: string) => void;
}) {
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [undoBusy, setUndoBusy] = useState(false);
  const [error, setError] = useState('');
  const [latest, setLatest] = useState<ChatEntry | null>(null);
  const voice = useVoiceInput(locale, (text) => setInput(prev => prev ? `${prev} ${text}` : text));
  const chips = locale === 'vi' ? SUGGESTION_CHIPS_VI : SUGGESTION_CHIPS_EN;

  const sendCommand = async (raw?: string) => {
    const message = (raw ?? input).trim();
    if (message.length < 2 || busy) return;
    setBusy(true);
    setError('');
    try {
      const receipt = await api<SecretaryReceipt>('/assistant/command', 'POST', { message });
      setLatest({ id: `${Date.now()}`, prompt: message, receipt });
      if (!raw) setInput('');
      await onApplied();
      onNotify?.(locale === 'vi' ? receipt.replyVi.slice(0, 120) : receipt.replyEn.slice(0, 120));
    } catch (err) {
      setError(errorMessage(err, locale));
    } finally {
      setBusy(false);
    }
  };

  const handleUndo = async (entry: ChatEntry) => {
    if (!entry.receipt.automationRunId || undoBusy) return;
    setUndoBusy(true);
    setError('');
    try {
      await api(`/automation/runs/${entry.receipt.automationRunId}/undo`, 'POST', {});
      setLatest(curr => curr && curr.id === entry.id ? { ...curr, undone: true } : curr);
      await onApplied();
      onNotify?.(t('Đã hoàn tác thay đổi lịch trình.', 'Schedule change undone.'));
    } catch (err) {
      setError(errorMessage(err, locale));
    } finally {
      setUndoBusy(false);
    }
  };

  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    void sendCommand();
  };

  return (
    <section className="ai-sec-bar" aria-label={t('Điều phối lịch tự động', 'Auto-Schedule Command')}>
      <div className="ai-sec-bar-head">
        <div className="ai-sec-bar-title">
          <span className="ai-sec-bar-icon" aria-hidden="true"><CalendarClock size={17} /></span>
          <div>
            <h2>{t('Điều phối lịch tự động', 'Auto-Schedule Command')}</h2>
            <p>{t('Nhập lịch thi, việc cá nhân, giờ bận hoặc deadline bằng ngôn ngữ tự nhiên — hệ thống tự phân loại ưu tiên và sắp xếp lịch.', 'Enter exams, events, busy windows, or deadlines in plain language — priorities and slots are arranged automatically.')}</p>
          </div>
        </div>
      </div>

      <form className="ai-sec-form" onSubmit={onSubmit}>
        <input
          type="text"
          className="ai-sec-input"
          value={input}
          onChange={e => setInput(e.target.value)}
          placeholder={t('VD: “Mai tôi thi lúc 7r sáng”, “Tối nay đi chơi Noel, ưu tiên hàng đầu”…', 'e.g. “Exam tomorrow at 7:30 AM”, “Christmas outing tonight, top priority”…')}
          disabled={busy}
          maxLength={600}
          aria-label={t('Nhập yêu cầu điều phối lịch', 'Enter scheduling command')}
        />
        {voice.supported && (
          <button
            type="button"
            className={`ai-sec-mic-btn ${voice.listening ? 'is-listening' : ''}`}
            onClick={voice.toggle}
            disabled={busy}
            aria-label={voice.listening ? t('Dừng ghi âm', 'Stop listening') : t('Nhập bằng giọng nói', 'Voice input')}
            title={voice.listening ? t('Đang nghe…', 'Listening…') : t('Nhập bằng micro', 'Speak with microphone')}
          >
            {voice.listening ? <MicOff size={16} aria-hidden="true" /> : <Mic size={16} aria-hidden="true" />}
          </button>
        )}
        <button type="submit" className="ai-sec-send-btn" disabled={busy || input.trim().length < 2}>
          {busy ? <Spinner /> : <CornerDownLeft size={15} aria-hidden="true" />}
          <span>{t('Thực hiện', 'Apply')}</span>
        </button>
      </form>

      <div className="ai-sec-chips">
        {chips.map(chip => (
          <button
            key={chip}
            type="button"
            className="ai-sec-chip"
            disabled={busy}
            onClick={() => void sendCommand(chip)}
          >
            {chip}
          </button>
        ))}
      </div>

      {error && <div className="ai-sec-error" role="alert">{error}</div>}

      {latest && (
        <div className="ai-sec-bar-result">
          <div className="ai-sec-bar-result-head">
            <span className="ai-sec-user-quote">“{latest.prompt}”</span>
            <button type="button" className="icon-button" aria-label={t('Ẩn kết quả', 'Dismiss')} onClick={() => setLatest(null)}>
              <X size={15} aria-hidden="true" />
            </button>
          </div>
          <ReceiptCard
            entry={latest}
            user={user}
            locale={locale}
            t={t}
            undoBusy={undoBusy}
            onUndo={handleUndo}
          />
        </div>
      )}
    </section>
  );
}

export function AiSecretaryDrawer({
  open,
  onClose,
  user,
  locale,
  t,
  onApplied,
  onNotify,
}: {
  open: boolean;
  onClose: () => void;
  user: User;
  locale: Locale;
  t: Translate;
  providerHint?: 'GEMINI' | 'LOCAL_NLP';
  onApplied: () => Promise<void> | void;
  onNotify?: (msg: string) => void;
}) {
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [undoBusyId, setUndoBusyId] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [entries, setEntries] = useState<ChatEntry[]>([]);
  const listEndRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const voice = useVoiceInput(locale, (text) => setInput(prev => prev ? `${prev} ${text}` : text));
  const chips = locale === 'vi' ? SUGGESTION_CHIPS_VI : SUGGESTION_CHIPS_EN;

  useEffect(() => {
    if (open) {
      inputRef.current?.focus();
      listEndRef.current?.scrollIntoView({ behavior: 'smooth' });
    }
  }, [open, entries.length]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  const sendCommand = async (raw?: string) => {
    const message = (raw ?? input).trim();
    if (message.length < 2 || busy) return;
    setBusy(true);
    setError('');
    try {
      const receipt = await api<SecretaryReceipt>('/assistant/command', 'POST', { message });
      setEntries(prev => [...prev, { id: `${Date.now()}-${prev.length}`, prompt: message, receipt }]);
      if (!raw) setInput('');
      await onApplied();
      onNotify?.(locale === 'vi' ? receipt.replyVi.slice(0, 120) : receipt.replyEn.slice(0, 120));
    } catch (err) {
      setError(errorMessage(err, locale));
    } finally {
      setBusy(false);
    }
  };

  const handleUndo = async (entry: ChatEntry) => {
    if (!entry.receipt.automationRunId || undoBusyId) return;
    setUndoBusyId(entry.id);
    setError('');
    try {
      await api(`/automation/runs/${entry.receipt.automationRunId}/undo`, 'POST', {});
      setEntries(prev => prev.map(item => item.id === entry.id ? { ...item, undone: true } : item));
      await onApplied();
      onNotify?.(t('Đã hoàn tác thay đổi lịch trình.', 'Schedule change undone.'));
    } catch (err) {
      setError(errorMessage(err, locale));
    } finally {
      setUndoBusyId(null);
    }
  };

  if (!open) return null;

  return (
    <div className="ai-sec-overlay" onClick={onClose}>
      <aside
        className="ai-sec-drawer"
        role="dialog"
        aria-modal="true"
        aria-labelledby="quick-schedule-drawer-title"
        onClick={e => e.stopPropagation()}
      >
        <header className="ai-sec-drawer-head">
          <div className="ai-sec-drawer-title-wrap">
            <span className="ai-sec-bar-icon" aria-hidden="true"><CalendarClock size={16} /></span>
            <div>
              <h2 id="quick-schedule-drawer-title">{t('Điều phối lịch nhanh', 'Quick Schedule')}</h2>
              <span className="ai-sec-drawer-sub">
                {t('Nhập nhanh bằng ngôn ngữ tự nhiên', 'Natural language scheduling')}
              </span>
            </div>
          </div>
          <button
            type="button"
            className="icon-button ai-sec-close-btn"
            onClick={onClose}
            aria-label={t('Đóng bảng điều phối', 'Close Quick Schedule')}
          >
            <X size={18} aria-hidden="true" />
          </button>
        </header>

        <div className="ai-sec-drawer-body">
          {entries.length === 0 ? (
            <div className="ai-sec-empty">
              <span className="ai-sec-empty-icon" aria-hidden="true"><CalendarClock size={22} /></span>
              <h3>{t('Nhập yêu cầu điều phối lịch', 'Schedule by command')}</h3>
              <p>{t('Nhập lịch cá nhân, lịch thi, khung giờ bận hoặc bài tập mới. Hệ thống tự xác định mức ưu tiên, kiểm tra trùng lớp UED và sắp xếp lại các phiên tự học.', 'Enter events, exams, busy windows, or tasks. Priorities are inferred, UED class conflicts are checked, and study sessions adjust automatically.')}</p>
              <div className="ai-sec-chips is-vertical">
                {chips.map(chip => (
                  <button
                    key={chip}
                    type="button"
                    className="ai-sec-chip"
                    disabled={busy}
                    onClick={() => void sendCommand(chip)}
                  >
                    {chip}
                  </button>
                ))}
              </div>
            </div>
          ) : (
            <div className="ai-sec-thread">
              {entries.map(entry => (
                <div className="ai-sec-turn" key={entry.id}>
                  <div className="ai-sec-user-bubble">{entry.prompt}</div>
                  <ReceiptCard
                    entry={entry}
                    user={user}
                    locale={locale}
                    t={t}
                    undoBusy={undoBusyId === entry.id}
                    onUndo={handleUndo}
                  />
                </div>
              ))}
              {busy && (
                <div className="ai-sec-thinking">
                  <Spinner />
                  <span>{t('Đang phân tích ràng buộc và tối ưu lịch…', 'Checking constraints & optimizing…')}</span>
                </div>
              )}
              <div ref={listEndRef} />
            </div>
          )}

          {error && <div className="ai-sec-error" role="alert">{error}</div>}
        </div>

        <form
          className="ai-sec-drawer-footer"
          onSubmit={e => {
            e.preventDefault();
            void sendCommand();
          }}
        >
          <input
            ref={inputRef}
            type="text"
            className="ai-sec-input"
            value={input}
            onChange={e => setInput(e.target.value)}
            placeholder={t('Nhập yêu cầu lịch trình…', 'Enter a scheduling command…')}
            disabled={busy}
            maxLength={600}
            aria-label={t('Nhập yêu cầu điều phối lịch', 'Enter scheduling command')}
          />
          {voice.supported && (
            <button
              type="button"
              className={`ai-sec-mic-btn ${voice.listening ? 'is-listening' : ''}`}
              onClick={voice.toggle}
              disabled={busy}
              aria-label={voice.listening ? t('Dừng ghi âm', 'Stop listening') : t('Nhập bằng giọng nói', 'Voice input')}
            >
              {voice.listening ? <MicOff size={16} aria-hidden="true" /> : <Mic size={16} aria-hidden="true" />}
            </button>
          )}
          <button
            type="submit"
            className="ai-sec-send-btn"
            disabled={busy || input.trim().length < 2}
            aria-label={t('Thực hiện', 'Apply')}
          >
            {busy ? <Spinner /> : <CornerDownLeft size={15} aria-hidden="true" />}
          </button>
        </form>
      </aside>
    </div>
  );
}
