import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  Cloud,
  CloudDownload,
  CloudUpload,
  LogOut,
  Palette,
  RefreshCw,
  User,
} from 'lucide-react';
import type {
  AuthMeResponse,
  AvatarValue,
  PaletteMode,
  SyncConflictSummary,
  SyncStatusData,
} from '@/types/hub';
import { api } from '@/api/client';
import { cn, formatTime } from '@/lib/utils';
import { getBrowserNotificationStatus } from '@/lib/mentions';
import { Modal } from '@/components/ui/Dialog';
import { Switch } from '@/components/ui/Switch';
import { AvatarPicker } from '@/components/AvatarPicker';

export interface UiPrefs {
  autoCollapseLong: boolean;
  soundNotify: boolean;
}

interface SettingsModalProps {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  authMeta: AuthMeResponse;
  palette: PaletteMode;
  onPaletteChange: (p: PaletteMode) => void;
  uiPrefs: UiPrefs;
  onUiPrefsChange: (next: UiPrefs) => void;
  onRefreshAuth: () => Promise<void>;
  onRefreshGroups: (restored?: boolean) => Promise<void>;
  onLogout: () => Promise<void>;
  onToast: (msg: string, tone?: 'info' | 'success' | 'error') => void;
}

type SettingsTab = 'profile' | 'sync' | 'appearance';

