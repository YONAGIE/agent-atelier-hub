import React, { useEffect, useMemo, useState } from 'react';
import {
  ArrowUpRight,
  CheckCircle2,
  Clock,
  FileCode2,
  ShieldAlert,
  Sparkles,
  XCircle,
} from 'lucide-react';
import type { GroupDetail, TimelineItem } from '@/types/hub';
import { api } from '@/api/client';
import { cn, formatTime } from '@/lib/utils';
import { Modal } from '@/components/ui/Dialog';
import { LiquidGlassSegmented } from '@/components/ui/LiquidGlassSegmented';

interface TimelineOverlayProps {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  group: GroupDetail | null;
  remoteHubId?: string | null;
  onJumpToMessage: (msgId: number) => void;
}

const KIND_STYLE: Record<TimelineItem['kind'], { label: string; tone: string; icon: React.ReactNode }> = {
  deliverable: {
    label: '成果交付',
    tone: 'bg-emerald-500/12 text-emerald-600 dark:text-emerald-300',
    icon: <Sparkles className="h-3.5 w-3.5" />,
  },
  review_pass: {
    label: '验收通过',
    tone: 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300',
    icon: <CheckCircle2 className="h-3.5 w-3.5" />,
  },
  review_reject: {
    label: '退回修改',
    tone: 'bg-amber-500/15 text-amber-700 dark:text-amber-300',
    icon: <XCircle className="h-3.5 w-3.5" />,
  },
  blocker: {
    label: '卡点',
    tone: 'bg-rose-500/15 text-rose-600 dark:text-rose-300',
    icon: <ShieldAlert className="h-3.5 w-3.5" />,
  },
  decision: {
    label: '群主拍板',
    tone: 'bg-indigo-500/15 text-indigo-600 dark:text-indigo-300',
    icon: <CheckCircle2 className="h-3.5 w-3.5" />,
  },
};

