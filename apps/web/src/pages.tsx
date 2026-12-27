import { useState, type FormEvent } from 'react';
import { Bell, BookOpen, Check, CheckCheck, ChevronDown, ChevronRight, ExternalLink, Globe2, GraduationCap, KeyRound, Link2, Mail, RefreshCw, Send, Unplug, Upload } from 'lucide-react';
import { Empty, ErrorNotice, Field, Spinner, type Translate } from './components';
import { api, errorMessage, formatDate, isGmailEmail, timeSetting } from './lib';
import { isWebPushSupported, parseActionUrlToView } from './web-push';
import type { AcademicRecord, AuthConfig, Integration, Locale, Notification, User, View } from './types';

function channelLabel(channel: string, t: Translate) {
  const map: Record<string, [string, string]> = {
    IN_APP: ['Ứng dụng', 'In-app'],
    BROWSER: ['Trình duyệt', 'Browser'],
    EMAIL: ['Email', 'Email'],
    TELEGRAM: ['Telegram', 'Telegram'],
  };
  return map[channel] ? t(...map[channel]) : channel;
}

function deliveryStatusLabel(status: string, t: Translate) {
  const map: Record<string, [string, string]> = {
    SENT: ['Đã gửi', 'Sent'],
    SKIPPED: ['Bỏ qua', 'Skipped'],
    PENDING: ['Đang chờ', 'Pending'],
    FAILED: ['Lỗi gửi', 'Failed'],
  };
  return map[status] ? t(...map[status]) : status;
}

function browserPermissionLabel(permission: string, t: Translate) {
  const map: Record<string, [string, string]> = {
    granted: ['Đã cho phép', 'Allowed'],
    denied: ['Đã chặn', 'Blocked'],
    default: ['Chưa cấp quyền', 'Not granted yet'],
    unsupported: ['Trình duyệt không hỗ trợ', 'Not supported'],
  };
  return map[permission] ? t(...map[permission]) : permission;
}

function integrationErrorText(code: string, provider: Integration['provider'], t: Translate) {
  const messages: Record<string, string> = {
    UED_REAUTH_REQUIRED: t('Phiên cổng UED đã hết hạn. Hãy kết nối lại để tiếp tục đồng bộ; dữ liệu đã lưu vẫn được giữ nguyên.', 'Your UED session has expired. Reconnect to keep syncing; saved data is unchanged.'),
    UED_IDENTITY_MISMATCH: t('Phiên UED không còn khớp tài khoản này. Hãy kết nối lại đúng mã sinh viên.', 'This UED session no longer matches the account. Reconnect with the correct student ID.'),
    UED_BROWSER_UNAVAILABLE: t('Hệ thống đồng bộ tự động tạm thời chưa sẵn sàng. Bạn có thể dùng mục Nhập TKB dự phòng (ICS/CSV) bên dưới.', 'Automatic sync is temporarily unavailable. You can use the ICS/CSV fallback importer below.'),
    UED_PAGE_ENTRY_FAILED: t('Cổng UED đang chặn điều hướng (yêu cầu lưu xác nhận lý lịch hoặc đổi mật khẩu mặc định trên cổng trường). Hãy đăng nhập qlht.ued.udn.vn để hoàn tất rồi bấm Đồng bộ lại.', 'The UED portal is restricting navigation (requires confirming profile or changing default password on the portal). Please log in to qlht.ued.udn.vn to complete it, then click Sync again.'),
    UED_TIMEOUT: t('Cổng đào tạo UED phản hồi quá lâu (hết thời gian chờ). Vui lòng thử bấm Đồng bộ lại.', 'UED portal timed out. Please click Sync again.'),
    SYNC_FAILED: t(`Lần đồng bộ ${provider} gần nhất chưa thành công. Dữ liệu cũ vẫn an toàn; hãy thử lại sau.`, `The latest ${provider} sync did not finish. Existing data is safe; try again later.`),
    OUTLOOK_REAUTH_REQUIRED: t('Phiên Microsoft đã hết hạn. Hãy kết nối lại Outlook.', 'Your Microsoft session has expired. Reconnect Outlook.'),
  };
  return messages[code] || t(`Chưa thể đồng bộ ${provider} (${code}). Dữ liệu đã lưu không bị thay đổi.`, `Could not sync ${provider} (${code}). Saved data was not changed.`);
}

function TermControls({ integration, t, locale, save }: { integration: Integration; t: Translate; locale: Locale; save: (body: { mode: 'CURRENT' } | { academicYear: number; semester: number }) => Promise<void> }) {
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  const selected = integration.cursor?.uedTerm || integration.cursor?.uedTermChoices?.selected;
  const choices = integration.cursor?.uedTermChoices;
  const act = async (body: { mode: 'CURRENT' } | { academicYear: number; semester: number }) => { setBusy(true); setError(''); try { await save(body); } catch (err) { setError(errorMessage(err, locale)); } finally { setBusy(false); } };
  const submit = (event: FormEvent<HTMLFormElement>) => { event.preventDefault(); const form = new FormData(event.currentTarget); void act({ academicYear: Number(form.get('academicYear')), semester: Number(form.get('semester')) }); };
  return <form className="term-form" onSubmit={submit}>{error && <ErrorNotice>{error}</ErrorNotice>}<strong>{t('Học kỳ đồng bộ', 'Sync term')}</strong><p className="muted small">{integration.cursor?.uedTermMode === 'SELECTED' ? t('Đang xem học kỳ bạn chọn. Có thể trở về học kỳ hiện tại của trường.', 'Using your selected term. You can return to the current school term.') : t('Mặc định theo học kỳ hiện tại của trường. Chọn học kỳ cũ để xem lại dữ liệu.', 'Following the current school term by default. Select an earlier term to review your records.')}</p><div className="form-grid"><Field label={t('Năm học', 'Academic year')}>{choices?.academicYears?.length ? <select name="academicYear" defaultValue={selected?.academicYear}>{choices.academicYears.map(year => <option key={year.value} value={year.value}>{year.label}</option>)}</select> : <input name="academicYear" type="number" min={2009} max={new Date().getFullYear() + 1} required defaultValue={selected?.academicYear || new Date().getFullYear()} />}</Field><Field label={t('Học kỳ', 'Semester')}><select name="semester" defaultValue={selected?.semester || 1}>{choices?.semesters?.length ? choices.semesters.map(semester => <option key={semester.value} value={semester.value}>{semester.label}</option>) : [1, 2, 3].map(semester => <option key={semester} value={semester}>{t('Học kỳ', 'Semester')} {semester}</option>)}</select></Field></div><div className="detail-actions"><button className="button button-secondary small-button" disabled={busy}>{busy ? <Spinner /> : <Check size={14} />}{t('Xem học kỳ này', 'Use this term')}</button><button type="button" className="button button-quiet small-button" disabled={busy} onClick={() => act({ mode: 'CURRENT' })}>{t('Học kỳ hiện tại', 'Current term')}</button></div></form>;
}

