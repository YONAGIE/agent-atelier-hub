import React, { useEffect, useState } from 'react';
import type { GroupMember, HubMessage } from '@/types/hub';
import { api } from '@/api/client';
import { Modal } from '@/components/ui/Dialog';

export function RedispatchModal({
  message,
  members,
  groupId,
  onClose,
  onDone,
  onToast,
}: {
  message: HubMessage | null;
  members: GroupMember[];
  groupId: string;
  onClose: () => void;
  onDone: () => Promise<void>;
  onToast: (msg: string, tone?: 'info' | 'success' | 'error') => void;
}) {
  const aiMembers = members.filter(
    (m) => m.status !== 'left' && !m.isHuman && m.memberId !== 'owner' && m.clientType !== 'human',
  );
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
      await api.redispatchMessage(groupId, message.id, {
        targetMemberId: targetId || null,
        note: note.trim(),
      });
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
