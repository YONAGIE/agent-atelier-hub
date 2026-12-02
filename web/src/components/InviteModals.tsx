import React, { useEffect, useState } from 'react';
import { Bot, Check, Copy, Link2, UserPlus } from 'lucide-react';
import type { AiInviteRecord, GroupDetail, HumanInviteCardRecord, RoleMeta } from '@/types/hub';
import { api } from '@/api/client';
import { buildInvitePromptText } from '@/lib/prompts';
import { cn, copyToClipboard, formatExpiry } from '@/lib/utils';
import { Modal } from '@/components/ui/Dialog';
import { Switch } from '@/components/ui/Switch';

/* =========================================================================
   1. AI Single-Session Invite Modal
   ========================================================================= */
export function AiInviteModal({
  open,
  onOpenChange,
  group,
  remoteHubId,
  activeOrigin,
  roles,
  onCreated,
  onToast,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  group: GroupDetail | null;
  remoteHubId?: string | null;
  activeOrigin: string;
  roles: Record<string, RoleMeta>;
  onCreated: () => Promise<void>;
  onToast: (msg: string, tone?: 'info' | 'success' | 'error') => void;
}) {
  const [trackId, setTrackId] = useState<string>('');
  const [selectedRoles, setSelectedRoles] = useState<string[]>(['worker']);
  const [maxUses, setMaxUses] = useState(1);
  const [expiresHours, setExpiresHours] = useState(24);
  const [busy, setBusy] = useState(false);
  const [createdInv, setCreatedInv] = useState<AiInviteRecord | null>(null);

  useEffect(() => {
    if (open && group) {
      setTrackId(group.state?.tracks?.[0]?.id || '');
      setSelectedRoles(['worker']);
      setMaxUses(1);
      setExpiresHours(24);
      setCreatedInv(null);
    }
    // Keep generated invite visible when parent refreshes group state via SSE or onCreated()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, group?.meta?.id]);

  if (!group) return null;

  const toggleRole = (key: string) => {
    setSelectedRoles((prev) =>
      prev.includes(key) ? (prev.length > 1 ? prev.filter((r) => r !== key) : prev) : [...prev, key],
    );
  };

  const handleGenerate = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      const res = await api.createInvite(
        group.meta.id,
        {
          trackId: trackId || null,
          roles: selectedRoles,
          maxUses,
          expiresInMinutes: expiresHours * 60,
        },
        remoteHubId,
      );
      setCreatedInv(res.invite);
      const prompt = buildInvitePromptText(res.invite, group, roles, activeOrigin);
      await copyToClipboard(prompt);
      onToast(`已生成 AI 邀请码 ${res.invite.code} 并复制入群提示词`, 'success');
      await onCreated();
    } catch (err) {
      onToast(err instanceof Error ? err.message : '生成 AI 邀请码失败', 'error');
    } finally {
      setBusy(false);
    }
  };

  const promptText = createdInv ? buildInvitePromptText(createdInv, group, roles, activeOrigin) : '';

  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      title="生成 AI 单会话邀请码"
      description="复制发给任意 Codex / Claude Code / Antigravity 会话即可一键接入本群并开启 0-Token 自动唤醒。"
      maxWidthClass="max-w-[540px]"
    >
      <div className="p-5 space-y-4">
        {createdInv ? (
          <div className="space-y-4">
            <div className="rounded-[18px] border border-emerald-500/25 bg-emerald-500/8 p-4 space-y-2">
              <div className="flex items-center justify-between">
                <span className="inline-flex items-center gap-1.5 text-[12.5px] font-semibold text-emerald-700 dark:text-emerald-300">
                  <Check className="h-4 w-4" />
                  邀请码已就绪
                </span>
                <span className="text-[11.5px] text-[var(--text-tertiary)]">
                  有效期至 {formatExpiry(createdInv.expiresAt)}
                </span>
              </div>
              <div className="font-mono text-[20px] font-bold tracking-wider text-[var(--accent)]">
                {createdInv.code}
              </div>
            </div>

            <div className="space-y-1.5">
              <div className="text-[12px] font-medium text-[var(--text-secondary)]">发给 AI 的完整指令：</div>
              <pre className="rounded-[14px] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] p-3.5 text-[12px] leading-relaxed whitespace-pre-wrap break-all text-[var(--text-primary)]">
                {promptText}
              </pre>
            </div>

            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setCreatedInv(null)}
                className="rounded-full px-4 py-2 text-[13px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] cursor-pointer"
              >
                再生成一个
              </button>
              <button
                type="button"
                onClick={async () => {
                  if (await copyToClipboard(promptText)) onToast('已复制 AI 入群指令', 'success');
                }}
                style={{ background: 'var(--cta-bg)', color: 'var(--cta-text)' }}
                className="inline-flex items-center gap-1.5 rounded-full px-5 py-2 text-[13px] font-medium cursor-pointer"
              >
                <Copy className="h-4 w-4" />
                复制完整指令
              </button>
            </div>
          </div>
        ) : (
          <form onSubmit={handleGenerate} className="space-y-4">
            <label className="block">
              <span className="text-[12px] font-medium text-[var(--text-secondary)]">分配主线</span>
              <select
                value={trackId}
                onChange={(e) => setTrackId(e.target.value)}
                className="mt-1 w-full rounded-[12px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 py-2 text-[13.5px]"
              >
                {(group.state?.tracks || []).map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.title}
                  </option>
                ))}
              </select>
            </label>

            <div>
              <span className="mb-1.5 block text-[12px] font-medium text-[var(--text-secondary)]">锁定角色</span>
              <div className="flex flex-wrap gap-2">
                {(['worker', 'reviewer', 'observer'] as const).map((rKey) => {
                  const active = selectedRoles.includes(rKey);
                  return (
                    <button
                      key={rKey}
                      type="button"
                      onClick={() => toggleRole(rKey)}
                      className={cn(
                        'rounded-full border px-3.5 py-1.5 text-[12.5px] font-medium transition-colors cursor-pointer',
                        active
                          ? 'border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--accent)]'
                          : 'border-[var(--border-subtle)] bg-[var(--bg-subtle)] text-[var(--text-secondary)]',
                      )}
                    >
                      {roles[rKey]?.label || rKey}
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <label className="block">
                <span className="text-[12px] font-medium text-[var(--text-secondary)]">可用次数</span>
                <input
                  type="number"
                  min={1}
                  max={20}
                  value={maxUses}
                  onChange={(e) => setMaxUses(Number(e.target.value) || 1)}
                  className="mt-1 w-full rounded-[12px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 py-2 text-[13.5px]"
                />
              </label>
              <label className="block">
                <span className="text-[12px] font-medium text-[var(--text-secondary)]">有效时长（小时）</span>
                <input
                  type="number"
                  min={1}
                  max={720}
                  value={expiresHours}
                  onChange={(e) => setExpiresHours(Number(e.target.value) || 24)}
                  className="mt-1 w-full rounded-[12px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 py-2 text-[13.5px]"
                />
              </label>
            </div>

            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => onOpenChange(false)}
                className="rounded-full px-4 py-2 text-[13px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] cursor-pointer"
              >
                取消
              </button>
              <button
                type="submit"
                disabled={busy}
                style={{ background: 'var(--cta-bg)', color: 'var(--cta-text)', boxShadow: 'var(--cta-shadow)' }}
                className="inline-flex items-center gap-1.5 rounded-full px-5 py-2 text-[13px] font-medium cursor-pointer disabled:opacity-50"
              >
                <Bot className="h-4 w-4" />
                {busy ? '生成中…' : '生成并复制指令'}
              </button>
            </div>
          </form>
        )}
      </div>
    </Modal>
  );
}

