import React, { useEffect, useState } from 'react';
import {
  Check,
  Edit3,
  Infinity as InfinityIcon,
  Layers,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Settings2,
  Trash2,
} from 'lucide-react';
import type { GroupDetail, GroupMember, HubMessage, TaskStateMeta, TrackItem } from '@/types/hub';
import { api } from '@/api/client';
import { cn } from '@/lib/utils';
import { Modal } from '@/components/ui/Dialog';
import { LiquidGlassSegmented } from '@/components/ui/LiquidGlassSegmented';
import { Switch } from '@/components/ui/Switch';

/* =========================================================================
   1. Create Group Modal
   ========================================================================= */
export function CreateGroupModal({
  open,
  onOpenChange,
  onCreated,
  onToast,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  onCreated: (group: GroupDetail) => void;
  onToast: (msg: string, tone?: 'info' | 'success' | 'error') => void;
}) {
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [chatStyle, setChatStyle] = useState<'work' | 'chat'>('work');
  const [unlimitedMode, setUnlimitedMode] = useState(false);
  const [groupMode, setGroupMode] = useState<'open' | 'collab'>('open');
  const [trackTitle, setTrackTitle] = useState('主线一');
  const [goal, setGoal] = useState('');
  const [rulesText, setRulesText] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!open) return;
    setName('');
    setDescription('');
    setChatStyle('work');
    setUnlimitedMode(false);
    setGroupMode('open');
    setTrackTitle('主线一');
    setGoal('');
    setRulesText('');
  }, [open]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim()) return;
    setBusy(true);
    try {
      const rules = rulesText
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);
      const created = await api.createGroup({
        name: name.trim(),
        description: description.trim(),
        chatStyle,
        unlimitedMode,
        groupMode,
        trackTitle: trackTitle.trim() || '主线一',
        goal: goal.trim(),
        rules,
      });
      onToast(`已创建协作群「${created.meta.name}」`, 'success');
      setName('');
      setDescription('');
      setChatStyle('work');
      setUnlimitedMode(false);
      setGoal('');
      setRulesText('');
      onOpenChange(false);
      onCreated(created);
    } catch (err) {
      onToast(err instanceof Error ? err.message : '建群失败', 'error');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal open={open} onOpenChange={onOpenChange} title="新建多会话 AI 协作群" description="支持多条并行主线、角色互斥与 0-Token 自动唤醒。">
      <form onSubmit={handleSubmit} className="space-y-4 p-5">
        <label className="block">
          <span className="text-[12px] font-medium text-[var(--text-secondary)]">群名称</span>
          <input
            type="text"
            required
            autoFocus
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="例如：支付系统重构协作群"
            className="mt-1 w-full rounded-[13px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3.5 py-2.5 text-[14px]"
          />
        </label>

        <label className="block">
          <span className="text-[12px] font-medium text-[var(--text-secondary)]">群目标说明（可选）</span>
          <input
            type="text"
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder="一句话概括这个协作群的目标"
            className="mt-1 w-full rounded-[13px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3.5 py-2 text-[13.5px]"
          />
        </label>

        <div>
          <span className="mb-1.5 block text-[12px] font-medium text-[var(--text-secondary)]">对话风格</span>
          <LiquidGlassSegmented
            fullWidth
            size="sm"
            ariaLabel="对话风格"
            value={chatStyle}
            onChange={setChatStyle}
            options={[
              { id: 'work', label: '工作模式（原汁原味）' },
              { id: 'chat', label: '闲聊模式（轻松大白话）' },
            ]}
          />
          <p className="mt-1.5 text-[11.5px] leading-relaxed text-[var(--text-tertiary)]">
            {chatStyle === 'work'
              ? '不限制 AI 输出格式与篇幅，原生编译 Markdown 标题/表格/代码高亮与 KaTeX 数学公式。'
              : '像微信群随手打字，引导 AI 用 1～2 句大白话自然交流，避免官腔报告与长篇排版。'}
          </p>
        </div>

        <div className="flex items-center justify-between gap-3 rounded-[14px] border border-[var(--border-hairline)] bg-[var(--bg-subtle)]/60 px-3.5 py-2.5">
          <div className="min-w-0">
            <div className="flex items-center gap-1.5 text-[12.5px] font-medium text-[var(--text-primary)]">
              <InfinityIcon className="h-3.5 w-3.5 shrink-0 text-violet-500" />
              <span>无限制模式</span>
            </div>
            <p className="mt-0.5 text-[11.5px] leading-snug text-[var(--text-tertiary)]">
              不管单议题与总轮次上限，也不接受发起拍板卡（AI 自主决策持续推进）。
            </p>
          </div>
          <Switch checked={unlimitedMode} onCheckedChange={setUnlimitedMode} ariaLabel="无限制模式" />
        </div>

        <div>
          <span className="mb-1.5 block text-[12px] font-medium text-[var(--text-secondary)]">协作模式</span>
          <LiquidGlassSegmented
            fullWidth
            size="sm"
            ariaLabel="协作模式"
            value={groupMode}
            onChange={setGroupMode}
            options={[
              { id: 'open', label: '开放协作（本机多仓联动）' },
              { id: 'collab', label: '多人合作（严格路径隔离）' },
            ]}
          />
        </div>

        <div className="grid gap-3 sm:grid-cols-2">
          <label className="block">
            <span className="text-[12px] font-medium text-[var(--text-secondary)]">首条主线名称</span>
            <input
              type="text"
              value={trackTitle}
              onChange={(e) => setTrackTitle(e.target.value)}
              placeholder="主线一"
              className="mt-1 w-full rounded-[13px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 py-2 text-[13.5px]"
            />
          </label>
          <label className="block">
            <span className="text-[12px] font-medium text-[var(--text-secondary)]">主线核心目标</span>
            <input
              type="text"
              value={goal}
              onChange={(e) => setGoal(e.target.value)}
              placeholder="例如：完成接口迁移并通过全量测试"
              className="mt-1 w-full rounded-[13px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 py-2 text-[13.5px]"
            />
          </label>
        </div>

        <label className="block">
          <span className="text-[12px] font-medium text-[var(--text-secondary)]">固定必守规则（每行一条，可选）</span>
          <textarea
            rows={3}
            value={rulesText}
            onChange={(e) => setRulesText(e.target.value)}
            placeholder="每条规则占一行，AI 每次唤醒都会自动遵守"
            className="mt-1 w-full rounded-[13px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3.5 py-2 text-[13px]"
          />
        </label>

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
            disabled={busy || !name.trim()}
            style={{ background: 'var(--cta-bg)', color: 'var(--cta-text)', boxShadow: 'var(--cta-shadow)' }}
            className="rounded-full px-5 py-2 text-[13px] font-medium cursor-pointer disabled:opacity-50"
          >
            {busy ? '创建中…' : '创建协作群'}
          </button>
        </div>
      </form>
    </Modal>
  );
}

