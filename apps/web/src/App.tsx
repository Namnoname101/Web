import { lazy, Suspense, useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { AlertTriangle, ArrowRight, Bell, BookOpen, CalendarCheck2, CheckCheck, Eye, EyeOff, GraduationCap, KeyRound, Mail, RefreshCw, ShieldCheck, UserPlus, X } from 'lucide-react';
import { ConfirmDialog, ErrorNotice, Field, Spinner, type Translate } from './components';
import { isPersonalEvent } from './calendar-data';
import { AppShell, PageHeader } from './AppShell';
import { AdminShell } from './AdminShell';
import { Brand } from './Logo';
import type { AdminTab } from './AdminDashboard';
import { AuthProvider, LocaleProvider, ClockProvider } from './contexts';
import { realtimeClient } from './lib/ws-client';

const EventForm = lazy(() => import('./components').then(m => ({ default: m.EventForm })));
const EventDetails = lazy(() => import('./workspace').then(m => ({ default: m.EventDetails })));
const TaskForm = lazy(() => import('./Tasks').then(m => ({ default: m.TaskForm })));
const TasksPage = lazy(() => import('./Tasks').then(m => ({ default: m.TasksPage })));
const TaskDetails = lazy(() => import('./Tasks').then(m => ({ default: m.TaskDetails })));
const CalendarPage = lazy(() => import('./Calendar').then(m => ({ default: m.CalendarPage })));
const PlanForm = lazy(() => import('./Planner').then(m => ({ default: m.PlanForm })));
const SuggestionDetails = lazy(() => import('./Planner').then(m => ({ default: m.SuggestionDetails })));
const SuggestionsPage = lazy(() => import('./Planner').then(m => ({ default: m.SuggestionsPage })));
const IntegrationsPage = lazy(() => import('./pages').then(m => ({ default: m.IntegrationsPage })));
const NotificationsPage = lazy(() => import('./pages').then(m => ({ default: m.NotificationsPage })));
const SettingsPage = lazy(() => import('./pages').then(m => ({ default: m.SettingsPage })));
const Dashboard = lazy(() => import('./Dashboard').then(m => ({ default: m.Dashboard })));
const UedConnect = lazy(() => import('./UedConnect'));
const ChatHub = lazy(() => import('./ChatHub').then(m => ({ default: m.ChatHub })));
const StudyRoomsPage = lazy(() => import('./StudyRooms').then(m => ({ default: m.StudyRoomsPage })));
const AdminDashboard = lazy(() => import('./AdminDashboard').then(m => ({ default: m.AdminDashboard })));
const AiSecretaryDrawer = lazy(() => import('./AiSecretary').then(m => ({ default: m.AiSecretaryDrawer })));
import { api, ApiError, calendarRollover, dayStart, errorMessage, localDay, monday, shiftDay } from './lib';
import { isSuggestionPending } from './suggestions';
import { ServerClock } from './server-clock';
import { appendUniqueTasks, preserveExpandedHistory } from './task-history';
import {
  DEFAULT_DOCUMENT_TITLE,
  getBrowserNotificationPermission,
  getCurrentPushSubscription,
  isWebPushSupported,
  parseActionUrlToView,
  readPushBannerDismissed,
  setPushBannerDismissed,
  showDeviceNotification,
  subscribeToWebPush,
  syncExistingPushSubscription,
  unsubscribeFromWebPush,
} from './web-push';
import type { AgendaItem, AuthConfig, Bootstrap, CalendarEvent, Locale, Notification, Suggestion, Task, TaskHistoryResponse, User, View } from './types';

type Dialog = { kind: 'task'; task?: Task; prefill?: { title?: string; deadline?: string; durationMinutes?: number } } | { kind: 'event'; event?: CalendarEvent } | { kind: 'task-detail'; task: Task } | { kind: 'event-detail'; event: CalendarEvent } | { kind: 'proposal'; suggestion: Suggestion } | { kind: 'plan' } | { kind: 'ued' } | { kind: 'confirm-disconnect'; provider: string } | null;
type LoginTab = 'login' | 'register';
const validViews: View[] = ['dashboard', 'calendar', 'tasks', 'suggestions', 'notifications', 'integrations', 'settings', 'chat', 'study-rooms', 'admin'];
const validAdminTabs: AdminTab[] = ['overview', 'users', 'rooms', 'policy', 'audit'];
const readLocale = (): Locale => { try { return localStorage.getItem('schedule-locale') === 'en' ? 'en' : 'vi'; } catch { return 'vi'; } };
const readAdminTab = (): AdminTab => {
  const hash = location.hash.slice(1);
  if (hash.startsWith('admin/')) {
    const candidate = hash.slice('admin/'.length) as AdminTab;
    if (validAdminTabs.includes(candidate)) return candidate;
  }
  return 'overview';
};
const readView = (): View => {
  const hash = location.hash.slice(1);
  if (hash === 'calendar/suggestions') return 'suggestions';
  if (hash === 'admin' || hash.startsWith('admin/')) return 'admin';
  const value = hash as View;
  return validViews.includes(value) ? value : 'dashboard';
};
function GoogleMark() {
  return (
    <svg width="17" height="17" viewBox="0 0 24 24" aria-hidden="true">
      <path fill="#4285F4" d="M23.52 12.27c0-.85-.08-1.68-.22-2.48H12v4.69h6.46a5.52 5.52 0 0 1-2.4 3.62v3h3.88c2.27-2.09 3.58-5.17 3.58-8.83Z" />
      <path fill="#34A853" d="M12 24c3.24 0 5.95-1.07 7.94-2.9l-3.88-3c-1.07.72-2.45 1.15-4.06 1.15-3.12 0-5.77-2.11-6.71-4.95H1.28v3.1A12 12 0 0 0 12 24Z" />
      <path fill="#FBBC05" d="M5.29 14.3a7.21 7.21 0 0 1 0-4.6V6.6H1.28a12 12 0 0 0 0 10.8l4.01-3.1Z" />
      <path fill="#EA4335" d="M12 4.75c1.76 0 3.34.61 4.58 1.8l3.44-3.44C17.95 1.19 15.24 0 12 0A12 12 0 0 0 1.28 6.6l4.01 3.1c.94-2.84 3.59-4.95 6.71-4.95Z" />
    </svg>
  );
}
export { isSuggestionPending as isPending } from './suggestions';

export default function App() {
  const [locale, setLocale] = useState<Locale>(readLocale), [view, setView] = useState<View>(readView);
  const [config, setConfig] = useState<AuthConfig>({ demoEnabled: false, microsoftEnabled: false, googleEnabled: false, uedEnabled: false, localAuthEnabled: true, registrationMode: 'OPEN_DOMAIN', uedPortalHealth: 'HEALTHY' });
  const [loginTab, setLoginTab] = useState<LoginTab>('login');
  const [showPassword, setShowPassword] = useState(false);
  const [googleHint, setGoogleHint] = useState('');
  const [adminTab, setAdminTab] = useState<AdminTab>(readAdminTab);
  const [adminPreviewStudent, setAdminPreviewStudent] = useState(false);
  const [quickScheduleOpen, setQuickScheduleOpen] = useState(false);
  const [authNotice, setAuthNotice] = useState('');
  const [user, setUser] = useState<User | null>(null), [data, setData] = useState<Bootstrap | null>(null);
  const [initializing, setInitializing] = useState(true), [loading, setLoading] = useState(false), [busy, setBusy] = useState(false);
  const [error, setError] = useState(''), [toast, setToast] = useState(''), [menu, setMenu] = useState(false), [dialog, setDialog] = useState<Dialog>(null);
  const [week, setWeek] = useState(monday(localDay('Asia/Ho_Chi_Minh'))), [selectedDay, setSelectedDay] = useState(localDay('Asia/Ho_Chi_Minh'));
  const [now, setNow] = useState(() => Date.now());
  const [loadedWeek, setLoadedWeek] = useState<string | null>(null);
  const [taskHistoryLoading, setTaskHistoryLoading] = useState(false);
  const [awaitingLoginSync, setAwaitingLoginSync] = useState(false);
  const [pushSubscribed, setPushSubscribed] = useState(false);
  const [pushBusy, setPushBusy] = useState(false);
  const [pushPermission, setPushPermission] = useState<NotificationPermission | 'unsupported'>(() => getBrowserNotificationPermission());
  const [pushBannerDismissed, setPushBannerDismissedState] = useState<boolean>(() => readPushBannerDismissed());
  const loginSyncStartedAtRef = useRef<number>(0);
  const requestNumber = useRef(0);
  const trackedToday = useRef<{ userId: string; day: string } | null>(null);
  const clock = useRef(new ServerClock());
  const expandedTaskHistory = useRef(false);
  const historyRequest = useRef(0);
  const lastForegroundRefresh = useRef(0);
  const localeRef = useRef(locale); localeRef.current = locale;
  const busyRef = useRef(busy); busyRef.current = busy;
  const dialogRef = useRef(dialog); dialogRef.current = dialog;
  const t: Translate = (vi, en) => locale === 'vi' ? vi : en;
  const chooseLocale = (value: Locale) => { setLocale(value); try { localStorage.setItem('schedule-locale', value); } catch { /* Browser storage is optional. */ } };
  const identify = (value: User) => {
    expandedTaskHistory.current = false; historyRequest.current++; setTaskHistoryLoading(false);
    const instant = clock.current.now();
    const day = localDay(value.timezone, instant);
    trackedToday.current = { userId: value.id, day };
    setNow(instant); setUser(value); chooseLocale(value.locale); setWeek(monday(day)); setSelectedDay(day);
  };
  const bootstrapAbortRef = useRef<AbortController | null>(null);
  const bootstrap = useCallback(async () => {
    if (!user) return;
    const request = ++requestNumber.current;
    bootstrapAbortRef.current?.abort();
    const controller = new AbortController();
    bootstrapAbortRef.current = controller;
    const requestStartedAt = performance.now();
    const params = new URLSearchParams({ fromDate: dayStart(week, user.timezone), toDate: dayStart(shiftDay(week, 7), user.timezone) });
    try {
      const result = await api<Bootstrap>(`/bootstrap?${params}`, 'GET', undefined, controller.signal);
      if (request !== requestNumber.current) return;
      const responseReceivedAt = performance.now();
      if (clock.current.synchronize(result.agendaOverview.asOf, requestStartedAt, responseReceivedAt)) {
        setNow(clock.current.now());
      }
      setData(current => expandedTaskHistory.current ? preserveExpandedHistory(current, result) : result); setLoadedWeek(week); setUser(previous => previous?.id === result.user.id ? result.user : previous);
    } catch (err) {
      if ((err as Error)?.name === 'AbortError') return;
      if (request !== requestNumber.current) return;
      if (err instanceof ApiError && err.status === 401) { setUser(null); setData(null); setDialog(null); }
      throw err;
    }
  }, [user?.id, user?.timezone, week]);
  const initialize = async () => {
    setInitializing(true); setError('');
    try {
      const cfg = await api<AuthConfig>('/auth/config');
      setConfig(cfg);
      if (cfg.uedPortalHealth === 'BLOCKED' || !cfg.uedEnabled) setLoginTab('login');
      try { identify((await api<{ user: User }>('/auth/me')).user); } catch (err) { if (!(err instanceof ApiError && err.status === 401)) throw err; }
    } catch (err) { setError(errorMessage(err, localeRef.current)); } finally { setInitializing(false); }
  };
  useEffect(() => { void initialize(); }, []);
  useEffect(() => {
    if (!user) return;
    let mounted = true; setLoading(true); setError('');
    void bootstrap().catch(err => { if (mounted) setError(errorMessage(err, localeRef.current)); }).finally(() => { if (mounted) setLoading(false); });
    return () => { mounted = false; requestNumber.current++; };
  }, [bootstrap]);

  // Global realtime push connection for notifications, automation updates, and account status changes
  useEffect(() => {
    if (!user) {
      realtimeClient.disconnect();
      return;
    }
    realtimeClient.connect();
    const unsubNotif = realtimeClient.on('notification:new', (payload: { notification?: Notification; browserNotify?: boolean }) => {
      const incoming = payload?.notification;
      if (!incoming) return;
      setData(current => {
        if (!current) return current;
        if (current.notifications.some(n => n.id === incoming.id)) return current;
        return { ...current, notifications: [incoming, ...current.notifications] };
      });
      const title = localeRef.current === 'vi' ? incoming.titleVi : incoming.titleEn;
      const body = localeRef.current === 'vi' ? incoming.bodyVi : incoming.bodyEn;
      setToast(`${title}: ${body.slice(0, 90)}`);
      if (payload?.browserNotify) {
        void showDeviceNotification(title, body, incoming.actionUrl || '#notifications', incoming.id);
      }
    });
    const unsubAuto = realtimeClient.on('automation:applied', (payload: { run?: { summaryVi: string; summaryEn: string } }) => {
      if (payload?.run && !busyRef.current) {
        void bootstrap().catch(() => undefined);
      }
    });
    const unsubSuspended = realtimeClient.on('account:suspended', (payload: { reason?: string }) => {
      setUser(null);
      setData(null);
      setDialog(null);
      setError(payload?.reason || t('Tài khoản của bạn đã bị tạm khóa bởi quản trị viên.', 'Your account has been suspended by an administrator.'));
    });
    return () => {
      unsubNotif();
      unsubAuto();
      unsubSuspended();
    };
  }, [user?.id, bootstrap]);

  const uedIntegration = data?.integrations.find(item => item.provider === 'UED');
  const uedPendingInitialSync = uedIntegration?.status === 'CONNECTED' && !uedIntegration.lastSyncAt && !uedIntegration.lastError;
  const uedSyncedAfterLogin = Boolean(
    awaitingLoginSync && uedIntegration?.status === 'CONNECTED' && uedIntegration.lastSyncAt
    && Date.parse(uedIntegration.lastSyncAt) >= loginSyncStartedAtRef.current - 5_000,
  );
  const shouldPollUedSync = Boolean(user && ((uedPendingInitialSync || (awaitingLoginSync && !uedSyncedAfterLogin && !uedIntegration?.lastError))));
  const uedPollCountRef = useRef(0);
  const wasPollingUedSyncRef = useRef(false);
  useEffect(() => {
    if (!shouldPollUedSync) {
      if ((wasPollingUedSyncRef.current || awaitingLoginSync) && uedIntegration?.status === 'CONNECTED' && uedIntegration.lastSyncAt && !uedIntegration.lastError) {
        setToast(t('Đã đồng bộ xong thời khóa biểu học kỳ hiện tại.', 'Your current semester timetable is synced.'));
      }
      if (awaitingLoginSync && (uedSyncedAfterLogin || uedIntegration?.lastError)) setAwaitingLoginSync(false);
      wasPollingUedSyncRef.current = false;
      uedPollCountRef.current = 0;
      return;
    }
    wasPollingUedSyncRef.current = true;
    const timer = setInterval(() => {
      if (uedPollCountRef.current >= 12) {
        clearInterval(timer);
        setAwaitingLoginSync(false);
        return;
      }
      uedPollCountRef.current++;
      if (!busyRef.current) void bootstrap().catch(() => undefined);
    }, 2_500);
    return () => clearInterval(timer);
  }, [awaitingLoginSync, bootstrap, shouldPollUedSync, uedIntegration?.lastError, uedIntegration?.lastSyncAt, uedIntegration?.status, uedSyncedAfterLogin]);
  useEffect(() => {
    if (!user) return;
    const interval = setInterval(() => { if (document.visibilityState === 'visible' && !busyRef.current && !dialogRef.current) void bootstrap().catch(() => undefined); }, 30_000);
    return () => clearInterval(interval);
  }, [bootstrap, user?.id]);
  useEffect(() => {
    if (!user) return;
    const refreshForeground = () => {
      if (document.visibilityState !== 'visible') return;
      const deviceNow = performance.now();
      setNow(clock.current.now());
      if (deviceNow - lastForegroundRefresh.current < 750) return;
      lastForegroundRefresh.current = deviceNow;
      if (!busy && !dialog) void bootstrap().catch(err => setError(errorMessage(err, locale)));
    };
    document.addEventListener('visibilitychange', refreshForeground);
    window.addEventListener('focus', refreshForeground);
    return () => {
      document.removeEventListener('visibilitychange', refreshForeground);
      window.removeEventListener('focus', refreshForeground);
    };
  }, [bootstrap, busy, dialog, locale, user?.id]);
  useEffect(() => { document.documentElement.lang = locale; }, [locale]);
  useEffect(() => {
    const instant = clock.current.now();
    const items = data ? [...data.events, ...data.blocks, ...data.agendaOverview.today.events, ...data.agendaOverview.today.blocks] : [];
    const boundaries = items.flatMap(item => [Date.parse(item.startTime), Date.parse(item.endTime)]);
    if (user) boundaries.push(Date.parse(dayStart(shiftDay(localDay(user.timezone, instant), 1), user.timezone)));
    const next = Math.min(instant + 30_000, ...boundaries.filter(value => value > instant));
    const timer = setTimeout(() => setNow(clock.current.now()), Math.max(1, next - instant + 1));
    return () => clearTimeout(timer);
  }, [data, now, user?.timezone]);
  useEffect(() => {
    if (!user) { trackedToday.current = null; return; }
    const currentDay = localDay(user.timezone, now);
    const previous = trackedToday.current;
    if (previous?.userId === user.id && previous.day !== currentDay) {
      const rollover = calendarRollover(previous.day, currentDay, week, selectedDay);
      if (rollover) {
        setSelectedDay(rollover.selectedDay);
        setWeek(rollover.week);
      }
      void bootstrap().catch(err => setError(errorMessage(err, locale)));
    }
    trackedToday.current = { userId: user.id, day: currentDay };
  }, [bootstrap, locale, now, selectedDay, user?.id, user?.timezone, week]);
  useEffect(() => {
    const changed = () => {
      const next = readView(); setView(next); setMenu(false); setError('');
      if (next === 'admin') {
        setAdminTab(readAdminTab());
        setAdminPreviewStudent(false);
      }
      if (next === 'dashboard' && user) {
        const day = localDay(user.timezone, clock.current.now());
        setWeek(monday(day)); setSelectedDay(day);
      }
    };
    window.addEventListener('hashchange', changed);
    return () => window.removeEventListener('hashchange', changed);
  }, [user?.id, user?.timezone]);
  useEffect(() => {
    if (!user || view === 'admin') return;
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        setQuickScheduleOpen(prev => !prev);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [user?.id, view]);
  useEffect(() => { if (!toast) return; const timer = setTimeout(() => setToast(''), 5500); return () => clearTimeout(timer); }, [toast]);
  useEffect(() => {
    const query = new URLSearchParams(location.search);
    if (query.has('authError')) setError(errorMessage(new ApiError('Sign-in failed', 400, query.get('authError') || ''), locale));
    if (query.get('outlook') === 'connected') setToast(t('Outlook đã được kết nối.', 'Outlook is connected.'));
    if (query.get('google') === 'connected') setToast(t('Đăng nhập Google thành công.', 'Signed in with Google.'));
    if (query.has('authError') || query.has('outlook') || query.has('google')) history.replaceState(null, '', `${location.pathname}${location.hash}`);
  }, []);
  const navigate = (next: View) => {
    setError('');
    const isStaffUser = user?.role === 'ADMIN' || user?.role === 'LECTURER';
    location.hash = next === 'suggestions' ? 'calendar/suggestions' : (next === 'admin' && isStaffUser ? `admin/${adminTab}` : next);
    setView(next); setMenu(false);
    if (next === 'dashboard' && user) { const day = localDay(user.timezone, now); setWeek(monday(day)); setSelectedDay(day); }
  };
  const navigateAdminTab = (tab: AdminTab) => {
    setAdminTab(tab);
    setAdminPreviewStudent(false);
    setView('admin');
    location.hash = `admin/${tab}`;
  };
  const refresh = async () => { setLoading(true); setError(''); try { await bootstrap(); } catch (err) { setError(errorMessage(err, locale)); } finally { setLoading(false); } };
  const handleUedConnected = (value: User, synced?: boolean) => {
    const alreadySignedIn = user?.id === value.id;
    identify(value);
    if (alreadySignedIn) void refresh();
    if (synced) {
      setAwaitingLoginSync(false);
      setToast(t('Đã kết nối UED và đồng bộ thời khóa biểu học kỳ hiện tại.', 'UED connected and your current semester timetable is synced.'));
    } else {
      loginSyncStartedAtRef.current = Date.now();
      setAwaitingLoginSync(true);
      setToast(t('Đã kết nối UED. Đang đồng bộ thời khóa biểu học kỳ hiện tại…', 'UED connected. Syncing your current semester timetable…'));
    }
  };
  const handleLocalLogin = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const f = new FormData(event.currentTarget);
    await globalAction(async () => {
      setAuthNotice('');
      const res = await api<{ user: User }>('/auth/login', 'POST', {
        identifier: String(f.get('identifier')).trim(),
        password: String(f.get('password')),
      });
      identify(res.user);
      if (res.user.role === 'ADMIN') {
        setAdminPreviewStudent(false);
        setAdminTab('overview');
        setView('admin');
        location.hash = 'admin/overview';
      } else {
        navigate('dashboard');
      }
    });
  };
  const handleLocalRegister = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const f = new FormData(event.currentTarget);
    const email = String(f.get('email') || '').trim().toLowerCase();
    const atIndex = email.lastIndexOf('@');
    const domain = atIndex >= 0 ? email.slice(atIndex + 1) : '';
    const isSchoolOrEdu = domain === 'ued.udn.vn'
      || domain.endsWith('.ued.udn.vn')
      || domain === 'udn.vn'
      || domain.endsWith('.udn.vn')
      || domain === 'edu.vn'
      || domain.endsWith('.edu.vn')
      || domain === 'edu'
      || domain.endsWith('.edu');
    if (domain !== 'gmail.com') {
      setError(
        isSchoolOrEdu
          ? t(
            'Không cho phép đăng ký nội bộ bằng email trường (.edu / @ued.udn.vn). Vui lòng dùng "Tiếp tục bằng tài khoản UED" hoặc "Microsoft (Email trường)", hoặc đăng ký bằng @gmail.com.',
            'School email domains (.edu / @ued.udn.vn) cannot be used for local registration. Please continue with UED or Microsoft, or register with @gmail.com.',
          )
          : t(
            'Đăng ký tài khoản mới chỉ hỗ trợ địa chỉ @gmail.com.',
            'New account registration accepts @gmail.com addresses only.',
          ),
      );
      return;
    }
    const password = String(f.get('password') || '');
    const confirmPassword = String(f.get('confirmPassword') || '');
    if (password !== confirmPassword) {
      setError(t('Mật khẩu nhập lại chưa khớp.', 'Passwords do not match.'));
      return;
    }
    await globalAction(async () => {
      setAuthNotice('');
      const username = String(f.get('username') || '').trim();
      const res = await api<{ status: string; message?: string; user?: User }>('/auth/register', 'POST', {
        name: String(f.get('name')).trim(),
        email,
        ...(username ? { username } : {}),
        password,
      });
      if (res.status === 'PENDING_APPROVAL') {
        setAuthNotice(res.message || t('Đăng ký thành công. Tài khoản đang chờ quản trị viên phê duyệt.', 'Registration submitted. Your account is pending admin approval.'));
        setLoginTab('login');
        return;
      }
      if (res.user) {
        identify(res.user);
        navigate('dashboard');
      }
    });
  };
  const mutate = async (path: string, method: string, body?: unknown, message?: string) => {
    const result = await api(path, method, body);
    await bootstrap(); if (message) setToast(message); return result;
  };
  const calendarMutation = async (path: string, method: string, body: unknown, message: string, afterCommit?: () => void) => {
    await api(path, method, body);
    afterCommit?.();
    try { await bootstrap(); }
    catch (err) { setError(`${t('Thao tác đã được lưu, nhưng chưa tải lại được lịch.', 'Your change was saved, but the calendar could not be refreshed.')} ${errorMessage(err, locale)}`); }
    setToast(message);
  };
  const taskMutation = async (path: string, method: string, body: unknown, message: string, previousTask?: Task) => {
    const saved = await api<Task & { automationRun?: { summaryVi: string; summaryEn: string; blocksCreated: number } | null }>(path, method, body);
    setData(current => {
      if (!current) return current;
      const previous = current.tasks.find(task => task.id === saved.id)
        || (previousTask?.id === saved.id ? previousTask : undefined);
      const bucket = (status: Task['status']) => status === 'COMPLETED' ? 'completed' : status === 'CANCELLED' ? 'cancelled' : 'active';
      const stats = { ...current.taskStats };
      if (previous) { stats[bucket(previous.status)]--; stats[bucket(saved.status)]++; }
      else if (path === '/tasks') stats[bucket(saved.status)]++;
      return { ...current, tasks: appendUniqueTasks(current.tasks, [saved]), taskStats: stats };
    });
    try { await bootstrap(); setError(''); }
    catch (err) { setError(`${t('Công việc đã được lưu, nhưng chưa tải lại được lịch và các phiên học. Không cần lưu lại.', 'The task was saved, but calendar and sessions could not be refreshed. Do not submit again.')} ${errorMessage(err, locale)}`); }
    setToast(saved.automationRun?.blocksCreated
      ? (locale === 'vi' ? saved.automationRun.summaryVi : saved.automationRun.summaryEn)
      : message);
  };
  const loadMoreTaskHistory = async () => {
    const cursor = data?.taskHistoryPage.nextCursor;
    const owner = user?.id;
    if (!cursor || taskHistoryLoading) return;
    const request = ++historyRequest.current;
    setTaskHistoryLoading(true); setError('');
    try {
      const result = await api<TaskHistoryResponse>(`/tasks/history?cursor=${encodeURIComponent(cursor)}`);
      setData(current => {
        if (!current || current.user.id !== owner || historyRequest.current !== request || current.taskHistoryPage.nextCursor !== cursor) return current;
        expandedTaskHistory.current = true;
        return { ...current, tasks: appendUniqueTasks(current.tasks, result.tasks),
          taskHistoryPage: { ...current.taskHistoryPage, ...result.page } };
      });
    } catch (err) { if (request === historyRequest.current) setError(errorMessage(err, locale)); }
    finally { if (request === historyRequest.current) setTaskHistoryLoading(false); }
  };
  const globalAction = async (action: () => Promise<unknown>) => { setBusy(true); setError(''); try { await action(); } catch (err) { setError(errorMessage(err, locale)); } finally { setBusy(false); } };
  const close = useCallback(() => setDialog(null), []);
  const beginDemo = () => globalAction(async () => { identify((await api<{ user: User }>('/auth/demo', 'POST', {})).user); navigate('dashboard'); });
  const logout = () => globalAction(async () => {
    await api('/auth/logout', 'POST', {});
    realtimeClient.disconnect();
    requestNumber.current++; historyRequest.current++; expandedTaskHistory.current = false;
    setTaskHistoryLoading(false); setAwaitingLoginSync(false);
    setAdminPreviewStudent(false); setQuickScheduleOpen(false); setShowPassword(false); setGoogleHint(''); setError(''); setAuthNotice('');
    setUser(null); setData(null); setDialog(null); setMenu(false);
    history.replaceState(null, '', '/');
  });
  const showTask = (task: Task) => setDialog({ kind: 'task-detail', task });
  const showAgenda = (item: AgendaItem) => item.event ? setDialog({ kind: 'event-detail', event: item.event }) : item.task && showTask(item.task);
  const days = Array.from({ length: 7 }, (_, index) => shiftDay(week, index));
  const waiting = data?.suggestions.filter(suggestion => isSuggestionPending(suggestion, now)) || [];
  const unread = data?.notifications.filter(item => !item.readAt).length || 0;
  // Sync dynamic unread count in browser tab title
  useEffect(() => {
    if (!user || unread <= 0) {
      document.title = DEFAULT_DOCUMENT_TITLE;
      return;
    }
    const badge = unread > 99 ? '99+' : String(unread);
    document.title = `(${badge}) SchedUED — Lịch học sinh viên UED`;
    return () => { document.title = DEFAULT_DOCUMENT_TITLE; };
  }, [user?.id, unread]);

  // Keep device push subscription synced and listen for notification clicks from background worker
  useEffect(() => {
    if (!user) {
      setPushSubscribed(false);
      return;
    }
    let active = true;
    const perm = getBrowserNotificationPermission();
    setPushPermission(perm);
    void (async () => {
      if (perm === 'granted' && config.vapidPublicKey) {
        const synced = await syncExistingPushSubscription(config.vapidPublicKey);
        if (active) setPushSubscribed(synced);
      } else {
        const sub = await getCurrentPushSubscription();
        if (active) setPushSubscribed(Boolean(sub));
      }
    })();
    const handleSwMessage = (event: MessageEvent) => {
      if (event.data?.type === 'NAVIGATE' && typeof event.data.url === 'string') {
        const target = parseActionUrlToView(event.data.url);
        if (target) navigate(target);
      }
    };
    if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
      navigator.serviceWorker.addEventListener('message', handleSwMessage);
    }
    return () => {
      active = false;
      if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
        navigator.serviceWorker.removeEventListener('message', handleSwMessage);
      }
    };
  }, [user?.id, config.vapidPublicKey]);

  const enableDevicePush = async () => {
    setPushBusy(true);
    try {
      const result = await subscribeToWebPush(config.vapidPublicKey);
      setPushPermission(result.permission);
      if (result.ok && result.reason !== 'LOCAL_ONLY') {
        setPushSubscribed(true);
        setPushBannerDismissed();
        setPushBannerDismissedState(true);
        setToast(t('Đã bật thông báo chạy ngầm trên thiết bị này.', 'Background notifications enabled on this device.'));
        void showDeviceNotification(
          'SchedUED',
          t(
            'Thông báo chạy ngầm đã bật! Bạn sẽ nhận nhắc hạn ngay cả khi đóng tab web.',
            'Background notifications enabled! You will get reminders even when the tab is closed.',
          ),
          '#notifications',
          'sched-ued-push-ready',
        );
        if (user) {
          setUser({ ...user, browserNotificationsEnabled: true });
        }
      } else if (result.ok) {
        setPushBannerDismissed();
        setPushBannerDismissedState(true);
        setToast(t('Đã cho phép thông báo trên trình duyệt này.', 'Browser notifications allowed.'));
        void showDeviceNotification(
          'SchedUED',
          t(
            'Thông báo trình duyệt đã bật! Bạn sẽ nhận nhắc hạn khi mở ứng dụng.',
            'Browser notifications enabled!',
          ),
          '#notifications',
          'sched-ued-push-ready',
        );
      } else if (result.reason === 'DENIED') {
        setToast(t('Trình duyệt đang chặn thông báo. Hãy bật lại trong cài đặt trang web.', 'Notifications are blocked. Allow them in browser site settings.'));
      }
    } finally {
      setPushBusy(false);
    }
  };

  const disableDevicePush = async () => {
    setPushBusy(true);
    try {
      await unsubscribeFromWebPush();
      setPushSubscribed(false);
      setToast(t('Đã tắt thông báo chạy ngầm trên thiết bị này.', 'Background notifications disabled on this device.'));
    } finally {
      setPushBusy(false);
    }
  };

  const showPushOptIn = Boolean(
    user
    && config.webPushConfigured
    && isWebPushSupported()
    && pushPermission === 'default'
    && !pushSubscribed
    && !pushBannerDismissed
    && (view === 'dashboard' || view === 'notifications'),
  );

  if (initializing) return <main className="loading-screen"><Brand /><Spinner /><p>{t('Đang mở không gian học tập của bạn…', 'Opening your study space…')}</p></main>;
  if (!user) {
    const regPolicyHint = {
      OPEN_DOMAIN: t(
        'Đăng ký mới chỉ hỗ trợ địa chỉ @gmail.com (email trường .edu vui lòng đăng nhập bằng UED hoặc Microsoft bên dưới).',
        'New registrations support @gmail.com only (for school .edu emails, please sign in via UED or Microsoft below).',
      ),
      ADMIN_APPROVAL: t('Tài khoản mới cần Quản trị viên phê duyệt trước khi đăng nhập.', 'New accounts require administrator approval before sign-in.'),
      WHITELIST_ONLY: t('Chỉ Email nằm trong danh sách duyệt trước (Whitelist) mới có thể đăng ký.', 'Only pre-approved whitelist emails can register.'),
      CLOSED: t('Hệ thống hiện đang tạm đóng đăng ký mới.', 'New registrations are currently closed.'),
    }[config.registrationMode || 'OPEN_DOMAIN'];

    return <>
      <main className="welcome">
        <section className="welcome-story">
          <Brand />
          <div className="welcome-copy">
            <span className="eyebrow">{t('TỰ ĐỘNG HÓA LỊCH HỌC THÔNG MINH', 'AUTOMATED STUDY SCHEDULING')}</span>
            <h1>{t('Sắp xếp tự động.', 'Plan automatically.')}<br /><em>{t('Chủ động tương lai.', 'Own your tomorrow.')}</em></h1>
            <p>{t('Tự động sắp xếp lịch học thông minh, tự dời lịch khi xung đột, nhắc hạn đa kênh (Web / Email / Telegram) và phân quyền quản trị đầy đủ.', 'Automatic smart scheduling, conflict recovery, multi-channel reminders (Web / Email / Telegram), and full role-based access.')}</p>
            <div className="welcome-promises">
              <span><CalendarCheck2 />{t('Tự động xếp và dời lịch khi trùng', 'Auto-schedule & conflict recovery')}</span>
              <span><CalendarCheck2 />{t('Dự phòng khi cổng UED bảo trì', 'Resilient fallback login & ICS import')}</span>
              <span><CheckCheck />{t('Phân quyền Admin · Giảng viên · SV', 'Admin · Lecturer · Student roles')}</span>
            </div>
          </div>
          <p className="welcome-university"><GraduationCap size={18} />{t('Đại học Sư phạm · Đại học Đà Nẵng', 'University of Education · The University of Danang')}</p>
          <div className="welcome-orbit" aria-hidden="true"><div /><div /><div /><span><BookOpen size={48} /></span></div>
        </section>
        <section className="welcome-login">
          <button className="language-switch" onClick={() => chooseLocale(locale === 'vi' ? 'en' : 'vi')}>{locale === 'vi' ? 'English' : 'Tiếng Việt'}<span>↗</span></button>
          <div className="login-content">
            <span className="login-icon"><GraduationCap size={30} /></span>
            <h2>{t('Chào mừng đến SchedUED.', 'Welcome to SchedUED.')}</h2>
            <p>{config.microsoftEnabled
              ? t('Đăng nhập hoặc tạo tài khoản để quản lý lịch học tự động. Hỗ trợ tiếp tục nhanh với UED, Google hoặc Microsoft.', 'Sign in or create an account to automate your study schedule. Continue quickly with UED, Google, or Microsoft.')
              : t('Đăng nhập hoặc tạo tài khoản để quản lý lịch học tự động. Hỗ trợ tiếp tục nhanh với UED hoặc Google.', 'Sign in or create an account to automate your study schedule. Continue quickly with UED or Google.')}</p>

            {(config.uedPortalHealth === 'BLOCKED' || config.uedPortalHealth === 'DEGRADED') && (
              <div className="callout callout-amber" role="status" style={{ textAlign: 'left', marginBottom: 12 }}>
                <strong style={{ display: 'flex', alignItems: 'center', gap: 6 }}><AlertTriangle size={15} />{t('Cổng UED đang gặp gián đoạn', 'UED portal is currently unavailable')}</strong>
                <p style={{ marginTop: 4 }}>{t('Bạn vẫn có thể đăng nhập bằng Email/Username dự phòng, Google, Microsoft SSO, hoặc đăng ký mới và nhập thời khóa biểu ICS/CSV.', 'You can still sign in with your local backup password, Google, Microsoft SSO, or register and import an ICS/CSV timetable.')}</p>
              </div>
            )}

            <div className="auth-segmented" role="tablist" aria-label={t('Chọn phương thức xác thực', 'Authentication mode')}>
              <button type="button" role="tab" aria-selected={loginTab === 'login'} className={loginTab === 'login' ? 'is-active' : ''} onClick={() => { setLoginTab('login'); setError(''); setGoogleHint(''); }}>
                <KeyRound size={14} aria-hidden="true" />{t('Đăng nhập', 'Sign in')}
              </button>
              <button type="button" role="tab" aria-selected={loginTab === 'register'} className={loginTab === 'register' ? 'is-active' : ''} onClick={() => { setLoginTab('register'); setError(''); setGoogleHint(''); }}>
                <UserPlus size={14} aria-hidden="true" />{t('Đăng ký', 'Sign up')}
              </button>
            </div>

            {error && <ErrorNotice>{error}</ErrorNotice>}
            {authNotice && <div className="callout" role="status" style={{ marginBottom: 12 }}>{authNotice}</div>}

            {loginTab === 'login' && (
              <form className="form-stack" onSubmit={handleLocalLogin} style={{ textAlign: 'left' }}>
                <Field label={t('Email, Username hoặc MSSV', 'Email, Username or Student ID')}>
                  <input name="identifier" autoComplete="username" required placeholder="tenban@gmail.com, username hoặc MSSV" />
                </Field>
                <Field label={t('Mật khẩu', 'Password')}>
                  <div className="password-field-wrap">
                    <input name="password" type={showPassword ? 'text' : 'password'} autoComplete="current-password" required />
                    <button type="button" className="password-toggle-btn" onClick={() => setShowPassword(prev => !prev)} aria-label={showPassword ? t('Ẩn mật khẩu', 'Hide password') : t('Hiện mật khẩu', 'Show password')}>
                      {showPassword ? <EyeOff size={16} /> : <Eye size={16} />}
                    </button>
                  </div>
                </Field>
                <button className="button button-primary login-button" type="submit" disabled={busy}>
                  {busy ? <Spinner /> : <KeyRound size={17} />}{t('Đăng nhập', 'Sign in')}
                </button>
              </form>
            )}

            {loginTab === 'register' && (
              <form className="form-stack" onSubmit={handleLocalRegister} style={{ textAlign: 'left' }}>
                <small className="muted" style={{ display: 'block', marginBottom: 4 }}>{regPolicyHint}</small>
                <Field label={t('Họ và tên', 'Full name')}>
                  <input name="name" required minLength={2} maxLength={120} placeholder="Nguyễn Văn A" />
                </Field>
                <Field
                  label={t('Email (@gmail.com)', 'Email (@gmail.com)')}
                  hint={t('Chỉ chấp nhận địa chỉ @gmail.com. Sinh viên có tài khoản trường hãy chọn Tiếp tục bằng tài khoản UED.', 'Only @gmail.com is accepted. For school accounts, choose Continue with UED below.')}
                >
                  <input name="email" type="email" required autoComplete="email" placeholder="tenban@gmail.com" />
                </Field>
                <Field label={t('Tên đăng nhập / Username (tùy chọn)', 'Username (optional)')} hint={t('Dùng để đăng nhập nhanh. Nếu có tài khoản UED, bạn liên kết MSSV sau khi đăng nhập.', 'Used for quick sign-in. Link your UED Student ID inside the app after signing in.')}>
                  <input name="username" maxLength={32} autoComplete="username" placeholder="vd: nguyenvana" />
                </Field>
                <Field label={t('Mật khẩu (tối thiểu 8 ký tự, gồm chữ và số)', 'Password (min 8 chars, letters + numbers)')}>
                  <div className="password-field-wrap">
                    <input name="password" type={showPassword ? 'text' : 'password'} required minLength={8} autoComplete="new-password" />
                    <button type="button" className="password-toggle-btn" onClick={() => setShowPassword(prev => !prev)} aria-label={showPassword ? t('Ẩn mật khẩu', 'Hide password') : t('Hiện mật khẩu', 'Show password')}>
                      {showPassword ? <EyeOff size={16} /> : <Eye size={16} />}
                    </button>
                  </div>
                </Field>
                <Field label={t('Nhập lại mật khẩu', 'Confirm password')}>
                  <input name="confirmPassword" type={showPassword ? 'text' : 'password'} required minLength={8} autoComplete="new-password" />
                </Field>
                <button className="button button-primary login-button" type="submit" disabled={busy || config.registrationMode === 'CLOSED'}>
                  {busy ? <Spinner /> : <UserPlus size={17} />}{t('Tạo tài khoản', 'Create account')}
                </button>
              </form>
            )}

            <div className="login-divider"><span>{t('hoặc tiếp tục với', 'or continue with')}</span></div>

            <div className="social-login-stack">
              {config.uedEnabled
                ? (
                  <button type="button" className="social-btn social-btn-ued" disabled={busy} onClick={() => setDialog({ kind: 'ued' })}>
                    <GraduationCap size={18} aria-hidden="true" />
                    <span>{t('Tiếp tục bằng tài khoản UED', 'Continue with UED account')}</span>
                  </button>
                )
                : (
                  <div className="callout callout-amber" style={{ textAlign: 'left', margin: 0 }}>
                    {t('Cổng UED chưa cấu hình trên máy chủ này.', 'UED portal is not configured on this server.')}
                  </div>
                )}

              {config.googleEnabled
                ? (
                  <a className="social-btn" href="/api/v1/auth/google/start">
                    <GoogleMark />
                    <span>{t('Tiếp tục với Google', 'Continue with Google')}</span>
                  </a>
                )
                : (
                  <button
                    type="button"
                    className="social-btn"
                    onClick={() => setGoogleHint(t('Đăng nhập Google hiện đang tạm thời chưa được kích hoạt trên máy chủ này. Vui lòng dùng tài khoản Email/MSSV hoặc tài khoản UED.', 'Google sign-in is not enabled on this server yet. Please use Email/Student ID or your UED account.'))}
                  >
                    <GoogleMark />
                    <span>{t('Tiếp tục với Google', 'Continue with Google')}</span>
                  </button>
                )}

              {googleHint && <div className="callout callout-amber" role="status" style={{ textAlign: 'left', margin: 0 }}>{googleHint}</div>}

              {config.microsoftEnabled && (
                <a className="social-btn" href="/api/v1/auth/microsoft/start">
                  <Mail size={17} aria-hidden="true" />
                  <span>{t('Tiếp tục với Microsoft (Email trường)', 'Continue with Microsoft SSO')}</span>
                </a>
              )}
            </div>

            {config.demoEnabled && <>
              <div className="login-divider"><span>{t('hoặc tìm hiểu trước', 'or take a look around')}</span></div>
              <button className="button button-quiet login-button" disabled={busy} onClick={beginDemo}>{busy ? <Spinner /> : <ArrowRight size={18} />}{t('Khám phá bản demo', 'Explore the demo')}</button>
              <small>{t('Không cần tài khoản. Dữ liệu minh họa được ghi nhãn rõ ràng.', 'No account needed. Sample data is clearly labelled.')}</small>
            </>}
            {error && !/mật khẩu|password|không chính xác|not enabled/i.test(error) && <button className="text-link" onClick={initialize}>{t('Kiểm tra kết nối lại', 'Check connection again')}<RefreshCw size={14} /></button>}
            <p className="login-footnote">{t('Mật khẩu tài khoản nội bộ được mã hóa an toàn. Mật khẩu UED không bao giờ được lưu lại.', 'Local account passwords are stored securely. Your UED password is never stored.')}</p>
          </div>
          <span className="welcome-footer">Personal Automated Schedule for Students</span>
        </section>
      </main>
      {dialog?.kind === 'ued' && <Suspense fallback={null}><UedConnect locale={locale} t={t} connected={handleUedConnected} close={close} /></Suspense>}
    </>;
  }
  const isStaff = user.role === 'ADMIN' || user.role === 'LECTURER';
  if (user.role === 'ADMIN' && !adminPreviewStudent) {
    return (
      <AuthProvider initialUser={user} initialConfig={config}>
        <LocaleProvider initialLocale={locale}>
          <ClockProvider>
            <AdminShell
              user={user}
              locale={locale}
              t={t}
              activeTab={adminTab}
              now={now}
              loading={loading}
              busy={busy}
              onTabChange={navigateAdminTab}
              onSwitchToStudentView={() => {
                setAdminPreviewStudent(true);
                navigate('dashboard');
              }}
              onRefresh={() => void refresh()}
              onLogout={() => void logout()}
              onChooseLocale={chooseLocale}
            >
              {error && <div className="global-error"><ErrorNotice>{error}</ErrorNotice><button className="icon-button" onClick={() => setError('')} aria-label={t('Ẩn lỗi', 'Dismiss error')}><X size={16} /></button></div>}
              <Suspense fallback={<section className="panel loading-panel"><Spinner /><p>{t('Đang tải cổng quản trị…', 'Loading Admin Portal…')}</p></section>}>
                <AdminDashboard
                  user={user}
                  locale={locale}
                  t={t}
                  activeTab={adminTab}
                  onTabChange={navigateAdminTab}
                  hideInternalTabs
                  onNotify={msg => setToast(msg)}
                />
              </Suspense>
            </AdminShell>
            {toast && <div className="toast" role="status"><CheckCheck size={18} />{toast}<button onClick={() => setToast('')} aria-label={t('Đóng', 'Close')}><X size={15} /></button></div>}
          </ClockProvider>
        </LocaleProvider>
      </AuthProvider>
    );
  }
  const titles: Record<View, [string, string]> = {
    dashboard: [t('Tổng quan', 'Dashboard'), ''],
    calendar: [t('Lịch của tôi', 'Calendar'), t('Lớp học, lịch cá nhân và các phiên tự học đã xác nhận.', 'Classes, personal events and confirmed study sessions.')],
    tasks: [t('Công việc', 'Tasks'), t('Quản lý deadline, thời lượng và tiến độ công việc.', 'Manage task deadlines, duration and progress.')],
    chat: [t('Tin nhắn sinh viên', 'Student Messages'), t('Trò chuyện và kết nối trực tiếp với các bạn sinh viên UED.', 'Direct messages and collaboration with UED students.')],
    'study-rooms': [t('Phòng học trực tuyến', 'Focus Study Rooms'), t('Phòng tự học tập trung Pomodoro cùng bạn bè.', 'Group focus study rooms with Pomodoro timer.')],
    suggestions: [t('Đề xuất xếp lịch', 'Schedule suggestions'), t('Xem và xác nhận trước khi thay đổi lịch.', 'Review and confirm before changing your calendar.')],
    notifications: [t('Thông báo', 'Notifications'), t('Cập nhật đồng bộ, đề xuất và nhắc việc đa kênh.', 'Sync updates, suggestions and multi-channel reminders.')],
    integrations: [t('Kết nối dữ liệu', 'Data connections'), t('UED là nguồn lịch học chính. Hỗ trợ nhập TKB dự phòng ICS/CSV.', 'UED is the primary timetable source. Supports ICS/CSV fallback import.')],
    settings: [t('Cài đặt', 'Settings'), t('Tự động hóa, kênh thông báo, giờ sinh hoạt và bảo mật tài khoản.', 'Automation, notification channels, routine hours and account security.')],
    admin: [user.role === 'ADMIN' ? t('Quản trị hệ thống', 'System Administration') : t('Điều phối phòng học', 'Room Governance'), t('Quản lý người dùng, phân quyền, khung giờ phòng học, chính sách và nhật ký hoạt động.', 'Manage users, roles, study room schedules, policies and activity logs.')],
  };
  return (
    <AuthProvider initialUser={user} initialConfig={config}>
      <LocaleProvider initialLocale={locale}>
        <ClockProvider>
          <AppShell user={user} locale={locale} t={t} view={view} now={now} unread={unread}
            loading={loading} busy={busy} menuOpen={menu} setMenuOpen={setMenu} navigate={navigate}
            refresh={() => void refresh()} logout={() => void logout()} chooseLocale={chooseLocale}
            onOpenQuickSchedule={view !== 'admin' ? () => setQuickScheduleOpen(true) : undefined}>
              {user.role === 'ADMIN' && adminPreviewStudent && (
                <div className="admin-preview-banner" role="status">
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                    <ShieldCheck size={16} aria-hidden="true" />
                    {t('Đang xem trước giao diện Sinh viên bằng tài khoản Quản trị viên.', 'Previewing Student UI as Administrator.')}
                  </span>
                  <button type="button" className="button button-primary small-button" onClick={() => navigateAdminTab('overview')}>
                    {t('Quay lại Cổng Quản trị', 'Back to Admin Portal')}
                  </button>
                </div>
              )}
              {!['dashboard', 'calendar', 'suggestions', 'tasks', 'chat', 'study-rooms', 'admin'].includes(view) && <PageHeader title={titles[view][0]} description={titles[view][1]} />}
              {showPushOptIn && (
                <div className="push-optin-bar" role="region" aria-label={t('Bật thông báo trên thiết bị', 'Enable device notifications')}>
                  <div className="push-optin-copy">
                    <span className="push-optin-icon" aria-hidden="true"><Bell size={16} /></span>
                    <span>{t('Bật thông báo trên thiết bị để nhận nhắc hạn và giờ học ngay cả khi đóng trình duyệt.', 'Enable device notifications to get deadline and class reminders even when the browser tab is closed.')}</span>
                  </div>
                  <div className="push-optin-actions">
                    <button type="button" className="button button-primary small-button" disabled={pushBusy} onClick={() => void enableDevicePush()}>
                      {pushBusy ? <Spinner /> : <Bell size={14} />}
                      {t('Bật thông báo', 'Enable alerts')}
                    </button>
                    <button type="button" className="icon-button" aria-label={t('Để sau', 'Dismiss')} title={t('Để sau', 'Dismiss')} onClick={() => { setPushBannerDismissed(); setPushBannerDismissedState(true); }}>
                      <X size={16} />
                    </button>
                  </div>
                </div>
              )}
              {error && <div className="global-error"><ErrorNotice>{error}</ErrorNotice><button className="icon-button" onClick={() => setError('')} aria-label={t('Ẩn lỗi', 'Dismiss error')}><X size={16} /></button></div>}
              {!data ? <section className="panel loading-panel"><Spinner /><p>{t('Đang tải lịch và công việc của bạn…', 'Loading your calendar and tasks…')}</p>{!loading && <button className="button button-secondary" onClick={refresh}>{t('Thử lại', 'Try again')}</button>}</section> : <Suspense fallback={<section className="panel loading-panel"><Spinner /><p>{t('Đang tải…', 'Loading…')}</p></section>}>
                {view === 'dashboard' && <Dashboard data={data} user={user} locale={locale} t={t} navigate={navigate} showAgenda={showAgenda} showTask={showTask} newTask={() => setDialog({ kind: 'task' })} connectUed={() => setDialog({ kind: 'ued' })} runAuto={() => globalAction(async () => { const res = await api<{ run?: { summaryVi: string; summaryEn: string } }>('/automation/run', 'POST', {}); await bootstrap(); if (res.run) setToast(locale === 'vi' ? res.run.summaryVi : res.run.summaryEn); })} undoAuto={id => globalAction(async () => { await api(`/automation/runs/${id}/undo`, 'POST', {}); await bootstrap(); setToast(t('Đã hoàn tác lần tự động xếp lịch.', 'Auto-schedule run undone.')); })} now={now} week={week} loading={loading} busy={busy} aiProvider={config.aiProvider} onRefresh={() => bootstrap()} onNotify={msg => setToast(msg)} />}
                {view === 'calendar' && <CalendarPage data={data} user={user} locale={locale} t={t} days={days} week={week} setWeek={setWeek} selectedDay={selectedDay} setSelectedDay={setSelectedDay} addEvent={day => { setSelectedDay(day); setDialog({ kind: 'event' }); }} showEvent={event => setDialog({ kind: 'event-detail', event })} showTask={showTask} openSuggestions={() => navigate('suggestions')} pendingCount={waiting.length} loading={loading} rangeReady={loadedWeek === week} error={error} retry={() => void refresh()} historyLoading={taskHistoryLoading} loadMoreHistory={loadMoreTaskHistory} now={now} />}
                {view === 'tasks' && <TasksPage tasks={data.tasks} stats={data.taskStats} historyPage={data.taskHistoryPage} historyLoading={taskHistoryLoading} loadMoreHistory={loadMoreTaskHistory} now={now} user={user} locale={locale} t={t} open={showTask} create={() => setDialog({ kind: 'task' })} createWithPrefill={prefill => setDialog({ kind: 'task', prefill })} events={data.events} blocks={data.blocks} onQuickAdded={() => bootstrap()} onNotify={msg => setToast(msg)} planner={() => navigate('suggestions')} loading={loading} error={error} retry={() => void refresh()} />}
                {view === 'chat' && <ChatHub user={user} locale={locale} t={t} />}
                {view === 'study-rooms' && <StudyRoomsPage user={user} locale={locale} t={t} />}
                {view === 'admin' && isStaff && <AdminDashboard user={user} locale={locale} t={t} activeTab={adminTab} onTabChange={navigateAdminTab} onNotify={msg => setToast(msg)} />}
                {view === 'admin' && !isStaff && <section className="panel" style={{ padding: 32 }}><ErrorNotice>{t('Bạn không có quyền truy cập khu vực quản trị.', 'You do not have permission to access the admin area.')}</ErrorNotice></section>}
                {view === 'suggestions' && <SuggestionsPage suggestions={data.suggestions} tasks={data.tasks} now={now} user={user} locale={locale} t={t} open={suggestion => setDialog({ kind: 'proposal', suggestion })} create={() => setDialog({ kind: 'plan' })} back={() => navigate('calendar')} />}
                {view === 'notifications' && <NotificationsPage notifications={data.notifications} user={user} config={config} locale={locale} t={t} busy={busy} pushSubscribed={pushSubscribed} pushPermission={pushPermission} pushBusy={pushBusy} onEnablePush={() => void enableDevicePush()} onNavigate={navigate} read={id => globalAction(() => mutate(id ? `/notifications/${id}/read` : '/notifications/read-all', 'POST', {}, t('Đã đánh dấu đã đọc.', 'Marked as read.')))} sendTest={() => globalAction(async () => { const res = await api<{ deliveries: Array<{ channel: string; status: string }> }>('/notifications/test', 'POST', {}); await bootstrap(); if (!pushSubscribed && pushPermission !== 'granted') { setToast(t('Đã gửi vào ứng dụng. Hãy bấm "Bật ngay" ở mục Thông báo thiết bị để nhận pop-up ngoài màn hình!', 'Sent in-app. Click "Enable" under Device alerts to receive desktop/system pop-ups!')); return; } const ch = (c: string) => ({ IN_APP: t('Ứng dụng', 'In-app'), BROWSER: t('Thiết bị', 'Device'), EMAIL: 'Email', TELEGRAM: 'Telegram' })[c] || c; const st = (s: string) => ({ SENT: t('Đã gửi', 'Sent'), SKIPPED: t('Bỏ qua', 'Skipped'), PENDING: t('Đang chờ', 'Pending'), FAILED: t('Lỗi gửi', 'Failed') })[s] || s; setToast(t(`Đã gửi thử: ${res.deliveries.map(d => `${ch(d.channel)} (${st(d.status)})`).join(', ')}`, `Test sent: ${res.deliveries.map(d => `${ch(d.channel)} (${st(d.status)})`).join(', ')}`)); })} />}
                {view === 'integrations' && <IntegrationsPage integrations={data.integrations} records={data.academicRecords} config={config} user={user} locale={locale} t={t} busy={busy} connectUed={() => setDialog({ kind: 'ued' })} importTimetable={async (format, content) => { const res = await api<{ imported: number; skipped: number }>('/events/import-timetable', 'POST', { format, content }); await bootstrap(); setToast(t(`Đã nhập ${res.imported} buổi học (bỏ qua ${res.skipped}).`, `Imported ${res.imported} events (${res.skipped} skipped).`)); }} saveTerm={async body => {
                  try {
                    await api('/integrations/ued/term', 'PATCH', body);
                    loginSyncStartedAtRef.current = Date.now();
                    setAwaitingLoginSync(true);
                    setToast(t('Đang chuyển học kỳ và đồng bộ… Bạn vẫn có thể thao tác bình thường.', 'Switching term and syncing… You can continue using the app.'));
                    await bootstrap();
                  } catch (err) {
                    setError(errorMessage(err, locale));
                    throw err;
                  }
                }} sync={async provider => {
                  try {
                    await api(`/integrations/${provider}/sync`, 'POST', {});
                    if (provider === 'UED') {
                      loginSyncStartedAtRef.current = Date.now();
                      setAwaitingLoginSync(true);
                    }
                    setToast(t(`Đang đồng bộ từ ${provider}… Bạn vẫn có thể thao tác bình thường.`, `Syncing from ${provider}… You can continue using the app.`));
                    await bootstrap();
                  } catch (err) {
                    setError(errorMessage(err, locale));
                  }
                }} disconnect={provider => setDialog({ kind: 'confirm-disconnect', provider })} />}
                {view === 'settings' && <SettingsPage key={user.id} user={user} config={config} locale={locale} t={t} pushSubscribed={pushSubscribed} pushPermission={pushPermission} pushBusy={pushBusy} onEnablePush={() => void enableDevicePush()} onDisablePush={() => void disableDevicePush()} onUserUpdate={updated => setUser(updated)} onNotify={msg => setToast(msg)} save={async body => { const result = await api<{ user: User }>('/settings', 'PATCH', body); setUser(result.user); chooseLocale(result.user.locale); await bootstrap(); setToast(t('Đã lưu tùy chỉnh của bạn.', 'Your preferences are saved.')); }} />}
              </Suspense>}
          </AppShell>
          {view !== 'admin' && (
            <Suspense fallback={null}>
              <AiSecretaryDrawer
                open={quickScheduleOpen}
                onClose={() => setQuickScheduleOpen(false)}
                user={user}
                locale={locale}
                t={t}
                providerHint={config.aiProvider}
                onApplied={() => bootstrap()}
                onNotify={msg => setToast(msg)}
              />
            </Suspense>
          )}
          {toast && <div className="toast" role="status"><CheckCheck size={18} />{toast}<button onClick={() => setToast('')} aria-label={t('Đóng', 'Close')}><X size={15} /></button></div>}
          {dialog?.kind === 'confirm-disconnect' && <ConfirmDialog title={t(`Ngắt kết nối ${dialog.provider}`, `Disconnect ${dialog.provider}`)} message={t(`Ngắt kết nối ${dialog.provider}? Các lịch đã chấp nhận vẫn được giữ lại.`, `Disconnect ${dialog.provider}? Your accepted calendar events will be kept.`)} confirmLabel={t('Ngắt kết nối', 'Disconnect')} cancelLabel={t('Hủy', 'Cancel')} danger busy={busy} onConfirm={async () => { const provider = dialog.provider; close(); await globalAction(() => mutate(`/integrations/${provider}`, 'DELETE', undefined, t('Đã ngắt kết nối.', 'Disconnected.'))); }} onCancel={close} />}
          <Suspense fallback={null}>
            {dialog?.kind === 'ued' && <UedConnect locale={locale} t={t} connected={handleUedConnected} close={close} />}
            {dialog?.kind === 'task' && <TaskForm now={now} task={dialog.task} prefill={dialog.prefill} events={data?.events} blocks={data?.blocks} user={user} locale={locale} t={t} close={close} save={async (body, id) => { await taskMutation(id ? `/tasks/${id}` : '/tasks', id ? 'PATCH' : 'POST', body, t('Đã lưu công việc.', 'Task saved.')); }} saveMany={async items => { for (const item of items) { await api('/tasks', 'POST', item); } await bootstrap(); setToast(t(`Đã tạo lộ trình ${items.length} chặng và tự động xếp lịch.`, `Created ${items.length}-stage plan and auto-scheduled.`)); }} />}
            {dialog?.kind === 'event' && <EventForm event={dialog.event} day={selectedDay} user={user} locale={locale} t={t} close={close} save={async (body, id) => { if (dialog.event && !isPersonalEvent(dialog.event)) return; await calendarMutation(id ? `/events/${id}` : '/events', id ? 'PATCH' : 'POST', body, t('Đã lưu lịch cá nhân.', 'Personal event saved.')); }} />}
            {dialog?.kind === 'plan' && <PlanForm now={now} user={user} locale={locale} t={t} close={close} propose={async (fromDate, toDate) => { const suggestion = await api<Suggestion>('/scheduling/proposals', 'POST', { fromDate, toDate }); setData(current => current ? { ...current, suggestions: [suggestion, ...current.suggestions.filter(item => item.id !== suggestion.id)] } : current); try { await bootstrap(); } catch (err) { setError(errorMessage(err, locale)); } setDialog({ kind: 'proposal', suggestion }); }} />}
            {dialog?.kind === 'proposal' && <SuggestionDetails now={now} suggestion={data?.suggestions.find(item => item.id === dialog.suggestion.id) || dialog.suggestion} tasks={data?.tasks} user={user} locale={locale} t={t} close={close} decide={async (id, action) => { await calendarMutation(`/suggestions/${id}/${action}`, 'POST', {}, action === 'accept' ? t('Đã cập nhật lịch theo đề xuất bạn chọn.', 'Your calendar has been updated with your choice.') : t('Đã bỏ đề xuất.', 'Proposal dismissed.'), () => setData(current => current ? { ...current, suggestions: current.suggestions.map(item => item.id === id ? { ...item, status: action === 'accept' ? 'ACCEPTED' : 'REJECTED' } : item) } : current)); }} />}
            {dialog?.kind === 'task-detail' && <TaskDetails key={dialog.task.id} now={now} task={data?.tasks.find(task => task.id === dialog.task.id) || dialog.task} user={user} locale={locale} t={t} close={close} edit={task => setDialog({ kind: 'task', task })} planner={() => { close(); navigate('suggestions'); }} status={async (task, status) => { await taskMutation(`/tasks/${task.id}/status`, 'PATCH', { status }, t('Đã cập nhật trạng thái.', 'Status updated.'), task); close(); }} unschedule={async task => { await taskMutation(`/tasks/${task.id}/unschedule`, 'POST', {}, t('Đã bỏ các phiên học chưa bắt đầu. Bạn có thể tạo gợi ý mới.', 'Future sessions removed. You can generate a new plan.'), task); close(); }} />}
            {dialog?.kind === 'event-detail' && <EventDetails event={dialog.event} user={user} locale={locale} t={t} close={close} edit={event => { if (isPersonalEvent(event)) setDialog({ kind: 'event', event }); }} status={async (event, status) => { if (!isPersonalEvent(event)) return; await calendarMutation(`/events/${event.id}/status`, 'PATCH', { status }, t('Đã cập nhật lịch cá nhân.', 'Personal event updated.')); close(); }} />}
          </Suspense>
        </ClockProvider>
      </LocaleProvider>
    </AuthProvider>
  );
}