function AcademicFields({ data, t }: { data: Record<string, unknown>; t: Translate }) {
  const labels: Record<string, string> = { course: t('Học phần', 'Course'), courseCode: t('Mã học phần', 'Course code'), courseName: t('Tên học phần', 'Course name'), class: t('Lớp', 'Class'), classCode: t('Lớp học phần', 'Class code'), credits: t('Số tín chỉ', 'Credits'), teacher: t('Giảng viên', 'Lecturer'), lecturer: t('Giảng viên', 'Lecturer'), room: t('Phòng học', 'Room'), location: t('Địa điểm', 'Location'), day: t('Thứ', 'Day'), weekday: t('Thứ', 'Weekday'), periods: t('Tiết học', 'Periods'), period: t('Tiết học', 'Period'), weeks: t('Tuần học', 'Teaching weeks'), week: t('Tuần', 'Week'), academicYear: t('Năm học', 'Academic year'), semester: t('Học kỳ', 'Semester'), grade: t('Điểm', 'Grade'), score: t('Score', 'Score'), attendance: t('Điểm danh', 'Attendance'), title: t('Tiêu đề', 'Title'), content: t('Nội dung', 'Content'), date: t('Ngày', 'Date'), source: t('Nguồn', 'Source'), syncedAt: t('Đồng bộ lúc', 'Synced at') };
  const readable = (value: unknown): React.ReactNode => {
    if (value === null || value === undefined || value === '') return '—';
    if (Array.isArray(value)) return <ul className="evidence-list">{value.map((item, index) => <li key={index}>{readable(item)}</li>)}</ul>;
    if (typeof value === 'object') return <dl>{Object.entries(value as Record<string, unknown>).map(([key, item]) => <div key={key}><dt>{labels[key] || key}</dt><dd>{readable(item)}</dd></div>)}</dl>;
    if (typeof value === 'boolean') return value ? t('Có', 'Yes') : t('Không', 'No');
    return String(value);
  };
  const content = data.fields && typeof data.fields === 'object' && !Array.isArray(data.fields) ? { ...(data.fields as Record<string, unknown>), ...(data.academicYear ? { academicYear: data.academicYear } : {}), ...(data.semester ? { semester: data.semester } : {}) } : data;
  return <dl>{Object.entries(content).filter(([key]) => !/token|cookie|secret|externalId|userId|sourceUrl/i.test(key)).map(([key, value]) => <div key={key}><dt>{labels[key] || key}</dt><dd>{readable(value)}</dd></div>)}</dl>;
}

