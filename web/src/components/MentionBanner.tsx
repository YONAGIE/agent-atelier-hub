import React from 'react';
import { ArrowRight, AtSign, X } from 'lucide-react';
import type { HubMessage } from '@/types/hub';
import { mentionTagLabel, type MentionHitKind } from '@/lib/mentions';

export interface PendingMentionItem {
  msg: HubMessage;
  kind: MentionHitKind;
}

interface MentionBannerProps {
  mentions: PendingMentionItem[];
  onJumpToMention: (msgId: number) => void;
  onDismissAll: () => void;
}

export function MentionBanner({ mentions, onJumpToMention, onDismissAll }: MentionBannerProps) {
  if (!mentions || mentions.length === 0) return null;
  const first = mentions[0];
  const label =
    first.kind === 'all'
      ? '@所有人'
      : first.kind === 'reply'
        ? '有人回复了你'
        : '有人@了你';

  return (
    <div
      data-testid="mention-banner"
      className="relative z-10 shrink-0 border-b border-amber-500/25 bg-amber-500/[0.09] px-3 sm:px-4 py-1.5 sm:py-2 backdrop-blur-md"
    >
      <div className="mx-auto flex max-w-[820px] items-center justify-between gap-2 sm:gap-3">
        <div className="flex min-w-0 flex-1 items-center gap-1.5 sm:gap-2 text-[12px] sm:text-[12.5px]">
          <AtSign className="h-4 w-4 shrink-0 text-amber-600 dark:text-amber-300" />
          <span className="shrink-0 whitespace-nowrap font-semibold text-amber-700 dark:text-amber-300">
            {label}
            {mentions.length > 1 ? ` (${mentions.length})` : ''}
          </span>
          <span className="min-w-0 truncate text-[var(--text-secondary)]">
            {first.msg.senderName ? `${first.msg.senderName} ${mentionTagLabel(first.kind)}：` : ''}
            {first.msg.content}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            onClick={() => onJumpToMention(first.msg.id)}
            className="inline-flex shrink-0 whitespace-nowrap items-center gap-1 rounded-full bg-amber-500/18 px-2.5 sm:px-3 py-1 text-[11.5px] font-semibold text-amber-700 dark:text-amber-200 hover:bg-amber-500/28 transition-colors cursor-pointer"
          >
            查看定位
            <ArrowRight className="h-3 w-3" />
          </button>
          <button
            type="button"
            onClick={onDismissAll}
            aria-label="关闭提醒"
            className="flex h-6 w-6 items-center justify-center rounded-full text-amber-700/70 dark:text-amber-300/70 hover:bg-amber-500/15 hover:text-amber-800 dark:hover:text-amber-200 transition-colors cursor-pointer"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>
    </div>
  );
}