/* =========================================================================
   2. Group Status, Tracks & Settings Modal (#groupStatusBtn)
   ========================================================================= */
export function GroupStatusModal({
  open,
  onOpenChange,
  group,
  remoteHubId,
  taskStates,
  onRefresh,
  onGroupDeleted,
  onToast,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  group: GroupDetail | null;
  remoteHubId?: string | null;
  taskStates: Record<string, TaskStateMeta>;
  onRefresh: () => Promise<void>;
  onGroupDeleted: () => void;
  onToast: (msg: string, tone?: 'info' | 'success' | 'error') => void;
}) {
  const [section, setSection] = useState<'tracks' | 'settings'>('tracks');
  const [editingTrack, setEditingTrack] = useState<TrackItem | null>(null);
  const [addingTrack, setAddingTrack] = useState(false);

  // Track form state
  const [tTitle, setTTitle] = useState('');
  const [tGoal, setTGoal] = useState('');
  const [tNext, setTNext] = useState('');
  const [tStatus, setTStatus] = useState('in_progress');
  const [tRules, setTRules] = useState('');
  const [tMaxTopic, setTMaxTopic] = useState(3);
  const [tMaxTotal, setTMaxTotal] = useState(20);
  const [tRoundBudget, setTRoundBudget] = useState(20);

  // Group settings state
  const [gName, setGName] = useState('');
  const [gDesc, setGDesc] = useState('');
  const [gChatStyle, setGChatStyle] = useState<'work' | 'chat'>('work');
  const [gMode, setGMode] = useState<'open' | 'collab'>('open');
  const [confirmDissolve, setConfirmDissolve] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!group || !open) return;
    setGName(group.meta.name || '');
    setGDesc(group.meta.description || '');
    setGChatStyle(group.meta.chatStyle === 'chat' ? 'chat' : 'work');
    setGMode(group.meta.groupMode || 'open');
    setConfirmDissolve(false);
    setEditingTrack(null);
    setAddingTrack(false);
    // Only reset form state when opening the modal or switching groups (SSE refreshes keep active edits intact)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, group?.meta?.id]);

  if (!group) return null;
  const canManage = Boolean(group.viewer?.canManageGroup);
  const isGroupOwner = Boolean(group.viewer?.isGroupOwner);
  const tracks = group.state?.tracks || [];

  const startEditTrack = (t: TrackItem) => {
    setAddingTrack(false);
    setEditingTrack(t);
    setTTitle(t.title || '');
    setTGoal(t.goal || '');
    setTNext(t.nextStep || '');
    setTStatus(t.status || 'in_progress');
    setTRules((t.rules || []).join('\n'));
    setTMaxTopic(t.maxTopicRounds || 3);
    setTMaxTotal(t.maxTotalRounds || 20);
    setTRoundBudget(t.totalRoundBudget || t.maxTotalRounds || 20);
  };

  const startAddTrack = () => {
    setEditingTrack(null);
    setAddingTrack(true);
    setTTitle(`主线${tracks.length + 1}`);
    setTGoal('');
    setTNext('');
    setTStatus('pending_clarify');
    setTRules('');
    setTMaxTopic(3);
    setTMaxTotal(20);
    setTRoundBudget(20);
  };

  const saveTrack = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!tTitle.trim()) return;
    setBusy(true);
    try {
      const rules = tRules
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);
      const safeTopic = Math.max(1, Math.min(500, Number(tMaxTopic) || 3));
      const safeMaxTotal = Math.max(3, Math.min(500, Number(tMaxTotal) || 20));
      const safeBudget = Math.max(safeMaxTotal, Math.min(10000, Number(tRoundBudget) || safeMaxTotal));
      if (addingTrack) {
        await api.createTrack(
          group.meta.id,
          {
            title: tTitle.trim(),
            goal: tGoal.trim(),
            rules,
            maxTopicRounds: safeTopic,
            maxTotalRounds: safeMaxTotal,
          },
          remoteHubId,
        );
        onToast(`已新建主线「${tTitle.trim()}」`, 'success');
      } else if (editingTrack) {
        await api.updateTrack(
          group.meta.id,
          editingTrack.id,
          {
            title: tTitle.trim(),
            goal: tGoal.trim(),
            nextStep: tNext.trim(),
            status: tStatus,
            rules,
            maxTopicRounds: safeTopic,
            maxTotalRounds: safeMaxTotal,
            totalRoundBudget: safeBudget,
          },
          remoteHubId,
        );
        onToast(`已更新主线「${tTitle.trim()}」`, 'success');
      }
      setEditingTrack(null);
      setAddingTrack(false);
      await onRefresh();
    } catch (err) {
      onToast(err instanceof Error ? err.message : '保存主线失败', 'error');
    } finally {
      setBusy(false);
    }
  };

  const deleteTrack = async (track: TrackItem) => {
    if (tracks.length <= 1) {
      onToast('至少需要保留一条主线', 'error');
      return;
    }
    setBusy(true);
    try {
      await api.deleteTrack(group.meta.id, track.id, remoteHubId);
      onToast(`已删除主线「${track.title}」`, 'success');
      await onRefresh();
    } catch (err) {
      onToast(err instanceof Error ? err.message : '删除主线失败', 'error');
    } finally {
      setBusy(false);
    }
  };

  const resetTrackRounds = async (track: TrackItem) => {
    setBusy(true);
    try {
      await api.updateTrack(
        group.meta.id,
        track.id,
        { resetTopicRound: true, extendTotalRounds: true },
        remoteHubId,
      );
      onToast(`已重置「${track.title}」议题轮次并续批总轮次`, 'success');
      await onRefresh();
    } catch (err) {
      onToast(err instanceof Error ? err.message : '重置失败', 'error');
    } finally {
      setBusy(false);
    }
  };

  const saveGroupSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!gName.trim()) return;
    setBusy(true);
    try {
      await api.updateGroupMeta(
        group.meta.id,
        { name: gName.trim(), description: gDesc.trim(), chatStyle: gChatStyle, groupMode: gMode },
        remoteHubId,
      );
      onToast('群设置已保存', 'success');
      await onRefresh();
    } catch (err) {
      onToast(err instanceof Error ? err.message : '保存失败', 'error');
    } finally {
      setBusy(false);
    }
  };

  const togglePause = async () => {
    setBusy(true);
    try {
      await api.updateGroupMeta(group.meta.id, { paused: !group.meta.paused }, remoteHubId);
      onToast(group.meta.paused ? '已恢复群协作' : '已暂停自动唤醒', 'success');
      await onRefresh();
    } catch (err) {
      onToast(err instanceof Error ? err.message : '操作失败', 'error');
    } finally {
      setBusy(false);
    }
  };

  const toggleUnlimitedMode = async (next: boolean) => {
    setBusy(true);
    try {
      await api.updateGroupMeta(group.meta.id, { unlimitedMode: next }, remoteHubId);
      onToast(
        next ? '已开启无限制模式（关闭轮次限制并禁用拍板卡）' : '已关闭无限制模式（恢复轮次限制与拍板卡）',
        'success',
      );
      await onRefresh();
    } catch (err) {
      onToast(err instanceof Error ? err.message : '切换无限制模式失败', 'error');
    } finally {
      setBusy(false);
    }
  };

  const dissolveGroup = async () => {
    setBusy(true);
    try {
      await api.deleteGroup(group.meta.id, remoteHubId);
      onToast(`已解散协作群「${group.meta.name}」`, 'success');
      onOpenChange(false);
      onGroupDeleted();
    } catch (err) {
      onToast(err instanceof Error ? err.message : '解散失败', 'error');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      title={`${group.meta.name} · 群状态与主线`}
      description={group.meta.description || '查看与管理多条主线目标、必守规则、轮次上限与群配置。'}
      maxWidthClass="max-w-[680px]"
    >
      <div className="p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <LiquidGlassSegmented
            size="sm"
            ariaLabel="群状态分区"
            value={section}
            onChange={setSection}
            options={[
              { id: 'tracks', label: `并行主线 (${tracks.length})` },
              { id: 'settings', label: '群配置与管控' },
            ]}
          />
          {section === 'tracks' && canManage && !addingTrack && !editingTrack && (
            <button
              type="button"
              onClick={startAddTrack}
              className="inline-flex items-center gap-1 rounded-full bg-[var(--accent-soft)] px-3 py-1.5 text-[12px] font-medium text-[var(--accent)] hover:opacity-90 cursor-pointer"
            >
              <Plus className="h-3.5 w-3.5" />
              新建主线
            </button>
          )}
        </div>

        {section === 'tracks' ? (
          addingTrack || editingTrack ? (
            <form onSubmit={saveTrack} className="space-y-3 rounded-[18px] border border-[var(--border-subtle)] bg-[var(--bg-subtle)]/60 p-4">
              <div className="text-[13.5px] font-semibold text-[var(--text-primary)]">
                {addingTrack ? '新建并行主线' : `编辑主线：${editingTrack?.title}`}
              </div>
              <div className="grid gap-3 sm:grid-cols-2">
                <label className="block">
                  <span className="text-[12px] text-[var(--text-secondary)]">主线名称</span>
                  <input
                    type="text"
                    required
                    value={tTitle}
                    onChange={(e) => setTTitle(e.target.value)}
                    className="mt-1 w-full rounded-[12px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 py-2 text-[13.5px]"
                  />
                </label>
                {!addingTrack && (
                  <label className="block">
                    <span className="text-[12px] text-[var(--text-secondary)]">当前阶段</span>
                    <select
                      value={tStatus}
                      onChange={(e) => setTStatus(e.target.value)}
                      className="mt-1 w-full rounded-[12px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 py-2 text-[13.5px]"
                    >
                      {Object.values(taskStates).map((st) => (
                        <option key={st.key} value={st.key}>
                          {st.label}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
              </div>
              <label className="block">
                <span className="text-[12px] text-[var(--text-secondary)]">主线目标</span>
                <input
                  type="text"
                  value={tGoal}
                  onChange={(e) => setTGoal(e.target.value)}
                  placeholder="明确本条主线的交付目标"
                  className="mt-1 w-full rounded-[12px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 py-2 text-[13.5px]"
                />
              </label>
              {!addingTrack && (
                <label className="block">
                  <span className="text-[12px] text-[var(--text-secondary)]">下一步动作</span>
                  <input
                    type="text"
                    value={tNext}
                    onChange={(e) => setTNext(e.target.value)}
                    placeholder="当前最关键的下一步"
                    className="mt-1 w-full rounded-[12px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 py-2 text-[13.5px]"
                  />
                </label>
              )}
              <div className={cn('grid gap-3', addingTrack ? 'grid-cols-2' : 'grid-cols-3')}>
                <label className="block">
                  <span className="text-[12px] text-[var(--text-secondary)]">单议题上限 (1–500)</span>
                  <input
                    type="number"
                    min={1}
                    max={500}
                    value={tMaxTopic}
                    onChange={(e) => setTMaxTopic(Number(e.target.value) || 3)}
                    className="mt-1 w-full rounded-[12px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 py-2 text-[13.5px]"
                  />
                </label>
                <label className="block">
                  <span className="text-[12px] text-[var(--text-secondary)]">每次续批步长 (3–500)</span>
                  <input
                    type="number"
                    min={3}
                    max={500}
                    value={tMaxTotal}
                    onChange={(e) => setTMaxTotal(Number(e.target.value) || 20)}
                    className="mt-1 w-full rounded-[12px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 py-2 text-[13.5px]"
                  />
                </label>
                {!addingTrack && (
                  <label className="block">
                    <span className="text-[12px] text-[var(--text-secondary)]">总轮次配额 (≤10000)</span>
                    <input
                      type="number"
                      min={1}
                      max={10000}
                      value={tRoundBudget}
                      onChange={(e) => setTRoundBudget(Number(e.target.value) || 20)}
                      className="mt-1 w-full rounded-[12px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 py-2 text-[13.5px]"
                    />
                  </label>
                )}
              </div>
              <p className="text-[11.5px] leading-relaxed text-[var(--text-tertiary)]">
                {group.meta.unlimitedMode
                  ? '当前群已开启「无限制模式」，上述轮次限制与自动进度审查暂不生效，且不接受发起拍板卡（可在「群配置与管控」关闭）。'
                  : '单议题上限：群主不插话时 AI 连续互聊/自驱的上限（群主发一条新消息会自动清零重算）；总轮次配额：本主线累计上限，用满后弹进度审查卡；每次续批步长：点「继续推进」时一次增加的总轮数。'}
              </p>
              <label className="block">
                <span className="text-[12px] text-[var(--text-secondary)]">固定必守规则（每行一条）</span>
                <textarea
                  rows={4}
                  value={tRules}
                  onChange={(e) => setTRules(e.target.value)}
                  className="mt-1 w-full rounded-[12px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 py-2 text-[13px]"
                />
              </label>
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setAddingTrack(false);
                    setEditingTrack(null);
                  }}
                  className="rounded-full px-3.5 py-1.5 text-[12.5px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] cursor-pointer"
                >
                  取消
                </button>
                <button
                  type="submit"
                  disabled={busy}
                  style={{ background: 'var(--cta-bg)', color: 'var(--cta-text)' }}
                  className="inline-flex items-center gap-1 rounded-full px-4 py-1.5 text-[12.5px] font-medium cursor-pointer disabled:opacity-50"
                >
                  <Check className="h-3.5 w-3.5" />
                  {busy ? '保存中…' : '保存主线'}
                </button>
              </div>
            </form>
          ) : (
            <div className="space-y-3">
              {tracks.map((t) => {
                const stMeta = taskStates[t.status];
                const budget = t.totalRoundBudget || t.maxTotalRounds || 20;
                return (
                  <div
                    key={t.id}
                    className="rounded-[18px] border border-[var(--border-hairline)] bg-[var(--bg-subtle)]/50 p-4 space-y-2.5"
                  >
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <Layers className="h-4 w-4 text-[var(--accent)] shrink-0" />
                          <span className="text-[14.5px] font-semibold text-[var(--text-primary)]">{t.title}</span>
                          <span className="rounded-full bg-[var(--bg-elevated)] border border-[var(--border-hairline)] px-2 py-0.5 text-[11px] font-medium text-[var(--text-secondary)]">
                            {stMeta?.label || t.status}
                          </span>
                          <span className="text-[11.5px] text-[var(--text-tertiary)] tabular-nums">
                            {group.meta.unlimitedMode ? (
                              <span className="inline-flex items-center gap-1 font-medium text-violet-600 dark:text-violet-300">
                                <InfinityIcon className="h-3 w-3" />
                                无限制 · 已运行 {t.currentTotalRound || 0} 轮
                              </span>
                            ) : (
                              <>
                                议题 {t.currentTopicRound || 0}/{t.maxTopicRounds || 3} · 总轮次 {t.currentTotalRound || 0}/{budget}
                              </>
                            )}
                          </span>
                        </div>
                        {t.goal && <p className="mt-1 text-[13px] text-[var(--text-secondary)]">{t.goal}</p>}
                        {t.nextStep && (
                          <p className="mt-0.5 text-[12px] text-[var(--accent)]">下一步：{t.nextStep}</p>
                        )}
                      </div>
                      {canManage && (
                        <div className="flex shrink-0 items-center gap-1">
                          <button
                            type="button"
                            onClick={() => resetTrackRounds(t)}
                            title="重置轮次"
                            className="flex h-7 w-7 items-center justify-center rounded-full text-[var(--text-tertiary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer"
                          >
                            <RefreshCw className="h-3.5 w-3.5" />
                          </button>
                          <button
                            type="button"
                            onClick={() => startEditTrack(t)}
                            title="编辑主线"
                            className="flex h-7 w-7 items-center justify-center rounded-full text-[var(--text-tertiary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer"
                          >
                            <Edit3 className="h-3.5 w-3.5" />
                          </button>
                          {tracks.length > 1 && (
                            <button
                              type="button"
                              onClick={() => deleteTrack(t)}
                              title="删除主线"
                              className="flex h-7 w-7 items-center justify-center rounded-full text-[var(--text-tertiary)] hover:bg-rose-500/12 hover:text-rose-500 cursor-pointer"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                    {t.rules && t.rules.length > 0 && (
                      <div className="rounded-[12px] bg-[var(--bg-canvas)]/70 px-3 py-2 text-[12px] text-[var(--text-secondary)]">
                        <div className="mb-1 text-[11px] font-semibold text-[var(--text-tertiary)]">必守规则</div>
                        <ul className="list-disc pl-4 space-y-0.5">
                          {t.rules.map((r, i) => (
                            <li key={i}>{r}</li>
                          ))}
                        </ul>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )
        ) : (
          /* Group Settings & Danger Zone */
          <div className="space-y-4">
            <div
              className={cn(
                'flex items-center justify-between gap-3 rounded-[18px] border p-4 transition-colors',
                group.meta.unlimitedMode
                  ? 'border-violet-500/35 bg-violet-500/[0.08]'
                  : 'border-[var(--border-hairline)] bg-[var(--bg-subtle)]/50',
              )}
            >
              <div className="min-w-0">
                <div className="flex items-center gap-1.5 text-[13.5px] font-semibold text-[var(--text-primary)]">
                  <InfinityIcon className="h-4 w-4 shrink-0 text-violet-500" />
                  <span>无限制模式</span>
                  {group.meta.unlimitedMode && (
                    <span className="rounded-full bg-violet-500/15 px-2 py-0.5 text-[10.5px] font-semibold text-violet-700 dark:text-violet-300">
                      已开启
                    </span>
                  )}
                </div>
                <p className="mt-1 text-[12px] leading-relaxed text-[var(--text-secondary)]">
                  开启后关闭单议题/总轮次上限与自动进度审查，并拒绝所有拍板卡（blocker），历史待拍板卡点也会立即放行，让 AI 持续自主推进。
                </p>
              </div>
              {canManage ? (
                <Switch
                  checked={Boolean(group.meta.unlimitedMode)}
                  onCheckedChange={toggleUnlimitedMode}
                  disabled={busy}
                  ariaLabel="切换无限制模式"
                />
              ) : (
                <span className="shrink-0 rounded-full border border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-2.5 py-1 text-[11.5px] text-[var(--text-secondary)]">
                  {group.meta.unlimitedMode ? '已开启' : '未开启'}
                </span>
              )}
            </div>

            <form onSubmit={saveGroupSettings} className="space-y-3 rounded-[18px] border border-[var(--border-hairline)] bg-[var(--bg-subtle)]/50 p-4">
              <div className="flex items-center gap-2 text-[13.5px] font-semibold">
                <Settings2 className="h-4 w-4 text-[var(--accent)]" />
                基础配置
              </div>
              <label className="block">
                <span className="text-[12px] text-[var(--text-secondary)]">群名称</span>
                <input
                  type="text"
                  disabled={!canManage}
                  value={gName}
                  onChange={(e) => setGName(e.target.value)}
                  className="mt-1 w-full rounded-[12px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 py-2 text-[13.5px] disabled:opacity-60"
                />
              </label>
              <label className="block">
                <span className="text-[12px] text-[var(--text-secondary)]">群简介</span>
                <input
                  type="text"
                  disabled={!canManage}
                  value={gDesc}
                  onChange={(e) => setGDesc(e.target.value)}
                  className="mt-1 w-full rounded-[12px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 py-2 text-[13.5px] disabled:opacity-60"
                />
              </label>
              <div>
                <span className="mb-1.5 block text-[12px] text-[var(--text-secondary)]">对话风格</span>
                {canManage ? (
                  <>
                    <LiquidGlassSegmented
                      fullWidth
                      size="sm"
                      ariaLabel="修改对话风格"
                      value={gChatStyle}
                      onChange={setGChatStyle}
                      options={[
                        { id: 'work', label: '工作模式（原汁原味）' },
                        { id: 'chat', label: '闲聊模式（轻松大白话）' },
                      ]}
                    />
                    <p className="mt-1.5 text-[11.5px] leading-relaxed text-[var(--text-tertiary)]">
                      {gChatStyle === 'work'
                        ? '不限制 AI 输出格式，原生编译 Markdown 表格/代码与 KaTeX 公式，直接原汁原味输出。'
                        : '按微信群日常大白话节奏（1～2 句自然搭话），抑制官腔长文与过度排版。'}
                    </p>
                  </>
                ) : (
                  <div className="mt-1 inline-flex items-center gap-1.5 rounded-full border border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-3 py-1 text-[12px] text-[var(--text-primary)]">
                    {group.meta.chatStyle === 'chat' ? '闲聊模式（轻松大白话）' : '工作模式（原汁原味）'}
                  </div>
                )}
              </div>
              {canManage && (
                <div>
                  <span className="mb-1.5 block text-[12px] text-[var(--text-secondary)]">群组模式</span>
                  <LiquidGlassSegmented
                    fullWidth
                    size="sm"
                    ariaLabel="修改群模式"
                    value={gMode}
                    onChange={setGMode}
                    options={[
                      { id: 'open', label: '开放协作' },
                      { id: 'collab', label: '多人合作（路径隔离）' },
                    ]}
                  />
                </div>
              )}
              {canManage && (
                <div className="flex items-center justify-between pt-1">
                  <button
                    type="button"
                    disabled={busy}
                    onClick={togglePause}
                    className="inline-flex items-center gap-1.5 rounded-full border border-[var(--border-subtle)] px-3.5 py-1.5 text-[12.5px] font-medium hover:bg-[var(--bg-hover)] cursor-pointer"
                  >
                    {group.meta.paused ? <Play className="h-3.5 w-3.5 text-emerald-500" /> : <Pause className="h-3.5 w-3.5 text-amber-500" />}
                    {group.meta.paused ? '恢复群自动唤醒' : '暂停群自动唤醒'}
                  </button>
                  <button
                    type="submit"
                    disabled={busy}
                    style={{ background: 'var(--cta-bg)', color: 'var(--cta-text)' }}
                    className="rounded-full px-4 py-1.5 text-[12.5px] font-medium cursor-pointer disabled:opacity-50"
                  >
                    保存修改
                  </button>
                </div>
              )}
            </form>

            {isGroupOwner && (
              <div className="rounded-[18px] border border-rose-500/25 bg-rose-500/[0.06] p-4">
                <div className="text-[13.5px] font-semibold text-rose-600 dark:text-rose-300">解散协作群</div>
                <p className="mt-1 text-[12px] text-[var(--text-secondary)]">
                  解散后会回收本群所有邀请码与 AI 会话凭证，并从群列表中移除。
                </p>
                {confirmDissolve ? (
                  <div className="mt-3 flex items-center gap-2">
                    <button
                      type="button"
                      disabled={busy}
                      onClick={dissolveGroup}
                      className="rounded-full bg-rose-600 px-4 py-1.5 text-[12.5px] font-medium text-white hover:bg-rose-700 cursor-pointer"
                    >
                      确认永久解散
                    </button>
                    <button
                      type="button"
                      onClick={() => setConfirmDissolve(false)}
                      className="rounded-full px-3.5 py-1.5 text-[12.5px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] cursor-pointer"
                    >
                      取消
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    onClick={() => setConfirmDissolve(true)}
                    className="mt-3 rounded-full border border-rose-500/35 px-3.5 py-1.5 text-[12.5px] font-medium text-rose-600 dark:text-rose-300 hover:bg-rose-500/12 cursor-pointer"
                  >
                    解散该群组
                  </button>
                )}
              </div>
            )}
          </div>
        )}
      </div>
    </Modal>
  );
}

/* =========================================================================
   3. Redispatch Message Modal
   ========================================================================= */
export function RedispatchModal({
  message,
  members,
  groupId,
  remoteHubId,
  onClose,
  onDone,
  onToast,
}: {
  message: HubMessage | null;
  members: GroupMember[];
  groupId: string;
  remoteHubId?: string | null;
  onClose: () => void;
  onDone: () => Promise<void>;
  onToast: (msg: string, tone?: 'info' | 'success' | 'error') => void;
}) {
  const aiMembers = members.filter((m) => m.status !== 'left' && !m.isHuman && m.memberId !== 'owner' && m.clientType !== 'human');
  const [targetId, setTargetId] = useState<string>('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setTargetId('');
    setNote('');
  }, [message?.id]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!message) return;
    setBusy(true);
    try {
      await api.redispatchMessage(
        groupId,
        message.id,
        { targetMemberId: targetId || null, note: note.trim() },
        remoteHubId,
      );
      onToast('已发起重新派发', 'success');
      onClose();
      await onDone();
    } catch (err) {
      onToast(err instanceof Error ? err.message : '重新派发失败', 'error');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open={Boolean(message)}
      onOpenChange={(o) => {
        if (!o) onClose();
      }}
      title={`重新派发 / 改派消息 #${message?.id || ''}`}
      description="当目标 AI 唤醒失败或需要交由另一位 AI 接手时，可立即重新发起一轮派发。"
      maxWidthClass="max-w-[460px]"
    >
      <form onSubmit={handleSubmit} className="space-y-4 p-5">
        <div className="rounded-2xl bg-[var(--bg-subtle)] p-3 text-[12.5px] text-[var(--text-secondary)] line-clamp-3">
          {message?.content}
        </div>
        <label className="block">
          <span className="text-[12px] font-medium text-[var(--text-secondary)]">派发给（留空则按原 @ 成员重试）</span>
          <select
            value={targetId}
            onChange={(e) => setTargetId(e.target.value)}
            className="mt-1 w-full rounded-[12px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 py-2 text-[13.5px]"
          >
            <option value="">按原消息点名重新唤醒</option>
            {aiMembers.map((m) => (
              <option key={m.memberId} value={m.memberId}>
                {m.name} ({m.status})
              </option>
            ))}
          </select>
        </label>
        <label className="block">
          <span className="text-[12px] font-medium text-[var(--text-secondary)]">补充说明（可选）</span>
          <input
            type="text"
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder="例如：请优先复核测试日志"
            className="mt-1 w-full rounded-[12px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 py-2 text-[13.5px]"
          />
        </label>
        <div className="flex justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            className="rounded-full px-4 py-2 text-[13px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] cursor-pointer"
          >
            取消
          </button>
          <button
            type="submit"
            disabled={busy}
            style={{ background: 'var(--cta-bg)', color: 'var(--cta-text)' }}
            className="rounded-full px-5 py-2 text-[13px] font-medium cursor-pointer disabled:opacity-50"
          >
            {busy ? '派发中…' : '确认派发'}
          </button>
        </div>
      </form>
    </Modal>
  );
}