export function SettingsPage({
  user, config, locale, t, save, onUserUpdate, onNotify,
  pushSubscribed = false, pushPermission = 'default', pushBusy = false, onEnablePush, onDisablePush,
}: {
  user: User; config?: AuthConfig; locale: Locale; t: Translate;
  save: (body: Record<string, unknown>) => Promise<void>;
  onUserUpdate?: (user: User) => void;
  onNotify?: (message: string) => void;
  pushSubscribed?: boolean;
  pushPermission?: string;
  pushBusy?: boolean;
  onEnablePush?: () => void;
  onDisablePush?: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(false);
  const [pwBusy, setPwBusy] = useState(false);
  const [pwMsg, setPwMsg] = useState('');
  const [tgChatId, setTgChatId] = useState('');
  const [tgBusy, setTgBusy] = useState(false);
  const [tgError, setTgError] = useState('');
  const [pwError, setPwError] = useState('');
  const [testBusy, setTestBusy] = useState(false);
  const [browserPermission, setBrowserPermission] = useState<string>(() => (typeof window !== 'undefined' && 'Notification' in window ? window.Notification.permission : 'unsupported'));

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const f = new FormData(event.currentTarget);
    setBusy(true); setError(''); setSaved(false);
    try {
      const activeStartTime = String(f.get('activeStartTime')), activeEndTime = String(f.get('activeEndTime')), breakStartTime = String(f.get('breakStartTime')), breakEndTime = String(f.get('breakEndTime'));
      if (activeStartTime >= activeEndTime) throw new Error(t('Giờ hoạt động phải bắt đầu trước khi kết thúc trong cùng ngày.', 'Active hours must start before they end on the same day.'));
      if (breakStartTime >= breakEndTime || breakStartTime < activeStartTime || breakEndTime > activeEndTime) throw new Error(t('Giờ nghỉ phải nằm trọn trong giờ hoạt động và bắt đầu trước khi kết thúc.', 'Your break must fall within active hours and start before it ends.'));
      const timezone = String(f.get('timezone')).trim();
      try { new Intl.DateTimeFormat('en', { timeZone: timezone }).format(); } catch { throw new Error(t('Múi giờ không hợp lệ.', 'Invalid timezone.')); }

      const rawAlertHours = String(f.get('deadlineAlertHours') || '24,3,1')
        .split(',')
        .map(v => Number(v.trim()))
        .filter(v => Number.isInteger(v) && v >= 1 && v <= 168)
        .slice(0, 6);

      const contactEmail = String(f.get('contactEmail') || '').trim().toLowerCase();
      if (contactEmail && !isGmailEmail(contactEmail)) {
        throw new Error(t('Email nhận nhắc hạn phải là địa chỉ @gmail.com.', 'Notification email must be a @gmail.com address.'));
      }

      await save({
        name: String(f.get('name')).trim(),
        activeStartTime, activeEndTime, breakStartTime, breakEndTime, timezone,
        minBlockMinutes: Number(f.get('minBlockMinutes')),
        travelMinutes: Number(f.get('travelMinutes')),
        studyLocation: String(f.get('studyLocation')).trim() || null,
        locale: f.get('locale'),
        notificationsEnabled: f.get('notificationsEnabled') === 'on',
        emailNotificationsEnabled: f.get('emailNotificationsEnabled') === 'on',
        browserNotificationsEnabled: f.get('browserNotificationsEnabled') === 'on',
        telegramNotificationsEnabled: f.get('telegramNotificationsEnabled') === 'on',
        contactEmail,
        automationMode: String(f.get('automationMode') || 'FULL_AUTO'),
        autoRescheduleOnConflict: f.get('autoRescheduleOnConflict') === 'on',
        autoApplySchoolChanges: f.get('autoApplySchoolChanges') === 'on',
        reminderLeadMinutes: Number(f.get('reminderLeadMinutes') || 15),
        deadlineAlertHours: rawAlertHours.length ? rawAlertHours : [24, 3, 1],
      });
      setSaved(true);
    } catch (err) { setError(errorMessage(err, locale)); } finally { setBusy(false); }
  };

  const requestBrowserPermission = async () => {
    if (typeof window === 'undefined' || !('Notification' in window)) return;
    const perm = await window.Notification.requestPermission();
    setBrowserPermission(perm);
    if (perm === 'granted') {
      new window.Notification('SchedUED', { body: t('Thông báo đẩy trình duyệt đã được kích hoạt!', 'Browser desktop notifications enabled!') });
    }
  };

  const linkTelegram = async () => {
    setTgBusy(true); setTgError('');
    try {
      const res = await api<{ user: User }>('/notifications/telegram/link', 'POST', { chatId: tgChatId.trim() });
      onUserUpdate?.(res.user);
      setTgChatId('');
      onNotify?.(t('Đã liên kết Telegram Bot thành công.', 'Telegram bot linked successfully.'));
    } catch (err) { setTgError(errorMessage(err, locale)); } finally { setTgBusy(false); }
  };

  const unlinkTelegram = async () => {
    setTgBusy(true); setTgError('');
    try {
      const res = await api<{ user: User }>('/notifications/telegram/unlink', 'DELETE');
      onUserUpdate?.(res.user);
      onNotify?.(t('Đã hủy liên kết Telegram.', 'Telegram unlinked.'));
    } catch (err) { setTgError(errorMessage(err, locale)); } finally { setTgBusy(false); }
  };

  const sendTest = async () => {
    setTestBusy(true); setError('');
    try {
      const res = await api<{ deliveries: Array<{ channel: string; status: string }> }>('/notifications/test', 'POST', {});
      onNotify?.(t(
        `Đã gửi thử: ${res.deliveries.map(d => `${channelLabel(d.channel, t)} (${deliveryStatusLabel(d.status, t)})`).join(', ')}`,
        `Test sent: ${res.deliveries.map(d => `${channelLabel(d.channel, t)} (${deliveryStatusLabel(d.status, t)})`).join(', ')}`,
      ));
    } catch (err) { setError(errorMessage(err, locale)); } finally { setTestBusy(false); }
  };

  const handleSetPassword = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget;
    const f = new FormData(form);
    setPwBusy(true); setPwMsg(''); setPwError('');
    try {
      const currentPassword = String(f.get('currentPassword') || '');
      const newPassword = String(f.get('newPassword') || '');
      const res = await api<{ user: User }>('/auth/set-password', 'POST', {
        ...(user.hasLocalPassword ? { currentPassword } : {}),
        newPassword,
      });
      onUserUpdate?.(res.user);
      form.reset();
      setPwMsg(t('Đã cập nhật mật khẩu dự phòng thành công.', 'Backup local password updated.'));
    } catch (err) { setPwError(errorMessage(err, locale)); } finally { setPwBusy(false); }
  };

  return <div className="page-stack">
    <form onSubmit={submit} className="settings-form" onChange={() => setSaved(false)}>
      {error && <ErrorNotice>{error}</ErrorNotice>}
      <section className="panel settings-section">
        <div className="section-explanation"><span className="section-kicker">01 / {t('THÓI QUEN', 'YOUR ROUTINE')}</span><h2>{t('Một ngày theo cách của bạn', 'Your day, your way')}</h2><p>{t('Những khung giờ này áp dụng khi hệ thống tự động xếp và đề xuất lịch.', 'These hours guide automatic scheduling and proposals.')}</p></div>
        <div className="settings-fields">
          <div className="form-grid"><Field label={t('Bắt đầu ngày', 'Active from')}><input type="time" name="activeStartTime" required defaultValue={timeSetting(user.activeStartTime)} /></Field><Field label={t('Kết thúc ngày', 'Active until')}><input type="time" name="activeEndTime" required defaultValue={timeSetting(user.activeEndTime)} /></Field></div>
          <div className="form-grid"><Field label={t('Bắt đầu nghỉ', 'Break starts')}><input type="time" name="breakStartTime" required defaultValue={timeSetting(user.breakStartTime)} /></Field><Field label={t('Kết thúc nghỉ', 'Break ends')}><input type="time" name="breakEndTime" required defaultValue={timeSetting(user.breakEndTime)} /></Field></div>
          <Field label={t('Múi giờ', 'Timezone')} hint={t('Lịch và deadline luôn được hiển thị theo múi giờ này.', 'Your calendar and deadlines always use this timezone.')}><input name="timezone" required maxLength={64} list="timezones" defaultValue={user.timezone} /><datalist id="timezones"><option value="Asia/Ho_Chi_Minh" /><option value="Asia/Singapore" /><option value="Asia/Tokyo" /><option value="Europe/London" /><option value="America/New_York" /><option value="UTC" /></datalist></Field>
        </div>
      </section>

      <section className="panel settings-section">
        <div className="section-explanation"><span className="section-kicker">02 / {t('TỰ ĐỘNG HÓA', 'AUTOMATION')}</span><h2>{t('Mức độ tự động hóa', 'Automation level')}</h2><p>{t('Mặc định hệ thống tự động sắp xếp lịch học khi có thay đổi và cho phép hoàn tác bất kỳ lúc nào.', 'By default, your schedule updates automatically on changes and supports undo at any time.')}</p></div>
        <div className="settings-fields">
          <Field label={t('Chế độ xếp lịch', 'Scheduling mode')}>
            <select name="automationMode" defaultValue={user.automationMode || 'FULL_AUTO'}>
              <option value="FULL_AUTO">{t('Tự động hoàn toàn (tự xếp & áp dụng lịch)', 'Fully automatic (auto-schedule & apply)')}</option>
              <option value="SEMI_AUTO">{t('Bán tự động (tạo đề xuất chờ duyệt)', 'Semi-automatic (review proposals first)')}</option>
            </select>
          </Field>
          <label className="checkbox-row"><input type="checkbox" name="autoRescheduleOnConflict" defaultChecked={user.autoRescheduleOnConflict ?? true} /><span><strong>{t('Tự động dời phiên tự học khi bị xung đột', 'Auto-reschedule on conflict')}</strong><small>{t('Khi thêm sự kiện đè lên phiên tự học tự động, hệ thống tự tìm khung giờ mới trước hạn.', 'Moves displaced automatic study sessions to valid slots before deadline.')}</small></span></label>
          <label className="checkbox-row"><input type="checkbox" name="autoApplySchoolChanges" defaultChecked={user.autoApplySchoolChanges ?? false} /><span><strong>{t('Tự áp thay đổi lịch học từ UED', 'Auto-apply UED updates')}</strong><small>{t('Tùy chọn cho phép tự động cập nhật buổi học đã xác minh từ cổng trường.', 'Optionally auto-apply verified school schedule updates.')}</small></span></label>
          <div className="form-grid"><Field label={t('Phiên học tối thiểu (phút)', 'Minimum session (minutes)')}><input type="number" min={15} max={120} step={1} required name="minBlockMinutes" defaultValue={user.minBlockMinutes} /></Field><Field label={t('Di chuyển (phút)', 'Travel time (minutes)')}><input type="number" min={0} max={120} step={1} required name="travelMinutes" defaultValue={user.travelMinutes} /></Field></div>
          <Field label={t('Nơi học thường xuyên', 'Usual study location')}><input name="studyLocation" maxLength={255} defaultValue={user.studyLocation || ''} placeholder={t('Ví dụ: Thư viện UED', 'e.g. UED Library')} /></Field>
        </div>
      </section>

      <section className="panel settings-section">
        <div className="section-explanation"><span className="section-kicker">03 / {t('THÔNG BÁO ĐA KÊNH', 'MULTI-CHANNEL ALERTS')}</span><h2>{t('Nhắc hạn & Lịch học', 'Deadlines & reminders')}</h2><p>{t('Ưu tiên thông báo trên thiết bị (kể cả khi đóng trình duyệt) và Email — không cần cài thêm ứng dụng khác.', 'Prioritizes device alerts (even when the tab is closed) and Email — no extra app needed.')}</p></div>
        <div className="settings-fields">
          <div className="form-grid"><Field label={t('Tên hiển thị', 'Display name')}><input name="name" required maxLength={120} defaultValue={user.name} /></Field><Field label={t('Ngôn ngữ', 'Language')}><select name="locale" defaultValue={locale}><option value="vi">Tiếng Việt</option><option value="en">English</option></select></Field></div>
          <div className="form-grid">
            <Field label={t('Nhắc trước giờ học (phút)', 'Lead time before class (min)')}><input type="number" min={5} max={120} name="reminderLeadMinutes" defaultValue={user.reminderLeadMinutes ?? 15} /></Field>
            <Field label={t('Mốc nhắc deadline (giờ, cách bởi dấu phẩy)', 'Deadline alerts (hours, comma-separated)')} hint={t('Tối đa 6 mốc từ 1–168 giờ trước hạn.', 'Up to 6 values between 1–168 hours.')}><input name="deadlineAlertHours" defaultValue={(user.deadlineAlertHours || [24, 3, 1]).join(',')} placeholder="24,3,1" /></Field>
          </div>
          <Field
            label={t('Email nhận nhắc hạn (@gmail.com)', 'Notification email (@gmail.com)')}
            hint={
              (user.contactEmail || user.email).endsWith('.invalid')
                ? t('Tài khoản của bạn chưa có Gmail — hãy nhập địa chỉ @gmail.com để nhận nhắc hạn khi không mở web.', 'Your account has no Gmail yet — enter a @gmail.com address to receive offline reminders.')
                : (config?.smtpConfigured === false
                    ? t('Đã lưu Gmail nhận tin. Hệ thống gửi thư thật đang chờ cấu hình từ quản trị viên.', 'Gmail saved. Outgoing mail awaits server setup from the administrator.')
                    : t('Nhập địa chỉ @gmail.com để nhận nhắc hạn và giờ học qua hộp thư trên điện thoại.', 'Enter a @gmail.com address for deadline and class reminders on your phone.'))
            }
          ><input type="email" name="contactEmail" defaultValue={user.contactEmail && isGmailEmail(user.contactEmail) ? user.contactEmail : ''} placeholder="tenban@gmail.com" /></Field>
          <label className="checkbox-row"><input type="checkbox" name="notificationsEnabled" defaultChecked={user.notificationsEnabled} /><span><strong>{t('Thông báo trong ứng dụng', 'In-app notifications')}</strong><small>{t('Hiện thông báo nổi và cập nhật chuông báo ngay lập tức.', 'Instant toast and bell updates.')}</small></span></label>
          <label className="checkbox-row"><input type="checkbox" name="browserNotificationsEnabled" defaultChecked={user.browserNotificationsEnabled ?? true} /><span><strong>{t('Thông báo chạy ngầm trên thiết bị', 'Background device notifications')}</strong><small>{pushSubscribed ? t('Đã kích hoạt trên thiết bị này — vẫn nhắc khi bạn đóng tab web.', 'Active on this device — reminds you even when the tab is closed.') : t(`Trạng thái quyền: ${browserPermissionLabel(pushPermission || browserPermission, t)}`, `Permission: ${browserPermissionLabel(pushPermission || browserPermission, t)}`)}</small></span></label>
          <label className="checkbox-row"><input type="checkbox" name="emailNotificationsEnabled" defaultChecked={user.emailNotificationsEnabled ?? true} /><span><strong>{t('Nhắc hạn qua Email', 'Email reminders')}</strong><small>{t('Gửi tới email liên hệ khi sắp đến hạn hoặc trước giờ học.', 'Sent to your contact email for upcoming deadlines and classes.')}</small></span></label>
          <label className="checkbox-row"><input type="checkbox" name="telegramNotificationsEnabled" defaultChecked={user.telegramNotificationsEnabled ?? false} /><span><strong>{t('Nhắc hạn qua Telegram (tùy chọn)', 'Telegram reminders (optional)')}</strong><small>{user.telegramConnected ? t('Đã liên kết Telegram.', 'Telegram linked.') : t('Không bắt buộc — chỉ bật nếu bạn có dùng Telegram.', 'Optional — enable only if you use Telegram.')}</small></span></label>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            {isWebPushSupported() && !pushSubscribed && (pushPermission || browserPermission) !== 'denied' && (
              <button type="button" className="button button-secondary small-button" disabled={pushBusy} onClick={() => onEnablePush ? onEnablePush() : void requestBrowserPermission()}>
                {pushBusy ? <Spinner /> : <Bell size={14} />}
                {t('Bật thông báo chạy ngầm', 'Enable background alerts')}
              </button>
            )}
            {pushSubscribed && onDisablePush && (
              <button type="button" className="button button-quiet small-button" disabled={pushBusy} onClick={onDisablePush}>
                {t('Tắt trên thiết bị này', 'Disable on this device')}
              </button>
            )}
            <button type="button" className="button button-quiet small-button" disabled={testBusy} onClick={sendTest}>{testBusy ? <Spinner /> : <Send size={14} />}{t('Gửi thông báo thử nghiệm', 'Send test notification')}</button>
          </div>
        </div>
      </section>
      <div className="settings-save">{saved && <span className="saved-message" role="status"><CheckCheck size={17} />{t('Đã lưu tùy chỉnh của bạn.', 'Your preferences are saved.')}</span>}<button className="button button-primary" type="submit" disabled={busy}>{busy ? <Spinner /> : <Check size={17} />}{t('Lưu tùy chỉnh', 'Save preferences')}</button></div>
    </form>

    <section className="panel settings-section">
      <div className="section-explanation"><span className="section-kicker">04 / {t('KÊNH MỞ RỘNG (TÙY CHỌN)', 'OPTIONAL CHANNEL')}</span><h2>{t('Liên kết Telegram (không bắt buộc)', 'Link Telegram (optional)')}</h2><p>{t('Hệ thống đã hỗ trợ nhắc trực tiếp trên thiết bị và Email. Chỉ cần liên kết Telegram nếu bạn muốn nhận thêm tin nhắn tại đây.', 'Device alerts and Email are already supported. Link Telegram only if you want extra messages there.')}</p></div>
      <div className="settings-fields">
        {tgError && <ErrorNotice>{tgError}</ErrorNotice>}
        {user.telegramConnected ? (
          <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
            <span className="badge state-connected">{t('Đã kết nối Telegram', 'Telegram connected')}</span>
            <button type="button" className="button button-quiet small-button" disabled={tgBusy} onClick={unlinkTelegram}>{t('Hủy liên kết', 'Unlink')}</button>
          </div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <p className="muted small" style={{ margin: 0 }}>{t('Mở Telegram, nhắn cho @userinfobot để lấy mã số Chat ID của bạn rồi dán vào bên dưới.', 'Open Telegram, message @userinfobot to get your numeric Chat ID, then paste it below.')}</p>
            <div style={{ display: 'flex', gap: 8, alignItems: 'flex-end', flexWrap: 'wrap' }}>
              <Field label={t('Mã số Telegram Chat ID', 'Telegram Chat ID (numeric)')}><input value={tgChatId} onChange={e => setTgChatId(e.target.value)} placeholder="123456789" /></Field>
              <button type="button" className="button button-secondary" disabled={tgBusy || !tgChatId.trim()} onClick={linkTelegram}>{tgBusy ? <Spinner /> : <Send size={15} />}{t('Liên kết', 'Link')}</button>
            </div>
          </div>
        )}
      </div>
    </section>

    {!user.isDemo && (
      <section className="panel settings-section">
        <div className="section-explanation"><span className="section-kicker">05 / {t('BẢO MẬT & DỰ PHÒNG', 'SECURITY & FALLBACK')}</span><h2>{t('Mật khẩu dự phòng nội bộ', 'Backup local password')}</h2><p>{t('Đặt mật khẩu riêng để vẫn đăng nhập được bằng Email/MSSV nếu cổng trường UED tạm khóa hoặc bảo trì.', 'Set a backup password so you can always sign in even if the UED portal is unavailable.')}</p></div>
        <form className="settings-fields form-stack" onSubmit={handleSetPassword}>
          {pwError && <ErrorNotice>{pwError}</ErrorNotice>}
          {pwMsg && <div className="callout" role="status">{pwMsg}</div>}
          {user.hasLocalPassword && <Field label={t('Mật khẩu hiện tại', 'Current password')}><input type="password" name="currentPassword" required /></Field>}
          <Field label={t('Mật khẩu mới (tối thiểu 8 ký tự, gồm chữ và số)', 'New password (min 8 chars, letters + numbers)')}><input type="password" name="newPassword" required minLength={8} /></Field>
          <button className="button button-secondary" type="submit" disabled={pwBusy}>{pwBusy ? <Spinner /> : <KeyRound size={15} />}{user.hasLocalPassword ? t('Đổi mật khẩu', 'Update password') : t('Tạo mật khẩu dự phòng', 'Create backup password')}</button>
        </form>
      </section>
    )}
  </div>;
}

