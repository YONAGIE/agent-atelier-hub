import React, { forwardRef, useCallback, useImperativeHandle, useMemo, useRef } from 'react';
import { Virtuoso, type ListRange, type VirtuosoHandle } from 'react-virtuoso';
import { Loader2, MessageSquare, Plus } from 'lucide-react';
import type { GroupDetail, GroupMember, HubMessage } from '@/types/hub';
import { checkMessageMentionsMe } from '@/lib/mentions';
import { ChatMessage, type ResolveBlockerPayload } from '@/components/ChatMessage';
import { LiveActivityList } from '@/components/LiveActivityList';
import { useHubStore } from '@/store/useHubStore';

export const BASE_FIRST_ITEM_INDEX = 1_000_000;

export interface ChatMessageListHandle {
  scrollToBottom: (behavior?: 'auto' | 'smooth') => void;
  scrollToMessageId: (msgId: number) => boolean;
}

interface ChatMessageListProps {
  group: GroupDetail;
  messages: HubMessage[];
  firstItemIndex: number;
  scopeKey: string;
  selectedTrackId: string;
  myDisplayName: string;
  memberMap: Record<string, GroupMember>;
  hasMoreMessages: boolean;
  loadingOlder: boolean;
  autoCollapseLong: boolean;
  expandedMsgIds: Set<number>;
  activeMentionIds: Set<number>;
  onDismissMention: (msgId: number) => void;
  onLoadOlder: () => void;
  onAtBottomChange: (atBottom: boolean) => void;
  onVisibleRangeChange?: (startArrayIdx: number, endArrayIdx: number) => void;
  onOpenAiInvite: () => void;
  onToggleExpand: (msgId: number) => void;
  onJumpToMessage: (msgId: number) => void;
  onOpenContextMenu: (msg: HubMessage, x: number, y: number, selectedText?: string) => void;
  onResolveBlocker: (msg: HubMessage, payload: ResolveBlockerPayload) => Promise<void>;
  onRetryPending: (tempId: string) => void;
  onDismissPending: (tempId: string) => void;
  onOpenLightbox: (src: string) => void;
  onAvatarClick: (member: GroupMember, anchorEl: HTMLElement) => void;
  onAvatarLongPress: (member: GroupMember) => void;
  onToast: (msg: string, tone?: 'info' | 'success' | 'error') => void;
}

interface VirtuosoContext {
  groupId: string;
  memberMap: Record<string, GroupMember>;
  activeTrackFilter: string | null;
  hasMoreMessages: boolean;
  loadingOlder: boolean;
  onLoadOlder: () => void;
}

const VirtuosoHeader: React.FC<{ context?: VirtuosoContext }> = ({ context }) => {
  if (!context) return <div className="h-3 sm:h-4" />;
  return (
    <div className="mx-auto max-w-[860px] pt-3 sm:pt-4">
      {context.hasMoreMessages && (
        <div className="mb-3 flex justify-center">
          <button
            type="button"
            disabled={context.loadingOlder}
            onClick={context.onLoadOlder}
            data-testid="load-older-btn"
            className="inline-flex items-center gap-1.5 rounded-full border border-[var(--border-hairline)] bg-[var(--bg-subtle)] hover:bg-[var(--bg-hover)] px-3.5 py-1 text-[12px] font-medium text-[var(--text-secondary)] transition-colors cursor-pointer disabled:opacity-60"
          >
            {context.loadingOlder && <Loader2 className="h-3 w-3 animate-spin" />}
            {context.loadingOlder ? '正在加载历史消息…' : '加载更早的历史消息'}
          </button>
        </div>
      )}
    </div>
  );
};

const VirtuosoFooter: React.FC<{ context?: VirtuosoContext }> = ({ context }) => {
  if (!context) return <div className="h-4 md:h-[156px]" />;
  return (
    <div className="mx-auto max-w-[860px] pb-3 md:pb-[156px]">
      <LiveActivityList
        memberMap={context.memberMap}
        groupId={context.groupId}
        activeTrackFilter={context.activeTrackFilter}
      />
    </div>
  );
};

const VIRTUOSO_COMPONENTS = {
  Header: VirtuosoHeader,
  Footer: VirtuosoFooter,
};

