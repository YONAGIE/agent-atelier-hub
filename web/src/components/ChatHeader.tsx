import React from 'react';
import {
  ChevronLeft,
  Clock,
  Command,
  Layers,
  PanelLeft,
  PanelRight,
  Pause,
  Play,
} from 'lucide-react';
import type { GroupDetail } from '@/types/hub';
import { cn } from '@/lib/utils';
import { LiquidGlassSegmented } from '@/components/ui/LiquidGlassSegmented';
import { Tooltip } from '@/components/ui/Tooltip';

interface ChatHeaderProps {
  group: GroupDetail;
  selectedTrackId: string;
  onSelectTrack: (trackId: string) => void;
  sidebarOpen: boolean;
  onToggleSidebar: () => void;
  inspectorOpen: boolean;
  onToggleInspector: () => void;
  onMobileBack: () => void;
  onOpenGroupStatus: () => void;
  onOpenTimeline: () => void;
  onTogglePause: () => void;
  onOpenCommandPalette: () => void;
}

export const ChatHeader = React.memo(function ChatHeader({
  group,
  selectedTrackId,
  onSelectTrack,
  sidebarOpen,
  onToggleSidebar,
  inspectorOpen,
  onToggleInspector,
  onMobileBack,
  onOpenGroupStatus,
  onOpenTimeline,
  onTogglePause,
  onOpenCommandPalette,
}: ChatHeaderProps) {
  const tracks = group.state?.tracks || [];
  const openBlockers = group.openBlockers || [];
  const onlineCount = (group.members || []).filter((m) => m.status === 'online' || m.status === 'working').length;
  const workingCount = (group.members || []).filter((m) => m.status === 'working').length;
  const isChatMode = group.meta.chatStyle === 'chat';
  const isUnlimited = Boolean(group.meta.unlimitedMode);

  const trackOptions = [
    {
      id: 'ALL',
      label: '全部',
      badge: openBlockers.length || undefined,
    },
    ...tracks.map((t) => ({
      id: t.id,
      label: t.title,
      badge: openBlockers.filter((b) => b.trackId === t.id).length || undefined,
    })),
  ];

  return (
    <header className="@container mobile-safe-top relative z-20 shrink-0 border-b border-[var(--border-hairline)] bg-[var(--bg-glass)] apple-glass">
      <div className="relative flex h-[52px] sm:h-[56px] items-center justify-between gap-1.5 sm:gap-2 px-2 sm:px-4">
        {/* Left: Navigation & Group Identity */}
        <div className="flex min-w-0 flex-1 items-center gap-1 sm:gap-2 z-10">
          <button
            type="button"
            onClick={onMobileBack}
            aria-label="返回群列表"
            className="flex md:hidden h-8 w-8 shrink-0 items-center justify-center rounded-full text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer"
          >
            <ChevronLeft className="h-5 w-5" />
          </button>

          <Tooltip content={sidebarOpen ? '收起群列表' : '展开群列表'}>
            <button
              type="button"
              onClick={onToggleSidebar}
              aria-label="切换左侧栏"
              className="hidden md:flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] transition-colors cursor-pointer"
            >
              <PanelLeft className="h-4 w-4" />
            </button>
          </Tooltip>

          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5 min-w-0">
              <h2 className="min-w-0 truncate text-[14.5px] sm:text-[15px] font-semibold tracking-[-0.02em] text-[var(--text-primary)]">
                {group.meta.name}
              </h2>
              <span
                title={
                  isChatMode
                    ? '闲聊模式：轻松 1～2 句大白话自然交流'
                    : '工作模式：不限制 AI 格式，原生编译 Markdown 与 KaTeX 公式'
                }
                className={cn(
                  'hidden sm:inline-flex shrink-0 whitespace-nowrap items-center rounded-full px-2 py-0.5 text-[10.5px] font-medium',
                  isChatMode
                    ? 'bg-amber-500/14 text-amber-700 dark:text-amber-300'
                    : 'bg-sky-500/12 text-sky-700 dark:text-sky-300',
                )}
              >
                {isChatMode ? '闲聊' : '工作'}
              </span>
              {isUnlimited && (
                <span
                  title="无限制模式：关闭轮次限制且不接受发起拍板卡"
                  className="hidden sm:inline-flex shrink-0 whitespace-nowrap items-center rounded-full bg-violet-500/14 px-2 py-0.5 text-[10.5px] font-medium text-violet-700 dark:text-violet-300"
                >
                  ∞ 无限制
                </span>
              )}
              {group.meta.paused && (
                <span className="shrink-0 whitespace-nowrap rounded-full bg-amber-500/15 px-1.5 sm:px-2 py-0.5 text-[10px] sm:text-[10.5px] font-semibold text-amber-600 dark:text-amber-300">
                  已暂停
                </span>
              )}
            </div>
            <div className="flex items-center gap-1 sm:gap-1.5 whitespace-nowrap overflow-hidden text-[11px] sm:text-[11.5px] text-[var(--text-tertiary)] tabular-nums">
              <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-emerald-500" />
              <span>{onlineCount} 在线</span>
              <span className="inline sm:hidden">·</span>
              <span
                className={cn(
                  'inline sm:hidden font-medium',
                  isChatMode ? 'text-amber-600 dark:text-amber-300' : 'text-sky-600 dark:text-sky-300',
                )}
              >
                {isChatMode ? '闲聊' : '工作'}
              </span>
              {isUnlimited && (
                <span className="inline sm:hidden font-medium text-violet-600 dark:text-violet-300">
                  · 无限
                </span>
              )}
              {workingCount > 0 && (
                <span className="hidden sm:inline-flex items-center gap-1.5">
                  <span>·</span>
                  <span className="text-[var(--accent)]">{workingCount} 工作中</span>
                </span>
              )}
            </div>
          </div>
        </div>

        {/* Center: Optically Dead-Centered Draggable Track Switcher (when center stage >= 820px) */}
        {tracks.length > 0 && (
          <div className="hidden @[820px]:flex pointer-events-none absolute inset-x-0 justify-center px-56">
            <div className="pointer-events-auto max-w-full overflow-x-auto no-scrollbar">
              <LiquidGlassSegmented
                size="sm"
                ariaLabel="主线筛选切换"
                value={selectedTrackId}
                onChange={onSelectTrack}
                options={trackOptions}
              />
            </div>
          </div>
        )}

        {/* Right: Single #groupStatusBtn + Timeline + Pause + Command + Inspector */}
        <div className="flex shrink-0 items-center gap-0.5 sm:gap-1 z-10">
          <button
            id="groupStatusBtn"
            type="button"
            onClick={onOpenGroupStatus}
            className="inline-flex h-8 shrink-0 items-center gap-1 sm:gap-1.5 whitespace-nowrap rounded-full border border-[var(--border-hairline)] bg-[var(--bg-subtle)] hover:bg-[var(--bg-hover)] px-2 sm:px-3 text-[11.5px] sm:text-[12px] font-medium text-[var(--text-primary)] transition-colors cursor-pointer"
          >
            <Layers className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />
            <span>群状态</span>
            {workingCount > 0 && (
              <span className="inline-flex items-center gap-1 rounded-full bg-sky-500/15 px-1.5 py-0.5 text-[10px] sm:text-[10.5px] font-semibold text-sky-600 dark:text-sky-300 tabular-nums">
                <span className="h-1.5 w-1.5 rounded-full bg-sky-500 animate-pulse" />
                <span>{workingCount}</span>
                <span className="hidden sm:inline">干活中</span>
              </span>
            )}
          </button>

          <Tooltip content="关键进展时间线">
            <button
              type="button"
              onClick={onOpenTimeline}
              aria-label="时间线"
              className="flex h-8 w-8 items-center justify-center rounded-full text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] transition-colors cursor-pointer"
            >
              <Clock className="h-4 w-4" />
            </button>
          </Tooltip>

          {group.viewer?.canManageGroup && (
            <Tooltip content={group.meta.paused ? '恢复协作' : '暂停自动唤醒'}>
              <button
                type="button"
                onClick={onTogglePause}
                aria-label={group.meta.paused ? '恢复协作' : '暂停群组'}
                className={cn(
                  'flex h-8 w-8 items-center justify-center rounded-full transition-colors cursor-pointer',
                  group.meta.paused
                    ? 'bg-amber-500/15 text-amber-600 dark:text-amber-300 hover:bg-amber-500/25'
                    : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]',
                )}
              >
                {group.meta.paused ? <Play className="h-3.5 w-3.5" /> : <Pause className="h-3.5 w-3.5" />}
              </button>
            </Tooltip>
          )}

          <Tooltip content="快捷命令 (Ctrl+K)">
            <button
              type="button"
              onClick={onOpenCommandPalette}
              aria-label="命令面板"
              className="hidden sm:flex h-8 w-8 items-center justify-center rounded-full text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] transition-colors cursor-pointer"
            >
              <Command className="h-4 w-4" />
            </button>
          </Tooltip>

          <Tooltip content={inspectorOpen ? '收起成员栏' : '展开成员栏'}>
            <button
              type="button"
              onClick={onToggleInspector}
              aria-label="切换右侧成员栏"
              className={cn(
                'flex h-8 w-8 items-center justify-center rounded-full transition-colors cursor-pointer',
                inspectorOpen
                  ? 'bg-[var(--accent-soft)] text-[var(--accent)]'
                  : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]',
              )}
            >
              <PanelRight className="h-4 w-4" />
            </button>
          </Tooltip>
        </div>
      </div>

      {/* Compact Secondary Track Strip when center stage < 820px */}
      {tracks.length > 0 && (
        <div className="no-scrollbar flex @[820px]:hidden items-center overflow-x-auto border-t border-[var(--border-hairline)] px-2.5 py-1.5">
          <div className="mx-auto w-max">
            <LiquidGlassSegmented
              size="sm"
              ariaLabel="主线筛选切换"
              value={selectedTrackId}
              onChange={onSelectTrack}
              options={trackOptions}
            />
          </div>
        </div>
      )}
    </header>
  );
});