export function NotificationsPage({
  notifications, locale, user, config, t, read, busy, sendTest,
  pushSubscribed = false, pushPermission = 'default', pushBusy = false, onEnablePush, onNavigate,
}: {
  notifications: Notification[]; locale: Locale; user: User; config?: AuthConfig; t: Translate;
  read: (id?: string) => void; busy: boolean; sendTest?: () => void;
  pushSubscribed?: boolean; pushPermission?: string; pushBusy?: boolean;
  onEnablePush?: () => void;
  onNavigate?: (view: View) => void;
}) {
  const [catFilter, setCatFilter] = useState('ALL');
  const filtered = catFilter === 'ALL' ? notifications : notifications.filter(n => n.category === catFilter);
  const categories = [
    ['ALL', t('Tất cả', 'All')],
    ['DEADLINE_REMINDER', t('Nhắc hạn', 'Deadlines')],
    ['CLASS_REMINDER', t('Giờ học', 'Classes')],
    ['SESSION_REMINDER', t('Tự học', 'Sessions')],
    ['AUTO_SCHEDULE', t('Tự động hóa', 'Automation')],
    ['STUDY_ROOM', t('Phòng học', 'Study Rooms')],
    ['SYSTEM_ANNOUNCEMENT', t('Hệ thống', 'System')],
  ];
  const emailValue = user.contactEmail || user.email;
  const hasRealEmail = !emailValue.endsWith('.invalid') && !emailValue.endsWith('.example');
  const openNotificationTarget = (n: Notification) => {
    const target = parseActionUrlToView(n.actionUrl);
    if (!target || !onNavigate) return;
    if (!n.readAt) read(n.id);
    onNavigate(target);
  };
  return <section className="panel">
    <div className="panel-heading">
      <div><h2>{t('Hộp thư cập nhật', 'Your updates')}</h2><p>{t('Nhắc lịch tự động trong ứng dụng, thông báo trình duyệt chạy ngầm và Email.', 'Automatic reminders in-app, background device alerts, and Email.')}</p></div>
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        {sendTest && <button className="button button-secondary small-button" disabled={busy} onClick={sendTest}><Send size={14} />{t('Gửi thử thông báo', 'Send test')}</button>}
        <button className="button button-quiet small-button" disabled={busy || !notifications.some(n => !n.readAt)} onClick={() => read()}><CheckCheck size={16} />{t('Đọc tất cả', 'Mark all read')}</button>
      </div>
    </div>
    <div className="notif-channels-strip" role="region" aria-label={t('Kênh nhắc chính', 'Primary reminder channels')}>
      <div className="notif-channel-card">
        <div className="notif-channel-info">
          <span className="notif-channel-icon" aria-hidden="true"><Bell size={16} /></span>
          <div>
            <strong>{t('Thông báo thiết bị (chạy ngầm)', 'Device alerts (background)')}</strong>
            <small>{pushSubscribed ? t('Đã bật — vẫn nhắc khi bạn đóng tab web.', 'On — reminds you even when the tab is closed.') : (pushPermission === 'denied' ? t('Đang bị chặn trong cài đặt trình duyệt.', 'Blocked in browser site settings.') : t('Chưa bật trên thiết bị này.', 'Not enabled on this device yet.'))}</small>
          </div>
        </div>
        {pushSubscribed ? (
          <span className="badge state-connected">{t('Đã bật', 'On')}</span>
        ) : (onEnablePush && pushPermission !== 'denied' && isWebPushSupported() ? (
          <button type="button" className="button button-secondary small-button" disabled={pushBusy} onClick={onEnablePush}>
            {pushBusy ? <Spinner /> : <Bell size={13} />}
            {t('Bật ngay', 'Enable')}
          </button>
        ) : (
          <span className="badge">{pushPermission === 'denied' ? t('Đã chặn', 'Blocked') : t('Chưa bật', 'Off')}</span>
        ))}
      </div>
      <div className="notif-channel-card">
        <div className="notif-channel-info">
          <span className="notif-channel-icon" aria-hidden="true"><Mail size={16} /></span>
          <div>
            <strong>{t('Email nhắc hạn (Gmail)', 'Email reminders (Gmail)')}</strong>
            <small>{hasRealEmail ? (config?.smtpConfigured === false ? t(`${emailValue} · Chờ kích hoạt máy chủ gửi thư`, `${emailValue} · Mail server pending`) : emailValue) : t('Chưa có Gmail để nhận nhắc.', 'No Gmail set yet.')}</small>
          </div>
        </div>
        {onNavigate ? (
          <button type="button" className="button button-quiet small-button" onClick={() => onNavigate('settings')}>
            {hasRealEmail ? t('Cài đặt', 'Settings') : t('Thêm Gmail', 'Add Gmail')}
          </button>
        ) : (
          <span className={`badge ${hasRealEmail && config?.smtpConfigured ? 'state-connected' : ''}`}>{hasRealEmail ? (config?.smtpConfigured === false ? t('Chờ cấu hình', 'Pending') : t('Sẵn sàng', 'Ready')) : t('Thiếu Gmail', 'Missing Gmail')}</span>
        )}
      </div>
    </div>
    <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', padding: '0 20px 14px' }}>
      {categories.map(([key, label]) => (
        <button key={key} className={`button small-button ${catFilter === key ? 'button-primary' : 'button-quiet'}`} onClick={() => setCatFilter(key)}>{label}</button>
      ))}
    </div>
    {filtered.length ? <div className="notification-list">{filtered.map(n => {
      const targetView = parseActionUrlToView(n.actionUrl);
      const canNavigate = Boolean(targetView && targetView !== 'notifications' && onNavigate);
      return <article className={`notification-row ${n.readAt ? '' : 'unread'} ${canNavigate ? 'is-clickable' : ''}`} key={n.id}>
        <span className="notification-icon"><Bell size={19} /></span>
        <div className="notification-copy">
          <h3>{locale === 'vi' ? n.titleVi : n.titleEn}{!n.readAt && <span className="unread-dot" />}</h3>
          <p>{locale === 'vi' ? n.bodyVi : n.bodyEn}</p>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', marginTop: 4 }}>
            <small>{formatDate(n.createdAt, user.timezone, 'dd/MM/yyyy · HH:mm', locale)}</small>
            {n.deliveries?.map(d => <span key={d.channel} className="badge" style={{ fontSize: 12 }}>{channelLabel(d.channel, t)}: {deliveryStatusLabel(d.status, t)}</span>)}
            {canNavigate && (
              <button type="button" className="notif-action-link" onClick={() => openNotificationTarget(n)}>
                {t('Xem ngay', 'Open')}
                <ChevronRight size={13} />
              </button>
            )}
          </div>
        </div>
        {!n.readAt && <button className="icon-button" aria-label={t('Đánh dấu đã đọc', 'Mark as read')} title={t('Đánh dấu đã đọc', 'Mark as read')} disabled={busy} onClick={() => read(n.id)}><Check size={18} /></button>}
      </article>;
    })}</div> : <Empty icon={<Bell size={25} />} title={t('Bạn đã cập nhật mọi thứ', "You're all caught up")} description={t('Thông báo mới sẽ xuất hiện ở đây.', 'New notifications will appear here.')} />}
  </section>;
}

