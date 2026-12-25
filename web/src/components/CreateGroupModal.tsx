import React, { useEffect, useState } from 'react';
import { Infinity as InfinityIcon } from 'lucide-react';
import type { GroupDetail } from '@/types/hub';
import { api } from '@/api/client';
import { Modal } from '@/components/ui/Dialog';
import { LiquidGlassSegmented } from '@/components/ui/LiquidGlassSegmented';
import { Switch } from '@/components/ui/Switch';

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
