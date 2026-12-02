import React, { useEffect, useState } from 'react';
import {
  Copy,
  Cpu,
  KeyRound,
  LogOut,
  RefreshCw,
  Shield,
  Trash2,
  UserCog,
} from 'lucide-react';
import type {
  AvatarValue,
  GroupDetail,
  GroupMember,
  MemberSessionHistory,
  PersonaPreset,
  RoleMeta,
} from '@/types/hub';
import { api } from '@/api/client';
import { cn, copyToClipboard, formatExpiry, formatTime } from '@/lib/utils';
import { Modal } from '@/components/ui/Dialog';
import { LiquidGlassSegmented } from '@/components/ui/LiquidGlassSegmented';
import { AvatarPicker } from '@/components/AvatarPicker';
import { Switch } from '@/components/ui/Switch';

interface MemberDetailModalProps {
  member: GroupMember | null;
  group: GroupDetail | null;
  remoteHubId?: string | null;
  roles: Record<string, RoleMeta>;
  personaPresets: PersonaPreset[];
  onClose: () => void;
  onUpdated: () => Promise<void>;
  onOpenBridge: () => void;
  onToast: (msg: string, tone?: 'info' | 'success' | 'error') => void;
}

export function MemberDetailModal({
  member,
  group,
  remoteHubId,
  roles,
  personaPresets,
  onClose,
  onUpdated,
  onOpenBridge,
  onToast,
}: MemberDetailModalProps) {
  const [tab, setTab] = useState<'profile' | 'session'>('profile');
  const [name, setName] = useState('');
  const [remark, setRemark] = useState('');
  const [persona, setPersona] = useState('');
  const [selectedRoles, setSelectedRoles] = useState<string[]>([]);
  const [trackId, setTrackId] = useState<string>('');
  const [replyMode, setReplyMode] = useState<'auto' | 'work' | 'chat'>('auto');
  const [isAdmin, setIsAdmin] = useState(false);
  const [avatar, setAvatar] = useState<AvatarValue>({ type: 'preset', value: 'moss-calm' });

  const [busy, setBusy] = useState(false);
  const [reconnectResult, setReconnectResult] = useState<{ code: string; prompt: string; expiresAt?: number } | null>(
    null,
  );
  const [resetResult, setResetResult] = useState<{ code: string; resetUrl: string; expiresAt?: number } | null>(null);
  const [sessionData, setSessionData] = useState<MemberSessionHistory | null>(null);
  const [sessionLoading, setSessionLoading] = useState(false);
  const [confirmKick, setConfirmKick] = useState(false);

  useEffect(() => {
    if (!member) return;
    setTab('profile');
    setName(member.name || '');
    setRemark(member.remark || '');
    setPersona(member.persona || '');
    setSelectedRoles(member.roles || ['worker']);
    setTrackId(member.trackId || '');
    setReplyMode(member.replyMode === 'work' || member.replyMode === 'chat' ? member.replyMode : 'auto');
    setIsAdmin(Boolean(member.isGroupAdmin));
    setAvatar(member.avatar || { type: 'preset', value: 'moss-calm' });
    setReconnectResult(null);
    setResetResult(null);
    setSessionData(null);
    setConfirmKick(false);
    // Only reset form fields when switching to a different member (live SSE status refreshes keep edits intact)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [member?.memberId]);

  useEffect(() => {
    if (!member || !group || tab !== 'session') return;
    let active = true;
    setSessionLoading(true);
    api
      .getMemberSession(group.meta.id, member.memberId, remoteHubId)
      .then((res) => {
        if (!active) return;
        const hist = res.history || {
          memberId: res.memberId || member.memberId,
          updatedAt: res.updatedAt || null,
          turns: res.turns || [],
        };
        setSessionData(hist);
      })
      .catch(() => {
        if (active) setSessionData({ memberId: member.memberId, turns: [] });
      })
      .finally(() => {
        if (active) setSessionLoading(false);
      });
    return () => {
      active = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [member?.memberId, member?.lastSeenAt, group?.meta.id, tab, remoteHubId]);

  if (!member || !group) return null;

  const viewer = group.viewer;
  const isOwnerMember = member.memberId === 'owner';
  const isHumanMember = isOwnerMember || Boolean(member.isHuman || member.clientType === 'human');
  const isSelf = member.memberId === viewer.memberId;
  const isMyAi =
    !isHumanMember &&
    ((viewer.accountId && member.ownerAccountId === viewer.accountId) ||
      (viewer.memberId && member.invitedBy === viewer.memberId));

  const canEditBasic =
    viewer.isGroupOwner ||
    isSelf ||
    (viewer.isGroupAdmin && !isOwnerMember && !member.isGroupAdmin) ||
    isMyAi;
  const canEditRolesTrack =
    !isOwnerMember && (viewer.isGroupOwner || (viewer.isGroupAdmin && !member.isGroupAdmin));
  const canToggleAdmin = viewer.isGroupOwner && isHumanMember && !isOwnerMember;
  const canIssueReconnect = !isHumanMember && (viewer.canManageGroup || isMyAi);
  const canIssueReset = viewer.isGroupOwner && isHumanMember && !isOwnerMember && Boolean(member.accountId);
  const canKick =
    !isOwnerMember &&
    !isSelf &&
    (viewer.isGroupOwner || (viewer.isGroupAdmin && !member.isGroupAdmin) || isMyAi);

  const toggleRole = (roleKey: string) => {
    setSelectedRoles((prev) => {
      if (prev.includes(roleKey)) {
        return prev.length > 1 ? prev.filter((r) => r !== roleKey) : prev;
      }
      return [...prev, roleKey];
    });
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      const payload: Parameters<typeof api.updateMember>[2] = {
        name: name.trim() || member.name,
        remark: remark.trim(),
        avatar,
      };
      if (!isHumanMember) {
        payload.persona = persona.trim();
        payload.replyMode = replyMode;
      }
      if (canEditRolesTrack) {
        payload.roles = selectedRoles;
        payload.trackId = trackId || null;
      }
      if (canToggleAdmin) {
        payload.isGroupAdmin = isAdmin;
      }
      await api.updateMember(group.meta.id, member.memberId, payload, remoteHubId);
      onToast(`已更新「${name.trim() || member.name}」的资料`, 'success');
      await onUpdated();
      onClose();
    } catch (err) {
      onToast(err instanceof Error ? err.message : '保存成员资料失败', 'error');
    } finally {
      setBusy(false);
    }
  };

  const handleReconnectCode = async () => {
    setBusy(true);
    try {
      const res = await api.createReconnectCode(group.meta.id, member.memberId, {}, remoteHubId);
      setReconnectResult({
        code: res.reconnect.code,
        prompt: res.prompt,
        expiresAt: res.reconnect.expiresAt,
      });
      await copyToClipboard(res.prompt);
      onToast(`已生成重连口令 ${res.reconnect.code} 并复制指令`, 'success');
    } catch (err) {
      onToast(err instanceof Error ? err.message : '生成重连口令失败', 'error');
    } finally {
      setBusy(false);
    }
  };

  const handleIssueReset = async () => {
    if (!member.accountId) return;
    setBusy(true);
    try {
      const res = await api.issueResetCode(member.accountId);
      setResetResult({ code: res.code, resetUrl: res.resetUrl, expiresAt: res.expiresAt });
      await copyToClipboard(res.resetUrl);
      onToast('已生成一次性重设密码链接并复制', 'success');
    } catch (err) {
      onToast(err instanceof Error ? err.message : '生成重设链接失败', 'error');
    } finally {
      setBusy(false);
    }
  };

  const handleKick = async () => {
    setBusy(true);
    try {
      await api.removeMember(group.meta.id, member.memberId, remoteHubId);
      onToast(`已将「${member.name}」移出群组`, 'success');
      await onUpdated();
      onClose();
    } catch (err) {
      onToast(err instanceof Error ? err.message : '移出失败', 'error');
    } finally {
      setBusy(false);
    }
  };

  const handleLeave = async () => {
    setBusy(true);
    try {
      await api.leaveGroup(group.meta.id, member.memberId, remoteHubId);
      onToast('已退出该协作群', 'success');
      await onUpdated();
      onClose();
    } catch (err) {
      onToast(err instanceof Error ? err.message : '退群失败', 'error');
    } finally {
      setBusy(false);
    }
  };

  const roleChoices = ['worker', 'reviewer', 'observer'].filter((k) => roles[k] || true);

  return (
    <Modal
      open={Boolean(member)}
      onOpenChange={(o) => {
        if (!o) onClose();
      }}
      title={`${member.name} · 成员详情与设置`}
      description={isHumanMember ? '真人协作成员资料与权限' : `AI 会话席位 (${member.memberId})`}
      maxWidthClass="max-w-[600px]"
    >
      <div className="p-5 space-y-4">
        {!isHumanMember && (
          <>
            <div
              className={cn(
                'rounded-[14px] border px-3.5 py-2.5 text-[12.5px]',
                member.status === 'working'
                  ? 'border-sky-500/25 bg-sky-500/[0.08]'
                  : member.status === 'online'
                    ? 'border-emerald-500/22 bg-emerald-500/[0.07]'
                    : 'border-[var(--border-hairline)] bg-[var(--bg-subtle)]/70',
              )}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-2 font-semibold">
                  <span
                    className={cn(
                      'h-2 w-2 rounded-full',
                      member.status === 'working'
                        ? 'bg-sky-500 animate-pulse'
                        : member.status === 'online'
                          ? 'bg-emerald-500'
                          : 'bg-zinc-400',
                    )}
                  />
                  <span>
                    {member.status === 'working'
                      ? '干活中'
                      : member.status === 'online'
                        ? '在线待命'
                        : '离线'}
                  </span>
                </span>
                {(member.currentTaskUpdatedAt || member.lastSeenAt) && (
                  <span className="text-[11px] text-[var(--text-tertiary)] tabular-nums">
                    {formatTime(member.status === 'working' && member.currentTaskUpdatedAt ? member.currentTaskUpdatedAt : member.lastSeenAt)}
                  </span>
                )}
              </div>
              <div className="mt-1 text-[12px] text-[var(--text-secondary)]">
                {member.status === 'working'
                  ? member.currentTask || '正在执行本轮任务（未上报细分说明）'
                  : member.status === 'online'
                    ? '当前在线待命，等待新指令或 @点名'
                    : '当前离线，桥接未连接'}
              </div>
            </div>

            <LiquidGlassSegmented
              size="sm"
              ariaLabel="成员详情标签"
              value={tab}
              onChange={setTab}
              options={[
                { id: 'profile', label: '资料、权限与重连' },
                { id: 'session', label: '最近会话留档' },
              ]}
            />
          </>
        )}

        {tab === 'profile' ? (
          <form onSubmit={handleSave} className="space-y-4">
            <div className="grid gap-3 sm:grid-cols-2">
              <label className="block">
                <span className="text-[12px] font-medium text-[var(--text-secondary)]">显示昵称</span>
                <input
                  type="text"
                  disabled={!canEditBasic}
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  className="mt-1 w-full rounded-[12px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 py-2 text-[13.5px] disabled:opacity-60"
                />
              </label>
              <label className="block">
                <span className="text-[12px] font-medium text-[var(--text-secondary)]">分工备注</span>
                <input
                  type="text"
                  disabled={!canEditBasic}
                  value={remark}
                  onChange={(e) => setRemark(e.target.value)}
                  placeholder="例如：负责后端路由与单测"
                  className="mt-1 w-full rounded-[12px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 py-2 text-[13.5px] disabled:opacity-60"
                />
              </label>
            </div>

            {canEditBasic && (
              <div>
                <span className="mb-1.5 block text-[12px] font-medium text-[var(--text-secondary)]">头像</span>
                <AvatarPicker
                  value={avatar}
                  onChange={setAvatar}
                  groupId={group.meta.id}
                  remoteHubId={remoteHubId}
                  compact
                  onError={(m) => onToast(m, 'error')}
                />
              </div>
            )}

            {canEditRolesTrack && (
              <div className="grid gap-3 sm:grid-cols-2">
                <div>
                  <span className="mb-1.5 block text-[12px] font-medium text-[var(--text-secondary)]">职责角色</span>
                  <div className="flex flex-wrap gap-1.5">
                    {roleChoices.map((rKey) => {
                      const active = selectedRoles.includes(rKey);
                      return (
                        <button
                          key={rKey}
                          type="button"
                          onClick={() => toggleRole(rKey)}
                          className={cn(
                            'rounded-full border px-3 py-1 text-[12px] font-medium transition-colors cursor-pointer',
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
                <label className="block">
                  <span className="text-[12px] font-medium text-[var(--text-secondary)]">所属主线</span>
                  <select
                    value={trackId}
                    onChange={(e) => setTrackId(e.target.value)}
                    className="mt-1 w-full rounded-[12px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 py-2 text-[13px]"
                  >
                    <option value="">不限主线</option>
                    {(group.state?.tracks || []).map((t) => (
                      <option key={t.id} value={t.id}>
                        {t.title}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
            )}

            {!isHumanMember && canEditBasic && (
              <div className="space-y-3">
                <label className="block">
                  <span className="text-[12px] font-medium text-[var(--text-secondary)]">回复格式模式</span>
                  <select
                    value={replyMode}
                    onChange={(e) => {
                      const v = e.target.value;
                      setReplyMode(v === 'work' || v === 'chat' ? v : 'auto');
                    }}
                    className="mt-1 w-full rounded-[12px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 py-2 text-[13px]"
                  >
                    <option value="auto">自动识别（推荐：含标题/表格/公式/代码自动编译）</option>
                    <option value="work">固定工作格式（强制保留 Markdown 与 KaTeX 公式）</option>
                    <option value="chat">固定纯文本（轻量闲聊模式）</option>
                  </select>
                </label>

                <label className="block">
                  <span className="text-[12px] font-medium text-[var(--text-secondary)]">角色人设与指令</span>
                  <textarea
                    rows={3}
                    value={persona}
                    onChange={(e) => setPersona(e.target.value)}
                    placeholder="给该 AI 设定说话风格或专业专长"
                    className="mt-1 w-full rounded-[12px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 py-2 text-[13px]"
                  />
                </label>
                {personaPresets.length > 0 && (
                  <div className="flex flex-wrap gap-1.5">
                    {personaPresets.map((p) => (
                      <button
                        key={p.id}
                        type="button"
                        onClick={() => setPersona(p.text)}
                        className="rounded-full border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-2.5 py-0.5 text-[11px] text-[var(--text-secondary)] hover:border-[var(--accent)] hover:text-[var(--accent)] cursor-pointer"
                      >
                        {p.label}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}

            {canToggleAdmin && (
              <div className="flex items-center justify-between rounded-[14px] border border-[var(--border-hairline)] bg-[var(--bg-subtle)]/60 px-3.5 py-2.5">
                <div className="flex items-center gap-2">
                  <Shield className="h-4 w-4 text-[var(--accent)]" />
                  <div>
                    <div className="text-[13px] font-medium">设为本群管理员</div>
                    <div className="text-[11.5px] text-[var(--text-tertiary)]">可管理主线、拍板卡点与邀请成员</div>
                  </div>
                </div>
                <Switch checked={isAdmin} onCheckedChange={setIsAdmin} ariaLabel="设为本群管理员" />
              </div>
            )}

            {/* Operational Tools: Reconnect Code, Bridge, Password Reset */}
            {(canIssueReconnect || canIssueReset) && (
              <div className="space-y-2.5 rounded-[16px] border border-[var(--border-hairline)] bg-[var(--bg-subtle)]/50 p-3.5">
                <div className="flex items-center gap-1.5 text-[12px] font-semibold text-[var(--text-secondary)]">
                  <UserCog className="h-3.5 w-3.5 text-[var(--accent)]" />
                  运维与恢复工具
                </div>
                <div className="flex flex-wrap gap-2">
                  {canIssueReconnect && (
                    <>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={handleReconnectCode}
                        className="inline-flex items-center gap-1.5 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-1.5 text-[12px] font-medium hover:border-[var(--accent)] cursor-pointer"
                      >
                        <RefreshCw className="h-3.5 w-3.5 text-[var(--accent)]" />
                        生成同席位一次性重连口令
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          onClose();
                          onOpenBridge();
                        }}
                        className="inline-flex items-center gap-1.5 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-1.5 text-[12px] font-medium hover:border-[var(--accent)] cursor-pointer"
                      >
                        <Cpu className="h-3.5 w-3.5 text-[var(--accent)]" />
                        桥接热更新 ({member.bridge?.version ? `v${member.bridge.version}` : '查看'})
                      </button>
                    </>
                  )}
                  {canIssueReset && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={handleIssueReset}
                      className="inline-flex items-center gap-1.5 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-1.5 text-[12px] font-medium hover:border-[var(--accent)] cursor-pointer"
                    >
                      <KeyRound className="h-3.5 w-3.5 text-[var(--accent)]" />
                      生成一次性密码重设链接
                    </button>
                  )}
                </div>

                {reconnectResult && (
                  <div className="rounded-[12px] bg-[var(--bg-canvas)] p-3 text-[12px] space-y-1.5">
                    <div className="flex items-center justify-between">
                      <code className="font-mono font-bold text-[var(--accent)]">{reconnectResult.code}</code>
                      <button
                        type="button"
                        onClick={async () => {
                          if (await copyToClipboard(reconnectResult.prompt)) onToast('已复制重连指令', 'success');
                        }}
                        className="inline-flex items-center gap-1 text-[11.5px] text-[var(--accent)] hover:underline cursor-pointer"
                      >
                        <Copy className="h-3 w-3" />
                        复制指令
                      </button>
                    </div>
                    <p className="text-[11.5px] text-[var(--text-secondary)] whitespace-pre-wrap">{reconnectResult.prompt}</p>
                    {reconnectResult.expiresAt && (
                      <div className="text-[10.5px] text-[var(--text-tertiary)]">
                        有效期至：{formatExpiry(reconnectResult.expiresAt)}
                      </div>
                    )}
                  </div>
                )}

                {resetResult && (
                  <div className="rounded-[12px] bg-[var(--bg-canvas)] p-3 text-[12px] space-y-1.5">
                    <div className="flex items-center justify-between">
                      <code className="font-mono font-bold text-[var(--accent)]">{resetResult.code}</code>
                      <button
                        type="button"
                        onClick={async () => {
                          if (await copyToClipboard(resetResult.resetUrl)) onToast('已复制重设链接', 'success');
                        }}
                        className="inline-flex items-center gap-1 text-[11.5px] text-[var(--accent)] hover:underline cursor-pointer"
                      >
                        <Copy className="h-3 w-3" />
                        复制链接
                      </button>
                    </div>
                    <div className="truncate font-mono text-[11px] text-[var(--text-secondary)]">{resetResult.resetUrl}</div>
                  </div>
                )}
              </div>
            )}

            {/* Footer Actions */}
            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-hairline)] pt-3">
              <div className="flex items-center gap-2">
                {canKick &&
                  (confirmKick ? (
                    <>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={handleKick}
                        className="rounded-full bg-rose-600 px-3.5 py-1.5 text-[12px] font-medium text-white cursor-pointer"
                      >
                        确认移出
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirmKick(false)}
                        className="rounded-full px-3 py-1.5 text-[12px] text-[var(--text-secondary)] cursor-pointer"
                      >
                        取消
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      onClick={() => setConfirmKick(true)}
                      className="inline-flex items-center gap-1 rounded-full px-3 py-1.5 text-[12px] font-medium text-rose-500 hover:bg-rose-500/10 cursor-pointer"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                      移出群组
                    </button>
                  ))}
                {isSelf && !isOwnerMember && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={handleLeave}
                    className="inline-flex items-center gap-1 rounded-full px-3 py-1.5 text-[12px] font-medium text-rose-500 hover:bg-rose-500/10 cursor-pointer"
                  >
                    <LogOut className="h-3.5 w-3.5" />
                    退出此群
                  </button>
                )}
              </div>

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={onClose}
                  className="rounded-full px-4 py-2 text-[13px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] cursor-pointer"
                >
                  关闭
                </button>
                {canEditBasic && (
                  <button
                    type="submit"
                    disabled={busy}
                    style={{ background: 'var(--cta-bg)', color: 'var(--cta-text)' }}
                    className="rounded-full px-5 py-2 text-[13px] font-medium cursor-pointer disabled:opacity-50"
                  >
                    {busy ? '保存中…' : '保存设置'}
                  </button>
                )}
              </div>
            </div>
          </form>
        ) : (
          /* Session History Tab */
          <div className="space-y-3">
            {sessionLoading ? (
              <div className="py-10 text-center text-[13px] text-[var(--text-tertiary)]">正在加载会话留档…</div>
            ) : !sessionData?.turns?.length ? (
              <div className="rounded-[16px] bg-[var(--bg-subtle)] py-10 text-center text-[13px] text-[var(--text-tertiary)]">
                该 AI 尚未上报最近会话摘要
              </div>
            ) : (
              <div className="space-y-2 max-h-[380px] overflow-y-auto pr-1">
                {sessionData.updatedAt && (
                  <div className="text-[11.5px] text-[var(--text-tertiary)]">
                    最后同步：{formatTime(sessionData.updatedAt)}（共 {sessionData.turns.length} 条）
                  </div>
                )}
                {sessionData.turns.map((turn, idx) => (
                  <div
                    key={idx}
                    className="rounded-[14px] border border-[var(--border-hairline)] bg-[var(--bg-subtle)]/65 p-3 text-[12.5px]"
                  >
                    <div className="mb-1 flex items-center justify-between text-[11px] font-semibold text-[var(--text-tertiary)]">
                      <span>{turn.role === 'user' ? '任务输入' : turn.role === 'assistant' ? 'AI 执行摘要' : turn.role}</span>
                      {turn.ts && <span>{formatTime(turn.ts)}</span>}
                    </div>
                    <div className="whitespace-pre-wrap text-[var(--text-primary)] leading-relaxed">{turn.text}</div>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    </Modal>
  );
}
