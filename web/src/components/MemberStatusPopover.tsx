import React, { useEffect, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import type { GroupMember, RoleMeta, SessionHistoryTurn, TrackItem } from '@/types/hub';
import { api } from '@/api/client';
import { APPLE_EASE, cn, formatRelativeMoment, formatTime } from '@/lib/utils';
import { HubAvatar } from '@/components/ui/Avatar';

interface MemberStatusPopoverProps {
  member: GroupMember | null;
  anchorRect: DOMRect | null;
  groupId: string;
  remoteHubId?: string | null;
  roles: Record<string, RoleMeta>;
  tracks: TrackItem[];
  onClose: () => void;
}

const STATUS_META: Record<
  string,
  { label: string; barCls: string; dotCls: string; pulse?: boolean }
> = {
  working: {
    label: '干活中',
    barCls: 'border-sky-500/25 bg-sky-500/12 text-sky-700 dark:text-sky-300',
    dotCls: 'bg-sky-500',
    pulse: true,
  },
  online: {
    label: '在线待命',
    barCls: 'border-emerald-500/22 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300',
    dotCls: 'bg-emerald-500',
  },
  offline: {
    label: '离线',
    barCls: 'border-[var(--border-hairline)] bg-[var(--bg-subtle)] text-[var(--text-secondary)]',
    dotCls: 'bg-zinc-400',
  },
  left: {
    label: '已离群',
    barCls: 'border-[var(--border-hairline)] bg-[var(--bg-subtle)] text-[var(--text-tertiary)]',
    dotCls: 'bg-zinc-300',
  },
};

/**
 * Pure read-only member status card popover triggered by clicking an avatar in chat.
 * Intentionally contains ZERO buttons or interactive forms.
 */
export function MemberStatusPopover({
  member,
  anchorRect,
  groupId,
  remoteHubId,
  roles,
  tracks,
  onClose,
}: MemberStatusPopoverProps) {
  const [recentTurn, setRecentTurn] = useState<SessionHistoryTurn | null>(null);

  useEffect(() => {
    if (!member) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [member, onClose]);

  const isHumanMember =
    !member || member.memberId === 'owner' || Boolean(member.isHuman || member.clientType === 'human');

  // Lightweight read-only recent session preview for AI members (so user can see what AI just worked on)
  useEffect(() => {
    setRecentTurn(null);
    if (!member || isHumanMember || !groupId) return;
    let active = true;
    api
      .getMemberSession(groupId, member.memberId, remoteHubId)
      .then((res) => {
        if (!active) return;
        const turns = res.history?.turns || res.turns || [];
        if (turns.length > 0) {
          const lastAssistant = [...turns].reverse().find((t) => t.role === 'assistant' && t.text?.trim());
          setRecentTurn(lastAssistant || turns[turns.length - 1] || null);
        }
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [member?.memberId, member?.status, member?.lastSeenAt, isHumanMember, groupId, remoteHubId]);

  const vpW = window.visualViewport?.width || window.innerWidth;
  const vpH = window.visualViewport?.height || window.innerHeight;
  const cardWidth = Math.min(308, Math.max(248, vpW - 24));
  const estHeight = 310;
  let left = 12;
  let top = 72;
  if (anchorRect) {
    left = Math.min(vpW - cardWidth - 12, Math.max(12, anchorRect.left));
    top = Math.min(vpH - estHeight - 12, Math.max(12, anchorRect.bottom + 8));
  }

  const trackTitle = member?.trackId ? tracks.find((t) => t.id === member.trackId)?.title : '';
  const roleBadges = member
    ? member.memberId === 'owner'
      ? ['群主']
      : member.isHuman || member.clientType === 'human'
        ? [member.isGroupAdmin ? '群管理员' : '真人协作者']
        : (member.roles || []).map((r) => roles[r]?.label || r)
    : [];

  const statusKey = member?.status || 'offline';
  const statusMeta = STATUS_META[statusKey] || STATUS_META.offline;
  const currentTask = String(member?.currentTask || '').trim();
  const statusTimeText =
    statusKey === 'working' && member?.currentTaskUpdatedAt
      ? `${formatRelativeMoment(member.currentTaskUpdatedAt)}更新`
      : member?.lastSeenAt
        ? `${formatRelativeMoment(member.lastSeenAt)}活跃`
        : '';

  return (
    <AnimatePresence>
      {member && (
        <>
          <div className="fixed inset-0 z-40" onClick={onClose} />
          <motion.div
            role="dialog"
            aria-modal="false"
            aria-label="成员状态卡"
            data-testid="member-status-popover"
            initial={{ opacity: 0, scale: 0.96, y: -4 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.97, y: -4 }}
            transition={{ duration: 0.16, ease: APPLE_EASE }}
            style={{ left, top, width: cardWidth, boxShadow: 'var(--shadow-popover)' }}
            className="fixed z-50 rounded-[20px] border border-[var(--border-subtle)] bg-white/[0.98] dark:bg-[#1c1e27]/[0.98] apple-glass p-4 text-[var(--text-primary)] select-text"
          >
            {/* Header */}
            <div className="flex items-start gap-3">
              <HubAvatar
                avatar={member.avatar}
                name={member.name}
                groupId={groupId}
                remoteHubId={remoteHubId}
                status={member.status}
                size="lg"
              />
              <div className="min-w-0 flex-1">
                <div className="truncate text-[15px] font-semibold tracking-[-0.01em]">{member.name}</div>
                <div className="mt-1 flex flex-wrap items-center gap-1">
                  {roleBadges.map((label, i) => (
                    <span
                      key={i}
                      className="rounded-full bg-[var(--accent-soft)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--accent)]"
                    >
                      {label}
                    </span>
                  ))}
                  {member.ownerName && !isHumanMember && (
                    <span className="rounded-full bg-emerald-500/12 px-2 py-0.5 text-[10.5px] font-medium text-emerald-700 dark:text-emerald-300">
                      {member.ownerName} 的 AI
                    </span>
                  )}
                </div>
              </div>
            </div>

            {/* Dedicated Live Status Bar */}
            <div
              data-testid="member-status-bar"
              data-status={statusKey}
              className={cn(
                'mt-3 flex items-center justify-between gap-2 rounded-[12px] border px-3 py-1.5 text-[12px] font-semibold',
                statusMeta.barCls,
              )}
            >
              <span className="inline-flex items-center gap-2">
                <span
                  className={cn(
                    'h-2 w-2 shrink-0 rounded-full',
                    statusMeta.dotCls,
                    statusMeta.pulse && 'animate-pulse',
                  )}
                />
                <span>{statusMeta.label}</span>
              </span>
              {statusTimeText && (
                <span className="text-[11px] font-normal opacity-80 tabular-nums">{statusTimeText}</span>
              )}
            </div>

            {/* Dedicated AI Work Task / Live State Card */}
            {(statusKey === 'working' || !isHumanMember) && (
              <div
                data-testid="member-work-task"
                className={cn(
                  'mt-2.5 rounded-[13px] border px-3 py-2.5 text-[12px]',
                  statusKey === 'working'
                    ? 'border-sky-500/25 bg-sky-500/[0.065]'
                    : 'border-[var(--border-hairline)] bg-[var(--bg-subtle)]/75',
                )}
              >
                <div className="text-[11px] font-semibold text-[var(--text-tertiary)]">
                  {statusKey === 'working' ? '当前工作任务' : 'AI 工作状态'}
                </div>
                {statusKey === 'working' ? (
                  <div className="mt-1 leading-relaxed font-medium text-[var(--text-primary)] break-words">
                    {currentTask || '正在执行本轮任务（未上报细分说明）'}
                  </div>
                ) : statusKey === 'online' ? (
                  <div className="mt-1 space-y-1.5">
                    <div className="text-[var(--text-secondary)]">
                      当前在线待命，无进行中任务（@点名 或发指令即可唤醒）
                    </div>
                    {recentTurn?.text && (
                      <div className="border-t border-[var(--border-hairline)] pt-1.5 text-[11.5px] text-[var(--text-secondary)]">
                        <span className="font-medium text-[var(--text-tertiary)]">
                          最近动态{recentTurn.ts ? ` (${formatTime(recentTurn.ts)})` : ''}：
                        </span>
                        <span className="line-clamp-2 break-words">{recentTurn.text}</span>
                      </div>
                    )}
                  </div>
                ) : (
                  <div className="mt-1 text-[var(--text-tertiary)]">
                    当前离线，桥接未连接，暂不接收新任务
                  </div>
                )}
              </div>
            )}

            {/* Metadata Details */}
            <div className="mt-3 space-y-1.5 border-t border-[var(--border-hairline)] pt-2.5 text-[12px] text-[var(--text-secondary)]">
              {trackTitle && (
                <div>
                  <span className="text-[var(--text-tertiary)]">所属主线：</span>
                  <span className="text-[var(--text-primary)]">{trackTitle}</span>
                </div>
              )}
              {member.remark && (
                <div>
                  <span className="text-[var(--text-tertiary)]">分工备注：</span>
                  <span>{member.remark}</span>
                </div>
              )}
              {member.bridge?.version && (
                <div>
                  <span className="text-[var(--text-tertiary)]">桥接版本：</span>
                  <span className="font-mono">v{member.bridge.version}</span>
                </div>
              )}
              {member.lastSeenAt && (
                <div className="text-[11px] text-[var(--text-tertiary)] tabular-nums">
                  最近活跃：{formatTime(member.lastSeenAt)}
                </div>
              )}
            </div>
          </motion.div>
        </>
      )}
    </AnimatePresence>
  );
}
