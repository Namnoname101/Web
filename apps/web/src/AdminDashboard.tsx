import { useEffect, useId, useRef, useState, type FormEvent, type KeyboardEvent, type ReactNode } from 'react';
import {
  Activity, ClipboardList, DoorOpen, Gauge, Inbox, Megaphone, Play, Plus,
  RefreshCw, Search, Settings2, ShieldCheck, Users, Zap,
} from 'lucide-react';
import type { Locale, User } from './types';
import { api, errorMessage, formatDate, isGmailEmail } from './lib';
import { Empty, ErrorNotice, Field, Modal, Spinner, type Translate } from './components';
import { PageHeader, Panel } from './AppShell';
import './admin.css';

type DashboardProps = {
  user: User;
  locale: Locale;
  t: Translate;
  onNotify?: (msg: string) => void;
  activeTab?: AdminTab;
  onTabChange?: (tab: AdminTab) => void;
  hideInternalTabs?: boolean;
};
type Role = 'STUDENT' | 'LECTURER' | 'ADMIN';
type UserStatus = 'ACTIVE' | 'PENDING_APPROVAL' | 'SUSPENDED';
type RoomStatus = 'PENDING_APPROVAL' | 'SCHEDULED' | 'ACTIVE' | 'CLOSED' | 'REJECTED';
type Person = { name: string; studentId?: string | null; role?: Role };
type Account = Pick<User, 'id' | 'name' | 'email' | 'studentId' | 'lastLoginAt' | 'lastLoginMethod'> & {
  role: Role;
  status: UserStatus;
};
type WhitelistInput = { studentId: string | null; email: string | null; fullName: string | null; role?: Role };
type WhitelistEntry = WhitelistInput & { id: string; role: Role };
type Room = {
  id: string;
  title: string;
  roomType: 'OFFICIAL' | 'PUBLIC' | 'PRIVATE';
  creator: Person | null;
  host: Person | null;
  createdAt: string;
  scheduledStartAt: string | null;
  scheduledEndAt: string | null;
  participantCount: number;
  maxParticipants: number;
  status: RoomStatus;
  closeReason: string | null;
};
type OverviewData = {
  users: { total: number; byStatus: Partial<Record<UserStatus, number>> };
  studyRooms: { total: number; byStatus: Partial<Record<RoomStatus, number>> };
  automation: { runsLast24h: number; defaultMode: PolicyData['defaultAutomationMode'] };
  workerHealth: { running: boolean; lastTickAt: string | null; lastTickDurationMs: number };
  uedPortalHealth: { status: 'HEALTHY' | 'DEGRADED' | 'BLOCKED' };
  notifications: { channels: { smtpConfigured: boolean; telegramConfigured: boolean } };
};
type PolicyData = {
  registrationMode: 'OPEN_DOMAIN' | 'ADMIN_APPROVAL' | 'WHITELIST_ONLY' | 'CLOSED';
  allowedEmailDomains: string[];
  uedPortalFallbackBanner: boolean;
  defaultAutomationMode: 'FULL_AUTO' | 'SEMI_AUTO';
  roomAllowedStartHour: number;
  roomAllowedEndHour: number;
  roomMaxDurationMinutes: number;
  roomMaxActivePerStudent: number;
  roomIdleTimeoutMinutes: number;
  roomRequireApproval: boolean;
};
type AuditEntry = {
  id: string; createdAt: string; actor: Person | null; actorId: string | null; actorRole: string;
  action: string; targetType: string; targetId: string | null; metadata: Record<string, unknown> | null;
};
type Delivery = {
  id: string; notification: { titleVi: string; titleEn: string | null };
  user: Person & { email: string };
  channel: 'IN_APP' | 'BROWSER' | 'EMAIL' | 'TELEGRAM';
  status: 'PENDING' | 'SENT' | 'FAILED' | 'SKIPPED';
  attempts: number; lastError: string | null;
};

const roles = ['STUDENT', 'LECTURER', 'ADMIN'] as const;
const userStatuses = ['ACTIVE', 'PENDING_APPROVAL', 'SUSPENDED'] as const;
const roomStatuses = ['PENDING_APPROVAL', 'SCHEDULED', 'ACTIVE', 'CLOSED', 'REJECTED'] as const;
export const ADMIN_TABS = [
  { id: 'overview', label: ['Tổng quan', 'Overview'], icon: Gauge },
  { id: 'users', label: ['Người dùng', 'Users'], icon: Users, adminOnly: true },
  { id: 'rooms', label: ['Phòng học', 'Study rooms'], icon: DoorOpen },
  { id: 'policy', label: ['Chính sách', 'Policy'], icon: Settings2, adminOnly: true },
  { id: 'audit', label: ['Nhật ký', 'Audit'], icon: ClipboardList, adminOnly: true },
] as const;
export type AdminTab = typeof ADMIN_TABS[number]['id'];
const tabs = ADMIN_TABS;
type Tab = AdminTab;

