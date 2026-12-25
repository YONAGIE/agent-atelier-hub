import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { AuthMeResponse, GroupDetail, GroupSummary, HubMessage } from '@/types/hub';
import type { PendingMentionItem } from '@/components/MentionBanner';
import type { UiPrefs } from '@/components/SettingsModal';
import {
  checkMessageMentionsMe,
  mentionTagLabel,
  playMentionChime,
  sendBrowserMentionNotification,
} from '@/lib/mentions';

const EMPTY_NUM_SET = new Set<number>();
const MENTION_FLASH_MS = 4000;

export type PushToastFn = (
  message: string,
  tone?: 'info' | 'success' | 'error' | 'mention',
  opts?: { actionLabel?: string; onAction?: () => void; durationMs?: number },
) => void;

export function collectMentionHits(
  messages: HubMessage[],
  viewerCtx: { myMemberId?: string | null; myName?: string | null; isOwner?: boolean },
  minExclusiveId = 0,
): PendingMentionItem[] {
  const hits: PendingMentionItem[] = [];
  for (const m of messages) {
    if (m.id <= minExclusiveId) continue;
    const kind = checkMessageMentionsMe(m, viewerCtx);
    if (kind) hits.push({ msg: m, kind });
  }
  return hits;
}

export function buildViewerMentionContext(
  group: GroupDetail,
  authMeta: AuthMeResponse | null,
): { myMemberId: string; myName: string; isOwner: boolean } {
  const myMemberId = group.viewer?.memberId || 'owner';
  const meMem = (group.members || []).find((m) => m.memberId === myMemberId);
  const myName = meMem?.name || authMeta?.account?.profile?.name || '';
  const isOwner = Boolean(group.viewer?.isGroupOwner || myMemberId === 'owner');
  return { myMemberId, myName, isOwner };
}

export interface UseMentionAlertsParams {
  groups: GroupSummary[];
  activeGroupId: string | null;
  activeGroupIdRef: React.MutableRefObject<string | null>;
  visibleMessagesLength: number;
  visibleMessagesRef: React.MutableRefObject<HubMessage[]>;
  authMetaRef: React.MutableRefObject<AuthMeResponse | null>;
  uiPrefsRef: React.MutableRefObject<UiPrefs>;
  isNearBottomRef: React.MutableRefObject<boolean>;
  selectGroupRef: React.MutableRefObject<(g: GroupSummary) => Promise<void>>;
  jumpToMessageRef: React.MutableRefObject<(msgId: number) => void>;
  pushToast: PushToastFn;
}