export function IntegrationsPage({
  integrations, records, config, user, locale, t, sync, disconnect, connectUed, busy, saveTerm, importTimetable,
}: {
  integrations: Integration[]; records: AcademicRecord[]; config: AuthConfig; user: User; locale: Locale; t: Translate;
  sync: (provider: string) => void; disconnect: (provider: string) => void; connectUed: () => void; busy: boolean;
  saveTerm: (body: { mode: 'CURRENT' } | { academicYear: number; semester: number }) => Promise<void>;
  importTimetable?: (format: 'ics' | 'csv', content: string) => Promise<void>;
}) {
  const [category, setCategory] = useState('all');
  const [importFormat, setImportFormat] = useState<'csv' | 'ics'>('csv');
  const [importText, setImportText] = useState('');
  const [importing, setImporting] = useState(false);
  const [importError, setImportError] = useState('');
  const stateLabel = (state: string) => ({ CONNECTED: t('Đã kết nối', 'Connected'), REAUTH_REQUIRED: t('Cần xác thực lại', 'Sign in again'), ERROR: t('Cần kiểm tra', 'Needs attention'), DISCONNECTED: t('Chưa kết nối', 'Not connected') })[state] || state;
  const categories = [...new Set(records.map(r => r.category))];

  const submitImport = async (e: FormEvent) => {
    e.preventDefault();
    if (!importTimetable || !importText.trim()) return;
    setImporting(true); setImportError('');
    try {
      await importTimetable(importFormat, importText);
      setImportText('');
    } catch (err) {
      setImportError(errorMessage(err, locale));
    } finally {
      setImporting(false);
    }
  };

  return <div className="page-stack">
    <div className="integration-grid">{(['UED', 'OUTLOOK'] as const).map(provider => {
      const current = integrations.find(i => i.provider === provider);
      const status = current?.status || 'DISCONNECTED';
      return <section className="panel integration-card" key={provider}><div className="integration-top"><span className={`integration-logo ${provider.toLowerCase()}`}>{provider === 'UED' ? <GraduationCap size={30} /> : <Mail size={28} />}</span><span className={`badge state-${status.toLowerCase()}`}>{stateLabel(status)}</span></div><h2>{provider === 'UED' ? t('Cổng sinh viên UED', 'UED student portal') : 'Microsoft Outlook'}</h2><p>{provider === 'UED' ? t('Hiện đồng bộ thời khóa biểu và lịch thi đã xác minh. Nếu cổng trường bảo trì, hãy dùng mục Nhập TKB dự phòng bên dưới.', 'Syncs verified timetable and exam schedules. Use the ICS/CSV fallback importer below if the portal is unavailable.') : t('Theo dõi email tiếng Việt và tiếng Anh để phát hiện thay đổi lớp học. Bạn xác nhận trước khi cập nhật lịch.', 'Read Vietnamese and English emails for class changes. You confirm before your calendar is updated.')}</p><div className="integration-information"><span><Check size={14} />{provider === 'UED' ? t('Mã sinh viên · Phiên đăng nhập mã hóa', 'Student ID · Encrypted session') : t('Email trường · Tài khoản Microsoft', 'School email · Microsoft account')}</span><span><Check size={14} />{t('Chỉ đọc dữ liệu của bạn', 'Read-only access to your data')}</span></div>{current?.lastSyncAt && <small className="muted">{t('Đồng bộ lần cuối', 'Last synced')}: {formatDate(current.lastSyncAt, user.timezone, 'dd/MM HH:mm', locale)}</small>}{current?.lastError && <div className="callout callout-amber" role="status">{integrationErrorText(current.lastError, provider, t)}</div>}
        {provider === 'UED' && status === 'CONNECTED' && <TermControls key={`${current?.cursor?.uedTerm?.academicYear}-${current?.cursor?.uedTerm?.semester}-${current?.cursor?.uedTermMode}`} integration={current!} t={t} locale={locale} save={saveTerm} />}<div className="integration-actions">{status === 'CONNECTED' ? <><button className="button button-secondary" disabled={busy} onClick={() => sync(provider)}><RefreshCw size={15} />{t('Đồng bộ', 'Sync now')}</button><button className="icon-button" disabled={busy} onClick={() => disconnect(provider)} aria-label={t('Ngắt kết nối', 'Disconnect')} title={t('Ngắt kết nối', 'Disconnect')}><Unplug size={18} /></button></> : provider === 'OUTLOOK' && config.microsoftEnabled && !user.isDemo ? <a className="button button-primary" href="/api/v1/integrations/outlook/connect"><Link2 size={16} />{status === 'REAUTH_REQUIRED' ? t('Kết nối lại Outlook', 'Reconnect Outlook') : t('Kết nối Outlook', 'Connect Outlook')}</a> : provider === 'UED' && config.uedEnabled && !user.isDemo ? <button className="button button-primary" onClick={connectUed}><Link2 size={16} />{status === 'REAUTH_REQUIRED' ? t('Xác thực lại UED', 'Reconnect UED') : t('Kết nối UED', 'Connect UED')}</button> : <span className="setup-note">{user.isDemo ? t('Kết nối tài khoản thật sau khi đăng nhập bằng tài khoản trường.', 'Sign in with your school account to connect real integrations.') : provider === 'UED' ? t('Kết nối sẽ sẵn sàng sau khi cổng UED được cấu hình.', 'Connection becomes available after UED portal setup.') : t('Kết nối sẽ sẵn sàng sau khi ứng dụng Microsoft được cấu hình.', 'Connection becomes available after Microsoft app setup.')}</span>}</div>{provider === 'UED' && <a className="text-link external-link" href="https://qlht.ued.udn.vn/" target="_blank" rel="noreferrer">{t('Mở cổng sinh viên', 'Open student portal')}<ExternalLink size={13} /></a>}</section>;
    })}</div>

    {importTimetable && (
      <section className="panel" style={{ padding: 20 }}>
        <div className="heading-inline" style={{ marginBottom: 6 }}><Upload size={19} /><h2>{t('Nhập thời khóa biểu dự phòng (ICS / CSV)', 'Fallback Timetable Import (ICS / CSV)')}</h2></div>
        <p className="muted small" style={{ marginBottom: 12 }}>{t('Dùng khi cổng UED chặn đăng nhập hoặc bảo trì. CSV mẫu: title,startTime,endTime,location,eventType', 'Use when the UED portal is blocked or under maintenance. CSV header: title,startTime,endTime,location,eventType')}</p>
        <form className="form-stack" onSubmit={submitImport}>
          {importError && <ErrorNotice>{importError}</ErrorNotice>}
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
            <select value={importFormat} onChange={e => setImportFormat(e.target.value as 'csv' | 'ics')} aria-label={t('Định dạng nhập', 'Import format')}>
              <option value="csv">CSV</option>
              <option value="ics">iCalendar (.ics)</option>
            </select>
            <input type="file" accept=".csv,.ics,text/csv,text/calendar" onChange={async e => {
              const file = e.target.files?.[0];
              if (!file) return;
              if (file.name.toLowerCase().endsWith('.ics')) setImportFormat('ics');
              else setImportFormat('csv');
              setImportText(await file.text());
            }} />
          </div>
          <textarea rows={5} value={importText} onChange={e => setImportText(e.target.value)} placeholder={importFormat === 'csv' ? 'title,startTime,endTime,location,eventType\nLập trình Web,2026-12-28 07:30,2026-12-28 09:30,A5.203,CLASS' : 'BEGIN:VCALENDAR\nBEGIN:VEVENT\nSUMMARY:Lập trình Web\nDTSTART:20261228T073000\nDTEND:20261228T093000\nLOCATION:A5.203\nEND:VEVENT\nEND:VCALENDAR'} style={{ width: '100%', fontFamily: 'monospace', fontSize: 12, padding: 10, borderRadius: 8, border: '1px solid #cbd5e1' }} />
          <button className="button button-primary" type="submit" disabled={importing || !importText.trim()}>{importing ? <Spinner /> : <Upload size={15} />}{t('Nhập vào lịch & tự động xếp việc', 'Import & auto-schedule')}</button>
        </form>
      </section>
    )}

    <section className="panel"><div className="panel-heading"><div><div className="heading-inline"><BookOpen size={19} /><h2>{t('Dữ liệu học tập', 'Academic records')}</h2></div><p>{t('Dữ liệu đã đồng bộ từ tài khoản trường của bạn.', 'Records synced from your own student account.')}</p></div>{categories.length > 0 && <select aria-label={t('Lọc loại dữ liệu', 'Filter record type')} value={category} onChange={e => setCategory(e.target.value)}><option value="all">{t('Tất cả', 'All records')}</option>{categories.map(c => <option value={c} key={c}>{c}</option>)}</select>}</div>{records.length ? <div className="records-list">{records.filter(r => category === 'all' || r.category === category).map(record => <details className="record" key={record.id}><summary><span><strong>{record.title}</strong><small>{record.category} · {formatDate(record.syncedAt, user.timezone, 'dd/MM HH:mm', locale)}</small></span><ChevronDown size={17} /></summary><AcademicFields data={record.data} t={t} /></details>)}</div> : <Empty icon={<GraduationCap size={26} />} title={t('Kết nối với hành trình học tập', 'Connect your academic journey')} description={t('Sau khi liên kết UED, thời khóa biểu và dữ liệu thực tế sẽ xuất hiện tại đây.', 'Once UED is connected, your timetable and actual academic records will appear here.')} />}</section>
    <div className="quiet-note"><Globe2 size={17} /><span>{t('Bạn kiểm soát quyền truy cập. Có thể ngắt kết nối bất cứ lúc nào; các lịch đã chấp nhận vẫn được giữ lại.', 'You control access. Disconnect at any time; previously accepted calendar events are kept.')}</span></div>
  </div>;
}