const labels: Record<string, [string, string]> = {
  ALL: ['Tất cả', 'All'],
  STUDENT: ['Sinh viên', 'Student'], LECTURER: ['Giảng viên', 'Lecturer'], ADMIN: ['Quản trị viên', 'Admin'],
  ACTIVE: ['Đang hoạt động', 'Active'], PENDING_APPROVAL: ['Chờ duyệt', 'Pending approval'],
  SUSPENDED: ['Đã khóa', 'Suspended'], SCHEDULED: ['Đã lên lịch', 'Scheduled'],
  CLOSED: ['Đã đóng', 'Closed'], REJECTED: ['Đã từ chối', 'Rejected'],
  OFFICIAL: ['Chính thức', 'Official'], PUBLIC: ['Công khai', 'Public'], PRIVATE: ['Riêng tư', 'Private'],
  OPEN_DOMAIN: ['Mở theo tên miền', 'Open by domain'], ADMIN_APPROVAL: ['Quản trị viên phê duyệt', 'Admin approval'],
  WHITELIST_ONLY: ['Chỉ danh sách cho phép', 'Whitelist only'],
  FULL_AUTO: ['Tự động hoàn toàn', 'Fully automatic'], SEMI_AUTO: ['Bán tự động', 'Semi-automatic'],
  HEALTHY: ['Hoạt động tốt', 'Healthy'], DEGRADED: ['Chậm / Lỗi nhẹ', 'Degraded'], BLOCKED: ['Đang gián đoạn', 'Unavailable'],
  SENT: ['Đã gửi', 'Sent'], FAILED: ['Lỗi gửi', 'Failed'], SKIPPED: ['Bỏ qua', 'Skipped'], PENDING: ['Đang chờ', 'Pending'],
  LOCAL: ['Mật khẩu nội bộ', 'Local password'], GOOGLE: ['Google', 'Google'], UED: ['Cổng UED', 'UED portal'],
  MICROSOFT: ['Microsoft', 'Microsoft'], DEMO: ['Bản demo', 'Demo'],
  IN_APP: ['Ứng dụng', 'In-app'], BROWSER: ['Trình duyệt', 'Browser'], EMAIL: ['Email', 'Email'], TELEGRAM: ['Telegram', 'Telegram'],
  USER_LOGIN: ['Đăng nhập', 'User login'], USER_REGISTERED: ['Đăng ký tài khoản', 'Registered'],
  USER_REGISTER: ['Đăng ký tài khoản', 'Registered'],
  USER_APPROVED: ['Duyệt tài khoản', 'Account approved'],
  USER_REACTIVATED: ['Kích hoạt lại', 'Reactivated'],
  PASSWORD_UPDATED: ['Đổi mật khẩu', 'Password updated'],
  USER_CREATED: ['Tạo người dùng', 'User created'], USER_UPDATED: ['Cập nhật người dùng', 'User updated'],
  USER_ROLE_CHANGED: ['Đổi vai trò', 'Role changed'], USER_SUSPENDED: ['Khóa tài khoản', 'User suspended'],
  ROOM_CREATED: ['Tạo phòng học', 'Room created'], ROOM_CLOSED: ['Đóng phòng học', 'Room closed'],
  ROOM_JOINED: ['Vào phòng học', 'Joined room'],
  ROOM_FORCE_CLOSED: ['Đóng phòng (Quản trị)', 'Force-closed room'], ROOM_APPROVED: ['Duyệt phòng học', 'Room approved'],
  ROOM_REJECTED: ['Từ chối phòng học', 'Room rejected'], POLICY_UPDATED: ['Cập nhật chính sách', 'Policy updated'],
  TIMETABLE_IMPORTED: ['Nhập thời khóa biểu', 'Timetable imported'], AI_SECRETARY_COMMAND: ['Điều phối lịch nhanh', 'Quick schedule'],
  ANNOUNCEMENT_BROADCAST: ['Gửi thông báo chung', 'Announcement sent'],
  WHITELIST_ADDED: ['Thêm danh sách cho phép', 'Whitelist added'], WHITELIST_REMOVED: ['Xóa danh sách cho phép', 'Whitelist removed'],
  SYSTEM: ['Hệ thống', 'System'],
  USER: ['Người dùng', 'User'], STUDY_ROOM: ['Phòng học', 'Study room'], SYSTEM_POLICY: ['Chính sách', 'System policy'],
  SCHEDULE: ['Lịch trình', 'Schedule'], EVENT: ['Sự kiện', 'Event'], NOTIFICATION: ['Thông báo', 'Notification'],
  ACCESS_WHITELIST: ['Danh sách cho phép', 'Whitelist'],
};

function label(value: string, t: Translate) {
  const translation = labels[value];
  return translation ? t(...translation) : value;
}

function displayDate(value: string | null | undefined, { user, locale }: DashboardProps) {
  return value ? formatDate(value, user.timezone, 'dd/MM/yyyy HH:mm', locale) : '—';
}

function query(path: string, filters: Record<string, string>) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(filters)) {
    if (value.trim() && value !== 'ALL') params.set(key, value.trim());
  }
  return params.size ? `${path}?${params}` : path;
}

function useAdminData<T>(path: string) {
  const [revision, setRevision] = useState(0);
  const [result, setResult] = useState<{ path: string; revision: number; data?: T; error?: unknown }>();
  useEffect(() => {
    const controller = new AbortController();
    api<T>(path, 'GET', undefined, controller.signal).then(
      data => { if (!controller.signal.aborted) setResult({ path, revision, data }); },
      error => { if (!controller.signal.aborted) setResult({ path, revision, error }); },
    );
    return () => controller.abort();
  }, [path, revision]);
  // Preserve previous data during same-path reloads so forms/tables do not unmount abruptly.
  const samePath = result?.path === path;
  const current = samePath && result.revision === revision ? result : undefined;
  return {
    data: current?.data ?? (samePath ? result?.data : undefined),
    error: current?.error,
    reload: () => setRevision(value => value + 1),
  };
}