export const ChatMessageList = React.memo(
  forwardRef<ChatMessageListHandle, ChatMessageListProps>(function ChatMessageList(
    {
      group,
      messages,
      firstItemIndex,
      scopeKey,
      selectedTrackId,
      myDisplayName,
      memberMap,
      hasMoreMessages,
      loadingOlder,
      autoCollapseLong,
      expandedMsgIds,
      activeMentionIds,
      onDismissMention,
      onLoadOlder,
      onAtBottomChange,
      onVisibleRangeChange,
      onOpenAiInvite,
      onToggleExpand,
      onJumpToMessage,
      onOpenContextMenu,
      onResolveBlocker,
      onRetryPending,
      onDismissPending,
      onOpenLightbox,
      onAvatarClick,
      onAvatarLongPress,
      onToast,
    },
    ref,
  ) {
    const virtuosoRef = useRef<VirtuosoHandle>(null);
    const scrollerRef = useRef<HTMLElement | null>(null);
    const messagesRef = useRef(messages);
    messagesRef.current = messages;
    const firstItemIndexRef = useRef(firstItemIndex);
    firstItemIndexRef.current = firstItemIndex;

    const myId = group.viewer?.memberId || 'owner';
    const isViewerOwner = Boolean(group.viewer?.isGroupOwner || myId === 'owner');
    const canManageGroup = Boolean(group.viewer?.canManageGroup);

    useImperativeHandle(
      ref,
      () => ({
        scrollToBottom(behavior: 'auto' | 'smooth' = 'smooth') {
          const total = messagesRef.current.length;
          if (total === 0) return;
          const scroller = scrollerRef.current;
          const distFromBottom = scroller
            ? scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight
            : 0;
          // Use instant jump when far away (> 2 viewports) so variable-height rows & Footer never fall short mid-animation
          const effectiveBehavior = distFromBottom > 1600 ? 'auto' : behavior;
          virtuosoRef.current?.scrollToIndex({
            index: 'LAST',
            align: 'end',
            behavior: effectiveBehavior,
          });
          const snapTrueBottom = () => {
            const el = scrollerRef.current;
            if (!el) return;
            el.scrollTop = el.scrollHeight;
          };
          if (effectiveBehavior === 'auto') {
            requestAnimationFrame(() => {
              snapTrueBottom();
              requestAnimationFrame(() => {
                virtuosoRef.current?.scrollToIndex({ index: 'LAST', align: 'end', behavior: 'auto' });
                snapTrueBottom();
              });
            });
            window.setTimeout(snapTrueBottom, 160);
          } else {
            window.setTimeout(() => {
              const el = scrollerRef.current;
              if (el && el.scrollHeight - el.scrollTop - el.clientHeight > 80) {
                el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
              }
            }, 220);
          }
        },
        scrollToMessageId(msgId: number) {
          const idx = messagesRef.current.findIndex((m) => m.id === msgId);
          if (idx < 0) return false;
          virtuosoRef.current?.scrollToIndex({
            index: idx,
            align: 'center',
            behavior: 'smooth',
          });
          const flash = (attempt: number) => {
            const el = scrollerRef.current?.querySelector(`[data-msg-id="${msgId}"]`) as HTMLElement | null;
            if (el) {
              el.classList.remove('msg-flash');
              void el.offsetWidth;
              el.classList.add('msg-flash');
            } else if (attempt < 6) {
              window.setTimeout(() => flash(attempt + 1), 60);
            }
          };
          window.setTimeout(() => flash(0), 80);
          return true;
        },
      }),
      [],
    );

    const handleAtBottomChange = useCallback(
      (atBottom: boolean) => {
        useHubStore.getState().setScrollBottom(!atBottom, atBottom);
        onAtBottomChange(atBottom);
      },
      [onAtBottomChange],
    );

    const handleRangeChanged = useCallback(
      (range: ListRange) => {
        if (!onVisibleRangeChange) return;
        const startIdx = Math.max(0, range.startIndex - firstItemIndexRef.current);
        const endIdx = Math.max(startIdx, range.endIndex - firstItemIndexRef.current);
        onVisibleRangeChange(startIdx, endIdx);
      },
      [onVisibleRangeChange],
    );

    const handleStartReached = useCallback(() => {
      if (hasMoreMessages && !loadingOlder) {
        onLoadOlder();
      }
    }, [hasMoreMessages, loadingOlder, onLoadOlder]);

    const handleFollowOutput = useCallback((isAtBottom: boolean) => {
      return isAtBottom ? 'smooth' : false;
    }, []);

    const virtuosoContext = useMemo<VirtuosoContext>(
      () => ({
        groupId: group.meta.id,
        memberMap,
        activeTrackFilter: selectedTrackId === 'ALL' ? null : selectedTrackId,
        hasMoreMessages,
        loadingOlder,
        onLoadOlder,
      }),
      [group.meta.id, memberMap, selectedTrackId, hasMoreMessages, loadingOlder, onLoadOlder],
    );

    const renderItem = useCallback(
      (_virtIndex: number, msg: HubMessage) => {
        const isMe = msg.memberId === myId;
        const mentionKind =
          !isMe && activeMentionIds.has(msg.id)
            ? checkMessageMentionsMe(msg, {
                myMemberId: myId,
                myName: myDisplayName,
                isOwner: isViewerOwner,
              })
            : null;
        return (
          <div className="mx-auto max-w-[860px]">
            <ChatMessage
              message={msg}
              groupId={group.meta.id}
              isMe={isMe}
              mentionKind={mentionKind}
              onDismissMention={onDismissMention}
              canManageGroup={canManageGroup}
              senderMember={memberMap[msg.memberId] || null}
              members={group.members}
              expanded={!autoCollapseLong || expandedMsgIds.has(msg.id)}
              onToggleExpand={onToggleExpand}
              onJumpToMessage={onJumpToMessage}
              onOpenContextMenu={onOpenContextMenu}
              onResolveBlocker={onResolveBlocker}
              onRetryPending={onRetryPending}
              onDismissPending={onDismissPending}
              onOpenLightbox={onOpenLightbox}
              onAvatarClick={onAvatarClick}
              onAvatarLongPress={onAvatarLongPress}
              onToast={onToast}
            />
          </div>
        );
      },
      [
        myId,
        myDisplayName,
        isViewerOwner,
        group.meta.id,
        group.members,
        canManageGroup,
        memberMap,
        autoCollapseLong,
        expandedMsgIds,
        activeMentionIds,
        onDismissMention,
        onToggleExpand,
        onJumpToMessage,
        onOpenContextMenu,
        onResolveBlocker,
        onRetryPending,
        onDismissPending,
        onOpenLightbox,
        onAvatarClick,
        onAvatarLongPress,
        onToast,
      ],
    );

    if (messages.length === 0) {
      return (
        <div className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden pt-3 sm:pt-4 pb-3 md:pb-[156px]">
          <div className="mx-auto max-w-[860px]">
            <div className="flex flex-col items-center justify-center px-6 py-20 text-center">
              <div className="flex h-12 w-12 items-center justify-center rounded-2xl bg-[var(--accent-soft)] text-[var(--accent)]">
                <MessageSquare className="h-6 w-6" />
              </div>
              <h3 className="mt-4 text-[16px] font-semibold text-[var(--text-primary)]">
                {group.meta.name} 已准备就绪
              </h3>
              <p className="mt-1.5 max-w-[360px] text-[13px] text-[var(--text-secondary)] leading-relaxed">
                发一条消息或 @点名 你的 AI 成员开始协作；也可以先生成 AI 邀请码接入更多会话。
              </p>
              <button
                type="button"
                onClick={onOpenAiInvite}
                style={{
                  background: 'var(--cta-bg)',
                  color: 'var(--cta-text)',
                  boxShadow: 'var(--cta-shadow)',
                }}
                className="mt-4 inline-flex items-center gap-1.5 rounded-full px-4 py-2 text-[13px] font-medium cursor-pointer"
              >
                <Plus className="h-4 w-4" />
                生成 AI 邀请码
              </button>
            </div>
            <LiveActivityList
              memberMap={memberMap}
              groupId={group.meta.id}
              activeTrackFilter={selectedTrackId === 'ALL' ? null : selectedTrackId}
            />
          </div>
        </div>
      );
    }

    return (
      <div className="min-h-0 flex-1 w-full overflow-hidden" data-testid="virtuoso-chat-stage">
        <Virtuoso<HubMessage, VirtuosoContext>
          key={scopeKey}
          ref={virtuosoRef}
          scrollerRef={(el) => {
            scrollerRef.current = el as HTMLElement | null;
          }}
          style={{ height: '100%', width: '100%', overflowX: 'hidden' }}
          data={messages}
          firstItemIndex={firstItemIndex}
          initialTopMostItemIndex={Math.max(0, messages.length - 1)}
          alignToBottom
          followOutput={handleFollowOutput}
          atBottomThreshold={120}
          atBottomStateChange={handleAtBottomChange}
          rangeChanged={handleRangeChanged}
          startReached={handleStartReached}
          increaseViewportBy={{ top: 320, bottom: 320 }}
          defaultItemHeight={96}
          computeItemKey={(_index, msg) => msg._tempId || msg.id}
          context={virtuosoContext}
          components={VIRTUOSO_COMPONENTS}
          itemContent={renderItem}
        />
      </div>
    );
  }),
);