export function SettingsModal({
  open,
  onOpenChange,
  authMeta,
  palette,
  onPaletteChange,
  uiPrefs,
  onUiPrefsChange,
  onRefreshAuth,
  onRefreshGroups,
  onLogout,
  onToast,
}: SettingsModalProps) {
  const [tab, setTab] = useState<SettingsTab>('profile');

  // Profile fields
  const [name, setName] = useState('');
  const [remark, setRemark] = useState('');
  const [avatar, setAvatar] = useState<AvatarValue>({ type: 'preset', value: 'moss-calm' });
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [savingProfile, setSavingProfile] = useState(false);
  const [confirmLogout, setConfirmLogout] = useState(false);
  const [loggingOut, setLoggingOut] = useState(false);

  // Sync state
  const [syncStatus, setSyncStatus] = useState<SyncStatusData | null>(null);
  const [conflictSummary, setConflictSummary] = useState<SyncConflictSummary | null>(null);
  const [maxRetries, setMaxRetries] = useState(3);
  const [syncBusy, setSyncBusy] = useState(false);

  const [notifPerm, setNotifPerm] = useState<'unsupported' | 'default' | 'granted' | 'denied'>(
    getBrowserNotificationStatus,
  );

  useEffect(() => {
    if (!open) return;
    setNotifPerm(getBrowserNotificationStatus());
    setName(authMeta.account?.profile?.name || (authMeta.isOwner ? '群主' : ''));
    setRemark(authMeta.account?.profile?.remark || '');
    setAvatar(authMeta.account?.profile?.avatar || { type: 'preset', value: 'moss-calm' });
    setCurrentPassword('');
    setNewPassword('');
    setConfirmLogout(false);
    setLoggingOut(false);
  }, [open, authMeta]);

  useEffect(() => {
    setConfirmLogout(false);
  }, [tab]);

  const loadSync = useCallback(async () => {
    if (!authMeta.isInstanceOwner) return;
    setSyncBusy(true);
    try {
      const { status } = await api.getSyncStatus();
      setSyncStatus(status);
      setMaxRetries(typeof status.maxRetries === 'number' ? status.maxRetries : 3);
      if (status.conflict || status.mode === 'conflict_paused') {
        const c = await api.getSyncConflict();
        setConflictSummary(c.summary);
      } else {
        setConflictSummary(null);
      }
    } catch (err) {
      onToast(err instanceof Error ? err.message : '加载同步状态失败', 'error');
    } finally {
      setSyncBusy(false);
    }
  }, [authMeta.isInstanceOwner, onToast]);

  useEffect(() => {
    if (open && tab === 'sync' && authMeta.isInstanceOwner) {
      loadSync();
    }
  }, [open, tab, authMeta.isInstanceOwner, loadSync]);

  const handleSaveProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingProfile(true);
    try {
      await api.updateProfile({
        name: name.trim(),
        remark: remark.trim(),
        avatar,
        ...(newPassword ? { currentPassword, newPassword } : {}),
      });
      setCurrentPassword('');
      setNewPassword('');
      onToast('个人资料与头像已保存并同步全群', 'success');
      await onRefreshAuth();
      await onRefreshGroups();
    } catch (err) {
      onToast(err instanceof Error ? err.message : '保存资料失败', 'error');
    } finally {
      setSavingProfile(false);
    }
  };

  const handleManualPush = async () => {
    setSyncBusy(true);
    try {
      const res = await api.triggerSyncPush();
      setSyncStatus(res.status);
      onToast('已触发同步推送', 'success');
    } catch (err) {
      onToast(err instanceof Error ? err.message : '同步推送失败', 'error');
    } finally {
      setSyncBusy(false);
    }
  };

  const handleManualPull = async () => {
    setSyncBusy(true);
    try {
      const res = await api.triggerSyncPull();
      setSyncStatus(res.status);
      onToast('已从远端拉取恢复', 'success');
      await onRefreshGroups(true);
    } catch (err) {
      onToast(err instanceof Error ? err.message : '拉取失败', 'error');
    } finally {
      setSyncBusy(false);
    }
  };

  const handleSaveRetries = async () => {
    setSyncBusy(true);
    try {
      const res = await api.updateSyncConfig(maxRetries);
      setSyncStatus(res.status);
      onToast(`同步失败自动重试上限已设为 ${maxRetries} 次`, 'success');
    } catch (err) {
      onToast(err instanceof Error ? err.message : '更新重试设置失败', 'error');
    } finally {
      setSyncBusy(false);
    }
  };

  const handleResolveConflict = async (action: 'overwrite_remote' | 'overwrite_local' | 'keep_local_paused') => {
    if (!conflictSummary?.snapshotToken) return;
    setSyncBusy(true);
    try {
      const res = await api.resolveSyncConflict({
        action,
        snapshotToken: conflictSummary.snapshotToken,
      });
      setSyncStatus(res.status);
      setConflictSummary(null);
      onToast('同步冲突已按选定方案处理完成', 'success');
      await onRefreshGroups(action === 'overwrite_local');
    } catch (err) {
      onToast(err instanceof Error ? err.message : '冲突处理失败，请刷新重试', 'error');
      await loadSync();
    } finally {
      setSyncBusy(false);
    }
  };

  const navItems: Array<{ id: SettingsTab; label: string; icon: React.ReactNode; show: boolean }> = [
    { id: 'profile', label: '我的资料与头像', icon: <User className="h-4 w-4" />, show: true },
    { id: 'sync', label: '云端存储与备份', icon: <Cloud className="h-4 w-4" />, show: authMeta.isInstanceOwner },
    { id: 'appearance', label: '外观与交互', icon: <Palette className="h-4 w-4" />, show: true },
  ];

  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      title="偏好设置"
      hideHeader
      maxWidthClass="max-w-[780px]"
    >
      <div className="flex min-h-0 max-h-[calc(var(--app-vh,100dvh)-24px)] sm:min-h-[480px] sm:max-h-[82dvh] flex-col sm:flex-row">
        {/* Left Navigation Pane */}
        <div className="shrink-0 border-b sm:border-b-0 sm:border-r border-[var(--border-hairline)] bg-[var(--bg-subtle)]/55 p-3 sm:w-[210px]">
          <div className="flex items-center justify-between gap-2 px-2 pt-0.5 pb-2">
            <span className="text-[14.5px] font-semibold tracking-[-0.018em] text-[var(--text-primary)]">
              偏好设置
            </span>
            <button
              type="button"
              onClick={() => onOpenChange(false)}
              aria-label="关闭设置"
              className="flex sm:hidden h-7 w-7 items-center justify-center rounded-full text-[var(--text-tertiary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer"
            >
              ×
            </button>
          </div>
          <nav className="no-scrollbar flex sm:flex-col gap-1 overflow-x-auto">
            {navItems
              .filter((x) => x.show)
              .map((item) => (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setTab(item.id)}
                  className={cn(
                    'flex items-center gap-2 rounded-[12px] px-3 py-2 text-[13px] font-medium whitespace-nowrap transition-colors cursor-pointer',
                    tab === item.id
                      ? 'bg-[var(--bg-elevated)] text-[var(--accent)] shadow-xs ring-1 ring-[var(--border-hairline)]'
                      : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]',
                  )}
                >
                  {item.icon}
                  <span>{item.label}</span>
                </button>
              ))}
          </nav>
        </div>

        {/* Right Detail Pane */}
        <div className="min-w-0 flex-1 overflow-y-auto p-5 sm:p-6">
          {tab === 'profile' && (
            <div className="space-y-6">
              <form onSubmit={handleSaveProfile} className="space-y-5">
              <div>
                <h3 className="text-[16px] font-semibold">我的资料与头像</h3>
                <p className="mt-0.5 text-[12.5px] text-[var(--text-secondary)]">
                  修改昵称、备注或上传自定义头像后，将自动同步到你加入的所有协作群。
                </p>
              </div>

              {!authMeta.account ? (
                <div className="rounded-2xl border border-amber-500/25 bg-amber-500/8 p-4 text-[13px] text-[var(--text-secondary)]">
                  当前通过部署口令登录，尚未绑定正式账号。请先初始化账号密码后再编辑全局资料。
                </div>
              ) : (
                <>
                  <AvatarPicker value={avatar} onChange={setAvatar} onError={(m) => onToast(m, 'error')} />

                  <div className="grid gap-3 sm:grid-cols-2">
                    <label className="block">
                      <span className="text-[12px] font-medium text-[var(--text-secondary)]">显示昵称</span>
                      <input
                        type="text"
                        required
                        value={name}
                        onChange={(e) => setName(e.target.value)}
                        className="mt-1 w-full rounded-[12px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 py-2 text-[13.5px]"
                      />
                    </label>
                    <label className="block">
                      <span className="text-[12px] font-medium text-[var(--text-secondary)]">登录账号</span>
                      <input
                        type="text"
                        disabled
                        value={authMeta.account.username}
                        className="mt-1 w-full rounded-[12px] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-3 py-2 text-[13.5px] text-[var(--text-tertiary)]"
                      />
                    </label>
                  </div>

                  <label className="block">
                    <span className="text-[12px] font-medium text-[var(--text-secondary)]">全局分工备注</span>
                    <input
                      type="text"
                      value={remark}
                      onChange={(e) => setRemark(e.target.value)}
                      placeholder="例如：统筹多条主线与最终拍板"
                      className="mt-1 w-full rounded-[12px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 py-2 text-[13.5px]"
                    />
                  </label>

                  <div className="space-y-2.5 border-t border-[var(--border-hairline)] pt-4">
                    <div className="text-[12.5px] font-semibold text-[var(--text-secondary)]">修改登录密码（留空则不改）</div>
                    <div className="grid gap-3 sm:grid-cols-2">
                      <input
                        type="password"
                        value={currentPassword}
                        onChange={(e) => setCurrentPassword(e.target.value)}
                        placeholder="当前密码"
                        className="w-full rounded-[12px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 py-2 text-[13px]"
                      />
                      <input
                        type="password"
                        value={newPassword}
                        onChange={(e) => setNewPassword(e.target.value)}
                        placeholder="新密码（至少 6 位）"
                        className="w-full rounded-[12px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 py-2 text-[13px]"
                      />
                    </div>
                  </div>

                  <div className="flex justify-end gap-2 pt-2">
                    <button
                      type="button"
                      onClick={() => onOpenChange(false)}
                      className="rounded-full px-4 py-2 text-[13px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] cursor-pointer"
                    >
                      关闭
                    </button>
                    <button
                      type="submit"
                      disabled={savingProfile}
                      style={{ background: 'var(--cta-bg)', color: 'var(--cta-text)', boxShadow: 'var(--cta-shadow)' }}
                      className="rounded-full px-5 py-2 text-[13px] font-medium cursor-pointer disabled:opacity-50"
                    >
                      {savingProfile ? '保存中…' : '保存资料'}
                    </button>
                  </div>
                </>
              )}
              </form>

              <div className="border-t border-[var(--border-hairline)] pt-5">
                {!confirmLogout ? (
                  <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-[var(--border-hairline)] bg-[var(--bg-subtle)]/55 px-4 py-3">
                    <div className="min-w-0">
                      <div className="text-[13px] font-semibold text-[var(--text-primary)]">
                        退出当前登录
                      </div>
                      <div className="mt-0.5 text-[11.5px] text-[var(--text-tertiary)]">
                        {authMeta.account
                          ? `当前已登录账号：${authMeta.account.username}，退出后需重新输入密码登录`
                          : '当前为口令登录会话，退出后将返回登录页'}
                      </div>
                    </div>
                    <button
                      type="button"
                      data-testid="settings-logout-btn"
                      onClick={() => setConfirmLogout(true)}
                      className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-rose-500/25 bg-rose-500/8 px-3.5 py-1.5 text-[12.5px] font-medium text-rose-600 dark:text-rose-300 hover:bg-rose-500/15 transition-colors cursor-pointer"
                    >
                      <LogOut className="h-3.5 w-3.5" />
                      退出登录
                    </button>
                  </div>
                ) : (
                  <div
                    data-testid="settings-logout-confirm"
                    className="rounded-2xl border border-rose-500/30 bg-rose-500/[0.07] p-4"
                  >
                    <div className="flex items-start gap-2.5">
                      <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-500" />
                      <div className="min-w-0 flex-1">
                        <div className="text-[13.5px] font-semibold text-rose-700 dark:text-rose-200">
                          确认退出当前登录？
                        </div>
                        <p className="mt-0.5 text-[12px] text-[var(--text-secondary)]">
                          退出后将立即返回登录页，重新进入需要输入账号和密码。
                        </p>
                      </div>
                    </div>
                    <div className="mt-3 flex justify-end gap-2">
                      <button
                        type="button"
                        disabled={loggingOut}
                        onClick={() => setConfirmLogout(false)}
                        className="rounded-full px-3.5 py-1.5 text-[12.5px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] cursor-pointer disabled:opacity-50"
                      >
                        取消
                      </button>
                      <button
                        type="button"
                        data-testid="settings-logout-confirm-btn"
                        disabled={loggingOut}
                        onClick={async () => {
                          setLoggingOut(true);
                          try {
                            await onLogout();
                          } finally {
                            setLoggingOut(false);
                          }
                        }}
                        className="inline-flex items-center gap-1.5 rounded-full bg-rose-500 px-4 py-1.5 text-[12.5px] font-semibold text-white hover:bg-rose-600 transition-colors cursor-pointer disabled:opacity-50"
                      >
                        <LogOut className="h-3.5 w-3.5" />
                        {loggingOut ? '正在退出…' : '确认退出'}
                      </button>
                    </div>
                  </div>
                )}
              </div>
            </div>
          )}

          {tab === 'sync' && (
            <div className="space-y-5">
              <div className="flex items-start justify-between gap-3">
                <div>
                  <h3 className="text-[16px] font-semibold">存储与双向同步出口</h3>
                  <p className="mt-0.5 text-[12.5px] text-[var(--text-secondary)]">
                    支持本地存档、GitHub 私有仓或自定义 HTTP 同步网关，全程带首绑冲突保护。
                  </p>
                </div>
                <button
                  type="button"
                  disabled={syncBusy}
                  onClick={loadSync}
                  className="flex h-8 w-8 items-center justify-center rounded-full border border-[var(--border-subtle)] hover:bg-[var(--bg-hover)] cursor-pointer"
                  title="刷新状态"
                >
                  <RefreshCw className={cn('h-3.5 w-3.5', syncBusy && 'animate-spin')} />
                </button>
              </div>

              {syncStatus && (
                <div className="rounded-[18px] border border-[var(--border-hairline)] bg-[var(--bg-subtle)]/55 p-4 space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <div className="text-[14px] font-semibold text-[var(--text-primary)]">
                        {syncStatus.providerLabel || (syncStatus.enabled ? '云端备份同步' : '实例内置存储')}
                      </div>
                      <div className="mt-0.5 font-mono text-[12px] text-[var(--text-secondary)]">
                        {syncStatus.displayTarget || syncStatus.repo || '未配置外部备份仓库'}
                      </div>
                    </div>
                    <span
                      className={cn(
                        'rounded-full px-2.5 py-0.5 text-[11.5px] font-semibold',
                        syncStatus.conflict
                          ? 'bg-rose-500/14 text-rose-600 dark:text-rose-300'
                          : syncStatus.enabled
                            ? 'bg-emerald-500/12 text-emerald-600 dark:text-emerald-300'
                            : 'bg-[var(--bg-elevated)] text-[var(--text-secondary)]',
                      )}
                    >
                      {syncStatus.conflict
                        ? '首绑冲突暂停'
                        : syncStatus.syncing
                          ? '同步中…'
                          : syncStatus.enabled
                            ? '云端备份已启用'
                            : '未配置外部备份'}
                    </span>
                  </div>

                  <div className="grid grid-cols-2 gap-2 text-[12px] text-[var(--text-secondary)]">
                    <div>最近同步：{syncStatus.lastSyncedAt ? formatTime(syncStatus.lastSyncedAt) : '尚未同步'}</div>
                    <div>连续失败：{syncStatus.consecutiveFailures || 0} 次</div>
                  </div>

                  {syncStatus.lastError && (
                    <div className="rounded-xl bg-rose-500/10 px-3 py-2 text-[12px] text-rose-600 dark:text-rose-300">
                      {syncStatus.lastError}
                    </div>
                  )}

                  {syncStatus.enabled && !syncStatus.conflict && (
                    <div className="flex flex-wrap items-center gap-2 pt-1">
                      <button
                        type="button"
                        disabled={syncBusy}
                        onClick={handleManualPush}
                        style={{ background: 'var(--cta-bg)', color: 'var(--cta-text)' }}
                        className="inline-flex items-center gap-1.5 rounded-full px-4 py-1.5 text-[12.5px] font-medium cursor-pointer disabled:opacity-50"
                      >
                        <CloudUpload className="h-3.5 w-3.5" />
                        立即推送到远端
                      </button>
                      <button
                        type="button"
                        disabled={syncBusy}
                        onClick={handleManualPull}
                        className="inline-flex items-center gap-1.5 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-4 py-1.5 text-[12.5px] font-medium hover:border-[var(--accent)] cursor-pointer disabled:opacity-50"
                      >
                        <CloudDownload className="h-3.5 w-3.5" />
                        从远端拉取恢复
                      </button>
                    </div>
                  )}
                </div>
              )}

              {/* First-Bind Dual-Sided Conflict Resolver */}
              {conflictSummary && (
                <div className="rounded-[18px] border border-amber-500/35 bg-amber-500/[0.08] p-4 space-y-3">
                  <div className="flex items-center gap-2 text-[13.5px] font-semibold text-amber-700 dark:text-amber-300">
                    <AlertTriangle className="h-4 w-4" />
                    检测到首次绑定双边都有数据，已自动暂停写入保护
                  </div>
                  <div className="grid gap-2.5 sm:grid-cols-2 text-[12px]">
                    <div className="rounded-xl bg-[var(--bg-elevated)] p-3 border border-[var(--border-hairline)]">
                      <div className="font-semibold">本机存档</div>
                      <div className="mt-1 text-[var(--text-secondary)]">
                        {conflictSummary.local?.groupCount ?? 0} 个群 · {conflictSummary.local?.messageCount ?? 0} 条消息 · {conflictSummary.local?.accountCount ?? 0} 个账号
                      </div>
                    </div>
                    <div className="rounded-xl bg-[var(--bg-elevated)] p-3 border border-[var(--border-hairline)]">
                      <div className="font-semibold">远端存档</div>
                      <div className="mt-1 text-[var(--text-secondary)]">
                        {conflictSummary.remote?.groupCount ?? 0} 个群 · {conflictSummary.remote?.messageCount ?? 0} 条消息 · {conflictSummary.remote?.accountCount ?? 0} 个账号
                      </div>
                    </div>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <button
                      type="button"
                      disabled={syncBusy}
                      onClick={() => handleResolveConflict('overwrite_remote')}
                      className="rounded-full bg-[var(--accent)] px-3.5 py-1.5 text-[12px] font-medium text-white cursor-pointer"
                    >
                      以本机为准覆盖远端
                    </button>
                    <button
                      type="button"
                      disabled={syncBusy}
                      onClick={() => handleResolveConflict('overwrite_local')}
                      className="rounded-full border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3.5 py-1.5 text-[12px] font-medium cursor-pointer"
                    >
                      以远端为准覆盖本机
                    </button>
                    <button
                      type="button"
                      disabled={syncBusy}
                      onClick={() => handleResolveConflict('keep_local_paused')}
                      className="rounded-full px-3 py-1.5 text-[12px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] cursor-pointer"
                    >
                      暂不覆盖（保持本地运行）
                    </button>
                  </div>
                </div>
              )}

              {/* Retry Limit Config */}
              {syncStatus?.enabled && (
                <div className="flex flex-wrap items-center justify-between gap-3 rounded-[16px] border border-[var(--border-hairline)] bg-[var(--bg-subtle)]/45 p-3.5">
                  <div>
                    <div className="text-[13px] font-medium">失败自动重试上限</div>
                    <div className="text-[11.5px] text-[var(--text-tertiary)]">范围 0–10 次，超限后暂停自动推送</div>
                  </div>
                  <div className="flex items-center gap-2">
                    <input
                      type="number"
                      min={0}
                      max={10}
                      value={maxRetries}
                      onChange={(e) => setMaxRetries(Math.max(0, Math.min(10, Number(e.target.value) || 0)))}
                      className="w-16 rounded-[10px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-1 text-center text-[13px]"
                    />
                    <button
                      type="button"
                      disabled={syncBusy}
                      onClick={handleSaveRetries}
                      className="rounded-full border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-1 text-[12px] font-medium hover:border-[var(--accent)] cursor-pointer"
                    >
                      保存
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}

          {tab === 'appearance' && (
            <div className="space-y-5">
              <div>
                <h3 className="text-[16px] font-semibold">外观与液态玻璃交互</h3>
                <p className="mt-0.5 text-[12.5px] text-[var(--text-secondary)]">
                  三种苹果级调色板与可拖拽折射微交互，设置保存在当前浏览器。
                </p>
              </div>

              <div className="grid gap-3 sm:grid-cols-3">
                {(
                  [
                    {
                      id: 'glass',
                      name: '液态玻璃',
                      desc: '珠光天际渐层 + 悬浮磨砂玻璃',
                      swatch: 'linear-gradient(145deg, #d7ecff 0%, #f4f7fc 55%, #dce5ff 100%)',
                    },
                    {
                      id: 'studio',
                      name: '纯白 Studio',
                      desc: '极简苹果钛银白，零色偏',
                      swatch: 'linear-gradient(145deg, #ffffff 0%, #f2f2f7 100%)',
                    },
                    {
                      id: 'midnight',
                      name: '深空暗夜',
                      desc: '深邃曜石黑 + 蓝宝石折射',
                      swatch: 'linear-gradient(145deg, #0b1222 0%, #141724 60%, #1d2642 100%)',
                    },
                  ] as const
                ).map((item) => {
                  const active = palette === item.id;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => onPaletteChange(item.id)}
                      className={cn(
                        'rounded-[16px] border p-3 text-left transition-all cursor-pointer',
                        active
                          ? 'border-[var(--accent)] ring-2 ring-[var(--accent-soft)] bg-[var(--bg-subtle)]'
                          : 'border-[var(--border-hairline)] hover:border-[var(--border-subtle)]',
                      )}
                    >
                      <div
                        style={{ background: item.swatch }}
                        className="h-14 w-full rounded-[11px] border border-black/10 dark:border-white/10"
                      />
                      <div className="mt-2.5 text-[13px] font-semibold text-[var(--text-primary)]">{item.name}</div>
                      <div className="mt-0.5 text-[11px] text-[var(--text-tertiary)]">{item.desc}</div>
                    </button>
                  );
                })}
              </div>

              <div className="space-y-3 border-t border-[var(--border-hairline)] pt-4">
                <div className="flex items-center justify-between gap-3">
                  <div>
                    <div className="text-[13.5px] font-medium">超长消息自动折叠</div>
                    <div className="text-[11.5px] text-[var(--text-tertiary)]">超过 276px 的长汇报自动柔化折叠，保留一键展开</div>
                  </div>
                  <Switch
                    checked={uiPrefs.autoCollapseLong}
                    onCheckedChange={(v) => onUiPrefsChange({ ...uiPrefs, autoCollapseLong: v })}
                    ariaLabel="超长消息自动折叠"
                  />
                </div>
                <div className="flex items-center justify-between gap-3">
                  <div>
                    <div className="text-[13.5px] font-medium">被 @ 时播放轻提示音</div>
                    <div className="text-[11.5px] text-[var(--text-tertiary)]">当有人在当前群或其他群 @你 或回复你时轻声提示</div>
                  </div>
                  <Switch
                    checked={uiPrefs.soundNotify}
                    onCheckedChange={(v) => onUiPrefsChange({ ...uiPrefs, soundNotify: v })}
                    ariaLabel="被 @ 时播放轻提示音"
                  />
                </div>
                <div className="flex items-center justify-between gap-3">
                  <div>
                    <div className="text-[13.5px] font-medium">浏览器后台桌面通知</div>
                    <div className="text-[11.5px] text-[var(--text-tertiary)]">
                      {notifPerm === 'granted'
                        ? '已授权：切到其他标签页时收到 @你 会弹出系统通知，点击直达消息'
                        : notifPerm === 'denied'
                          ? '已被浏览器拦截，请在地址栏左侧站点权限中手动允许通知'
                          : notifPerm === 'unsupported'
                            ? '当前浏览器环境不支持系统桌面通知'
                            : '授权后在后台标签页也能收到有人 @你 的系统弹窗提醒'}
                    </div>
                  </div>
                  {notifPerm === 'granted' ? (
                    <span className="shrink-0 rounded-full bg-emerald-500/14 px-2.5 py-1 text-[11.5px] font-semibold text-emerald-600 dark:text-emerald-300">
                      已开启
                    </span>
                  ) : notifPerm === 'default' ? (
                    <button
                      type="button"
                      onClick={async () => {
                        try {
                          const res = await window.Notification.requestPermission();
                          setNotifPerm(res);
                          if (res === 'granted') onToast('已开启浏览器桌面通知', 'success');
                          else onToast('未授予通知权限', 'info');
                        } catch {
                          onToast('请求通知权限失败', 'error');
                        }
                      }}
                      className="shrink-0 rounded-full bg-[var(--accent-soft)] px-3 py-1 text-[12px] font-medium text-[var(--accent)] hover:opacity-90 cursor-pointer"
                    >
                      开启通知
                    </button>
                  ) : (
                    <span className="shrink-0 rounded-full bg-[var(--bg-subtle)] px-2.5 py-1 text-[11.5px] text-[var(--text-tertiary)]">
                      {notifPerm === 'denied' ? '已拦截' : '不支持'}
                    </span>
                  )}
                </div>
              </div>
            </div>
          )}
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-hairline)] pt-3 text-[11.5px] text-[var(--text-tertiary)]">
          <span>
            Powered by{' '}
            <a
              href="https://github.com/YONAGIE/agent-atelier-hub"
              target="_blank"
              rel="noopener noreferrer"
              className="font-medium text-[var(--text-secondary)] underline decoration-[var(--border-subtle)] underline-offset-2 hover:text-[var(--accent)]"
            >
              Agent Atelier Hub
            </a>
            {' · Open Source by YONAGIE'}
          </span>
          <span className="rounded-full bg-[var(--bg-subtle)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--text-secondary)]">
            Apache-2.0
          </span>
        </div>
      </div>
    </Modal>
  );
}