function useAdminAction({ locale, onNotify }: DashboardProps) {
  const lock = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  async function run(action: () => Promise<string>) {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setError('');
    setMessage('');
    try {
      const result = await action();
      if (onNotify) onNotify(result);
      else setMessage(result);
    } catch (err) {
      setError(errorMessage(err, locale));
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  const clearFeedback = () => { setError(''); setMessage(''); };
  return { busy, error, message, run, clearFeedback };
}

function ActionFeedback({ error, message }: { error: string; message: string }) {
  return <>
    {error && <ErrorNotice>{error}</ErrorNotice>}
    {message && <p className="admin-success" role="status">{message}</p>}
  </>;
}

function DataView<T>({ resource, locale, t, children }: {
  resource: ReturnType<typeof useAdminData<T>>; locale: Locale; t: Translate; children: (data: T) => ReactNode;
}) {
  if (resource.error) return <div className="admin-body">
    <ErrorNotice>{errorMessage(resource.error, locale)}</ErrorNotice>
    <button type="button" className="button button-secondary" onClick={resource.reload}>
      <RefreshCw size={15} aria-hidden="true" />{t('Thử lại', 'Retry')}
    </button>
  </div>;
  if (resource.data === undefined) return <div className="admin-loading" role="status">
    <Spinner />{t('Đang tải dữ liệu…', 'Loading data…')}
  </div>;
  return children(resource.data);
}

const badgeTones: Record<string, string> = {
  ACTIVE: 'good', HEALTHY: 'good', SENT: 'good',
  PENDING: 'warning', PENDING_APPROVAL: 'warning', DEGRADED: 'warning',
  SUSPENDED: 'danger', REJECTED: 'danger', FAILED: 'danger', BLOCKED: 'danger',
  SCHEDULED: 'info', OFFICIAL: 'info', EMAIL: 'info', TELEGRAM: 'info',
};

function Badge({ value, t, tone = badgeTones[value] || 'neutral' }: { value: string; t: Translate; tone?: string }) {
  return <span className={`admin-badge admin-badge-${tone}`}>{label(value, t)}</span>;
}

function Options({ values, t }: { values: readonly string[]; t: Translate }) {
  return <>{values.map(value => <option key={value} value={value}>{label(value, t)}</option>)}</>;
}

function AdminTable({ title, columns, t, children }: { title: string; columns: string[]; t: Translate; children: ReactNode[] }) {
  if (!children.length) return <Empty icon={<Inbox size={23} />} title={t('Không có kết quả', 'No results')}
    description={t('Chưa có bản ghi phù hợp để hiển thị.', 'There are no matching records to display.')} />;
  return <div className="admin-table-scroll" role="region" aria-label={title} tabIndex={0}>
    <table className="admin-table" aria-label={title}>
      <thead><tr>{columns.map(column => <th key={column} scope="col">{column}</th>)}</tr></thead>
      <tbody>{children}</tbody>
    </table>
  </div>;
}

function PersonCell({ person, t }: { person: Person | null; t: Translate }) {
  if (!person) return <>—</>;
  const sub = [
    person.studentId && `${person.role === 'ADMIN' || person.role === 'LECTURER' ? t('Mã', 'ID') : t('MSSV', 'Student ID')} ${person.studentId}`,
    person.role && label(person.role, t),
  ].filter(Boolean).join(' · ');
  return (
    <div style={{ display: 'grid', gap: 2 }}>
      <strong style={{ color: 'var(--app-ink)', fontWeight: 600 }}>{person.name}</strong>
      {sub && <span className="admin-muted" style={{ fontSize: 11.5 }}>{sub}</span>}
    </div>
  );
}

function readField(fields: FormData, name: string) {
  return String(fields.get(name) ?? '').trim();
}

function Metric({ title, icon: Icon, children }: { title: string; icon: typeof Gauge; children: ReactNode }) {
  return <Panel className="admin-metric">
    <h2><span className="admin-metric-icon"><Icon size={17} aria-hidden="true" /></span>{title}</h2>
    {children}
  </Panel>;
}

function Overview(props: DashboardProps) {
  const { user, t } = props;
  const overview = useAdminData<OverviewData>('/admin/overview');
  const worker = useAdminAction(props);
  const isAdmin = user.role === 'ADMIN';
  const configured = (enabled: boolean) => <Badge t={t} tone={enabled ? 'good' : 'neutral'}
    value={enabled ? t('Đã cấu hình', 'Configured') : t('Chưa cấu hình', 'Not configured')} />;
  return <div className="admin-stack">
    <ActionFeedback {...worker} />
    <DataView resource={overview} {...props}>{data => <div className="admin-metrics">
      <Metric icon={Users} title={t('Tổng số người dùng', 'Total users')}>
        <strong className="admin-metric-value">{data.users.total}</strong>
        <dl className="admin-metric-list">{userStatuses.map(status =>
          <div key={status}><dt>{label(status, t)}</dt><dd>{data.users.byStatus[status] ?? 0}</dd></div>,
        )}</dl>
      </Metric>
      <Metric icon={DoorOpen} title={t('Phòng học theo trạng thái', 'Study rooms by status')}>
        <strong className="admin-metric-value">{data.studyRooms.total}</strong>
        <dl className="admin-metric-list">{roomStatuses.map(status =>
          <div key={status}><dt>{label(status, t)}</dt><dd>{data.studyRooms.byStatus[status] ?? 0}</dd></div>,
        )}</dl>
      </Metric>
      <Metric icon={Zap} title={t('Lượt tự động hóa trong 24 giờ', 'Automation runs in the last 24 hours')}>
        <strong className="admin-metric-value">{data.automation.runsLast24h}</strong>
        <p className="admin-muted">{label(data.automation.defaultMode, t)}</p>
      </Metric>
      <Metric icon={Activity} title={t('Trạng thái Worker', 'Worker health')}>
        <Badge t={t} tone={data.workerHealth.running ? 'good' : 'neutral'}
          value={data.workerHealth.running ? t('Đang chạy', 'Running') : t('Đã dừng', 'Stopped')} />
        <dl className="admin-metric-list">
          <div><dt>{t('Lần chạy cuối', 'Last tick')}</dt><dd>{displayDate(data.workerHealth.lastTickAt, props)}</dd></div>
          {data.workerHealth.lastTickAt && <div><dt>{t('Thời lượng', 'Duration')}</dt><dd>{data.workerHealth.lastTickDurationMs} ms</dd></div>}
        </dl>
        {isAdmin && <button type="button" className="button button-secondary" disabled={worker.busy} onClick={() => void worker.run(async () => {
          await api('/admin/worker/trigger', 'POST');
          overview.reload();
          return t('Worker đã hoàn tất lượt chạy.', 'The worker run completed.');
        })}>{worker.busy ? <Spinner /> : <Play size={15} aria-hidden="true" />}{t('Chạy Worker ngay', 'Run worker now')}</button>}
      </Metric>
      <Metric icon={ShieldCheck} title={t('Trạng thái cổng thông tin UED', 'UED Portal health')}>
        <Badge value={data.uedPortalHealth.status} t={t} />
      </Metric>
      <Metric icon={Megaphone} title={t('Kênh thông báo', 'Notification channels')}>
        <dl className="admin-metric-list">
          <div><dt>Email</dt><dd>{configured(data.notifications.channels.smtpConfigured)}</dd></div>
          <div><dt>Telegram</dt><dd>{configured(data.notifications.channels.telegramConfigured)}</dd></div>
        </dl>
      </Metric>
    </div>}</DataView>
    {isAdmin && <Broadcast {...props} />}
  </div>;
}

function Broadcast(props: DashboardProps) {
  const { t } = props;
  const action = useAdminAction(props);
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const fields = new FormData(form);
    void action.run(async () => {
      const result = await api<{ recipients: number; sent: number }>('/admin/broadcast', 'POST', {
        targetRole: fields.get('targetRole'), titleVi: readField(fields, 'titleVi'), bodyVi: readField(fields, 'bodyVi'),
      });
      form.reset();
      return t(`Đã tạo thông báo cho ${result.sent}/${result.recipients} người nhận.`, `Notifications created for ${result.sent} of ${result.recipients} recipients.`);
    });
  }
  return <Panel title={t('Thông báo hệ thống', 'System broadcast')}>
    <div className="admin-body">
      <ActionFeedback {...action} />
      <form onSubmit={submit}>
        <fieldset disabled={action.busy} className="admin-fields">
          <Field label={t('Người nhận', 'Recipients')}><select name="targetRole" defaultValue="ALL">
            <Options values={['ALL', 'STUDENT', 'LECTURER']} t={t} />
          </select></Field>
          <Field label={t('Tiêu đề tiếng Việt', 'Vietnamese title')}><input name="titleVi" required minLength={2} maxLength={200} /></Field>
          <div className="admin-full"><Field label={t('Nội dung tiếng Việt', 'Vietnamese message')}>
            <textarea name="bodyVi" required minLength={2} maxLength={2000} rows={4} />
          </Field></div>
          <div className="admin-form-actions">
            <button className="button button-primary">{action.busy ? <Spinner /> : <Megaphone size={16} aria-hidden="true" />}
              {t('Gửi thông báo', 'Send broadcast')}</button>
          </div>
        </fieldset>
      </form>
    </div>
  </Panel>;
}

function Accounts(props: DashboardProps) {
  const { t } = props;
  const [search, setSearch] = useState('');
  const [role, setRole] = useState('ALL');
  const [status, setStatus] = useState('ALL');
  const accounts = useAdminData<Account[]>(query('/admin/users', { q: search, role, status }));
  const action = useAdminAction(props);
  const title = t('Người dùng', 'Users');

  function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const fields = new FormData(form);
    void action.run(async () => {
      const email = readField(fields, 'email').toLowerCase();
      if (!isGmailEmail(email)) {
        throw new Error(t('Email người dùng phải có đuôi @gmail.com.', 'User email must end with @gmail.com.'));
      }
      await api('/admin/users', 'POST', {
        name: readField(fields, 'name'), email,
        studentId: readField(fields, 'studentId') || null,
        password: fields.get('password'), role: fields.get('role'),
      });
      form.reset();
      accounts.reload();
      return t('Đã tạo người dùng.', 'User created.');
    });
  }

  function update(id: string, changes: Partial<Pick<Account, 'role' | 'status'>>) {
    void action.run(async () => {
      await api(`/admin/users/${encodeURIComponent(id)}`, 'PATCH', changes);
      accounts.reload();
      return t('Đã cập nhật người dùng.', 'User updated.');
    });
  }

  return <div className="admin-stack">
    <Panel title={title}>
      <div className="admin-body">
        <ActionFeedback {...action} />
        <form onSubmit={create}>
          <fieldset disabled={action.busy} className="admin-fields">
            <legend>{t('Tạo người dùng', 'Create user')}</legend>
            <Field label={t('Họ và tên', 'Full name')}><input name="name" required minLength={2} maxLength={120} /></Field>
            <Field label="Email (@gmail.com)"><input name="email" type="email" required maxLength={320} placeholder="tenban@gmail.com" /></Field>
            <Field label={t('MSSV', 'Student ID')}><input name="studentId" maxLength={64} /></Field>
            <Field label={t('Mật khẩu', 'Password')}><input name="password" type="password" autoComplete="new-password" required minLength={8} maxLength={128} /></Field>
            <Field label={t('Vai trò', 'Role')}><select name="role" defaultValue="STUDENT"><Options values={roles} t={t} /></select></Field>
            <div className="admin-form-actions"><button className="button button-primary">
              <Plus size={16} aria-hidden="true" />{t('Tạo người dùng', 'Create user')}
            </button></div>
          </fieldset>
        </form>
      </div>
      <div className="admin-filters">
        <form className="admin-search-form" onSubmit={event => {
          event.preventDefault();
          setSearch(readField(new FormData(event.currentTarget), 'q'));
        }}>
          <Field label={t('Tìm theo tên, email hoặc MSSV', 'Find by name, email, or student ID')}>
            <input name="q" type="search" defaultValue={search} />
          </Field>
          <button className="button button-secondary"><Search size={15} aria-hidden="true" />{t('Tìm', 'Search')}</button>
        </form>
        <Field label={t('Vai trò', 'Role')}><select value={role} onChange={event => setRole(event.target.value)}>
          <Options values={['ALL', ...roles]} t={t} />
        </select></Field>
        <Field label={t('Trạng thái', 'Status')}><select value={status} onChange={event => setStatus(event.target.value)}>
          <Options values={['ALL', ...userStatuses]} t={t} />
        </select></Field>
      </div>
      <DataView resource={accounts} {...props}>{rows => <AdminTable title={title} t={t} columns={[
        t('Họ và tên', 'Name'), t('Email / MSSV', 'Email / Student ID'), t('Vai trò', 'Role'),
        t('Trạng thái', 'Status'), t('Đăng nhập gần nhất', 'Last sign-in'), t('Thao tác', 'Actions'),
      ]}>{rows.map(account => <tr key={account.id}>
        <th scope="row">{account.name}</th>
        <td><div>{account.email}</div><div className="admin-muted">{account.studentId || '—'}</div></td>
        <td><select aria-label={t(`Vai trò của ${account.name}`, `Role for ${account.name}`)} value={account.role}
          disabled={action.busy || account.id === props.user.id} onChange={event => update(account.id, { role: event.target.value as Role })}>
          <Options values={roles} t={t} />
        </select></td>
        <td><Badge value={account.status} t={t} /></td>
        <td><div>{account.lastLoginMethod ? label(account.lastLoginMethod, t) : '—'}</div><div className="admin-muted admin-date">{displayDate(account.lastLoginAt, props)}</div></td>
        <td><div className="admin-row-actions">
          {account.status === 'PENDING_APPROVAL' && <button type="button" className="button button-secondary" disabled={action.busy}
            onClick={() => update(account.id, { status: 'ACTIVE' })}>{t('Duyệt', 'Approve')}</button>}
          {account.status === 'SUSPENDED'
            ? <button type="button" className="button button-secondary" disabled={action.busy}
                onClick={() => update(account.id, { status: 'ACTIVE' })}>{t('Kích hoạt lại', 'Reactivate')}</button>
            : <button type="button" className="button button-danger" disabled={action.busy || account.id === props.user.id}
                title={account.id === props.user.id ? t('Không thể tự khóa tài khoản đang đăng nhập', 'Cannot suspend your own active account') : undefined}
                onClick={() => update(account.id, { status: 'SUSPENDED' })}>{t('Khóa', 'Suspend')}</button>}
        </div></td>
      </tr>)}</AdminTable>}</DataView>
    </Panel>
  </div>;
}

