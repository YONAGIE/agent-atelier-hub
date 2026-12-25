import { AlertCircle, ChevronLeft, Plus, RefreshCw, Sparkles } from 'lucide-react';
import type { GroupSummary } from '@/types/hub';
import { cn } from '@/lib/utils';

export function SwitchingGroupStage({
  switchingGroup,
  groupLoadError,
  onMobileBack,
  onRetry,
}: {
  switchingGroup: GroupSummary;
  groupLoadError: string | null;
  onMobileBack: () => void;
  onRetry: () => void;
}) {
  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="group-switching-stage">
      <div className="mobile-safe-top flex shrink-0 items-center justify-between gap-2 border-b border-[var(--border-hairline)] px-3 py-2.5 sm:px-4">
        <div className="flex min-w-0 items-center gap-2">
          <button
            type="button"
            onClick={onMobileBack}
            aria-label="返回群列表"
            className="flex md:hidden h-8 w-8 shrink-0 items-center justify-center rounded-full text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer"
          >
            <ChevronLeft className="h-5 w-5" />
          </button>
          <div className="min-w-0">
            <div
              data-testid="switching-group-title"
              className="truncate text-[15px] font-semibold tracking-[-0.02em] text-[var(--text-primary)]"
            >
              {switchingGroup.name}
            </div>
            <div className="text-[11.5px] text-[var(--text-tertiary)]">
              {groupLoadError ? '加载遇到问题' : '正在同步最新消息…'}
            </div>
          </div>
        </div>
      </div>

      {groupLoadError ? (
        <div
          data-testid="group-load-error"
          className="flex flex-1 flex-col items-center justify-center px-6 py-12 text-center"
        >
          <div className="flex h-12 w-12 items-center justify-center rounded-2xl bg-rose-500/12 text-rose-500">
            <AlertCircle className="h-6 w-6" />
          </div>
          <h3 className="mt-4 text-[15.5px] font-semibold text-[var(--text-primary)]">
            加载「{switchingGroup.name}」失败
          </h3>
          <p className="mt-1.5 max-w-[360px] text-[13px] text-[var(--text-secondary)]">
            {groupLoadError}
          </p>
          <div className="mt-4 flex items-center gap-2.5">
            <button
              type="button"
              onClick={onRetry}
              style={{ background: 'var(--cta-bg)', color: 'var(--cta-text)', boxShadow: 'var(--cta-shadow)' }}
              className="inline-flex items-center gap-1.5 rounded-full px-4 py-2 text-[13px] font-medium cursor-pointer"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              立即重试
            </button>
            <button
              type="button"
              onClick={onMobileBack}
              className="inline-flex md:hidden items-center gap-1 rounded-full border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-3.5 py-2 text-[13px] text-[var(--text-secondary)] cursor-pointer"
            >
              返回列表
            </button>
          </div>
        </div>
      ) : (
        <div
          data-testid="group-loading-skeleton"
          className="mx-auto flex w-full max-w-[860px] flex-1 flex-col gap-4 px-4 py-6"
        >
          {[false, true, false, false].map((isMine, idx) => (
            <div key={idx} className={cn('flex items-start gap-2.5', isMine && 'flex-row-reverse')}>
              <div className="h-8 w-8 shrink-0 animate-pulse rounded-full bg-[var(--bg-subtle)]" />
              <div
                className={cn(
                  'h-14 animate-pulse rounded-2xl bg-[var(--bg-subtle)]',
                  idx === 0 ? 'w-[62%]' : idx === 1 ? 'w-[44%]' : idx === 2 ? 'w-[70%]' : 'w-[52%]',
                )}
              />
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export function EmptyWorkspaceStage({
  canCreateGroup,
  onCreateGroup,
}: {
  canCreateGroup: boolean;
  onCreateGroup: () => void;
}) {
  return (
    <div className="flex flex-1 flex-col items-center justify-center p-8 text-center">
      <div
        style={{ background: 'var(--cta-bg)', boxShadow: 'var(--cta-shadow)' }}
        className="flex h-14 w-14 items-center justify-center rounded-[18px] text-white"
      >
        <Sparkles className="h-7 w-7" />
      </div>
      <h2 className="mt-4 text-[19px] font-semibold tracking-[-0.02em]">欢迎来到 Agent Atelier Hub</h2>
      <p className="mt-1.5 max-w-[380px] text-[13.5px] text-[var(--text-secondary)]">
        选择一个左侧协作群，或者新建一个多会话 AI 协作群，开始跨平台实时协同。
      </p>
      {canCreateGroup && (
        <button
          type="button"
          onClick={onCreateGroup}
          style={{ background: 'var(--cta-bg)', color: 'var(--cta-text)', boxShadow: 'var(--cta-shadow)' }}
          className="mt-5 inline-flex items-center gap-1.5 rounded-full px-5 py-2.5 text-[13.5px] font-medium cursor-pointer"
        >
          <Plus className="h-4 w-4" />
          新建协作群
        </button>
      )}
    </div>
  );
}
