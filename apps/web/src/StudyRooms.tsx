import { useState, useEffect, useRef, useCallback } from 'react';
import {
  Users,
  Video,
  VideoOff,
  Mic,
  MicOff,
  CloudRain,
  Send,
  Plus,
  Lock,
  DoorOpen,
  LogOut,
  Play,
  Coffee,
  RotateCcw,
  UserPlus,
  MessageSquare,
  Target,
  Edit2,
  Check,
  X,
  AlertCircle,
  Volume2,
} from 'lucide-react';
import { Spinner, type Translate } from './components';
import { formatDate, toInstant } from './lib';
import { realtimeClient } from './lib/ws-client';
import { WebRtcMeshManager, type MediaErrorCode, type PeerConnectionStatus } from './lib/webrtc';
import { playBellSound, ambientSound } from './lib/audio-effects';
import type { User, Locale, StudyRoomSummary, StudyRoomInvite } from './types';
import './study-room.css';

interface StudyRoomsPageProps {
  user: User;
  locale: Locale;
  t: Translate;
}

export function StudyRoomsPage({ user, locale, t }: StudyRoomsPageProps) {
  const [rooms, setRooms] = useState<StudyRoomSummary[]>([]);
  const [invites, setInvites] = useState<StudyRoomInvite[]>([]);
  const [activeRoomId, setActiveRoomId] = useState<string | null>(null);
  const [activeRoomPasscode, setActiveRoomPasscode] = useState<string | undefined>(undefined);
  const [activeRoomMeta, setActiveRoomMeta] = useState<{ title?: string; host?: { id: string; name: string; studentId?: string | null }; description?: string | null } | undefined>(undefined);
  const [loading, setLoading] = useState(true);
  const [createModal, setCreateModal] = useState(false);
  const [passcodeModal, setPasscodeModal] = useState<{ roomId: string; title: string } | null>(null);
  const [passcodeAttempt, setPasscodeAttempt] = useState('');
  const [joinError, setJoinError] = useState('');
  const [lobbyNotice, setLobbyNotice] = useState('');

  // Form tạo phòng
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [passcode, setPasscode] = useState('');
  const [maxParticipants, setMaxParticipants] = useState(6);
  const [focusMinutes, setFocusMinutes] = useState(25);
  const [breakMinutes, setBreakMinutes] = useState(5);
  const [durationMinutes, setDurationMinutes] = useState(120);
  const [scheduledStartAt, setScheduledStartAt] = useState('');
  const [roomType, setRoomType] = useState<'PUBLIC' | 'PRIVATE' | 'OFFICIAL'>('PUBLIC');
  const [createError, setCreateError] = useState('');
  const [creating, setCreating] = useState(false);

  const loadData = useCallback(async () => {
    try {
      const [roomsRes, invitesRes] = await Promise.all([
        fetch('/api/v1/study-rooms', { credentials: 'include' }),
        fetch('/api/v1/study-rooms/invites/my', { credentials: 'include' }),
      ]);

      if (roomsRes.ok) {
        setRooms(await roomsRes.json());
      }
      if (invitesRes.ok) {
        setInvites(await invitesRes.json());
      }
    } catch (e) {
      console.error('Lỗi tải danh sách phòng', e);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadData();
    const interval = setInterval(loadData, 15000);
    return () => clearInterval(interval);
  }, [loadData]);

  // Tạo phòng mới
  const handleCreateRoom = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!title.trim() || creating) return;

    setCreating(true);
    setCreateError('');
    try {
      const effectiveType = passcode.trim() ? 'PRIVATE' : roomType;
      let startIso: string | undefined;
      if (scheduledStartAt) {
        startIso = toInstant(scheduledStartAt, user.timezone);
      }
      const res = await fetch('/api/v1/study-rooms', {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: title.trim(),
          description: description.trim() || undefined,
          passcode: passcode.trim() || undefined,
          maxParticipants: Number(maxParticipants),
          focusMinutes: Number(focusMinutes),
          breakMinutes: Number(breakMinutes),
          durationMinutes: Number(durationMinutes),
          scheduledStartAt: startIso,
          roomType: effectiveType,
        }),
      });

      if (res.ok) {
        const created = await res.json();
        setCreateModal(false);
        setTitle('');
        setDescription('');
        setPasscode('');
        setScheduledStartAt('');
        if (created.status === 'PENDING_APPROVAL') {
          setLobbyNotice(t('Phòng đã gửi yêu cầu và đang chờ Giảng viên/Admin phê duyệt.', 'Room created and awaiting moderator approval.'));
          await loadData();
        } else if (created.status === 'SCHEDULED') {
          setLobbyNotice(t('Đã đặt lịch phòng học thành công.', 'Study room scheduled successfully.'));
          await loadData();
        } else {
          setLobbyNotice('');
          setActiveRoomPasscode(passcode.trim() || undefined);
          setActiveRoomMeta({
            title: created.title,
            description: created.description,
            host: { id: user.id, name: user.name, studentId: user.studentId },
          });
          setActiveRoomId(created.id);
        }
      } else {
        const err = await res.json().catch(() => ({}));
        setCreateError(err.error?.message || t('Không thể tạo phòng học theo chính sách hiện hành.', 'Could not create room under current policy.'));
      }
    } catch (err) {
      console.error('Lỗi tạo phòng', err);
      setCreateError(t('Không thể kết nối máy chủ.', 'Could not reach server.'));
    } finally {
      setCreating(false);
    }
  };

  const handleJoinClick = (room: Pick<StudyRoomSummary, 'id' | 'title' | 'hasPasscode'> & { description?: string | null; host?: { id: string; name: string; studentId?: string | null } }) => {
    if (room.hasPasscode) {
      setPasscodeModal({ roomId: room.id, title: room.title });
      setPasscodeAttempt('');
      setJoinError('');
    } else {
      setActiveRoomPasscode(undefined);
      setActiveRoomMeta({ title: room.title, description: room.description, host: room.host });
      setActiveRoomId(room.id);
    }
  };

  const submitPasscodeJoin = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!passcodeModal) return;

    try {
      const enteredPasscode = passcodeAttempt.trim();
      const res = await fetch(`/api/v1/study-rooms/${passcodeModal.roomId}/join`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ passcode: enteredPasscode }),
      });

      if (res.ok) {
        const joined = await res.json().catch(() => ({}));
        setActiveRoomPasscode(enteredPasscode);
        setActiveRoomMeta(joined?.room ? { title: joined.room.title, description: joined.room.description, host: joined.room.host } : undefined);
        setActiveRoomId(passcodeModal.roomId);
        setPasscodeModal(null);
      } else {
        const err = await res.json();
        setJoinError(err.error?.message || t('Mật khẩu không chính xác', 'Incorrect passcode'));
      }
    } catch {
      setJoinError(t('Lỗi khi tham gia phòng', 'Error joining room'));
    }
  };

  if (activeRoomId) {
    return (
      <StudyRoomFocus
        roomId={activeRoomId}
        initialPasscode={activeRoomPasscode}
        initialMeta={activeRoomMeta}
        user={user}
        locale={locale}
        t={t}
        onLeave={() => {
          setActiveRoomId(null);
          setActiveRoomPasscode(undefined);
          setActiveRoomMeta(undefined);
          loadData();
        }}
      />
    );
  }

  return (
    <div className="study-rooms-lobby">
      {/* Hero Banner */}
      <section className="study-hero">
        <div className="study-hero-copy">
          <span className="eyebrow" style={{ color: '#93c5fd', marginBottom: '6px' }}>
            {t('PHÒNG HỌC ẢO SINH VIÊN UED · STUDY WITH ME', 'UED VIRTUAL STUDY ROOM · STUDY WITH ME')}
          </span>
          <h1>{t('Cùng học, cùng tập trung.', 'Study Together, Focus Deeply.')}</h1>
          <p>
            {t(
              'Tạo phòng tự học nhóm online, bật đồng hồ Pomodoro đồng bộ và chia sẻ camera và micro trực tiếp bảo mật để giữ nhịp học tập năng suất.',
              'Create virtual study rooms with synced Pomodoro timers and peer-to-peer video/audio to stay accountable.'
            )}
          </p>
        </div>
        <div className="study-hero-actions">
          <button
            className="button study-hero-btn"
            onClick={() => setCreateModal(true)}
          >
            <Plus size={18} />
            {t('Tạo phòng học mới', 'Create New Room')}
          </button>
        </div>
      </section>

      {lobbyNotice && (
        <div className="panel" role="status" style={{ padding: '12px 16px', background: '#ecfdf5', borderColor: '#a7f3d0', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
          <span style={{ color: '#065f46', fontSize: 13 }}>{lobbyNotice}</span>
          <button type="button" className="icon-button" aria-label={t('Đóng thông báo', 'Dismiss')} onClick={() => setLobbyNotice('')}><X size={16} /></button>
        </div>
      )}

      {/* Lời mời vào phòng (nếu có) */}
      {invites.length > 0 && (
        <section className="panel" style={{ padding: '16px 20px', background: '#eff6ff', borderColor: '#bfdbfe' }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px' }}>
            <div>
              <strong style={{ color: '#1d4ed8' }}>
                {t(`Bạn có ${invites.length} lời mời tham gia phòng học`, `You have ${invites.length} study room invite(s)`)}
              </strong>
              <p style={{ fontSize: '12px', color: '#475569', margin: '2px 0 0' }}>
                {invites.map((inv) => `"${inv.room.title}" từ bạn ${inv.inviter.name}`).join(', ')}
              </p>
            </div>
            <button
              className="button button-primary"
              style={{ fontSize: '12px', minHeight: '36px' }}
              onClick={() => handleJoinClick({
                id: invites[0].roomId,
                title: invites[0].room.title,
                hasPasscode: Boolean(invites[0].room.hasPasscode),
              })}
            >
              {t('Vào phòng ngay', 'Join Now')}
            </button>
          </div>
        </section>
      )}

      {/* Danh sách phòng học đang mở */}
      <div>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '14px' }}>
          <h2>{t('Phòng học đang hoạt động', 'Active Study Rooms')}</h2>
          <span style={{ fontSize: '12px', color: '#64748b' }}>
            {rooms.length} {t('phòng đang mở', 'open room(s)')}
          </span>
        </div>

        {loading ? (
          <div style={{ padding: '60px', textAlign: 'center' }}>
            <Spinner />
          </div>
        ) : rooms.length === 0 ? (
          <div className="panel" style={{ padding: '48px 24px', textAlign: 'center' }}>
            <div style={{ width: '48px', height: '48px', borderRadius: '50%', background: '#eff6ff', color: '#2563eb', display: 'grid', placeItems: 'center', margin: '0 auto 14px' }}>
              <Users size={24} />
            </div>
            <h3>{t('Chưa có phòng học nào', 'No active study rooms')}</h3>
            <p style={{ color: '#64748b', fontSize: '13px', margin: '6px 0 16px' }}>
              {t('Hãy là người đầu tiên tạo phòng học và mời bạn bè cùng vào ôn bài!', 'Be the first to create a study room and invite your friends!')}
            </p>
            <button className="button button-primary" onClick={() => setCreateModal(true)}>
              <Plus size={16} /> {t('Tạo phòng học ngay', 'Create a Room')}
            </button>
          </div>
        ) : (
          <div className="study-grid">
            {rooms.map((room) => {
              const stateClass = room.pomodoroState === 'FOCUS' ? 'focus' : room.pomodoroState === 'BREAK' ? 'break' : 'idle';
              const stateLabel =
                room.pomodoroState === 'FOCUS'
                  ? t('Đang tập trung', 'Focusing')
                  : room.pomodoroState === 'BREAK'
                  ? t('Nghỉ giải lao', 'Break')
                  : t('Chờ bắt đầu', 'Idle');

              return (
                <div key={room.id} className="study-card">
                  <div className="study-card-top">
                    <div>
                      <div className="study-card-title">{room.title}</div>
                      {room.description && <div className="study-card-desc">{room.description}</div>}
                    </div>
                    {room.hasPasscode && (
                      <span title={t('Phòng có mật khẩu', 'Protected with passcode')}>
                        <Lock size={16} style={{ color: '#94a3b8' }} />
                      </span>
                    )}
                  </div>

                  <div className="study-card-host">
                    <div className="study-card-host-avatar">
                      {(room.creator?.name || room.host.name).charAt(0).toUpperCase()}
                    </div>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                      <span>{t('Người tạo:', 'Creator:')} <strong>{room.creator?.name || room.host.name}</strong>{room.roomType === 'OFFICIAL' ? ` · ${t('Chính thức', 'Official')}` : ''}</span>
                      {room.scheduledStartAt && (
                        <small style={{ color: '#64748b', fontSize: 11 }}>
                          {formatDate(room.scheduledStartAt, user.timezone, 'dd/MM HH:mm', locale)}
                          {room.scheduledEndAt ? `–${formatDate(room.scheduledEndAt, user.timezone, 'HH:mm', locale)}` : ''}
                          {room.status === 'PENDING_APPROVAL' ? ` · ${t('Chờ duyệt', 'Pending approval')}` : room.status === 'SCHEDULED' ? ` · ${t('Đã đặt lịch', 'Scheduled')}` : ''}
                        </small>
                      )}
                    </div>
                  </div>

                  {room.participants.length > 0 && (
                    <div style={{ fontSize: '11px', color: '#64748b', background: '#f8fafc', padding: '6px 10px', borderRadius: '6px' }}>
                      {room.participants.map(p => p.name).join(', ')}
                    </div>
                  )}

                  <div className="study-card-meta">
                    <span className={`study-card-state ${stateClass}`}>
                      <span style={{ width: '6px', height: '6px', borderRadius: '50%', background: 'currentColor' }} />
                      {stateLabel} ({room.focusMinutes}p / {room.breakMinutes}p)
                    </span>

                    {(() => {
                      const isStaff = user.role === 'ADMIN' || user.role === 'LECTURER';
                      const isOwner = room.host.id === user.id || room.creator?.id === user.id;
                      const isPending = room.status === 'PENDING_APPROVAL';
                      const isTooEarly = room.status === 'SCHEDULED' && !isStaff && !isOwner
                        && Boolean(room.scheduledStartAt) && Date.parse(room.scheduledStartAt!) - Date.now() > 10 * 60_000;
                      const disabled = room.participantCount >= room.maxParticipants || isPending || isTooEarly;
                      return (
                        <button
                          className="button button-secondary"
                          style={{ fontSize: '12px', minHeight: '38px' }}
                          onClick={() => handleJoinClick(room)}
                          disabled={disabled}
                        >
                          <DoorOpen size={15} />
                          {isPending
                            ? t('Chờ phê duyệt', 'Pending approval')
                            : isTooEarly
                              ? t('Chưa tới giờ mở', 'Opens soon')
                              : room.participantCount >= room.maxParticipants
                                ? t('Phòng đầy', 'Room Full')
                                : `${t('Vào phòng', 'Join')} (${room.participantCount}/${room.maxParticipants})`}
                        </button>
                      );
                    })()}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Modal Tạo phòng mới */}
      {createModal && (
        <div className="modal-backdrop" onClick={() => setCreateModal(false)}>
          <div className="modal" role="dialog" aria-modal="true" aria-labelledby="create-room-title" onClick={(e) => e.stopPropagation()}>
            <div className="modal-heading">
              <div>
                <h2 id="create-room-title">{t('Tạo phòng học chung', 'Create Study Room')}</h2>
                <p>{t('Đặt thông số Pomodoro và giới hạn thành viên tham gia.', 'Configure Pomodoro and room capacity.')}</p>
              </div>
              <button type="button" className="icon-button" aria-label={t('Đóng', 'Close')} onClick={() => setCreateModal(false)}><X size={18} /></button>
            </div>
            <form className="form-stack" onSubmit={handleCreateRoom}>
              {createError && <div className="error-notice" role="alert">{createError}</div>}
              <label className="field">
                <span>{t('Tên phòng học *', 'Room Title *')}</span>
                <input
                  type="text"
                  placeholder={t('Ví dụ: Ôn thi An toàn thông tin, Cùng code đồ án…', 'e.g. Exam prep, Coding project…')}
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  required
                  autoFocus
                />
              </label>

              <label className="field">
                <span>{t('Mô tả mục tiêu (tùy chọn)', 'Description / Objective')}</span>
                <input
                  type="text"
                  placeholder={t('Ví dụ: Làm bài tập tuần 9 và ôn lý thuyết kíp 3', 'e.g. Chapter 9 assignment')}
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                />
              </label>

              <div className="form-grid">
                <label className="field">
                  <span>{t('Thời gian tập trung (phút)', 'Focus Time (mins)')}</span>
                  <select value={focusMinutes} onChange={(e) => setFocusMinutes(Number(e.target.value))}>
                    <option value={15}>15 {t('phút', 'mins')}</option>
                    <option value={20}>20 {t('phút', 'mins')}</option>
                    <option value={25}>25 {t('phút (Chuẩn Pomodoro)', 'mins (Standard)')}</option>
                    <option value={45}>45 {t('phút', 'mins')}</option>
                    <option value={50}>50 {t('phút', 'mins')}</option>
                  </select>
                </label>

                <label className="field">
                  <span>{t('Thời gian nghỉ giải lao (phút)', 'Break Time (mins)')}</span>
                  <select value={breakMinutes} onChange={(e) => setBreakMinutes(Number(e.target.value))}>
                    <option value={5}>5 {t('phút', 'mins')}</option>
                    <option value={10}>10 {t('phút', 'mins')}</option>
                    <option value={15}>15 {t('phút', 'mins')}</option>
                  </select>
                </label>
              </div>

              <div className="form-grid">
                <label className="field">
                  <span>{t('Số người tối đa', 'Max Participants')}</span>
                  <select value={maxParticipants} onChange={(e) => setMaxParticipants(Number(e.target.value))}>
                    <option value={2}>2 {t('người (Cặp đôi)', 'students (Duo)')}</option>
                    <option value={4}>4 {t('người', 'students')}</option>
                    <option value={6}>6 {t('người (Khuyên dùng)', 'students (Recommended)')}</option>
                    <option value={8}>8 {t('người (Tối đa)', 'students (Max)')}</option>
                  </select>
                </label>

                <label className="field">
                  <span>{t('Giờ bắt đầu (để trống = mở ngay)', 'Start Time (empty = start now)')}</span>
                  <input
                    type="datetime-local"
                    value={scheduledStartAt}
                    onChange={(e) => setScheduledStartAt(e.target.value)}
                  />
                </label>

                <label className="field">
                  <span>{t('Thời lượng phòng (phút)', 'Room Duration (mins)')}</span>
                  <select value={durationMinutes} onChange={(e) => setDurationMinutes(Number(e.target.value))}>
                    <option value={60}>60 {t('phút', 'mins')}</option>
                    <option value={90}>90 {t('phút', 'mins')}</option>
                    <option value={120}>120 {t('phút (Mặc định)', 'mins (Default)')}</option>
                    <option value={180}>180 {t('phút (Tối đa SV)', 'mins (Student Max)')}</option>
                  </select>
                </label>

                {(user.role === 'ADMIN' || user.role === 'LECTURER') && (
                  <label className="field">
                    <span>{t('Loại phòng', 'Room Type')}</span>
                    <select value={roomType} onChange={(e) => setRoomType(e.target.value as 'PUBLIC' | 'PRIVATE' | 'OFFICIAL')}>
                      <option value="PUBLIC">{t('Công khai', 'Public')}</option>
                      <option value="OFFICIAL">{t('Chính thức (Giảng viên/Admin)', 'Official Class Room')}</option>
                    </select>
                  </label>
                )}

                <label className="field">
                  <span>{t('Mã PIN / Mật khẩu vào phòng (tùy chọn)', 'Passcode / PIN (Optional)')}</span>
                  <input
                    type="text"
                    placeholder={t('Để trống nếu công khai', 'Leave empty for public')}
                    value={passcode}
                    onChange={(e) => setPasscode(e.target.value)}
                  />
                </label>
              </div>

              <div className="form-footer">
                <button type="button" className="button button-quiet" onClick={() => setCreateModal(false)}>
                  {t('Hủy', 'Cancel')}
                </button>
                <button type="submit" className="button button-primary" disabled={creating || !title.trim()}>
                  {creating ? <Spinner /> : <Plus size={16} />}
                  {t('Tạo phòng ngay', 'Create Room')}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Modal Nhập Passcode khi vào phòng có khóa */}
      {passcodeModal && (
        <div className="modal-backdrop" onClick={() => setPasscodeModal(null)}>
          <div className="modal" role="dialog" aria-modal="true" aria-labelledby="passcode-room-title" style={{ maxWidth: '400px' }} onClick={(e) => e.stopPropagation()}>
            <div className="modal-heading">
              <div>
                <h2 id="passcode-room-title">{t('Nhập mật khẩu phòng', 'Enter Room Passcode')}</h2>
                <p>"{passcodeModal.title}" {t('yêu cầu mã bảo vệ.', 'is passcode protected.')}</p>
              </div>
              <button type="button" className="icon-button" aria-label={t('Đóng', 'Close')} onClick={() => setPasscodeModal(null)}><X size={18} /></button>
            </div>
            <form className="form-stack" onSubmit={submitPasscodeJoin}>
              {joinError && <div className="error-notice">{joinError}</div>}
              <label className="field">
                <span>{t('Mật khẩu / PIN', 'Passcode / PIN')}</span>
                <input
                  type="password"
                  value={passcodeAttempt}
                  onChange={(e) => setPasscodeAttempt(e.target.value)}
                  autoFocus
                  required
                />
              </label>
              <div className="form-footer">
                <button type="button" className="button button-quiet" onClick={() => setPasscodeModal(null)}>
                  {t('Hủy', 'Cancel')}
                </button>
                <button type="submit" className="button button-primary">
                  {t('Tham gia', 'Join')}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * Không gian học tập tập trung In-Room (Pomodoro + WebRTC Mesh + Chat nội bộ)
 */
interface StudyRoomFocusProps {
  roomId: string;
  initialPasscode?: string;
  initialMeta?: { title?: string; host?: { id: string; name: string; studentId?: string | null }; description?: string | null };
  user: User;
  locale: Locale;
  t: Translate;
  onLeave: () => void;
}

interface PeerState {
  userId: string;
  name: string;
  studentId: string | null;
  isCamOn: boolean;
  isMicOn: boolean;
  currentTask?: string | null;
  stream?: MediaStream;
  connectionState?: PeerConnectionStatus;
}

function formatMediaError(code: MediaErrorCode, device: 'camera' | 'mic', t: Translate): string {
  const deviceVi = device === 'camera' ? 'Camera' : 'Micro';
  const deviceEn = device === 'camera' ? 'Camera' : 'Microphone';
  switch (code) {
    case 'PERMISSION_DENIED':
      return t(
        `Trình duyệt đang chặn quyền ${deviceVi}. Hãy bấm biểu tượng ổ khóa trên thanh địa chỉ → Cho phép ${deviceVi} rồi thử lại.`,
        `${deviceEn} permission was blocked. Click the lock/permission icon in your address bar to allow ${deviceEn} access, then retry.`,
      );
    case 'DEVICE_NOT_FOUND':
      return t(
        `Không tìm thấy thiết bị ${deviceVi} trên máy của bạn.`,
        `No ${deviceEn.toLowerCase()} device was found on your computer.`,
      );
    case 'DEVICE_BUSY':
      return t(
        `${deviceVi} đang được ứng dụng khác (Zoom, Meet, Teams…) sử dụng. Hãy tắt ở ứng dụng kia rồi thử lại.`,
        `${deviceEn} is currently in use by another app. Close it there and try again.`,
      );
    case 'UNSUPPORTED':
      return t(
        'Trình duyệt không hỗ trợ Camera/Micro hoặc trang chưa mở bằng kết nối HTTPS bảo mật.',
        'Camera/Microphone is unavailable in this browser or requires a secure HTTPS connection.',
      );
    default:
      return t(
        `Không thể bật ${deviceVi}. Hãy kiểm tra thiết bị và thử lại.`,
        `Could not enable ${deviceEn.toLowerCase()}. Please check your device and retry.`,
      );
  }
}

function StudyRoomFocus({ roomId, initialPasscode, initialMeta, user, t, onLeave }: StudyRoomFocusProps) {
  const [room, setRoom] = useState<StudyRoomSummary | null>(null);
  const [peers, setPeers] = useState<Map<string, PeerState>>(new Map());
  const [localStream, setLocalStream] = useState<MediaStream | null>(null);
  const [isCamOn, setIsCamOn] = useState(false);
  const [isMicOn, setIsMicOn] = useState(false);
  const [camBusy, setCamBusy] = useState(false);
  const [micBusy, setMicBusy] = useState(false);
  const [isLocalSpeaking, setIsLocalSpeaking] = useState(false);
  const [mediaError, setMediaError] = useState<string | null>(null);
  const [audioBlocked, setAudioBlocked] = useState(false);
  const [audioUnlockTick, setAudioUnlockTick] = useState(0);
  const [isAmbientOn, setIsAmbientOn] = useState(false);
  const [currentTask, setCurrentTask] = useState('Ôn bài kíp học');
  const [isEditingTask, setIsEditingTask] = useState(false);
  const [chatDrawerOpen, setChatDrawerOpen] = useState(false);
  const [messages, setMessages] = useState<{ id: string; senderName: string; content: string; createdAt: string }[]>([]);
  const [chatInput, setChatInput] = useState('');
  const [inviteModalOpen, setInviteModalOpen] = useState(false);
  const [inviteStudentId, setInviteStudentId] = useState('');
  const [inviteFeedback, setInviteFeedback] = useState('');

  // Pomodoro countdown
  const [timeLeftSeconds, setTimeLeftSeconds] = useState(25 * 60);

  const webrtcRef = useRef<WebRtcMeshManager | null>(null);
  const localVideoRef = useRef<HTMLVideoElement>(null);
  const isCamOnRef = useRef(false);
  const isMicOnRef = useRef(false);
  const currentTaskRef = useRef(currentTask);
  const passcodeRef = useRef(initialPasscode);
  const hasLeftRef = useRef(false);

  useEffect(() => {
    currentTaskRef.current = currentTask;
  }, [currentTask]);

  useEffect(() => {
    passcodeRef.current = initialPasscode;
  }, [initialPasscode]);

  // Khởi tạo phòng và WebRTC
  useEffect(() => {
    hasLeftRef.current = false;
    isCamOnRef.current = false;
    isMicOnRef.current = false;
    setIsCamOn(false);
    setIsMicOn(false);
    setLocalStream(null);
    setMediaError(null);
    setAudioBlocked(false);

    realtimeClient.connect();

    const webrtc = new WebRtcMeshManager(roomId, user.id);
    webrtcRef.current = webrtc;
    let cancelled = false;

    const unsubLocalStream = webrtc.onLocalStream((stream) => {
      setLocalStream(stream);
    });

    const unsubLocalMediaState = webrtc.onLocalMediaStateChange((state) => {
      const changed = state.isCamOn !== isCamOnRef.current || state.isMicOn !== isMicOnRef.current;
      isCamOnRef.current = state.isCamOn;
      isMicOnRef.current = state.isMicOn;
      setIsCamOn(state.isCamOn);
      setIsMicOn(state.isMicOn);
      if (changed) {
        realtimeClient.send('media:toggle', {
          roomId,
          isCamOn: state.isCamOn,
          isMicOn: state.isMicOn,
        });
      }
    });

    const unsubRemoteStream = webrtc.onRemoteStream((peerId, stream) => {
      setPeers((prev) => {
        const next = new Map(prev);
        const existing = next.get(peerId);
        if (existing) {
          next.set(peerId, { ...existing, stream });
        }
        return next;
      });
    });

    const unsubPeerConnState = webrtc.onPeerConnectionState((peerId, connectionState) => {
      setPeers((prev) => {
        const next = new Map(prev);
        const existing = next.get(peerId);
        if (existing) {
          next.set(peerId, { ...existing, connectionState });
        }
        return next;
      });
    });

    const unsubPeerRemoved = webrtc.onPeerLeft((peerId) => {
      setPeers((prev) => {
        const next = new Map(prev);
        next.delete(peerId);
        return next;
      });
    });

    // Lắng nghe sự kiện phòng từ WebSocket
    const unsubOpen = realtimeClient.on('connection:open', (payload?: { isReconnect?: boolean }) => {
      if (payload?.isReconnect && !hasLeftRef.current) {
        realtimeClient.send('room:join', {
          roomId,
          ...(passcodeRef.current ? { passcode: passcodeRef.current } : {}),
          currentTask: currentTaskRef.current,
          isCamOn: isCamOnRef.current,
          isMicOn: isMicOnRef.current,
        });
      }
    });

    const unsubHostChanged = realtimeClient.on('room:host_changed', (payload: { roomId?: string; hostId?: string; host?: { id: string; name: string; studentId?: string | null } }) => {
      if (!payload?.roomId || payload.roomId === roomId) {
        setRoom((prev) => prev ? {
          ...prev,
          host: payload.host
            ? { id: payload.host.id, name: payload.host.name, studentId: payload.host.studentId ?? null }
            : { id: payload.hostId || prev.host.id, name: prev.host.name, studentId: null },
        } : prev);
      }
    });

    const unsubRoomError = realtimeClient.on('room:error', (payload?: { message?: string }) => {
      if (payload?.message) {
        setMediaError(payload.message);
      }
    });

    const unsubJoined = realtimeClient.on('room:joined', (payload) => {
      setRoom(payload.room);
    });

    const unsubPeers = realtimeClient.on('room:peers', (payload: { peers: any[] }) => {
      const incoming = (payload.peers || []).filter((p) => p?.userId && p.userId !== user.id);
      setPeers((prev) => {
        const next = new Map<string, PeerState>();
        for (const p of incoming) {
          const existing = prev.get(p.userId);
          const stream = existing?.stream ?? webrtc.getRemoteStream(p.userId) ?? undefined;
          next.set(p.userId, { ...existing, ...p, stream });
        }
        return next;
      });
      for (const p of incoming) {
        void webrtc.initiatePeerConnection(p.userId);
      }
    });

    const unsubPeerJoined = realtimeClient.on('room:peer_joined', (p) => {
      if (!p?.userId || p.userId === user.id) return;
      setPeers((prev) => {
        const next = new Map(prev);
        const existing = next.get(p.userId);
        next.set(p.userId, {
          ...existing,
          ...p,
          stream: undefined,
          connectionState: 'connecting',
        });
        return next;
      });
      // Reset stale PeerConnection if this peer refreshed or rejoined
      void webrtc.resetPeerConnection(p.userId);
    });

    const unsubPeerLeft = realtimeClient.on('room:peer_left', (payload) => {
      webrtc.closePeer(payload.userId);
    });

    const unsubMediaUpdated = realtimeClient.on('media:updated', (payload) => {
      setPeers((prev) => {
        const next = new Map(prev);
        const p = next.get(payload.userId);
        if (p) {
          next.set(payload.userId, { ...p, isCamOn: payload.isCamOn, isMicOn: payload.isMicOn });
        }
        return next;
      });
    });

    const unsubTaskUpdated = realtimeClient.on('task:updated', (payload) => {
      setPeers((prev) => {
        const next = new Map(prev);
        const p = next.get(payload.userId);
        if (p) {
          next.set(payload.userId, { ...p, currentTask: payload.currentTask });
        }
        return next;
      });
    });

    const unsubPomoSync = realtimeClient.on('pomodoro:sync', (payload) => {
      setRoom((prev) => {
        if (!prev) return prev;
        return {
          ...prev,
          pomodoroState: payload.pomodoroState,
          timerEndsAt: payload.timerEndsAt,
        };
      });
    });

    const unsubChatReceived = realtimeClient.on('chat:room_received', (msg) => {
      setMessages((prev) => [...prev, msg]);
    });

    const unsubRoomClosed = realtimeClient.on('room:closed', (payload: { roomId?: string }) => {
      if (!payload?.roomId || payload.roomId === roomId) {
        hasLeftRef.current = true;
        webrtc.destroy();
        ambientSound.stop();
        onLeave();
      }
    });

    // Khởi tạo chế độ nghe-nhìn mặc định tắt cam/mic (sẽ xin quyền khi người dùng bấm bật)
    void webrtc.initLocalStream(false, false);

    // Tải cấu hình STUN/TURN trước khi gửi room:join để PeerConnection đầu tiên luôn có TURN relay
    const joinWithRtcConfig = async () => {
      try {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 2000);
        const res = await fetch('/api/v1/study-rooms/rtc-config', { credentials: 'include', signal: controller.signal });
        clearTimeout(timeout);
        if (!cancelled && res.ok) {
          const cfg = await res.json();
          if (Array.isArray(cfg?.iceServers) && cfg.iceServers.length > 0) {
            webrtc.setIceServers(cfg.iceServers);
          }
        }
      } catch {
        // Fallback safely to built-in STUN servers
      }

      if (cancelled || hasLeftRef.current) return;
      realtimeClient.send('room:join', {
        roomId,
        ...(passcodeRef.current ? { passcode: passcodeRef.current } : {}),
        currentTask: currentTaskRef.current,
        isCamOn: false,
        isMicOn: false,
      });
    };

    void joinWithRtcConfig();

    return () => {
      cancelled = true;
      if (!hasLeftRef.current) {
        hasLeftRef.current = true;
        realtimeClient.send('room:leave', { roomId });
      }
      unsubHostChanged();
      unsubLocalStream();
      unsubLocalMediaState();
      unsubRemoteStream();
      unsubPeerConnState();
      unsubPeerRemoved();
      unsubOpen();
      unsubRoomError();
      unsubJoined();
      unsubPeers();
      unsubPeerJoined();
      unsubPeerLeft();
      unsubMediaUpdated();
      unsubTaskUpdated();
      unsubPomoSync();
      unsubChatReceived();
      unsubRoomClosed();
      webrtc.destroy();
      webrtcRef.current = null;
      ambientSound.stop();
    };
  }, [roomId, user.id]);

  // Gắn local video stream vào thẻ <video> cục bộ
  useEffect(() => {
    const videoEl = localVideoRef.current;
    if (!videoEl) return;
    const hasLiveVideo = Boolean(
      isCamOn && localStream && localStream.getVideoTracks().some((track) => track.readyState === 'live'),
    );
    if (hasLiveVideo && localStream) {
      videoEl.srcObject = localStream;
      void videoEl.play().catch(() => {});
    } else {
      videoEl.srcObject = null;
    }
  }, [isCamOn, localStream]);

  // Đo âm lượng micro cục bộ để hiển thị phản hồi trực quan khi nói
  useEffect(() => {
    const audioTrack = localStream?.getAudioTracks().find((track) => track.readyState === 'live');
    if (!isMicOn || !audioTrack || typeof window === 'undefined') {
      setIsLocalSpeaking(false);
      return;
    }

    const AudioContextClass = window.AudioContext || (window as any).webkitAudioContext;
    if (!AudioContextClass) return;

    let cancelled = false;
    let rafId = 0;
    let ctx: AudioContext | null = null;
    let source: MediaStreamAudioSourceNode | null = null;

    try {
      ctx = new AudioContextClass();
      if (ctx.state === 'suspended') {
        void ctx.resume().catch(() => {});
      }
      source = ctx.createMediaStreamSource(new MediaStream([audioTrack]));
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 256;
      source.connect(analyser);
      const buffer = new Uint8Array(analyser.frequencyBinCount);

      const sample = () => {
        if (cancelled) return;
        analyser.getByteTimeDomainData(buffer);
        let sumSq = 0;
        for (let i = 0; i < buffer.length; i++) {
          const normalized = (buffer[i] - 128) / 128;
          sumSq += normalized * normalized;
        }
        const rms = Math.sqrt(sumSq / buffer.length);
        setIsLocalSpeaking(rms > 0.025);
        rafId = window.requestAnimationFrame(sample);
      };
      rafId = window.requestAnimationFrame(sample);
    } catch {
      setIsLocalSpeaking(false);
    }

    return () => {
      cancelled = true;
      if (rafId) window.cancelAnimationFrame(rafId);
      try {
        source?.disconnect();
      } catch {
        // Ignore disconnect errors on cleanup
      }
      if (ctx) {
        void ctx.close().catch(() => {});
      }
      setIsLocalSpeaking(false);
    };
  }, [isMicOn, localStream]);

  // Pomodoro timer ticker
  useEffect(() => {
    const timer = setInterval(() => {
      if (!room || room.pomodoroState === 'IDLE' || !room.timerEndsAt) {
        if (room) setTimeLeftSeconds(room.focusMinutes * 60);
        return;
      }

      const diff = Math.max(0, Math.round((new Date(room.timerEndsAt).getTime() - Date.now()) / 1000));
      setTimeLeftSeconds(diff);

      if (diff === 0) {
        playBellSound();
      }
    }, 1000);

    return () => clearInterval(timer);
  }, [room]);

  // Bật/tắt camera (xin quyền và khởi tạo track thực sự)
  const toggleCam = async () => {
    if (camBusy || !webrtcRef.current) return;
    const nextState = !isCamOnRef.current;
    setCamBusy(true);
    setMediaError(null);
    try {
      const result = await webrtcRef.current.setCameraEnabled(nextState);
      if (result.ok) {
        isCamOnRef.current = result.enabled;
        setIsCamOn(result.enabled);
        realtimeClient.send('media:toggle', {
          roomId,
          isCamOn: result.enabled,
          isMicOn: isMicOnRef.current,
        });
      } else {
        isCamOnRef.current = false;
        setIsCamOn(false);
        setMediaError(formatMediaError(result.errorCode, 'camera', t));
      }
    } finally {
      setCamBusy(false);
    }
  };

  // Bật/tắt micro (xin quyền và khởi tạo audio track thực sự)
  const toggleMic = async () => {
    if (micBusy || !webrtcRef.current) return;
    const nextState = !isMicOnRef.current;
    setMicBusy(true);
    setMediaError(null);
    try {
      const result = await webrtcRef.current.setMicrophoneEnabled(nextState);
      if (result.ok) {
        isMicOnRef.current = result.enabled;
        setIsMicOn(result.enabled);
        realtimeClient.send('media:toggle', {
          roomId,
          isCamOn: isCamOnRef.current,
          isMicOn: result.enabled,
        });
      } else {
        isMicOnRef.current = false;
        setIsMicOn(false);
        setMediaError(formatMediaError(result.errorCode, 'mic', t));
      }
    } finally {
      setMicBusy(false);
    }
  };

  // Bật/tắt tiếng mưa nền
  const toggleAmbient = () => {
    const active = ambientSound.toggle();
    setIsAmbientOn(active);
  };

  // Cập nhật task mục tiêu
  const saveTask = (e: React.FormEvent) => {
    e.preventDefault();
    setIsEditingTask(false);
    realtimeClient.send('task:update', { roomId, currentTask });
  };

  // Pomodoro Actions dành cho Host
  const handlePomoAction = (action: 'start_focus' | 'start_break' | 'reset') => {
    realtimeClient.send('pomodoro:action', { roomId, action });
  };

  // Gửi tin nhắn trong phòng
  const handleSendRoomChat = (e?: React.FormEvent, directContent?: string) => {
    if (e) e.preventDefault();
    const content = (directContent || chatInput).trim();
    if (!content) return;

    realtimeClient.send('chat:room_send', { roomId, content });
    if (!directContent) setChatInput('');
  };

  // Rời phòng
  const handleLeaveRoom = () => {
    if (!hasLeftRef.current) {
      hasLeftRef.current = true;
      realtimeClient.send('room:leave', { roomId });
    }
    webrtcRef.current?.destroy();
    ambientSound.stop();
    onLeave();
  };

  // Mời sinh viên qua MSSV
  const handleSendInvite = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!inviteStudentId.trim()) return;

    try {
      const res = await fetch(`/api/v1/study-rooms/${roomId}/invite`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ targetStudentId: inviteStudentId.trim() }),
      });

      if (res.ok) {
        setInviteFeedback(t('Đã gửi lời mời thành công!', 'Invite sent successfully!'));
        setInviteStudentId('');
        setTimeout(() => {
          setInviteModalOpen(false);
          setInviteFeedback('');
        }, 1500);
      } else {
        const err = await res.json();
        setInviteFeedback(err.error?.message || t('Lỗi khi gửi lời mời', 'Failed to send invite'));
      }
    } catch {
      setInviteFeedback(t('Không thể kết nối đến máy chủ', 'Server error'));
    }
  };

  const effectiveHost = room?.host || initialMeta?.host;
  const isHost = Boolean(effectiveHost?.id && effectiveHost.id === user.id);
  const minutes = Math.floor(timeLeftSeconds / 60);
  const seconds = timeLeftSeconds % 60;
  const timeFormatted = `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;

  const peerList = Array.from(peers.values());
  const totalCount = peerList.length + 1; // + local user

  return (
    <div className="focus-space">
      {/* Top Header */}
      <header className="focus-header">
        <div className="focus-header-info">
          <h2>
            <Users size={18} style={{ color: '#38bdf8' }} />
            {room?.title || initialMeta?.title || t('Phòng học trực tuyến', 'Study Room')}
          </h2>
          <p>
            {isHost
              ? t('Bạn là Chủ phòng (Host)', 'You are the Host')
              : `${t('Chủ phòng:', 'Host:')} ${effectiveHost?.name || t('Đang tải…', 'Loading…')}`}
            {(room?.description || initialMeta?.description) && ` · ${room?.description || initialMeta?.description}`}
          </p>
        </div>

        {/* Central Pomodoro Widget */}
        <div className="pomodoro-banner">
          <span
            className={`pomodoro-mode-badge ${
              room?.pomodoroState === 'FOCUS' ? 'focus' : room?.pomodoroState === 'BREAK' ? 'break' : 'idle'
            }`}
          >
            {room?.pomodoroState === 'FOCUS'
              ? t('KÍP TẬP TRUNG', 'FOCUS SESSION')
              : room?.pomodoroState === 'BREAK'
              ? t('GIỜ NGHỈ', 'BREAK')
              : t('SẴN SÀNG', 'READY')}
          </span>
          <span className="pomodoro-timer">{timeFormatted}</span>

          {/* Điều khiển cho Host */}
          {isHost && (
            <div style={{ display: 'flex', gap: '6px' }}>
              {room?.pomodoroState === 'IDLE' ? (
                <button
                  className="icon-button"
                  style={{ color: '#38bdf8' }}
                  onClick={() => handlePomoAction('start_focus')}
                  title={t('Bắt đầu kíp tập trung', 'Start Focus')}
                >
                  <Play size={16} />
                </button>
              ) : (
                <>
                  <button
                    className="icon-button"
                    style={{ color: '#fbbf24' }}
                    onClick={() => handlePomoAction('start_break')}
                    title={t('Bắt đầu giờ nghỉ', 'Start Break')}
                  >
                    <Coffee size={16} />
                  </button>
                  <button
                    className="icon-button"
                    style={{ color: '#94a3b8' }}
                    onClick={() => handlePomoAction('reset')}
                    title={t('Đặt lại Pomodoro', 'Reset Timer')}
                  >
                    <RotateCcw size={16} />
                  </button>
                </>
              )}
            </div>
          )}
        </div>

        {/* Actions bên phải */}
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
          {(isHost || user.role === 'ADMIN' || user.role === 'LECTURER') && (
            <button
              className="button button-quiet"
              style={{ fontSize: '12px', minHeight: '34px', background: 'rgba(255,255,255,0.08)', color: '#f8fafc', borderColor: 'transparent' }}
              onClick={() => setInviteModalOpen(true)}
            >
              <UserPlus size={15} />
              {t('Mời bạn theo MSSV', 'Invite Student')}
            </button>
          )}
          <button
            className="dock-btn danger"
            onClick={handleLeaveRoom}
            title={t('Rời phòng học', 'Leave Room')}
          >
            <LogOut size={16} />
            {t('Rời phòng', 'Leave')}
          </button>
        </div>
      </header>

      {/* Cảnh báo lỗi Camera / Micro hoặc âm thanh bị trình duyệt chặn */}
      {(mediaError || audioBlocked) && (
        <div className="focus-alerts-bar" role="status" aria-live="polite">
          {mediaError && (
            <div className="focus-alert-banner error">
              <AlertCircle size={16} style={{ flexShrink: 0 }} />
              <span>{mediaError}</span>
              <button
                type="button"
                className="icon-button"
                style={{ color: '#fecaca', marginLeft: 'auto' }}
                onClick={() => setMediaError(null)}
                aria-label={t('Đóng thông báo', 'Dismiss alert')}
              >
                <X size={15} />
              </button>
            </div>
          )}
          {audioBlocked && (
            <div className="focus-alert-banner info">
              <Volume2 size={16} style={{ flexShrink: 0 }} />
              <span>{t('Trình duyệt đang tạm tắt tự động phát âm thanh của bạn học.', 'Browser paused autoplay for peer audio.')}</span>
              <button
                type="button"
                className="button button-primary"
                style={{ fontSize: '12px', minHeight: '28px', padding: '0 12px', marginLeft: 'auto' }}
                onClick={() => {
                  setAudioBlocked(false);
                  setAudioUnlockTick((n) => n + 1);
                }}
              >
                {t('Bật âm thanh phòng', 'Enable Room Audio')}
              </button>
            </div>
          )}
        </div>
      )}

      {/* Main Focus Area (Video Grid + Optional Chat Drawer) */}
      <div className="focus-content">
        <div className={`peers-grid count-${Math.min(totalCount, 8)}`}>
          {/* Card của người dùng hiện tại (Local) */}
          <div className={`peer-card ${isLocalSpeaking ? 'speaking' : ''}`}>
            <video
              ref={localVideoRef}
              autoPlay
              playsInline
              muted
              className="peer-video peer-video-local"
              style={{ display: isCamOn ? 'block' : 'none' }}
            />
            {!isCamOn && (
              <div className="peer-avatar-fallback">
                <div className={`peer-avatar-circle ${isLocalSpeaking ? 'speaking' : ''}`}>
                  {user.name.charAt(0).toUpperCase()}
                </div>
              </div>
            )}
            <div className="peer-info-overlay">
              <div>
                <div className="peer-name-tag">
                  {user.name} ({t('Bạn', 'You')})
                  {isMicOn ? <Mic size={14} style={{ color: '#4ade80' }} /> : <MicOff size={14} style={{ color: '#ef4444' }} />}
                </div>
                {isEditingTask ? (
                  <form onSubmit={saveTask} style={{ display: 'flex', gap: '4px', marginTop: '4px' }}>
                    <input
                      type="text"
                      className="room-chat-input"
                      style={{ padding: '2px 6px', fontSize: '11px', height: '24px' }}
                      value={currentTask}
                      onChange={(e) => setCurrentTask(e.target.value)}
                      autoFocus
                    />
                    <button type="submit" className="icon-button" style={{ minWidth: '24px', minHeight: '24px', color: '#4ade80' }}>
                      <Check size={14} />
                    </button>
                  </form>
                ) : (
                  <div
                    className="peer-task-badge"
                    onClick={() => setIsEditingTask(true)}
                    style={{ cursor: 'pointer' }}
                    title={t('Bấm để đổi mục tiêu', 'Click to edit task')}
                  >
                    🎯 {currentTask} <Edit2 size={10} style={{ display: 'inline', marginLeft: '4px' }} />
                  </div>
                )}
              </div>
            </div>
          </div>

          {/* Cards của các bạn sinh viên khác trong phòng */}
          {peerList.map((peer) => (
            <PeerVideoCard
              key={peer.userId}
              peer={peer}
              t={t}
              audioUnlockTick={audioUnlockTick}
              onAudioBlocked={() => setAudioBlocked(true)}
              onAudioUnlocked={() => setAudioBlocked(false)}
              onReconnect={() => void webrtcRef.current?.reconnectPeer(peer.userId)}
            />
          ))}
        </div>

        {/* Khung chat nội bộ trong phòng (Drawer) */}
        {chatDrawerOpen && (
          <aside className="room-chat-drawer">
            <div className="room-chat-header">
              <span style={{ fontSize: '13px', fontWeight: 650, display: 'flex', alignItems: 'center', gap: '6px' }}>
                <MessageSquare size={16} /> {t('Trò chuyện trong phòng', 'Room Chat')}
              </span>
              <button className="icon-button" style={{ color: '#94a3b8' }} onClick={() => setChatDrawerOpen(false)}>
                <X size={16} />
              </button>
            </div>

            <div className="room-chat-list">
              {messages.length === 0 ? (
                <div style={{ textAlign: 'center', color: '#64748b', fontSize: '12px', margin: 'auto 0' }}>
                  {t('Gửi tin nhắn hoặc động viên bạn học cùng phòng!', 'Send a message or encourage your study mates!')}
                </div>
              ) : (
                messages.map((m) => (
                  <div key={m.id} className="room-chat-msg">
                    <span className="room-chat-sender">{m.senderName}</span>
                    <span className="room-chat-text">{m.content}</span>
                  </div>
                ))
              )}
            </div>

            {/* Quick reaction pills */}
            <div className="room-chat-pills">
              {['💪 Cố lên!', '☕ Nghỉ tí nào!', '🔥 Tập trung cao độ!'].map((pill) => (
                <button
                  key={pill}
                  type="button"
                  className="room-reaction-pill"
                  onClick={() => handleSendRoomChat(undefined, pill)}
                >
                  {pill}
                </button>
              ))}
            </div>

            <form className="room-chat-input-row" onSubmit={handleSendRoomChat}>
              <input
                type="text"
                className="room-chat-input"
                placeholder={t('Nhập tin nhắn…', 'Type message…')}
                value={chatInput}
                onChange={(e) => setChatInput(e.target.value)}
              />
              <button
                type="submit"
                className="icon-button"
                style={{ background: '#2563eb', color: '#fff', borderRadius: '8px' }}
                disabled={!chatInput.trim()}
              >
                <Send size={15} />
              </button>
            </form>
          </aside>
        )}
      </div>

      {/* Floating Bottom Dock */}
      <footer className="focus-dock">
        <div className="dock-controls">
          <button
            type="button"
            className={`dock-btn ${isMicOn ? 'active' : 'off'} ${isLocalSpeaking ? 'speaking' : ''}`}
            onClick={() => void toggleMic()}
            disabled={micBusy}
            aria-pressed={isMicOn}
            aria-label={isMicOn ? t('Tắt micro', 'Mute microphone') : t('Bật micro', 'Unmute microphone')}
            title={isMicOn ? t('Tắt micro', 'Mute') : t('Bật micro', 'Unmute')}
          >
            {isMicOn ? <Mic size={20} /> : <MicOff size={20} />}
          </button>

          <button
            type="button"
            className={`dock-btn ${isCamOn ? 'active' : 'off'}`}
            onClick={() => void toggleCam()}
            disabled={camBusy}
            aria-pressed={isCamOn}
            aria-label={isCamOn ? t('Tắt camera', 'Turn off camera') : t('Bật camera', 'Turn on camera')}
            title={isCamOn ? t('Tắt camera', 'Stop Video') : t('Bật camera', 'Start Video')}
          >
            {isCamOn ? <Video size={20} /> : <VideoOff size={20} />}
          </button>

          <button
            type="button"
            className={`dock-btn ${isAmbientOn ? 'active' : ''}`}
            onClick={toggleAmbient}
            aria-pressed={isAmbientOn}
            aria-label={isAmbientOn ? t('Tắt tiếng mưa nền', 'Stop Rain Sound') : t('Bật tiếng mưa nhẹ tăng tập trung', 'Gentle Rain Noise')}
            title={isAmbientOn ? t('Tắt tiếng mưa nền', 'Stop Rain Sound') : t('Bật tiếng mưa nhẹ tăng tập trung', 'Gentle Rain Noise')}
          >
            <CloudRain size={20} />
          </button>
        </div>

        {/* Current task preview in dock */}
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', color: '#94a3b8', fontSize: '12px' }}>
          <Target size={15} style={{ color: '#38bdf8' }} aria-hidden="true" />
          <span>{t('Mục tiêu hiện tại:', 'Target:')} <strong style={{ color: '#f8fafc' }}>{currentTask}</strong></span>
        </div>

        <div className="dock-controls">
          <button
            className={`dock-btn ${chatDrawerOpen ? 'active' : ''}`}
            onClick={() => setChatDrawerOpen(!chatDrawerOpen)}
            title={t('Mở khung trò chuyện', 'Toggle Chat')}
          >
            <MessageSquare size={20} />
          </button>
        </div>
      </footer>

      {/* Modal Mời sinh viên qua MSSV */}
      {inviteModalOpen && (
        <div className="modal-backdrop" onClick={() => setInviteModalOpen(false)}>
          <div className="modal" style={{ maxWidth: '420px' }} onClick={(e) => e.stopPropagation()}>
            <div className="modal-heading">
              <div>
                <h2>{t('Mời sinh viên vào phòng', 'Invite Student')}</h2>
                <p>{t('Nhập mã sinh viên (MSSV) của bạn học để gửi lời mời trực tiếp.', 'Enter student ID to send invite.')}</p>
              </div>
              <button className="icon-button" onClick={() => setInviteModalOpen(false)}><X size={18} /></button>
            </div>
            <form className="form-stack" onSubmit={handleSendInvite}>
              {inviteFeedback && (
                <div className={`callout ${inviteFeedback.includes('thành công') ? 'green' : 'callout-amber'}`}>
                  {inviteFeedback}
                </div>
              )}
              <label className="field">
                <span>{t('Mã sinh viên (MSSV) *', 'Student ID *')}</span>
                <input
                  type="text"
                  placeholder={t('Ví dụ: 3120224099', 'e.g. 3120224099')}
                  value={inviteStudentId}
                  onChange={(e) => setInviteStudentId(e.target.value)}
                  autoFocus
                  required
                />
              </label>
              <div className="form-footer">
                <button type="button" className="button button-quiet" onClick={() => setInviteModalOpen(false)}>
                  {t('Đóng', 'Close')}
                </button>
                <button type="submit" className="button button-primary" disabled={!inviteStudentId.trim()}>
                  <UserPlus size={16} />
                  {t('Gửi lời mời', 'Send Invite')}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * Hiển thị video / avatar và phát âm thanh của từng bạn học trong phòng
 */
function PeerVideoCard({
  peer,
  t,
  audioUnlockTick,
  onAudioBlocked,
  onAudioUnlocked,
  onReconnect,
}: {
  peer: PeerState;
  t: Translate;
  audioUnlockTick: number;
  onAudioBlocked: () => void;
  onAudioUnlocked: () => void;
  onReconnect: () => void;
}) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const audioRef = useRef<HTMLAudioElement>(null);
  const lastVideoTrackIdsRef = useRef('');
  const lastAudioTrackIdsRef = useRef('');
  const [hasDecodedFrame, setHasDecodedFrame] = useState(false);

  const liveVideoTracks = peer.stream
    ? peer.stream.getVideoTracks().filter((track) => track.readyState === 'live')
    : [];
  const videoTrackIds = liveVideoTracks.map((track) => track.id).join(',');
  const hasLiveVideo = Boolean(peer.isCamOn && liveVideoTracks.length > 0);

  useEffect(() => {
    const videoEl = videoRef.current;
    if (!videoEl) return;

    if (!hasLiveVideo) {
      lastVideoTrackIdsRef.current = '';
      setHasDecodedFrame(false);
      if (videoEl.srcObject) {
        videoEl.srcObject = null;
      }
      return;
    }

    // Only replace srcObject when video track IDs actually change so incoming audio never resets video to black
    if (lastVideoTrackIdsRef.current !== videoTrackIds) {
      lastVideoTrackIdsRef.current = videoTrackIds;
      setHasDecodedFrame(false);
      videoEl.srcObject = new MediaStream(liveVideoTracks);
    }

    const tryPlay = () => {
      if (videoEl.videoWidth > 0 && videoEl.videoHeight > 0) {
        setHasDecodedFrame(true);
      }
      void videoEl.play().catch(() => {});
    };

    tryPlay();

    const handleFrameReady = () => {
      if (videoEl.videoWidth > 0 && videoEl.videoHeight > 0) {
        setHasDecodedFrame(true);
      }
    };

    videoEl.addEventListener('loadeddata', handleFrameReady);
    videoEl.addEventListener('playing', handleFrameReady);
    videoEl.addEventListener('resize', handleFrameReady);
    videoEl.addEventListener('loadedmetadata', tryPlay);

    for (const track of liveVideoTracks) {
      track.onunmute = tryPlay;
    }

    return () => {
      videoEl.removeEventListener('loadeddata', handleFrameReady);
      videoEl.removeEventListener('playing', handleFrameReady);
      videoEl.removeEventListener('resize', handleFrameReady);
      videoEl.removeEventListener('loadedmetadata', tryPlay);
      for (const track of liveVideoTracks) {
        if (track.onunmute === tryPlay) {
          track.onunmute = null;
        }
      }
    };
  }, [hasLiveVideo, videoTrackIds]);

  const liveAudioTracks = peer.stream
    ? peer.stream.getAudioTracks().filter((track) => track.readyState === 'live')
    : [];
  const audioTrackIds = liveAudioTracks.map((track) => track.id).join(',');

  useEffect(() => {
    const audioEl = audioRef.current;
    if (!audioEl) return;

    if (liveAudioTracks.length === 0) {
      lastAudioTrackIdsRef.current = '';
      if (audioEl.srcObject) {
        audioEl.srcObject = null;
      }
      return;
    }

    if (lastAudioTrackIdsRef.current !== audioTrackIds) {
      lastAudioTrackIdsRef.current = audioTrackIds;
      audioEl.srcObject = new MediaStream(liveAudioTracks);
    }

    const playAudio = () => {
      audioEl
        .play()
        .then(() => {
          onAudioUnlocked();
        })
        .catch((err: any) => {
          if (err?.name === 'NotAllowedError') {
            onAudioBlocked();
          }
        });
    };

    playAudio();
    for (const track of liveAudioTracks) {
      track.onunmute = playAudio;
    }

    return () => {
      for (const track of liveAudioTracks) {
        if (track.onunmute === playAudio) {
          track.onunmute = null;
        }
      }
    };
  }, [audioTrackIds, audioUnlockTick]);

  const showVideo = hasLiveVideo && hasDecodedFrame;

  return (
    <div className="peer-card">
      <audio ref={audioRef} autoPlay playsInline />
      {/* Keep video rendered with opacity instead of display:none so Safari/macOS never suspends decoding */}
      <video
        ref={videoRef}
        autoPlay
        playsInline
        muted
        className="peer-video"
        style={{ opacity: showVideo ? 1 : 0, pointerEvents: 'none' }}
      />
      {!showVideo && (
        <div className="peer-avatar-fallback">
          <div className="peer-avatar-circle">
            {peer.name.charAt(0).toUpperCase()}
          </div>
          {peer.connectionState === 'failed' ? (
            <div className="peer-status-pill failed">
              <span>{t('Kết nối video đang bị chặn bởi mạng', 'Video connection blocked by network')}</span>
              <button type="button" className="peer-reconnect-btn" onClick={onReconnect}>
                {t('Thử lại', 'Retry')}
              </button>
            </div>
          ) : peer.isCamOn ? (
            <div className="peer-status-pill">
              <span>{t('Đang tải camera…', 'Loading camera…')}</span>
              <button type="button" className="peer-reconnect-btn" onClick={onReconnect}>
                {t('Kết nối lại', 'Reconnect')}
              </button>
            </div>
          ) : null}
        </div>
      )}
      <div className="peer-info-overlay">
        <div>
          <div className="peer-name-tag">
            {peer.name}
            {peer.isMicOn ? <Mic size={14} style={{ color: '#4ade80' }} /> : <MicOff size={14} style={{ color: '#ef4444' }} />}
          </div>
          {peer.currentTask && (
            <div className="peer-task-badge">
              🎯 {peer.currentTask}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