function Whitelist(props: DashboardProps) {
  const { t } = props;
  const whitelist = useAdminData<WhitelistEntry[]>('/admin/whitelist');
  const action = useAdminAction(props);
  const title = t('Danh sách cho phép truy cập', 'Access whitelist');
  const [mode, setMode] = useState<'single' | 'bulk'>('single');

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const fields = new FormData(form);
    void action.run(async () => {
      let body: WhitelistInput | { entries: WhitelistInput[] };
      if (mode === 'bulk') {
        const lines = readField(fields, 'entries').split(/\r?\n/)
          .map((text, index) => ({ text, line: index + 1 }))
          .filter(({ text }) => text.trim());
        if (!lines.length || lines.length > 500) throw new Error(t('Nhập từ 1 đến 500 dòng.', 'Enter between 1 and 500 rows.'));
        const entries = lines.map(({ text, line }) => {
          const columns = text.split(',').map(value => value.trim());
          const [studentId, email, fullName, rawRole] = columns;
          const role = roles.find(value => value === rawRole?.toUpperCase());
          if (columns.length > 4 || (!studentId && !email) || (rawRole && !role)) {
            throw new Error(t(`Dòng ${line} không hợp lệ. Kiểm tra MSSV, email và vai trò.`, `Row ${line} is invalid. Check the student ID, email, and role.`));
          }
          if (email && !isGmailEmail(email)) {
            throw new Error(t(`Dòng ${line}: Email phải có đuôi @gmail.com.`, `Row ${line}: Email must end with @gmail.com.`));
          }
          return { studentId: studentId || null, email: email || null, fullName: fullName || null, role };
        });
        body = { entries };
      } else {
        const studentId = readField(fields, 'studentId') || null;
        const email = readField(fields, 'email').toLowerCase() || null;
        if (!studentId && !email) throw new Error(t('Nhập MSSV hoặc email.', 'Enter a student ID or email.'));
        if (email && !isGmailEmail(email)) {
          throw new Error(t('Email trong whitelist phải có đuôi @gmail.com.', 'Whitelist email must end with @gmail.com.'));
        }
        body = { studentId, email, fullName: readField(fields, 'fullName') || null, role: fields.get('role') as Role };
      }
      const result = await api<{ added: number; skipped: number }>('/admin/whitelist', 'POST', body);
      form.reset();
      whitelist.reload();
      return t(`Đã thêm ${result.added}, bỏ qua ${result.skipped} mục.`, `Added ${result.added}, skipped ${result.skipped} entries.`);
    });
  }

  return <Panel title={title}>
    <div className="admin-body">
      <ActionFeedback {...action} />
      <div className="admin-mode">
        <Field label={t('Cách thêm', 'Entry method')}><select value={mode} disabled={action.busy}
          onChange={event => setMode(event.target.value === 'bulk' ? 'bulk' : 'single')}>
          <option value="single">{t('Thêm từng mục', 'Add one entry')}</option>
          <option value="bulk">{t('Dán nhiều dòng', 'Paste multiple rows')}</option>
        </select></Field>
      </div>
      <form key={mode} onSubmit={submit}>
        <fieldset disabled={action.busy} className="admin-fields">
          {mode === 'single' ? <>
            <Field label={t('MSSV', 'Student ID')}><input name="studentId" maxLength={64} /></Field>
            <Field label="Email (@gmail.com)"><input name="email" type="email" maxLength={320} placeholder="tenban@gmail.com" /></Field>
            <Field label={t('Họ và tên', 'Full name')}><input name="fullName" maxLength={120} /></Field>
            <Field label={t('Vai trò', 'Role')}><select name="role" defaultValue="STUDENT"><Options values={roles} t={t} /></select></Field>
          </> : <div className="admin-full">
            <Field label={t('Một mục trên mỗi dòng', 'One entry per row')}
              hint={t('Định dạng studentId,email,fullName,role. Vai trò mặc định là STUDENT.', 'Use studentId,email,fullName,role. The default role is STUDENT.')}>
              <textarea name="entries" rows={5} required placeholder="studentId,tenban@gmail.com,fullName,role" />
            </Field>
          </div>}
          <div className="admin-form-actions"><button className="button button-primary">
            <Plus size={16} aria-hidden="true" />{t('Thêm vào danh sách', 'Add to whitelist')}
          </button></div>
        </fieldset>
      </form>
    </div>
    <DataView resource={whitelist} {...props}>{rows => <AdminTable title={title} t={t} columns={[
      t('Họ và tên', 'Name'), t('MSSV', 'Student ID'), 'Email', t('Vai trò', 'Role'), t('Thao tác', 'Actions'),
    ]}>{rows.map(entry => <tr key={entry.id}>
      <th scope="row">{entry.fullName || '—'}</th><td>{entry.studentId || '—'}</td><td>{entry.email || '—'}</td>
      <td><Badge value={entry.role} t={t} /></td>
      <td><button type="button" className="button button-danger" disabled={action.busy}
        onClick={() => void action.run(async () => {
          await api(`/admin/whitelist/${encodeURIComponent(entry.id)}`, 'DELETE');
          whitelist.reload();
          return t('Đã xóa mục khỏi danh sách.', 'Whitelist entry deleted.');
        })}>{t('Xóa', 'Delete')}</button></td>
    </tr>)}</AdminTable>}</DataView>
  </Panel>;
}

