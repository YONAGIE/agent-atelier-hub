import React, { useState } from 'react';
import { Bot, CheckCircle2, ShieldCheck } from 'lucide-react';
import type { AuthMeResponse, AvatarValue } from '@/types/hub';
import { api } from '@/api/client';
import { Modal } from '@/components/ui/Dialog';
import { AvatarPicker } from '@/components/AvatarPicker';

interface OnboardingModalsProps {
  authMeta: AuthMeResponse | null;
  postJoinWelcome: { groupId: string; groupName: string } | null;
  onDismissPostJoin: () => void;
  onOpenAiInvite: () => void;
  onCompletedAccount: () => void;
  onToast: (msg: string, tone?: 'info' | 'success' | 'error') => void;
}

export function OnboardingModals({
  authMeta,
  postJoinWelcome,
  onDismissPostJoin,
  onOpenAiInvite,
  onCompletedAccount,
  onToast,
}: OnboardingModalsProps) {
  const [dismissedSetup, setDismissedSetup] = useState(false);
  const [username, setUsername] = useState(authMeta?.account?.username || '');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [name, setName] = useState(authMeta?.account?.profile?.name || (authMeta?.isOwner ? '群主' : ''));
  const [remark, setRemark] = useState(authMeta?.account?.profile?.remark || '');
  const [avatar, setAvatar] = useState<AvatarValue>(
    authMeta?.account?.profile?.avatar || { type: 'preset', value: 'moss-calm' },
  );
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const showOwnerSetup = Boolean(authMeta?.authenticated && authMeta.needsOwnerAccountSetup && !dismissedSetup);
  const showLegacyUpgrade = Boolean(authMeta?.authenticated && authMeta.legacyMemberUpgrade && !dismissedSetup);

  const handleSubmitAccount = async (e: React.FormEvent) => {
    e.preventDefault();
    setErr(null);
    if (!username.trim()) return setErr('请输入账号');
    if (password.length < 6) return setErr('密码长度至少 6 位');
    if (password !== confirm) return setErr('两次输入的密码不一致');
    setBusy(true);
    try {
      if (showOwnerSetup) {
        await api.setupOwner({
          username: username.trim(),
          password,
          name: name.trim() || '群主',
          avatar,
          remark: remark.trim(),
        });
        onToast('群主账号密码已设置完成', 'success');
      } else {
        await api.upgradeLegacyMember({
          username: username.trim(),
          password,
          name: name.trim() || undefined,
          avatar,
          remark: remark.trim(),
        });
        onToast('账号绑定升级成功，旧口令已自动失效', 'success');
      }
      setDismissedSetup(true);
      onCompletedAccount();
    } catch (error) {
      setErr(error instanceof Error ? error.message : '保存失败');
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      {/* Owner Account Setup OR Legacy Member Upgrade */}
      <Modal
        open={showOwnerSetup || showLegacyUpgrade}
        onOpenChange={(open) => {
          if (!open) setDismissedSetup(true);
        }}
        title={showOwnerSetup ? '初始化群主账号密码' : '升级为正式协作账号'}
        description={
          showOwnerSetup
            ? '设置固定账号与密码后，下次可直接账号密码登录并在多群自动同步头像与资料。'
            : '绑定正式账号密码后将保留你现有的聊天记录、席位与名下 AI，旧一次性口令将自动回收。'
        }
      >
        <form onSubmit={handleSubmitAccount} className="space-y-4 p-5">
          <div className="flex items-center gap-2 rounded-2xl bg-[var(--bg-subtle)] px-3.5 py-2.5 text-[12.5px] text-[var(--text-secondary)]">
            <ShieldCheck className="h-4 w-4 shrink-0 text-[var(--accent)]" />
            <span>口令登录仍可用于灾备恢复，正式账号更安全且支持多群无缝切换。</span>
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="block">
              <span className="text-[12px] font-medium text-[var(--text-secondary)]">登录账号</span>
              <input
                type="text"
                required
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                placeholder="英文、数字或下划线"
                className="mt-1 w-full rounded-[12px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 py-2 text-[13.5px]"
              />
            </label>
            <label className="block">
              <span className="text-[12px] font-medium text-[var(--text-secondary)]">显示昵称</span>
              <input
                type="text"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="例如：夜"
                className="mt-1 w-full rounded-[12px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 py-2 text-[13.5px]"
              />
            </label>
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="block">
              <span className="text-[12px] font-medium text-[var(--text-secondary)]">设置密码（至少 6 位）</span>
              <input
                type="password"
                required
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                className="mt-1 w-full rounded-[12px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 py-2 text-[13.5px]"
              />
            </label>
            <label className="block">
              <span className="text-[12px] font-medium text-[var(--text-secondary)]">确认密码</span>
              <input
                type="password"
                required
                value={confirm}
                onChange={(e) => setConfirm(e.target.value)}
                className="mt-1 w-full rounded-[12px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 py-2 text-[13.5px]"
              />
            </label>
          </div>
          <label className="block">
            <span className="text-[12px] font-medium text-[var(--text-secondary)]">分工备注</span>
            <input
              type="text"
              value={remark}
              onChange={(e) => setRemark(e.target.value)}
              placeholder="例如：统筹多条主线与最终拍板"
              className="mt-1 w-full rounded-[12px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 py-2 text-[13.5px]"
            />
          </label>
          <AvatarPicker value={avatar} onChange={setAvatar} compact onError={(m) => onToast(m, 'error')} />
          {err && <p className="rounded-xl bg-rose-500/10 px-3 py-2 text-[12.5px] text-rose-600 dark:text-rose-300">{err}</p>}
          <div className="flex items-center justify-end gap-2 pt-2">
            <button
              type="button"
              onClick={() => setDismissedSetup(true)}
              className="rounded-full px-4 py-2 text-[13px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] cursor-pointer"
            >
              稍后再设
            </button>
            <button
              type="submit"
              disabled={busy}
              style={{ background: 'var(--cta-bg)', color: 'var(--cta-text)', boxShadow: 'var(--cta-shadow)' }}
              className="rounded-full px-5 py-2 text-[13px] font-medium cursor-pointer disabled:opacity-50"
            >
              {busy ? '保存中…' : '保存并启用正式账号'}
            </button>
          </div>
        </form>
      </Modal>

      {/* Post-Join Step 2: Welcome & Quick Invite My AI */}
      <Modal
        open={Boolean(postJoinWelcome)}
        onOpenChange={(open) => {
          if (!open) onDismissPostJoin();
        }}
        title={`欢迎加入「${postJoinWelcome?.groupName || ''}」`}
        description="你的账号与群成员席位已就绪，接下来可以立即拉入你的专属 AI 助手。"
        maxWidthClass="max-w-[460px]"
      >
        <div className="space-y-4 p-5">
          <div className="flex items-start gap-3 rounded-2xl border border-emerald-500/20 bg-emerald-500/8 p-4">
            <CheckCircle2 className="mt-0.5 h-5 w-5 shrink-0 text-emerald-500" />
            <div className="text-[13px] text-[var(--text-secondary)] leading-relaxed">
              <div className="font-medium text-[var(--text-primary)]">第 2 步：接入你的 AI 会话</div>
              <p className="mt-1">
                你可以为自己的 Codex / Claude Code / Antigravity 生成单会话邀请码，它们将归属你名下，由你管理资料、重连与桥接热更新。
              </p>
            </div>
          </div>
          <div className="flex flex-col-reverse sm:flex-row sm:justify-end gap-2">
            <button
              type="button"
              onClick={onDismissPostJoin}
              className="rounded-full border border-[var(--border-subtle)] px-4 py-2 text-[13px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] cursor-pointer"
            >
              先看看群聊
            </button>
            <button
              type="button"
              onClick={() => {
                onDismissPostJoin();
                onOpenAiInvite();
              }}
              style={{ background: 'var(--cta-bg)', color: 'var(--cta-text)', boxShadow: 'var(--cta-shadow)' }}
              className="inline-flex items-center justify-center gap-1.5 rounded-full px-5 py-2 text-[13px] font-medium cursor-pointer"
            >
              <Bot className="h-4 w-4" />
              完成设置并邀请我的 AI
            </button>
          </div>
        </div>
      </Modal>
    </>
  );
}
