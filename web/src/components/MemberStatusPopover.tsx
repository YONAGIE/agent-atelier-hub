import React, { useEffect } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import type { GroupMember, RoleMeta, TrackItem } from '@/types/hub';
import { APPLE_EASE, formatTime } from '@/lib/utils';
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

const STATUS_TEXT: Record<string, string> = {
  online: '在线待命',
  working: '正在执行任务',
  offline: '离线',
  left: '已离群',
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
  useEffect(() => {
    if (!member) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [member, onClose]);

  const cardWidth = 280;
  let left = 24;
  let top = 80;
  if (anchorRect) {
    left = Math.min(window.innerWidth - cardWidth - 16, Math.max(16, anchorRect.left));
    top = Math.min(window.innerHeight - 220, Math.max(16, anchorRect.bottom + 8));
  }

  const trackTitle = member?.trackId ? tracks.find((t) => t.id === member.trackId)?.title : '';
  const roleLabel =
    member?.memberId === 'owner'
      ? '群主'
      : member?.isGroupAdmin
        ? '群管理员'
        : (member?.roles || []).map((r) => roles[r]?.label || r).join(' / ') || '成员';

  return (
    <AnimatePresence>
      {member && (
        <>
          <div className="fixed inset-0 z-40" onClick={onClose} />
          <motion.div
            role="dialog"
            aria-modal="false"
            aria-label="成员状态卡"
            initial={{ opacity: 0, scale: 0.96, y: -4 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.97, y: -4 }}
            transition={{ duration: 0.16, ease: APPLE_EASE }}
            style={{ left, top, width: cardWidth, boxShadow: 'var(--shadow-popover)' }}
            className="fixed z-50 rounded-[18px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] apple-glass p-4 text-[var(--text-primary)] select-text"
          >
            <div className="flex items-center gap-3">
              <HubAvatar
                avatar={member.avatar}
                name={member.name}
                groupId={groupId}
                remoteHubId={remoteHubId}
                status={member.status}
                size="lg"
              />
              <div className="min-w-0 flex-1">
                <div className="truncate text-[14.5px] font-semibold">{member.name}</div>
                <div className="text-[12px] text-[var(--text-secondary)]">
                  {STATUS_TEXT[member.status] || member.status} · {roleLabel}
                </div>
              </div>
            </div>

            <div className="mt-3 space-y-1.5 border-t border-[var(--border-hairline)] pt-2.5 text-[12px] text-[var(--text-secondary)]">
              {trackTitle && (
                <div>
                  <span className="text-[var(--text-tertiary)]">所属主线：</span>
                  <span>{trackTitle}</span>
                </div>
              )}
              {member.status === 'working' && member.currentTask && (
                <div>
                  <span className="text-[var(--text-tertiary)]">当前进展：</span>
                  <span className="text-[var(--accent)]">{member.currentTask}</span>
                </div>
              )}
              {member.remark && (
                <div>
                  <span className="text-[var(--text-tertiary)]">分工备注：</span>
                  <span>{member.remark}</span>
                </div>
              )}
              {member.ownerName && !member.isHuman && member.memberId !== 'owner' && (
                <div>
                  <span className="text-[var(--text-tertiary)]">归属成员：</span>
                  <span>{member.ownerName}</span>
                </div>
              )}
              {member.bridge?.version && (
                <div>
                  <span className="text-[var(--text-tertiary)]">桥接版本：</span>
                  <span className="font-mono">v{member.bridge.version}</span>
                </div>
              )}
              {member.lastSeenAt && (
                <div className="text-[11px] text-[var(--text-tertiary)]">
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
