import React, { useEffect, useState } from 'react';
import { Loader2, Sparkles, Wrench } from 'lucide-react';
import type { GroupMember } from '@/types/hub';
import { HubAvatar } from '@/components/ui/Avatar';
import { EMPTY_ACTIVITIES, useHubStore } from '@/store/useHubStore';

interface LiveActivityListProps {
  memberMap: Record<string, GroupMember>;
  groupId: string;
  activeTrackFilter?: string | null;
}

const PHASE_LABEL: Record<string, string> = {
  thinking: '思考处理中',
  tool: '执行工具中',
  streaming: '正在实时起草',
};

/**
 * Subscribes directly to the Zustand live-activity slice for `groupId`.
 * Streaming updates arriving every ~600ms over WebSocket re-render ONLY this leaf component,
 * never the parent App or virtualized message rows.
 */
export const LiveActivityList: React.FC<LiveActivityListProps> = React.memo(
  ({ memberMap, groupId, activeTrackFilter }) => {
    const activities = useHubStore((s) => s.liveActivitiesByGroup[groupId] ?? EMPTY_ACTIVITIES);
    const [now, setNow] = useState(() => Date.now());

    useEffect(() => {
      if (activities.length === 0) return;
      setNow(Date.now());
      const timer = window.setInterval(() => setNow(Date.now()), 2000);
      return () => window.clearInterval(timer);
    }, [activities.length]);

    const visible = activities.filter((item) => {
      if (!item || !item.active || item.phase === 'idle') return false;
      if (typeof item.expiresAt === 'number' && item.expiresAt <= now) return false;
      if (activeTrackFilter && item.trackId && item.trackId !== activeTrackFilter) return false;
      return true;
    });

    if (visible.length === 0) return null;

    return (
      <div
        className="mt-2 mb-3 flex flex-col gap-2 px-3 sm:px-5"
        data-testid="live-activity-list"
        aria-live="polite"
      >
        {visible.map((item) => {
          const member = memberMap[item.memberId] || null;
          const displayName = member?.name || item.memberName || item.memberId;
          const avatar = member?.avatar ?? item.memberAvatar ?? null;
          const phaseLabel = PHASE_LABEL[item.phase] || '处理中';

          return (
            <div
              key={item.memberId}
              data-testid={`live-activity-${item.memberId}`}
              className="flex items-start gap-2.5 max-w-[92%] sm:max-w-[78%]"
            >
              <div className="pt-0.5 shrink-0">
                <HubAvatar
                  avatar={avatar}
                  name={displayName}
                  groupId={groupId}
                  status="working"
                  size="sm"
                />
              </div>

              <div className="min-w-0 flex-1">
                <div className="mb-1 flex flex-wrap items-center gap-1.5 text-[11.5px] text-[var(--text-secondary)]">
                  <span className="font-medium text-[var(--text-primary)] truncate max-w-[180px]">
                    {displayName}
                  </span>
                  <span className="inline-flex items-center gap-1 rounded-full bg-sky-500/12 px-2 py-0.5 text-[10.5px] font-medium text-sky-700 dark:text-sky-300">
                    {item.phase === 'tool' ? (
                      <Wrench className="h-3 w-3 animate-pulse" />
                    ) : item.phase === 'streaming' ? (
                      <Sparkles className="h-3 w-3 animate-pulse" />
                    ) : (
                      <Loader2 className="h-3 w-3 animate-spin" />
                    )}
                    {phaseLabel}
                  </span>
                  {item.toolName && (
                    <span className="inline-flex items-center rounded-md border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)] max-w-[180px] truncate">
                      {item.toolName}
                    </span>
                  )}
                </div>

                <div className="rounded-2xl rounded-tl-md border border-dashed border-sky-400/45 dark:border-sky-400/35 bg-[var(--bg-surface)]/85 backdrop-blur-md px-3.5 py-2.5 shadow-xs">
                  {item.text && (
                    <div className="flex items-center gap-1.5 text-[12.5px] leading-snug text-[var(--text-secondary)]">
                      <span className="inline-block h-1.5 w-1.5 shrink-0 rounded-full bg-sky-500 animate-ping" />
                      <span className="break-words">{item.text}</span>
                    </div>
                  )}
                  {item.preview && (
                    <div
                      data-testid={`live-activity-preview-${item.memberId}`}
                      className={
                        item.text
                          ? 'mt-1.5 border-t border-[var(--border-hairline)] pt-1.5 text-[13px] leading-relaxed text-[var(--text-primary)]/85 whitespace-pre-wrap break-words'
                          : 'text-[13px] leading-relaxed text-[var(--text-primary)]/85 whitespace-pre-wrap break-words'
                      }
                    >
                      {item.preview}
                      <span
                        aria-hidden="true"
                        className="ml-0.5 inline-block h-[13px] w-[2px] align-middle bg-sky-500 animate-pulse"
                      />
                    </div>
                  )}
                  {!item.text && !item.preview && (
                    <div className="flex items-center gap-1.5 text-[12.5px] text-[var(--text-secondary)]">
                      <span className="inline-block h-1.5 w-1.5 rounded-full bg-sky-500 animate-bounce" />
                      <span className="inline-block h-1.5 w-1.5 rounded-full bg-sky-500 animate-bounce [animation-delay:120ms]" />
                      <span className="inline-block h-1.5 w-1.5 rounded-full bg-sky-500 animate-bounce [animation-delay:240ms]" />
                      <span className="ml-1">正在组织回复…</span>
                    </div>
                  )}
                </div>
              </div>
            </div>
          );
        })}
      </div>
    );
  },
);

LiveActivityList.displayName = 'LiveActivityList';