function Rooms(props: DashboardProps) {
  const { t, user } = props;
  const [status, setStatus] = useState('ALL');
  const [closing, setClosing] = useState<Room | null>(null);
  const rooms = useAdminData<Room[]>(query('/admin/study-rooms', { status }));
  const action = useAdminAction(props);
  const title = t('Điều phối phòng học', 'Study room governance');

  function moderate(room: Room, operation: 'approve' | 'reject' | 'force-close', reason?: string) {
    void action.run(async () => {
      await api(`/study-rooms/${encodeURIComponent(room.id)}/${operation}`, 'POST', reason ? { reason } : undefined);
      setClosing(null);
      rooms.reload();
      if (operation === 'approve') return t('Đã duyệt phòng học.', 'Study room approved.');
      if (operation === 'reject') return t('Đã từ chối phòng học.', 'Study room rejected.');
      return t('Đã đóng phòng học.', 'Study room closed.');
    });
  }

  return <Panel title={title} description={t(`Múi giờ hiển thị ${user.timezone}`, `Times shown in ${user.timezone}`)}>
    {!closing && (action.error || action.message) && <div className="admin-body"><ActionFeedback {...action} /></div>}
    <div className="admin-filters">
      <Field label={t('Trạng thái phòng', 'Room status')}><select value={status} onChange={event => setStatus(event.target.value)}>
        <Options values={['ALL', ...roomStatuses]} t={t} />
      </select></Field>
    </div>
    <DataView resource={rooms} {...props}>{rows => <AdminTable title={title} t={t} columns={[
      t('Tên phòng', 'Title'), t('Loại phòng', 'Type'), t('Người tạo', 'Creator'), t('Chủ phòng hiện tại', 'Current host'),
      t('Khung giờ', 'Scheduled window'), t('Sức chứa', 'Capacity'), t('Trạng thái', 'Status'),
      t('Lý do đóng', 'Close reason'), t('Thao tác', 'Actions'),
    ]}>{rows.map(room => <tr key={room.id}>
      <th scope="row">{room.title}<small className="admin-date">{t('Tạo lúc', 'Created')} {displayDate(room.createdAt, props)}</small></th>
      <td><Badge value={room.roomType} t={t} /></td>
      <td><PersonCell person={room.creator} t={t} /></td>
      <td><PersonCell person={room.host} t={t} /></td>
      <td className="admin-date">
        <div>{t('Từ', 'From')} {displayDate(room.scheduledStartAt, props)}</div>
        <div>{t('Đến', 'To')} {displayDate(room.scheduledEndAt, props)}</div>
      </td>
      <td className="admin-numeric">{room.participantCount}/{room.maxParticipants}</td>
      <td><Badge value={room.status} t={t} /></td>
      <td>{room.closeReason || '—'}</td>
      <td><div className="admin-row-actions">
        {room.status === 'PENDING_APPROVAL' && <>
          <button type="button" className="button button-secondary" disabled={action.busy}
            onClick={() => moderate(room, 'approve')}>{t('Duyệt', 'Approve')}</button>
          <button type="button" className="button button-danger" disabled={action.busy}
            onClick={() => moderate(room, 'reject')}>{t('Từ chối', 'Reject')}</button>
        </>}
        {room.status === 'CLOSED' || room.status === 'REJECTED' ? '—' :
          <button type="button" className="button button-danger" disabled={action.busy}
            onClick={() => { action.clearFeedback(); setClosing(room); }}>{t('Buộc đóng', 'Force close')}</button>}
      </div></td>
    </tr>)}</AdminTable>}</DataView>
    {closing && <Modal title={t('Buộc đóng phòng học', 'Force close study room')} subtitle={closing.title}
      busy={action.busy} onClose={() => { action.clearFeedback(); setClosing(null); }}>
      <form className="admin-body" onSubmit={event => {
        event.preventDefault();
        const reason = readField(new FormData(event.currentTarget), 'reason');
        if (!reason) {
          const field = event.currentTarget.elements.namedItem('reason') as HTMLTextAreaElement;
          field.setCustomValidity(t('Nhập lý do đóng phòng.', 'Enter a reason for closing the room.'));
          field.reportValidity();
          return;
        }
        moderate(closing, 'force-close', reason);
      }}>
        <ActionFeedback {...action} />
        <Field label={t('Lý do đóng phòng', 'Close reason')}>
          <textarea name="reason" required maxLength={255} rows={3} disabled={action.busy}
            onChange={event => event.currentTarget.setCustomValidity('')} />
        </Field>
        <div className="admin-dialog-actions">
          <button type="button" className="button button-secondary" disabled={action.busy}
            onClick={() => setClosing(null)}>{t('Hủy', 'Cancel')}</button>
          <button className="button button-danger" disabled={action.busy}>
            {action.busy && <Spinner />}{t('Buộc đóng phòng', 'Force close room')}
          </button>
        </div>
      </form>
    </Modal>}
  </Panel>;
}

