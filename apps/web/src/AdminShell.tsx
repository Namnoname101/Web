import { useEffect, useState, type ReactNode } from 'react';
import {
  ClipboardList,
  DoorOpen,
  Eye,
  Gauge,
  LogOut,
  Menu,
  RefreshCw,
  Settings2,
  ShieldCheck,
  Users,
  X,
} from 'lucide-react';
import { SchedUedIcon } from './Logo';
import { formatDate } from './lib';
import type { Translate } from './components';
import type { Locale, User } from './types';
import type { AdminTab } from './AdminDashboard';
import './admin.css';

interface AdminShellProps {
  user: User;
  locale: Locale;
  t: Translate;
  activeTab: AdminTab;
  now: number;
  loading: boolean;
  busy: boolean;
  onTabChange: (tab: AdminTab) => void;
  onSwitchToStudentView: () => void;
  onRefresh: () => void;
  onLogout: () => void;
  onChooseLocale: (locale: Locale) => void;
  children: ReactNode;
}

const ADMIN_NAV: Array<{
  id: AdminTab;
  icon: typeof Gauge;
  label: [string, string];
}> = [
  { id: 'overview', icon: Gauge, label: ['Tổng quan & Broadcast', 'Overview & Broadcast'] },
  { id: 'users', icon: Users, label: ['Người dùng & Whitelist', 'Users & Whitelist'] },
  { id: 'rooms', icon: DoorOpen, label: ['Quản trị Phòng học', 'Study Rooms'] },
  { id: 'policy', icon: Settings2, label: ['Chính sách Hệ thống', 'System Policy'] },
  { id: 'audit', icon: ClipboardList, label: ['Nhật ký & Giao nhận', 'Audit & Deliveries'] },
];

export function AdminShell({
  user,
  locale,
  t,
  activeTab,
  now,
  loading,
  busy,
  onTabChange,
  onSwitchToStudentView,
  onRefresh,
  onLogout,
  onChooseLocale,
  children,
}: AdminShellProps) {
  const [menuOpen, setMenuOpen] = useState(false);
  const currentNav = ADMIN_NAV.find(item => item.id === activeTab) || ADMIN_NAV[0];

  useEffect(() => {
    const query = window.matchMedia('(max-width: 860px)');
    const sync = () => { if (!query.matches) setMenuOpen(false); };
    query.addEventListener('change', sync);
    return () => query.removeEventListener('change', sync);
  }, []);

  const handleSelect = (tab: AdminTab) => {
    onTabChange(tab);
    setMenuOpen(false);
  };

  return (
    <div className="admin-shell">
      {menuOpen && <div className="admin-shell-backdrop" onClick={() => setMenuOpen(false)} aria-hidden="true" />}

      <aside className={`admin-shell-sidebar ${menuOpen ? 'is-open' : ''}`} aria-label={t('Thanh điều hướng quản trị', 'Admin sidebar')}>
        <div className="admin-shell-brand">
          <div className="admin-shell-brand-mark">
            <SchedUedIcon size={22} />
          </div>
          <div className="admin-shell-brand-copy">
            <strong>Sched<span>UED</span></strong>
            <span className="admin-portal-pill">
              <ShieldCheck size={11} aria-hidden="true" />
              ADMIN PORTAL
            </span>
          </div>
          <button
            type="button"
            className="admin-shell-close"
            aria-label={t('Đóng menu', 'Close menu')}
            onClick={() => setMenuOpen(false)}
          >
            <X size={18} />
          </button>
        </div>

        <nav className="admin-shell-nav" aria-label={t('Điều hướng quản trị', 'Admin navigation')}>
          <span className="admin-shell-section-label">{t('QUẢN TRỊ HỆ THỐNG', 'SYSTEM GOVERNANCE')}</span>
          {ADMIN_NAV.map(item => {
            const Icon = item.icon;
            const active = activeTab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                className={`admin-shell-nav-item ${active ? 'is-active' : ''}`}
                aria-current={active ? 'page' : undefined}
                onClick={() => handleSelect(item.id)}
              >
                <Icon size={17} aria-hidden="true" />
                <span>{t(item.label[0], item.label[1])}</span>
              </button>
            );
          })}
        </nav>

        <div className="admin-shell-footer">
          <button
            type="button"
            className="admin-shell-preview-btn"
            onClick={() => {
              setMenuOpen(false);
              onSwitchToStudentView();
            }}
          >
            <Eye size={15} aria-hidden="true" />
            <span>{t('Xem giao diện Sinh viên', 'Preview Student UI')}</span>
          </button>

          <div className="admin-shell-user">
            <span className="admin-shell-avatar" aria-hidden="true">
              {(user.name || 'A').charAt(0).toUpperCase()}
            </span>
            <div className="admin-shell-user-info">
              <strong title={user.name}>{user.name}</strong>
              <small>{user.studentId || user.email}</small>
            </div>
            <button
              type="button"
              className="admin-shell-logout"
              onClick={onLogout}
              disabled={busy}
              aria-label={t('Đăng xuất', 'Sign out')}
              title={t('Đăng xuất', 'Sign out')}
            >
              <LogOut size={16} aria-hidden="true" />
            </button>
          </div>
        </div>
      </aside>

      <div className="admin-shell-workspace">
        <header className="admin-shell-topbar">
          <div className="admin-shell-topbar-left">
            <button
              type="button"
              className="icon-button admin-shell-menu-btn"
              onClick={() => setMenuOpen(true)}
              aria-label={t('Mở menu quản trị', 'Open admin menu')}
            >
              <Menu size={19} />
            </button>
            <div className="admin-shell-crumb">
              <span className="admin-shell-crumb-root">ADMIN PORTAL</span>
              <span aria-hidden="true">/</span>
              <strong>{t(currentNav.label[0], currentNav.label[1])}</strong>
            </div>
          </div>

          <div className="admin-shell-topbar-right">
            <span className="admin-shell-date">
              {formatDate(new Date(now), user.timezone, 'EEE, dd/MM/yyyy', locale)}
            </span>
            <button
              type="button"
              className="button button-quiet small-button"
              onClick={() => onChooseLocale(locale === 'vi' ? 'en' : 'vi')}
              aria-label={t('Đổi ngôn ngữ', 'Switch language')}
            >
              {locale.toUpperCase()}
            </button>
            <button
              type="button"
              className="icon-button"
              onClick={onRefresh}
              disabled={loading || busy}
              aria-label={t('Tải lại dữ liệu', 'Refresh data')}
              title={t('Tải lại dữ liệu', 'Refresh data')}
            >
              <RefreshCw size={16} className={loading ? 'spin' : ''} aria-hidden="true" />
            </button>
          </div>
        </header>

        <main id="main-content" className="admin-shell-main" tabIndex={-1}>
          <div className="admin-shell-content">
            {children}
          </div>
        </main>
      </div>
    </div>
  );
}