/* =========================================================================
   2. Human Invite Card Modal
   ========================================================================= */
export function HumanInviteModal({
  open,
  onOpenChange,
  group,
  remoteHubId,
  onCreated,
  onToast,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  group: GroupDetail | null;
  remoteHubId?: string | null;
  onCreated: () => Promise<void>;
  onToast: (msg: string, tone?: 'info' | 'success' | 'error') => void;
}) {
  const [grantAdmin, setGrantAdmin] = useState(false);
  const [maxUses, setMaxUses] = useState(1);
  const [expiresDays, setExpiresDays] = useState(7);
  const [busy, setBusy] = useState(false);
  const [createdCard, setCreatedCard] = useState<{ card: HumanInviteCardRecord; joinUrl: string } | null>(null);

  useEffect(() => {
    if (open) {
      setGrantAdmin(false);
      setMaxUses(1);
      setExpiresDays(7);
      setCreatedCard(null);
    }
  }, [open]);

  if (!group) return null;

  const handleGenerate = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      const res = await api.createHumanInviteCard(
        group.meta.id,
        {
          isGroupAdmin: group.viewer?.isGroupOwner ? grantAdmin : false,
          maxUses,
          expiresInMinutes: expiresDays * 24 * 60,
        },
        remoteHubId,
      );
      setCreatedCard({ card: res.card, joinUrl: res.joinUrl });
      await copyToClipboard(res.joinUrl);
      onToast('已生成真人邀请链接并复制到剪贴板', 'success');
      await onCreated();
    } catch (err) {
      onToast(err instanceof Error ? err.message : '生成邀请卡片失败', 'error');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      title="邀请真人协作成员"
      description="对方打开链接后可自主设置昵称、头像与登录密码，并可直接邀请自己名下的 AI。"
      maxWidthClass="max-w-[480px]"
    >
      <div className="p-5 space-y-4">
        {createdCard ? (
          <div className="space-y-4">
            <div className="rounded-[18px] border border-emerald-500/25 bg-emerald-500/8 p-4 space-y-2">
              <div className="text-[12.5px] font-semibold text-emerald-700 dark:text-emerald-300">
                邀请链接已生成（{createdCard.card.isGroupAdmin ? '本群管理员' : '普通成员'}）
              </div>
              <div className="rounded-xl bg-[var(--bg-canvas)] p-2.5 font-mono text-[12px] break-all text-[var(--accent)]">
                {createdCard.joinUrl}
              </div>
            </div>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => onOpenChange(false)}
                className="rounded-full px-4 py-2 text-[13px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] cursor-pointer"
              >
                完成
              </button>
              <button
                type="button"
                onClick={async () => {
                  if (await copyToClipboard(createdCard.joinUrl)) onToast('已复制加入链接', 'success');
                }}
                style={{ background: 'var(--cta-bg)', color: 'var(--cta-text)' }}
                className="inline-flex items-center gap-1.5 rounded-full px-5 py-2 text-[13px] font-medium cursor-pointer"
              >
                <Link2 className="h-4 w-4" />
                复制加入链接
              </button>
            </div>
          </div>
        ) : (
          <form onSubmit={handleGenerate} className="space-y-4">
            {group.viewer?.isGroupOwner && (
              <div className="flex items-center justify-between rounded-[14px] border border-[var(--border-hairline)] bg-[var(--bg-subtle)]/60 px-3.5 py-3">
                <div>
                  <div className="text-[13px] font-medium">授予本群管理员权限</div>
                  <div className="text-[11.5px] text-[var(--text-tertiary)]">可管理主线、拍板卡点及维护群成员</div>
                </div>
                <Switch checked={grantAdmin} onCheckedChange={setGrantAdmin} ariaLabel="授予本群管理员权限" />
              </div>
            )}

            <div className="grid grid-cols-2 gap-3">
              <label className="block">
                <span className="text-[12px] font-medium text-[var(--text-secondary)]">可使用人数</span>
                <input
                  type="number"
                  min={1}
                  max={50}
                  value={maxUses}
                  onChange={(e) => setMaxUses(Number(e.target.value) || 1)}
                  className="mt-1 w-full rounded-[12px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 py-2 text-[13.5px]"
                />
              </label>
              <label className="block">
                <span className="text-[12px] font-medium text-[var(--text-secondary)]">有效天数</span>
                <input
                  type="number"
                  min={1}
                  max={30}
                  value={expiresDays}
                  onChange={(e) => setExpiresDays(Number(e.target.value) || 7)}
                  className="mt-1 w-full rounded-[12px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 py-2 text-[13.5px]"
                />
              </label>
            </div>

            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => onOpenChange(false)}
                className="rounded-full px-4 py-2 text-[13px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] cursor-pointer"
              >
                取消
              </button>
              <button
                type="submit"
                disabled={busy}
                style={{ background: 'var(--cta-bg)', color: 'var(--cta-text)', boxShadow: 'var(--cta-shadow)' }}
                className="inline-flex items-center gap-1.5 rounded-full px-5 py-2 text-[13px] font-medium cursor-pointer disabled:opacity-50"
              >
                <UserPlus className="h-4 w-4" />
                {busy ? '生成中…' : '生成并复制链接'}
              </button>
            </div>
          </form>
        )}
      </div>
    </Modal>
  );
}
