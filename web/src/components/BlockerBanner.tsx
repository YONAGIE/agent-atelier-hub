import React from 'react';
import { ArrowRight, ShieldAlert } from 'lucide-react';
import type { HubMessage } from '@/types/hub';

interface BlockerBannerProps {
  blockers: HubMessage[];
  onJumpToBlocker: (msgId: number) => void;
}

export function BlockerBanner({ blockers, onJumpToBlocker }: BlockerBannerProps) {
  if (!blockers || blockers.length === 0) return null;
  const first = blockers[0];

  return (
    <div className="relative z-10 shrink-0 border-b border-rose-500/20 bg-rose-500/[0.07] px-3 sm:px-4 py-1.5 sm:py-2 backdrop-blur-md">
      <div className="mx-auto flex max-w-[820px] items-center justify-between gap-2 sm:gap-3">
        <div className="flex min-w-0 flex-1 items-center gap-1.5 sm:gap-2 text-[12px] sm:text-[12.5px]">
          <ShieldAlert className="h-4 w-4 shrink-0 text-rose-500" />
          <span className="shrink-0 whitespace-nowrap font-semibold text-rose-600 dark:text-rose-300">
            {blockers.length} 个卡点待拍板
          </span>
          <span className="min-w-0 truncate text-[var(--text-secondary)]">
            {first.senderName ? `${first.senderName}：` : ''}
            {first.content}
          </span>
        </div>
        <button
          type="button"
          onClick={() => onJumpToBlocker(first.id)}
          className="inline-flex shrink-0 whitespace-nowrap items-center gap-1 rounded-full bg-rose-500/14 px-2.5 sm:px-3 py-1 text-[11.5px] font-semibold text-rose-600 dark:text-rose-300 hover:bg-rose-500/22 transition-colors cursor-pointer"
        >
          去拍板
          <ArrowRight className="h-3 w-3" />
        </button>
      </div>
    </div>
  );
}