function PolicyTab(props: DashboardProps) {
  const { t } = props;
  const resource = useAdminData<PolicyData>('/admin/policy');
  const action = useAdminAction(props);

  const save = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const f = new FormData(event.currentTarget);
    const domains = readField(f, 'allowedEmailDomains')
      .split(',')
      .map(d => d.trim().toLowerCase().replace(/^@/, ''))
      .filter(Boolean);
    void action.run(async () => {
      if (!domains.length) {
        throw new Error(t('Vui lòng nhập ít nhất 1 tên miền email hợp lệ (ví dụ: gmail.com).', 'Enter at least one valid email domain (e.g. gmail.com).'));
      }
      await api('/admin/policy', 'PATCH', {
        registrationMode: readField(f, 'registrationMode'),
        allowedEmailDomains: domains,
        uedPortalFallbackBanner: f.get('uedPortalFallbackBanner') === 'on',
        defaultAutomationMode: readField(f, 'defaultAutomationMode'),
        roomAllowedStartHour: Number(f.get('roomAllowedStartHour')),
        roomAllowedEndHour: Number(f.get('roomAllowedEndHour')),
        roomMaxDurationMinutes: Number(f.get('roomMaxDurationMinutes')),
        roomMaxActivePerStudent: Number(f.get('roomMaxActivePerStudent')),
        roomIdleTimeoutMinutes: Number(f.get('roomIdleTimeoutMinutes')),
        roomRequireApproval: f.get('roomRequireApproval') === 'on',
      });
      resource.reload();
      return t('Đã lưu chính sách hệ thống.', 'System policy saved.');
    });
  };

  return (
    <Panel title={t('Chính sách hệ thống', 'System policy')} description={t('Điều khiển truy cập khi cổng UED chặn, hạn mức phòng học và chế độ tự động hóa mặc định.', 'Configure fallback access rules, room quotas, and default automation mode.')}>
      <DataView resource={resource} locale={props.locale} t={t}>
        {policy => (
          <form className="admin-body" onSubmit={save}>
            <ActionFeedback {...action} />
            <div className="admin-fields">
              <Field label={t('Chính sách đăng ký (Fallback UED)', 'Registration policy')}>
                <select name="registrationMode" defaultValue={policy.registrationMode}>
                  <Options values={['OPEN_DOMAIN', 'ADMIN_APPROVAL', 'WHITELIST_ONLY', 'CLOSED']} t={t} />
                </select>
              </Field>
              <Field label={t('Tên miền email cho phép (cách bởi dấu phẩy)', 'Allowed email domains')}>
                <input name="allowedEmailDomains" defaultValue={(policy.allowedEmailDomains || ['gmail.com']).join(', ')} placeholder="gmail.com" required />
              </Field>
              <Field label={t('Chế độ tự động hóa mặc định', 'Default automation mode')}>
                <select name="defaultAutomationMode" defaultValue={policy.defaultAutomationMode}>
                  <Options values={['FULL_AUTO', 'SEMI_AUTO']} t={t} />
                </select>
              </Field>
              <Field label={t('Giờ bắt đầu mở phòng', 'Room start hour')}>
                <input type="number" name="roomAllowedStartHour" min={0} max={23} defaultValue={policy.roomAllowedStartHour} required />
              </Field>
              <Field label={t('Giờ kết thúc mở phòng', 'Room end hour')}>
                <input type="number" name="roomAllowedEndHour" min={1} max={24} defaultValue={policy.roomAllowedEndHour} required />
              </Field>
              <Field label={t('Thời lượng phòng tối đa (phút)', 'Max room duration (min)')}>
                <input type="number" name="roomMaxDurationMinutes" min={15} max={480} defaultValue={policy.roomMaxDurationMinutes} required />
              </Field>
              <Field label={t('Số phòng tối đa / sinh viên', 'Max active rooms / student')}>
                <input type="number" name="roomMaxActivePerStudent" min={1} max={10} defaultValue={policy.roomMaxActivePerStudent} required />
              </Field>
              <Field label={t('Tự đóng phòng rỗng sau (phút)', 'Auto-close idle room (min)')}>
                <input type="number" name="roomIdleTimeoutMinutes" min={5} max={240} defaultValue={policy.roomIdleTimeoutMinutes} required />
              </Field>
              <label className="checkbox-row admin-full">
                <input type="checkbox" name="uedPortalFallbackBanner" defaultChecked={policy.uedPortalFallbackBanner} />
                <span><strong>{t('Bật cảnh báo cổng UED bảo trì trên trang Đăng nhập', 'Show UED outage fallback banner on Login')}</strong></span>
              </label>
              <label className="checkbox-row admin-full">
                <input type="checkbox" name="roomRequireApproval" defaultChecked={policy.roomRequireApproval} />
                <span><strong>{t('Yêu cầu Giảng viên / Admin duyệt trước khi mở phòng học sinh viên', 'Require staff approval before student rooms open')}</strong></span>
              </label>
            </div>
            <div className="admin-form-actions">
              <button type="submit" className="button button-primary" disabled={action.busy}>
                {action.busy && <Spinner />}{t('Lưu chính sách', 'Save policy')}
              </button>
            </div>
          </form>
        )}
      </DataView>
    </Panel>
  );
}