export function useMentionAlerts({
  groups,
  activeGroupId,
  activeGroupIdRef,
  visibleMessagesLength,
  visibleMessagesRef,
  authMetaRef,
  uiPrefsRef,
  isNearBottomRef,
  selectGroupRef,
  jumpToMessageRef,
  pushToast,
}: UseMentionAlertsParams) {
  const [pendingMentions, setPendingMentions] = useState<PendingMentionItem[]>([]);
  const [flashMentionIds, setFlashMentionIds] = useState<Set<number>>(() => new Set());

  const pendingMentionsRef = useRef<PendingMentionItem[]>([]);
  pendingMentionsRef.current = pendingMentions;
  const flashMentionTimersRef = useRef<Map<number, number>>(new Map());
  const lastVisibleRangeRef = useRef<{ groupId: string; startIdx: number; endIdx: number } | null>(null);
  const activeMentionTrackRef = useRef<{ groupKey: string; maxMsgId: number }>({ groupKey: '', maxMsgId: 0 });
  const seenGroupMentionsRef = useRef<Record<string, number> | null>(null);

  const clearAllFlashMentions = useCallback(() => {
    for (const timer of flashMentionTimersRef.current.values()) {
      window.clearTimeout(timer);
    }
    flashMentionTimersRef.current.clear();
    setFlashMentionIds((prev) => (prev.size === 0 ? prev : new Set()));
  }, []);

  const flashMentionMessageIds = useCallback((msgIds: number[], durationMs = MENTION_FLASH_MS) => {
    const validIds = msgIds.filter((id) => typeof id === 'number' && id > 0);
    if (validIds.length === 0) return;
    setFlashMentionIds((prev) => {
      let changed = false;
      const next = new Set(prev);
      for (const id of validIds) {
        if (!next.has(id)) {
          next.add(id);
          changed = true;
        }
      }
      return changed ? next : prev;
    });
    for (const id of validIds) {
      const existing = flashMentionTimersRef.current.get(id);
      if (existing !== undefined) window.clearTimeout(existing);
      const timer = window.setTimeout(() => {
        flashMentionTimersRef.current.delete(id);
        setFlashMentionIds((prev) => {
          if (!prev.has(id)) return prev;
          const next = new Set(prev);
          next.delete(id);
          return next;
        });
      }, durationMs);
      flashMentionTimersRef.current.set(id, timer);
    }
  }, []);

  const dismissMentionHighlight = useCallback((msgId: number) => {
    const existing = flashMentionTimersRef.current.get(msgId);
    if (existing !== undefined) {
      window.clearTimeout(existing);
      flashMentionTimersRef.current.delete(msgId);
    }
    setFlashMentionIds((prev) => {
      if (!prev.has(msgId)) return prev;
      const next = new Set(prev);
      next.delete(msgId);
      return next;
    });
    setPendingMentions((prev) => {
      const remaining = prev.filter((item) => item.msg.id !== msgId);
      return remaining.length === prev.length ? prev : remaining;
    });
  }, []);

  const dismissAllMentions = useCallback(() => {
    setPendingMentions((prev) => (prev.length === 0 ? prev : []));
    clearAllFlashMentions();
  }, [clearAllFlashMentions]);

  const resetMentionsForGroupSwitch = useCallback(() => {
    dismissAllMentions();
    lastVisibleRangeRef.current = null;
  }, [dismissAllMentions]);

  useEffect(() => clearAllFlashMentions, [clearAllFlashMentions]);

  const activeMentionIds = useMemo(() => {
    if (pendingMentions.length === 0 && flashMentionIds.size === 0) return EMPTY_NUM_SET;
    const next = new Set<number>(flashMentionIds);
    for (const item of pendingMentions) {
      next.add(item.msg.id);
    }
    return next;
  }, [pendingMentions, flashMentionIds]);

  const handleNewActiveMentionHits = useCallback(
    (groupId: string, groupName: string, newHits: PendingMentionItem[]) => {
      if (newHits.length === 0) return;
      if (document.hidden || !isNearBottomRef.current) {
        setPendingMentions((prev) => {
          const seen = new Set(prev.map((item) => item.msg.id));
          const merged = [...prev];
          for (const h of newHits) {
            if (!seen.has(h.msg.id)) merged.push(h);
          }
          return merged;
        });
      } else {
        flashMentionMessageIds(newHits.map((h) => h.msg.id));
      }
      if (uiPrefsRef.current.soundNotify) playMentionChime();
      const newest = newHits[newHits.length - 1];
      if (document.hidden) {
        sendBrowserMentionNotification({
          title: `「${groupName}」${newest.msg.senderName || newest.msg.memberId} ${mentionTagLabel(newest.kind)}`,
          body: String(newest.msg.content || '').replace(/\s+/g, ' ').trim().slice(0, 80) || '点击查看消息',
          tag: `hub-mention-active-${groupId}`,
          onClick: () => jumpToMessageRef.current(newest.msg.id),
        });
      }
    },
    [flashMentionMessageIds, isNearBottomRef, uiPrefsRef, jumpToMessageRef],
  );

  const markSeenGroupMention = useCallback((groupId: string, maxId: number) => {
    if (seenGroupMentionsRef.current && maxId > 0) {
      if ((seenGroupMentionsRef.current[groupId] || 0) < maxId) {
        seenGroupMentionsRef.current[groupId] = maxId;
      }
    }
  }, []);

  const syncGroupListMentions = useCallback(
    (merged: GroupSummary[]) => {
      if (seenGroupMentionsRef.current === null) {
        const initMap: Record<string, number> = {};
        for (const g of merged) {
          initMap[g.id] = g.latestUnreadMention?.id || 0;
        }
        seenGroupMentionsRef.current = initMap;
        return;
      }
      const seen = seenGroupMentionsRef.current;
      const curId = activeGroupIdRef.current;
      for (const g of merged) {
        const lm = g.latestUnreadMention;
        const prevId = seen[g.id] || 0;
        if (lm && lm.id > prevId) {
          seen[g.id] = lm.id;
          const isCurrentVisible = Boolean(curId && curId === g.id) && !document.hidden;
          if (!isCurrentVisible) {
            if (uiPrefsRef.current.soundNotify) playMentionChime();
            const tag = mentionTagLabel(lm.kind);
            const openTarget = () => {
              selectGroupRef.current(g).then(() => {
                window.setTimeout(() => {
                  jumpToMessageRef.current(lm.id);
                  flashMentionMessageIds([lm.id]);
                }, 180);
              });
            };
            pushToast(`「${g.name}」${lm.senderName} ${tag}：${lm.content}`, 'mention', {
              actionLabel: '去查看',
              onAction: openTarget,
              durationMs: 6500,
            });
            if (document.hidden) {
              sendBrowserMentionNotification({
                title: `「${g.name}」${lm.senderName} ${tag}`,
                body: lm.content || '点击查看消息',
                tag: `hub-mention-${g.id}`,
                onClick: openTarget,
              });
            }
          }
        }
      }
    },
    [activeGroupIdRef, uiPrefsRef, selectGroupRef, jumpToMessageRef, flashMentionMessageIds, pushToast],
  );

  const syncDetailMentions = useCallback(
    (detail: GroupDetail, maxId: number) => {
      const groupId = detail.meta.id;
      const viewerCtx = buildViewerMentionContext(detail, authMetaRef.current);
      const msgs = detail.messages || [];

      if (activeMentionTrackRef.current.groupKey !== groupId) {
        const prevLastReadId = Number(detail.state?.readReceipts?.[viewerCtx.myMemberId]?.lastReadId || 0);
        const unreadHits = collectMentionHits(msgs, viewerCtx, prevLastReadId);
        setPendingMentions(unreadHits);
        activeMentionTrackRef.current = { groupKey: groupId, maxMsgId: maxId };
      } else if (maxId > activeMentionTrackRef.current.maxMsgId) {
        const prevMax = activeMentionTrackRef.current.maxMsgId;
        const newHits = collectMentionHits(msgs, viewerCtx, prevMax);
        activeMentionTrackRef.current.maxMsgId = maxId;
        handleNewActiveMentionHits(groupId, detail.meta.name, newHits);
      }

      markSeenGroupMention(groupId, maxId);
    },
    [authMetaRef, handleNewActiveMentionHits, markSeenGroupMention],
  );

  const syncPushedMentions = useCallback(
    (group: GroupDetail, added: HubMessage[], maxId: number) => {
      if (added.length === 0) return;
      const groupId = group.meta.id;
      const viewerCtx = buildViewerMentionContext(group, authMetaRef.current);
      const newHits = collectMentionHits(added, viewerCtx, 0);
      activeMentionTrackRef.current = {
        groupKey: groupId,
        maxMsgId: Math.max(activeMentionTrackRef.current.maxMsgId, maxId),
      };
      handleNewActiveMentionHits(groupId, group.meta.name, newHits);
      markSeenGroupMention(groupId, maxId);
    },
    [authMetaRef, handleNewActiveMentionHits, markSeenGroupMention],
  );

  const pruneVisiblePendingMentions = useCallback(() => {
    if (document.hidden) return;
    const currentPending = pendingMentionsRef.current;
    if (currentPending.length === 0) return;
    const range = lastVisibleRangeRef.current;
    const curGroupId = activeGroupIdRef.current;
    if (!range || !curGroupId || range.groupId !== curGroupId) return;
    const slice = visibleMessagesRef.current.slice(range.startIdx, range.endIdx + 1);
    if (slice.length === 0) return;
    const visibleIds = new Set(slice.map((m) => m.id));
    const seenIds = currentPending
      .filter((item) => visibleIds.has(item.msg.id))
      .map((item) => item.msg.id);
    if (seenIds.length === 0) return;
    const seenSet = new Set(seenIds);
    setPendingMentions((prev) => {
      const remaining = prev.filter((item) => !seenSet.has(item.msg.id));
      return remaining.length === prev.length ? prev : remaining;
    });
    flashMentionMessageIds(seenIds);
  }, [activeGroupIdRef, visibleMessagesRef, flashMentionMessageIds]);

  const handleVisibleRangeChange = useCallback(
    (startIdx: number, endIdx: number) => {
      const curGroupId = activeGroupIdRef.current;
      if (curGroupId) {
        lastVisibleRangeRef.current = { groupId: curGroupId, startIdx, endIdx };
      }
      pruneVisiblePendingMentions();
    },
    [activeGroupIdRef, pruneVisiblePendingMentions],
  );

  useEffect(() => {
    const onVisibility = () => {
      if (!document.hidden) {
        pruneVisiblePendingMentions();
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, [pruneVisiblePendingMentions]);

  useEffect(() => {
    if (pendingMentions.length === 0) return;
    const rafId = requestAnimationFrame(() => pruneVisiblePendingMentions());
    return () => cancelAnimationFrame(rafId);
  }, [pendingMentions.length, activeGroupId, visibleMessagesLength, pruneVisiblePendingMentions]);

  const handleJumpToPendingMention = useCallback(
    (msgId: number) => {
      jumpToMessageRef.current(msgId);
      setPendingMentions((prev) => prev.filter((item) => item.msg.id !== msgId));
      flashMentionMessageIds([msgId]);
    },
    [jumpToMessageRef, flashMentionMessageIds],
  );

  // Live browser tab title for unread @mentions & unread counts
  useEffect(() => {
    let otherMentions = 0;
    let otherUnread = 0;
    for (const g of groups) {
      if (g.id === activeGroupId) continue;
      otherMentions += g.unreadMentionCount || 0;
      otherUnread += g.unreadCount || 0;
    }
    const totalMentions = otherMentions + pendingMentions.length;
    if (totalMentions > 0) {
      document.title = `[有人@你 (${totalMentions})] Atelier Hub`;
    } else if (otherUnread > 0) {
      document.title = `(${otherUnread}) Atelier Hub`;
    } else {
      document.title = 'Atelier Hub';
    }
  }, [groups, activeGroupId, pendingMentions.length]);

  return {
    pendingMentions,
    activeMentionIds,
    flashMentionMessageIds,
    dismissMentionHighlight,
    dismissAllMentions,
    resetMentionsForGroupSwitch,
    syncGroupListMentions,
    syncDetailMentions,
    syncPushedMentions,
    markSeenGroupMention,
    handleVisibleRangeChange,
    handleJumpToPendingMention,
  };
}