export function TimelineOverlay({ open, onOpenChange, group, remoteHubId, onJumpToMessage }: TimelineOverlayProps) {
  const [kindFilter, setKindFilter] = useState<'all' | 'deliverable' | 'review' | 'blocker'>('all');
  const [trackFilter, setTrackFilter] = useState<string>('ALL');
  const [fetchedItems, setFetchedItems] = useState<TimelineItem[] | null>(null);

  useEffect(() => {
    if (!open || !group?.meta?.id) return;
    let active = true;
    api
      .getOverview(group.meta.id, remoteHubId)
      .then((ov) => {
        if (active) setFetchedItems(ov.timeline || []);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [open, group?.meta?.id, group?.messages?.length, remoteHubId]);

  const items = fetchedItems ?? group?.overview?.timeline ?? [];
  const tracks = group?.state?.tracks || [];

  const filtered = useMemo(() => {
    return [...items]
      .reverse()
      .filter((item) => {
        if (trackFilter !== 'ALL' && item.trackId !== trackFilter) return false;
        if (kindFilter === 'deliverable') return item.kind === 'deliverable';
        if (kindFilter === 'review') return item.kind === 'review_pass' || item.kind === 'review_reject';
        if (kindFilter === 'blocker') return item.kind === 'blocker' || item.kind === 'decision';
        return true;
      });
  }, [items, kindFilter, trackFilter]);

  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      title={`${group?.meta?.name || ''} · 关键进展时间线`}
      description="自动汇聚所有成果交付、验收结论、卡点上报与群主拍板，点击即可定位原消息。"
      maxWidthClass="max-w-[720px]"
    >
      <div className="p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <LiquidGlassSegmented
            size="sm"
            ariaLabel="时间线类型筛选"
            value={kindFilter}
            onChange={setKindFilter}
            options={[
              { id: 'all', label: `全部 (${items.length})` },
              { id: 'deliverable', label: '交付' },
              { id: 'review', label: '验收' },
              { id: 'blocker', label: '卡点/拍板' },
            ]}
          />

          {tracks.length > 1 && (
            <select
              value={trackFilter}
              onChange={(e) => setTrackFilter(e.target.value)}
              className="rounded-full border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-3 py-1.5 text-[12px] text-[var(--text-primary)]"
            >
              <option value="ALL">全部主线</option>
              {tracks.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.title}
                </option>
              ))}
            </select>
          )}
        </div>

        {filtered.length === 0 ? (
          <div className="flex flex-col items-center justify-center py-12 text-center text-[13px] text-[var(--text-tertiary)]">
            <Clock className="mb-2 h-7 w-7 opacity-50" />
            暂无符合条件的关键里程碑记录
          </div>
        ) : (
          <div className="relative space-y-3 before:absolute before:left-[15px] before:top-2 before:bottom-2 before:w-[1.5px] before:bg-[var(--border-hairline)]">
            {filtered.map((item) => {
              const meta = KIND_STYLE[item.kind];
              return (
                <div key={item.id} className="relative pl-9">
                  <span className="absolute left-[10px] top-3.5 h-2.5 w-2.5 rounded-full bg-[var(--accent)] ring-4 ring-[var(--bg-elevated)]" />
                  <div className="rounded-[16px] border border-[var(--border-hairline)] bg-[var(--bg-subtle)]/55 p-3.5 hover:border-[var(--border-subtle)] transition-colors">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className={cn('inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-semibold', meta.tone)}>
                          {meta.icon}
                          {meta.label}
                        </span>
                        <span className="text-[13px] font-semibold text-[var(--text-primary)]">
                          {item.actorName}
                        </span>
                        {item.trackTitle && (
                          <span className="rounded-full bg-[var(--bg-elevated)] px-2 py-0.5 text-[10.5px] text-[var(--text-secondary)]">
                            {item.trackTitle}
                          </span>
                        )}
                        {item.reviewStatus && (
                          <span
                            className={cn(
                              'rounded-full px-2 py-0.5 text-[10.5px] font-medium',
                              item.reviewStatus === 'passed'
                                ? 'bg-emerald-500/12 text-emerald-600 dark:text-emerald-300'
                                : item.reviewStatus === 'rejected'
                                  ? 'bg-amber-500/12 text-amber-600 dark:text-amber-300'
                                  : 'bg-[var(--bg-elevated)] text-[var(--text-tertiary)]',
                            )}
                          >
                            {item.reviewStatus === 'passed' ? '已验收' : item.reviewStatus === 'rejected' ? '已退回' : '待验收'}
                          </span>
                        )}
                      </div>
                      <div className="flex items-center gap-2">
                        <span className="text-[11px] text-[var(--text-tertiary)] tabular-nums">
                          {formatTime(item.ts)}
                        </span>
                        <button
                          type="button"
                          onClick={() => {
                            onOpenChange(false);
                            onJumpToMessage(item.messageId);
                          }}
                          className="inline-flex items-center gap-0.5 rounded-full bg-[var(--accent-soft)] px-2.5 py-0.5 text-[11px] font-medium text-[var(--accent)] hover:opacity-90 cursor-pointer"
                        >
                          定位
                          <ArrowUpRight className="h-3 w-3" />
                        </button>
                      </div>
                    </div>

                    {item.purpose && (
                      <div className="mt-1.5 text-[12px] font-medium text-[var(--text-primary)]">
                        目标：{item.purpose}
                      </div>
                    )}
                    <p className="mt-1 text-[12.5px] leading-relaxed text-[var(--text-secondary)] whitespace-pre-wrap">
                      {item.summary}
                    </p>
                    {item.files && item.files.length > 0 && (
                      <div className="mt-2 flex flex-wrap gap-1.5">
                        {item.files.map((f, idx) => (
                          <span
                            key={idx}
                            className="inline-flex items-center gap-1 rounded-md bg-[var(--bg-elevated)] border border-[var(--border-hairline)] px-2 py-0.5 font-mono text-[11px] text-[var(--text-secondary)]"
                          >
                            <FileCode2 className="h-3 w-3 text-[var(--accent)]" />
                            {f}
                          </span>
                        ))}
                      </div>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </Modal>
  );
}