const metadataKeyLabels: Record<string, [string, string]> = {
  method: ['Phương thức', 'Method'],
  title: ['Tiêu đề', 'Title'],
  status: ['Trạng thái', 'Status'],
  roomType: ['Loại phòng', 'Room type'],
  role: ['Vai trò', 'Role'],
  previousRole: ['Vai trò trước', 'Previous role'],
  newRole: ['Vai trò mới', 'New role'],
  reason: ['Lý do', 'Reason'],
  provider: ['Nguồn xử lý', 'Source'],
  model: ['Phiên bản', 'Model'],
  format: ['Định dạng', 'Format'],
  imported: ['Đã nhập', 'Imported'],
  skipped: ['Bỏ qua', 'Skipped'],
  movedBlocks: ['Phiên đã dời', 'Moved'],
  createdEvents: ['Sự kiện mới', 'Events'],
  createdTasks: ['Công việc mới', 'Tasks'],
  movedSessions: ['Phiên đã dời', 'Moved'],
  conflicts: ['Xung đột', 'Conflicts'],
  maxParticipants: ['Sĩ số tối đa', 'Max members'],
  scheduledStartAt: ['Bắt đầu', 'Start'],
  scheduledEndAt: ['Kết thúc', 'End'],
  email: ['Email', 'Email'],
  studentId: ['MSSV', 'Student ID'],
  from: ['Từ', 'From'],
  to: ['Sang', 'To'],
  allowedEmailDomains: ['Tên miền cho phép', 'Allowed domains'],
  registrationMode: ['Chế độ đăng ký', 'Registration mode'],
  whitelisted: ['Trong danh sách cho phép', 'Whitelisted'],
  defaultAutomationMode: ['Chế độ tự động', 'Automation mode'],
  roomRequireApproval: ['Duyệt phòng học', 'Room approval'],
  uedPortalFallbackBanner: ['Cảnh báo bảo trì UED', 'UED fallback banner'],
};

const metadataValueLabels: Record<string, [string, string]> = {
  GEMINI: ['Tự động', 'Automatic'],
  LOCAL_NLP: ['Nội bộ', 'Local'],
  POLICY_VIOLATION: ['Vi phạm quy định', 'Policy violation'],
  ALL_LEFT: ['Tất cả đã rời phòng', 'Everyone left'],
  IDLE_TIMEOUT: ['Phòng trống quá giờ', 'Idle timeout'],
  ENDED: ['Đã kết thúc', 'Ended'],
};

function formatAuditMetadata(metadata: Record<string, unknown> | null, t: Translate): string {
  if (!metadata || typeof metadata !== 'object') return '—';
  const entries = Object.entries(metadata).filter(([key, value]) => (
    value !== null && value !== undefined && value !== '' && key !== 'model' && key !== 'scheduledEndAt'
  ));
  if (!entries.length) return '—';
  return entries.map(([key, value]) => {
    const keyText = metadataKeyLabels[key] ? t(...metadataKeyLabels[key]) : key;
    let valText: string;
    if (Array.isArray(value)) {
      valText = value.map(item => {
        const s = String(item);
        return labels[s] ? t(...labels[s]) : metadataValueLabels[s] ? t(...metadataValueLabels[s]) : s;
      }).join(', ');
    } else if (typeof value === 'boolean') {
      valText = value ? t('Có', 'Yes') : t('Không', 'No');
    } else if (typeof value === 'object') {
      valText = JSON.stringify(value);
    } else {
      const str = String(value);
      valText = labels[str]
        ? t(...labels[str])
        : metadataValueLabels[str]
          ? t(...metadataValueLabels[str])
          : str;
    }
    return `${keyText}: ${valText}`;
  }).join(' · ').slice(0, 140);
}

