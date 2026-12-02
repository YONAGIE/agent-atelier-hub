import React, { useEffect, useState } from 'react';
import { motion } from 'motion/react';
import { ArrowRight, KeyRound, Lock, ShieldCheck, Sparkles, UserPlus } from 'lucide-react';
import type { AuthMeResponse, AvatarValue, PaletteMode } from '@/types/hub';
import { api } from '@/api/client';
import { APPLE_EASE, cn } from '@/lib/utils';
import { LiquidGlassSegmented } from '@/components/ui/LiquidGlassSegmented';
import { AvatarPicker } from '@/components/AvatarPicker';

interface AuthScreenProps {
  authMeta: AuthMeResponse;
  palette: PaletteMode;
  onPaletteChange: (p: PaletteMode) => void;
  onAuthenticated: (opts?: { joinedGroupId?: string; joinedGroupName?: string; showInviteStep?: boolean }) => void;
  onToast: (msg: string, tone?: 'info' | 'success' | 'error') => void;
}

export function AuthScreen({
  authMeta,
  palette,
  onPaletteChange,
  onAuthenticated,
  onToast,
}: AuthScreenProps) {
  const params = new URLSearchParams(window.location.search);
  const joinCode = (params.get('join') || '').trim().toUpperCase();
  const resetCode = (params.get('reset') || '').trim().toUpperCase();

  // Default login tab: account if owner account exists, else passcode (or bootstrap if localBootstrapAvailable)
  const [loginMode, setLoginMode] = useState<'account' | 'passcode'>(
    authMeta.hasOwnerAccount || !authMeta.legacyPasscodeEnabled ? 'account' : 'passcode',
  );
  const [joinMode, setJoinMode] = useState<'register' | 'login'>('register');

  // Login fields
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [passcode, setPasscode] = useState('');

  // Bootstrap / Register fields
  const [displayName, setDisplayName] = useState(authMeta.localBootstrapAvailable ? '群主' : '');
  const [remark, setRemark] = useState(authMeta.localBootstrapAvailable ? '统筹多条主线与最终拍板' : '');
  const [avatar, setAvatar] = useState<AvatarValue>({ type: 'preset', value: 'moss-calm' });
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');

  const [inviteInfo, setInviteInfo] = useState<{
    groupName: string;
    groupDescription?: string;
    isGroupAdmin: boolean;
  } | null>(null);
  const [inviteError, setInviteError] = useState<string | null>(null);
  const [inviteLoading, setInviteLoading] = useState(Boolean(joinCode));

  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!joinCode) return;
    let active = true;
    setInviteLoading(true);
    setInviteError(null);
    api
      .peekHumanInvite(joinCode)
      .then((res) => {
        if (!active) return;
        setInviteInfo({
          groupName: res.groupName,
          groupDescription: res.groupDescription,
          isGroupAdmin: res.isGroupAdmin,
        });
      })
      .catch((err) => {
        if (!active) return;
        setInviteError(err instanceof Error ? err.message : '邀请卡片无效或已过期');
      })
      .finally(() => {
        if (active) setInviteLoading(false);
      });
    return () => {
      active = false;
    };
  }, [joinCode]);

  const clearUrlParams = () => {
    try {
      window.history.replaceState({}, '', window.location.pathname);
    } catch {
      // Ignore
    }
  };

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      if (loginMode === 'account') {
        await api.login({ username: username.trim(), password });
      } else {
        await api.login({ passcode: passcode.trim() });
      }
      onToast('欢迎回来', 'success');
      onAuthenticated();
    } catch (err) {
      setError(err instanceof Error ? err.message : '登录失败');
    } finally {
      setSubmitting(false);
    }
  };

  const handleBootstrap = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    if (!username.trim()) {
      setError('请设置登录账号');
      return;
    }
    if (password.length < 6) {
      setError('密码长度至少 6 位');
      return;
    }
    if (password !== confirmPassword) {
      setError('两次输入的密码不一致');
      return;
    }
    setSubmitting(true);
    try {
      await api.bootstrapOwner({
        username: username.trim(),
        password,
        name: displayName.trim() || '群主',
        avatar,
        remark: remark.trim() || '统筹多条主线与最终拍板',
      });
      onToast('实例初始化完成，已自动登录', 'success');
      onAuthenticated();
    } catch (err) {
      setError(err instanceof Error ? err.message : '初始化失败');
    } finally {
      setSubmitting(false);
    }
  };

  const handleJoinRedeem = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      const res = await api.redeemHumanInvite({
        code: joinCode,
        mode: joinMode,
        username: username.trim(),
        password,
        ...(joinMode === 'register'
          ? {
              name: displayName.trim(),
              avatar,
              remark: remark.trim(),
            }
          : {}),
      });
      clearUrlParams();
      onToast(`已加入协作群「${res.groupName}」`, 'success');
      onAuthenticated({
        joinedGroupId: res.groupId,
        joinedGroupName: res.groupName,
        showInviteStep: true,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : '加入失败');
    } finally {
      setSubmitting(false);
    }
  };

  const handleResetPassword = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    if (newPassword.length < 6) {
      setError('新密码至少 6 位');
      return;
    }
    if (newPassword !== confirmPassword) {
      setError('两次输入的密码不一致');
      return;
    }
    setSubmitting(true);
    try {
      await api.resetPassword({ code: resetCode, newPassword });
      clearUrlParams();
      onToast('密码已重设并自动登录', 'success');
      onAuthenticated();
    } catch (err) {
      setError(err instanceof Error ? err.message : '重设密码失败');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="login-screen relative flex min-h-dvh w-full flex-col items-center justify-center px-4 py-8">
      {/* Top-right floating palette switcher */}
      <div className="fixed top-4 right-4 z-20">
        <LiquidGlassSegmented
          size="sm"
          ariaLabel="外观切换"
          value={palette}
          onChange={onPaletteChange}
          options={[
            { id: 'glass', label: '液态', dotClass: 'bg-sky-400' },
            { id: 'studio', label: '纯白', dotClass: 'bg-zinc-300' },
            { id: 'midnight', label: '深空', dotClass: 'bg-slate-800 ring-1 ring-white/40' },
          ]}
        />
      </div>

      <motion.div
        initial={{ opacity: 0, y: 14, scale: 0.98 }}
        animate={{ opacity: 1, y: 0, scale: 1 }}
        transition={{ duration: 0.34, ease: APPLE_EASE }}
        style={{ boxShadow: 'var(--shadow-modal)' }}
        className="w-full max-w-[460px] rounded-[26px] border border-[var(--glass-rim)] bg-[var(--bg-elevated)] apple-glass p-6 sm:p-7"
      >
        {/* Brand mark */}
        <div className="mb-6 flex items-center gap-3">
          <div
            style={{ background: 'var(--cta-bg)', boxShadow: 'var(--cta-shadow)' }}
            className="flex h-11 w-11 shrink-0 items-center justify-center rounded-[14px] text-white"
          >
            <Sparkles className="h-5 w-5" strokeWidth={2} />
          </div>
          <div>
            <h1 className="text-[19px] font-semibold tracking-[-0.025em] text-[var(--text-primary)]">
              Agent Atelier Hub
            </h1>
            <p className="text-[12.5px] text-[var(--text-secondary)]">
              跨平台多会话 AI 协作群 · 多主线 · 0-Token 唤醒
            </p>
          </div>
        </div>

        {/* Mode 1: Password Reset (?reset=HRST-xxxx) */}
        {resetCode ? (
          <form onSubmit={handleResetPassword} className="space-y-4">
            <div className="rounded-2xl border border-[var(--border-hairline)] bg-[var(--bg-subtle)] p-3.5 text-[12.5px] text-[var(--text-secondary)]">
              <div className="flex items-center gap-2 font-medium text-[var(--text-primary)]">
                <KeyRound className="h-4 w-4 text-[var(--accent)]" />
                一次性账号重设
              </div>
              <p className="mt-1">重设码：<code className="font-mono text-[var(--accent)]">{resetCode}</code></p>
            </div>
            <div className="space-y-2.5">
              <label className="block">
                <span className="text-[12px] font-medium text-[var(--text-secondary)]">新密码（至少 6 位）</span>
                <input
                  type="password"
                  autoComplete="new-password"
                  required
                  value={newPassword}
                  onChange={(e) => setNewPassword(e.target.value)}
                  placeholder="请输入新密码"
                  className="mt-1 w-full rounded-[13px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3.5 py-2.5 text-[14px] text-[var(--text-primary)] focus:border-[var(--accent)]"
                />
              </label>
              <label className="block">
                <span className="text-[12px] font-medium text-[var(--text-secondary)]">确认新密码</span>
                <input
                  type="password"
                  autoComplete="new-password"
                  required
                  value={confirmPassword}
                  onChange={(e) => setConfirmPassword(e.target.value)}
                  placeholder="再次输入新密码"
                  className="mt-1 w-full rounded-[13px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3.5 py-2.5 text-[14px] text-[var(--text-primary)] focus:border-[var(--accent)]"
                />
              </label>
            </div>
            {error && <p className="rounded-xl bg-rose-500/10 px-3 py-2 text-[12.5px] text-rose-600 dark:text-rose-300">{error}</p>}
            <button
              type="submit"
              disabled={submitting}
              style={{ background: 'var(--cta-bg)', color: 'var(--cta-text)', boxShadow: 'var(--cta-shadow)' }}
              className="flex w-full items-center justify-center gap-2 rounded-[14px] py-2.5 text-[14px] font-medium transition-opacity hover:opacity-95 disabled:opacity-50 cursor-pointer"
            >
              {submitting ? '正在重设…' : '保存新密码并登录'}
              <ArrowRight className="h-4 w-4" />
            </button>
          </form>
        ) : joinCode ? (
          /* Mode 2: Human Invite Card Redeem (?join=xxxx) */
          <div className="space-y-4">
            {inviteLoading ? (
              <div className="py-8 text-center text-[13px] text-[var(--text-secondary)]">正在核验邀请卡片…</div>
            ) : inviteError ? (
              <div className="space-y-3">
                <div className="rounded-2xl border border-rose-400/30 bg-rose-500/10 p-4 text-[13px] text-rose-600 dark:text-rose-300">
                  {inviteError}
                </div>
                <button
                  type="button"
                  onClick={() => {
                    clearUrlParams();
                    window.location.reload();
                  }}
                  className="w-full rounded-[13px] border border-[var(--border-subtle)] bg-[var(--bg-subtle)] py-2 text-[13px] font-medium text-[var(--text-primary)] cursor-pointer"
                >
                  返回登录页
                </button>
              </div>
            ) : (
              <form onSubmit={handleJoinRedeem} className="space-y-4">
                <div className="rounded-2xl border border-[var(--border-hairline)] bg-[var(--bg-subtle)] p-4">
                  <div className="flex items-center gap-2 text-[12px] font-medium text-[var(--accent)]">
                    <UserPlus className="h-3.5 w-3.5" />
                    受邀加入协作群
                    {inviteInfo?.isGroupAdmin && (
                      <span className="rounded-full bg-[var(--accent-soft)] px-2 py-0.5 text-[11px]">本群管理员</span>
                    )}
                  </div>
                  <div className="mt-1 text-[16px] font-semibold text-[var(--text-primary)]">
                    {inviteInfo?.groupName}
                  </div>
                  {inviteInfo?.groupDescription && (
                    <p className="mt-1 text-[12.5px] text-[var(--text-secondary)]">{inviteInfo.groupDescription}</p>
                  )}
                </div>

                <LiquidGlassSegmented
                  fullWidth
                  size="sm"
                  ariaLabel="加入方式"
                  value={joinMode}
                  onChange={setJoinMode}
                  options={[
                    { id: 'register', label: '注册新账号并加入' },
                    { id: 'login', label: '用已有账号加入' },
                  ]}
                />

                <div className="space-y-3">
                  <label className="block">
                    <span className="text-[12px] font-medium text-[var(--text-secondary)]">登录账号</span>
                    <input
                      type="text"
                      required
                      value={username}
                      onChange={(e) => setUsername(e.target.value)}
                      placeholder="英文、数字或下划线"
                      className="mt-1 w-full rounded-[13px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3.5 py-2.5 text-[14px] text-[var(--text-primary)] focus:border-[var(--accent)]"
                    />
                  </label>
                  <label className="block">
                    <span className="text-[12px] font-medium text-[var(--text-secondary)]">密码</span>
                    <input
                      type="password"
                      required
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      placeholder={joinMode === 'register' ? '设置至少 6 位密码' : '输入账号密码'}
                      className="mt-1 w-full rounded-[13px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3.5 py-2.5 text-[14px] text-[var(--text-primary)] focus:border-[var(--accent)]"
                    />
                  </label>

                  {joinMode === 'register' && (
                    <>
                      <label className="block">
                        <span className="text-[12px] font-medium text-[var(--text-secondary)]">你的群内昵称</span>
                        <input
                          type="text"
                          required
                          value={displayName}
                          onChange={(e) => setDisplayName(e.target.value)}
                          placeholder="例如：阿林"
                          className="mt-1 w-full rounded-[13px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3.5 py-2.5 text-[14px] text-[var(--text-primary)] focus:border-[var(--accent)]"
                        />
                      </label>
                      <label className="block">
                        <span className="text-[12px] font-medium text-[var(--text-secondary)]">分工备注（可选）</span>
                        <input
                          type="text"
                          value={remark}
                          onChange={(e) => setRemark(e.target.value)}
                          placeholder="例如：负责前端联调与验收"
                          className="mt-1 w-full rounded-[13px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3.5 py-2.5 text-[14px] text-[var(--text-primary)] focus:border-[var(--accent)]"
                        />
                      </label>
                      <div>
                        <span className="mb-1.5 block text-[12px] font-medium text-[var(--text-secondary)]">选择或上传头像</span>
                        <AvatarPicker value={avatar} onChange={setAvatar} compact onError={(m) => onToast(m, 'error')} />
                      </div>
                    </>
                  )}
                </div>

                {error && <p className="rounded-xl bg-rose-500/10 px-3 py-2 text-[12.5px] text-rose-600 dark:text-rose-300">{error}</p>}

                <button
                  type="submit"
                  disabled={submitting}
                  style={{ background: 'var(--cta-bg)', color: 'var(--cta-text)', boxShadow: 'var(--cta-shadow)' }}
                  className="flex w-full items-center justify-center gap-2 rounded-[14px] py-2.5 text-[14px] font-medium transition-opacity hover:opacity-95 disabled:opacity-50 cursor-pointer"
                >
                  {submitting ? '正在加入…' : '确认加入协作群'}
                  <ArrowRight className="h-4 w-4" />
                </button>
              </form>
            )}
          </div>
        ) : authMeta.localBootstrapAvailable ? (
          /* Mode 3: OSS Local Loopback First-Run Owner Setup Wizard */
          <form onSubmit={handleBootstrap} className="space-y-4">
            <div className="rounded-2xl border border-emerald-500/25 bg-emerald-500/8 p-3.5 text-[12.5px] text-[var(--text-secondary)]">
              <div className="flex items-center gap-2 font-medium text-emerald-700 dark:text-emerald-300">
                <ShieldCheck className="h-4 w-4" />
                本机首次启动引导
              </div>
              <p className="mt-1">
                检测到空白本地实例，设置你的群主账号密码后即可立即开群并邀请 AI 加入。
              </p>
            </div>
            <div className="space-y-2.5">
              <label className="block">
                <span className="text-[12px] font-medium text-[var(--text-secondary)]">群主登录账号</span>
                <input
                  type="text"
                  required
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  placeholder="例如：owner"
                  className="mt-1 w-full rounded-[13px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3.5 py-2.5 text-[14px] text-[var(--text-primary)] focus:border-[var(--accent)]"
                />
              </label>
              <div className="grid grid-cols-2 gap-2.5">
                <label className="block">
                  <span className="text-[12px] font-medium text-[var(--text-secondary)]">登录密码</span>
                  <input
                    type="password"
                    required
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    placeholder="至少 6 位"
                    className="mt-1 w-full rounded-[13px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 py-2.5 text-[14px] text-[var(--text-primary)] focus:border-[var(--accent)]"
                  />
                </label>
                <label className="block">
                  <span className="text-[12px] font-medium text-[var(--text-secondary)]">确认密码</span>
                  <input
                    type="password"
                    required
                    value={confirmPassword}
                    onChange={(e) => setConfirmPassword(e.target.value)}
                    placeholder="再次输入"
                    className="mt-1 w-full rounded-[13px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 py-2.5 text-[14px] text-[var(--text-primary)] focus:border-[var(--accent)]"
                  />
                </label>
              </div>
              <label className="block">
                <span className="text-[12px] font-medium text-[var(--text-secondary)]">群主昵称</span>
                <input
                  type="text"
                  value={displayName}
                  onChange={(e) => setDisplayName(e.target.value)}
                  placeholder="群主"
                  className="mt-1 w-full rounded-[13px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3.5 py-2.5 text-[14px] text-[var(--text-primary)] focus:border-[var(--accent)]"
                />
              </label>
              <div>
                <span className="mb-1.5 block text-[12px] font-medium text-[var(--text-secondary)]">头像</span>
                <AvatarPicker value={avatar} onChange={setAvatar} compact onError={(m) => onToast(m, 'error')} />
              </div>
            </div>
            {error && <p className="rounded-xl bg-rose-500/10 px-3 py-2 text-[12.5px] text-rose-600 dark:text-rose-300">{error}</p>}
            <button
              type="submit"
              disabled={submitting}
              style={{ background: 'var(--cta-bg)', color: 'var(--cta-text)', boxShadow: 'var(--cta-shadow)' }}
              className="flex w-full items-center justify-center gap-2 rounded-[14px] py-2.5 text-[14px] font-medium transition-opacity hover:opacity-95 disabled:opacity-50 cursor-pointer"
            >
              {submitting ? '正在创建…' : '创建群主账号并进入工作台'}
              <ArrowRight className="h-4 w-4" />
            </button>
          </form>
        ) : (
          /* Mode 4: Standard Account / Passcode Login */
          <form onSubmit={handleLogin} className="space-y-4">
            <LiquidGlassSegmented
              fullWidth
              size="sm"
              ariaLabel="登录方式"
              value={loginMode}
              onChange={setLoginMode}
              options={[
                { id: 'account', label: '账号密码登录' },
                { id: 'passcode', label: '部署口令 / 旧成员口令' },
              ]}
            />

            {loginMode === 'account' ? (
              <div className="space-y-3">
                <label className="block">
                  <span className="text-[12px] font-medium text-[var(--text-secondary)]">账号</span>
                  <input
                    type="text"
                    autoComplete="username"
                    required
                    value={username}
                    onChange={(e) => setUsername(e.target.value)}
                    placeholder="输入你的登录账号"
                    className="mt-1 w-full rounded-[13px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3.5 py-2.5 text-[14px] text-[var(--text-primary)] focus:border-[var(--accent)]"
                  />
                </label>
                <label className="block">
                  <span className="text-[12px] font-medium text-[var(--text-secondary)]">密码</span>
                  <input
                    type="password"
                    autoComplete="current-password"
                    required
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    placeholder="输入密码"
                    className="mt-1 w-full rounded-[13px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3.5 py-2.5 text-[14px] text-[var(--text-primary)] focus:border-[var(--accent)]"
                  />
                </label>
              </div>
            ) : (
              <div className="space-y-2.5">
                <label className="block">
                  <span className="text-[12px] font-medium text-[var(--text-secondary)]">访问口令</span>
                  <div className="relative mt-1">
                    <Lock className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-[var(--text-tertiary)]" />
                    <input
                      type="password"
                      autoComplete="current-password"
                      required
                      value={passcode}
                      onChange={(e) => setPasscode(e.target.value)}
                      placeholder="输入 OWNER_PASSCODE 或旧成员 HM- 口令"
                      className="w-full rounded-[13px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] pl-10 pr-3.5 py-2.5 text-[14px] text-[var(--text-primary)] focus:border-[var(--accent)]"
                    />
                  </div>
                </label>
                <p className="text-[11.5px] text-[var(--text-tertiary)]">
                  首次登录或灾备恢复可使用部署口令，登录后建议设置固定账号密码。
                </p>
              </div>
            )}

            {error && <p className="rounded-xl bg-rose-500/10 px-3 py-2 text-[12.5px] text-rose-600 dark:text-rose-300">{error}</p>}

            <button
              type="submit"
              disabled={submitting}
              style={{ background: 'var(--cta-bg)', color: 'var(--cta-text)', boxShadow: 'var(--cta-shadow)' }}
              className={cn(
                'flex w-full items-center justify-center gap-2 rounded-[14px] py-2.5 text-[14px] font-medium transition-opacity hover:opacity-95 disabled:opacity-50 cursor-pointer',
              )}
            >
              {submitting ? '正在验证…' : '进入协作工作台'}
              <ArrowRight className="h-4 w-4" />
            </button>
          </form>
        )}
      </motion.div>
    </div>
  );
}