function AuditTab(props: DashboardProps) {
  const { t } = props;
  const [actionFilter, setActionFilter] = useState('');
  const [debouncedFilter, setDebouncedFilter] = useState('');
  useEffect(() => {
    const timer = setTimeout(() => setDebouncedFilter(actionFilter), 300);
    return () => clearTimeout(timer);
  }, [actionFilter]);
  const logs = useAdminData<AuditEntry[]>(query('/admin/audit-logs', { action: debouncedFilter }));
  const deliveries = useAdminData<Delivery[]>('/admin/deliveries');

  return (
    <div className="admin-stack">
      <Panel title={t('Nhật ký hoạt động', 'Activity log')} description={t('Theo dõi các thao tác phân quyền, đăng nhập và tạo/đóng phòng.', 'Track sign-ins, permission changes, and study room events.')}
        action={<button className="button button-quiet small-button" style={{ whiteSpace: 'nowrap', flexShrink: 0 }} onClick={logs.reload}><RefreshCw size={14} />{t('Tải lại', 'Refresh')}</button>}>
        <div className="admin-body">
          <div className="admin-filters">
            <label className="admin-search">
              <Search size={15} />
              <input value={actionFilter} onChange={e => setActionFilter(e.target.value)} placeholder={t('Tìm theo loại hành động…', 'Filter by action…')} />
            </label>
          </div>
          <DataView resource={logs} locale={props.locale} t={t}>
            {rows => rows.length ? (
              <AdminTable title={t('Nhật ký kiểm toán', 'Audit log')} t={t} columns={[t('Thời gian', 'Time'), t('Người thực hiện', 'Actor'), t('Hành động', 'Action'), t('Đối tượng', 'Target'), t('Chi tiết', 'Details')]}>
                {rows.map(row => (
                  <tr key={row.id}>
                    <td className="admin-date">{displayDate(row.createdAt, props)}</td>
                    <td>{row.actor ? <PersonCell person={row.actor} t={t} /> : <span className="admin-muted">{label(row.actorRole, t)}</span>}</td>
                    <td><Badge value={row.action} t={t} tone="neutral" /></td>
                    <td>{label(row.targetType, t)}{row.targetId ? ` · ${row.targetId.slice(0, 8)}` : ''}</td>
                    <td className="admin-muted">{formatAuditMetadata(row.metadata, t)}</td>
                  </tr>
                ))}
              </AdminTable>
            ) : <Empty icon={<ClipboardList size={22} />} title={t('Chưa có nhật ký', 'No audit entries')} description={t('Các thao tác quan trọng sẽ tự động ghi tại đây.', 'Sensitive actions are logged here automatically.')} />}
          </DataView>
        </div>
      </Panel>

      <Panel title={t('Giao nhận thông báo đa kênh', 'Notification Deliveries')} description={t('Theo dõi trạng thái gửi qua Ứng dụng, Trình duyệt, Email và Telegram.', 'Track delivery outcomes across In-app, Browser, Email, and Telegram.')}
        action={<button className="button button-quiet small-button" style={{ whiteSpace: 'nowrap', flexShrink: 0 }} onClick={deliveries.reload}><RefreshCw size={14} />{t('Tải lại', 'Refresh')}</button>}>
        <div className="admin-body">
          <DataView resource={deliveries} locale={props.locale} t={t}>
            {rows => rows.length ? (
              <AdminTable title={t('Lịch sử gửi thông báo', 'Delivery history')} t={t} columns={[t('Thông báo', 'Notification'), t('Người nhận', 'Recipient'), t('Kênh', 'Channel'), t('Trạng thái', 'Status'), t('Số lần thử / Lỗi', 'Attempts / Error')]}>
                {rows.map(row => (
                  <tr key={row.id}>
                    <td>{props.locale === 'vi' ? row.notification.titleVi : (row.notification.titleEn || row.notification.titleVi)}</td>
                    <td>{row.user.name}<div className="admin-muted">{row.user.email}</div></td>
                    <td><Badge value={row.channel} t={t} tone="neutral" /></td>
                    <td><Badge value={row.status} t={t} tone={row.status.toLowerCase()} /></td>
                    <td className="admin-muted">{row.attempts}{row.lastError ? ` · ${row.lastError}` : ''}</td>
                  </tr>
                ))}
              </AdminTable>
            ) : <Empty icon={<Inbox size={22} />} title={t('Chưa có lượt gửi thông báo', 'No deliveries yet')} description={t('Thử gửi thông báo từ trang Thông báo hoặc Tổng quan.', 'Send a test notification to populate delivery logs.')} />}
          </DataView>
        </div>
      </Panel>
    </div>
  );
}

export function AdminDashboard(props: DashboardProps) {
  const { user, t, hideInternalTabs = false, onTabChange } = props;
  const isAdmin = user.role === 'ADMIN';
  const availableTabs = tabs.filter(tab => !('adminOnly' in tab) || !tab.adminOnly || isAdmin);
  const [internalTab, setInternalTab] = useState<Tab>('overview');
  const activeTab: Tab = props.activeTab && availableTabs.some(tab => tab.id === props.activeTab)
    ? props.activeTab
    : internalTab;
  const selectTab = (tab: Tab) => {
    setInternalTab(tab);
    onTabChange?.(tab);
  };
  const tabListId = useId();
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const handleKey = (index: number, event: KeyboardEvent<HTMLButtonElement>) => {
    const count = availableTabs.length;
    const next = event.key === 'ArrowRight' ? (index + 1) % count
      : event.key === 'ArrowLeft' ? (index + count - 1) % count
        : null;
    if (next === null) return;
    event.preventDefault();
    selectTab(availableTabs[next].id);
    tabRefs.current[next]?.focus();
  };

  return (
    <div className="admin-stack">
      <PageHeader
        eyebrow={isAdmin ? t('QUẢN TRỊ HỆ THỐNG', 'SYSTEM ADMIN') : t('ĐIỀU PHỐI PHÒNG HỌC', 'ROOM GOVERNANCE')}
        title={isAdmin ? t('Bảng điều khiển Quản trị viên', 'Admin Console') : t('Điều phối Phòng học trực tuyến', 'Study Room Governance')}
        description={isAdmin
          ? t('Quản lý phân quyền người dùng, whitelist dự phòng UED, khung giờ phòng học, chính sách hệ thống và nhật ký kiểm toán.', 'Manage user roles, UED outage whitelist, room schedules, policies, and audit trails.')
          : t('Theo dõi, phê duyệt và điều phối các phòng học trực tuyến của sinh viên.', 'Review, approve, and moderate student study rooms.')}
      />

      {!hideInternalTabs && (
        <div id={tabListId} className="calendar-workspace-tabs" role="tablist" aria-label={t('Phân hệ quản trị', 'Admin sections')}>
          {availableTabs.map((tab, idx) => {
            const Icon = tab.icon;
            const selected = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                ref={el => { tabRefs.current[idx] = el; }}
                type="button"
                role="tab"
                aria-selected={selected}
                aria-pressed={selected}
                onClick={() => selectTab(tab.id)}
                onKeyDown={event => handleKey(idx, event)}
              >
                <Icon size={16} />
                {t(tab.label[0], tab.label[1])}
              </button>
            );
          })}
        </div>
      )}

      {activeTab === 'overview' && <Overview {...props} />}
      {activeTab === 'users' && isAdmin && (
        <div className="admin-stack">
          <Accounts {...props} />
          <Whitelist {...props} />
        </div>
      )}
      {activeTab === 'rooms' && <Rooms {...props} />}
      {activeTab === 'policy' && isAdmin && <PolicyTab {...props} />}
      {activeTab === 'audit' && isAdmin && <AuditTab {...props} />}
    </div>
  );
}
