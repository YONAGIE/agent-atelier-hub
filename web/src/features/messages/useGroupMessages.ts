import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  AttachmentRecord,
  AuthMeResponse,
  GroupDetail,
  GroupSummary,
  HubMessage,
} from '@/types/hub';
import { api } from '@/api/client';
import type { ResolveBlockerPayload } from '@/components/ChatMessage';
import {
  BASE_FIRST_ITEM_INDEX,
  type ChatMessageListHandle,
} from '@/components/ChatMessageList';
import { fileToBase64, generateClientMessageId } from '@/lib/utils';
import { useHubStore } from '@/store/useHubStore';
import type { PushToastFn } from '@/features/mentions/useMentionAlerts';
import { mergePushedMessages } from './messageMerge';
import { readOlderPages } from './history';
import { hasMessageGap } from '../realtime/policy';

export { mergePushedMessages } from './messageMerge';
export const MAX_CLIENT_ATTACHMENT_BYTES = 15 * 1024 * 1024;

export interface UseGroupMessagesParams {
  activeGroupIdRef: React.MutableRefObject<string | null>;
  currentGroup: GroupDetail | null;
  currentGroupRef: React.MutableRefObject<GroupDetail | null>;
  authMetaRef: React.MutableRefObject<AuthMeResponse | null>;
  lastDetailAtRef: React.MutableRefObject<number>;
  queueRead: (groupId: string, maxId: number) => void;
  chatListRef: React.RefObject<ChatMessageListHandle | null>;
  setActiveGroupCache: (groupId: string, detail: GroupDetail) => void;
  mutateGroupsCache: (updater: (prev: GroupSummary[]) => GroupSummary[]) => void;
  loadGroupDetail: (
    groupId: string,
    opts?: { silent?: boolean; skipInvites?: boolean; forceFull?: boolean; isSwitch?: boolean },
  ) => Promise<void>;
  loadGroups: () => Promise<GroupSummary[]>;
  onSyncPushedMentions: (group: GroupDetail, added: HubMessage[], maxId: number) => void;
  onMarkSeenGroupMention: (groupId: string, maxId: number) => void;
  onDismissAllMentions: () => void;
  pushToast: PushToastFn;
}

export function useGroupMessages({
  activeGroupIdRef,
  currentGroup,
  currentGroupRef,
  authMetaRef,
  lastDetailAtRef,
  queueRead,
  chatListRef,
  setActiveGroupCache,
  mutateGroupsCache,
  loadGroupDetail,
  loadGroups,
  onSyncPushedMentions,
  onMarkSeenGroupMention,
  onDismissAllMentions,
  pushToast,
}: UseGroupMessagesParams) {
  const [selectedTrackId, setSelectedTrackId] = useState<string>('ALL');
  const selectedTrackIdRef = useRef(selectedTrackId);
  selectedTrackIdRef.current = selectedTrackId;

  const [replyTo, setReplyTo] = useState<HubMessage | null>(null);
  const replyToRef = useRef(replyTo);
  replyToRef.current = replyTo;

  const [pendingAttachments, setPendingAttachments] = useState<AttachmentRecord[]>([]);
  const pendingAttachmentsRef = useRef(pendingAttachments);
  pendingAttachmentsRef.current = pendingAttachments;

  const [uploading, setUploading] = useState(false);
  const [sending, setSending] = useState(false);

  const [optimisticMsgs, setOptimisticMsgs] = useState<HubMessage[]>([]);
  const optimisticMsgsRef = useRef(optimisticMsgs);
  optimisticMsgsRef.current = optimisticMsgs;

  const [firstItemIndex, setFirstItemIndex] = useState(BASE_FIRST_ITEM_INDEX);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const olderRequestRef = useRef<AbortController | null>(null);
  const [expandedMsgIds, setExpandedMsgIds] = useState<Set<number>>(() => new Set());

  const isNearBottomRef = useRef(true);
  const lastTailKeyRef = useRef<string>('');
  const jumpTimersRef = useRef<Set<number>>(new Set());

  useEffect(() => {
    const timers = jumpTimersRef.current;
    return () => {
      olderRequestRef.current?.abort();
      for (const id of timers) window.clearTimeout(id);
      timers.clear();
    };
  }, []);

  const visibleMessages = useMemo(() => {
    const base = currentGroup?.messages || [];
    const filtered =
      selectedTrackId === 'ALL'
        ? base
        : base.filter((m) => !m.trackId || m.trackId === selectedTrackId || m.type === 'system');
    const pendingForGroup = optimisticMsgs.filter(
      (m) =>
        (selectedTrackId === 'ALL' || !m.trackId || m.trackId === selectedTrackId) &&
        !base.some((real) => real.clientMessageId && real.clientMessageId === m.clientMessageId),
    );
    return [...filtered, ...pendingForGroup];
  }, [currentGroup?.messages, selectedTrackId, optimisticMsgs]);

  const visibleMessagesRef = useRef(visibleMessages);
  visibleMessagesRef.current = visibleMessages;

  const memberMap = useMemo(
    () => Object.fromEntries((currentGroup?.members || []).map((m) => [m.memberId, m])),
    [currentGroup?.members],
  );

  const openBlockers = useMemo(
    () =>
      (currentGroup?.openBlockers || []).filter(
        (b) => selectedTrackId === 'ALL' || !b.trackId || b.trackId === selectedTrackId,
      ),
    [currentGroup?.openBlockers, selectedTrackId],
  );

  const hasServerOlder = Boolean(currentGroup?.hasMoreMessages);

  const reconcileOptimisticMessages = useCallback((persistedMessages: HubMessage[]) => {
    if (optimisticMsgsRef.current.length === 0) return;
    const persistedClientIds = new Set(persistedMessages.map((m) => m.clientMessageId).filter(Boolean));
    if (persistedClientIds.size === 0) return;
    setOptimisticMsgs((prev) =>
      prev.filter((m) => !m.clientMessageId || !persistedClientIds.has(m.clientMessageId)),
    );
  }, []);

  const resetMessagesForGroupSwitch = useCallback(() => {
    olderRequestRef.current?.abort();
    olderRequestRef.current = null;
    setLoadingOlder(false);
    for (const id of jumpTimersRef.current) window.clearTimeout(id);
    jumpTimersRef.current.clear();
    setSelectedTrackId('ALL');
    setFirstItemIndex(BASE_FIRST_ITEM_INDEX);
    setReplyTo(null);
    setPendingAttachments([]);
    setOptimisticMsgs([]);
    lastTailKeyRef.current = '';
    isNearBottomRef.current = true;
    useHubStore.getState().resetScrollState();
  }, []);

  const resetFirstItemIndex = useCallback(() => {
    olderRequestRef.current?.abort();
    setFirstItemIndex(BASE_FIRST_ITEM_INDEX);
  }, []);

  const handleAtBottomChange = useCallback((atBottom: boolean) => {
    isNearBottomRef.current = atBottom;
  }, []);

  const handleSelectTrack = useCallback((trackId: string) => {
    setSelectedTrackId(trackId);
    setFirstItemIndex(BASE_FIRST_ITEM_INDEX);
    lastTailKeyRef.current = '';
    isNearBottomRef.current = true;
    useHubStore.getState().resetScrollState();
  }, []);

  const scrollToBottom = useCallback(
    (behavior: 'auto' | 'smooth' = 'smooth') => {
      chatListRef.current?.scrollToBottom(behavior);
      isNearBottomRef.current = true;
    },
    [chatListRef],
  );

  // Track genuinely NEW tail messages (prepends at the top do NOT change tailKey)
  useEffect(() => {
    const lastMsg = visibleMessages[visibleMessages.length - 1];
    const tailKey = lastMsg ? `${currentGroup?.meta.id || ''}:${lastMsg._tempId || lastMsg.id}` : '';
    const prevKey = lastTailKeyRef.current;
    lastTailKeyRef.current = tailKey;
    if (!tailKey || !prevKey || tailKey === prevKey) return;
    if (prevKey.split(':')[0] !== tailKey.split(':')[0]) return;
    if (!isNearBottomRef.current) {
      useHubStore.getState().incrementUnreadBelow(1);
    }
  }, [visibleMessages, currentGroup?.meta.id]);

  const applyPushedMessagesToActiveGroup = useCallback(
    (groupId: string, incomingMsgs: HubMessage[], updatedBlocker?: HubMessage | null) => {
      const base = currentGroupRef.current;
      if (activeGroupIdRef.current !== groupId) return false;
      if (!base || base.meta.id !== groupId) return false;
      if (hasMessageGap(base, incomingMsgs)) return false;

      const { changed, nextDetail, added, newestMsg, maxId } = mergePushedMessages(
        base,
        incomingMsgs,
        updatedBlocker,
      );
      if (!changed) return true;

      const addedSenderIds = Array.from(new Set(added.map((m) => m.memberId).filter(Boolean)));
      if (addedSenderIds.length > 0) {
        useHubStore.getState().clearMembersLiveActivity(groupId, addedSenderIds);
      }

      setActiveGroupCache(groupId, nextDetail);
      lastDetailAtRef.current = Date.now();
      reconcileOptimisticMessages(added);

      const activeTrack = selectedTrackIdRef.current;
      const viewerSeeingNewMsg =
        !document.hidden &&
        isNearBottomRef.current &&
        (activeTrack === 'ALL' || added.some((m) => !m.trackId || m.trackId === activeTrack));

      if (newestMsg) {
        mutateGroupsCache((prev) =>
          prev.map((g) =>
            g.id === groupId
              ? {
                  ...g,
                  lastMessage: newestMsg,
                  updatedAt: newestMsg.createdAt || g.updatedAt,
                  openBlockerCount: nextDetail.openBlockers.length,
                  unreadCount: viewerSeeingNewMsg ? 0 : g.unreadCount || 0,
                }
              : g,
          ),
        );
      }

      if (added.length > 0) {
        onSyncPushedMentions(nextDetail, added, maxId);
      } else {
        onMarkSeenGroupMention(groupId, maxId);
      }

      if (viewerSeeingNewMsg && !useHubStore.getState().quotaResetAt) queueRead(groupId, maxId);
      return true;
    },
    [
      activeGroupIdRef,
      currentGroupRef,
      lastDetailAtRef,
      queueRead,
      setActiveGroupCache,
      reconcileOptimisticMessages,
      mutateGroupsCache,
      onSyncPushedMentions,
      onMarkSeenGroupMention,
    ],
  );

  const loadHistory = useCallback(async (targetId?: number) => {
    if (olderRequestRef.current && targetId === undefined) return false;
    const grp = currentGroupRef.current;
    const groupId = activeGroupIdRef.current;
    const oldestId = grp?.oldestMessageId || grp?.messages?.[0]?.id || 0;
    if (!grp?.hasMoreMessages || !groupId || oldestId <= 1 || grp.meta.id !== groupId) return false;
    if (targetId !== undefined && (targetId <= 0 || targetId >= oldestId)) return false;

    olderRequestRef.current?.abort();
    const request = new AbortController();
    olderRequestRef.current = request;
    setLoadingOlder(true);
    try {
      const olderRes = await readOlderPages(oldestId, targetId, (opts) =>
        api.getGroup(groupId, { ...opts, signal: request.signal }),
      );
      if (request.signal.aborted || activeGroupIdRef.current !== groupId) return false;
      const olderMsgs = olderRes.messages || [];
      const liveGrp = currentGroupRef.current;
      if (!liveGrp || liveGrp.meta.id !== groupId) return false;

      if (olderMsgs.length > 0) {
        const existingIds = new Set((liveGrp.messages || []).map((m) => m.id));
        const uniqueOlder = olderMsgs.filter((m) => !existingIds.has(m.id));
        if (uniqueOlder.length > 0) {
          const track = selectedTrackIdRef.current;
          const visiblePrependCount =
            track === 'ALL'
              ? uniqueOlder.length
              : uniqueOlder.filter((m) => !m.trackId || m.trackId === track || m.type === 'system').length;
          if (visiblePrependCount > 0) {
            setFirstItemIndex((idx) => idx - visiblePrependCount);
          }
          const combined = [...uniqueOlder, ...(liveGrp.messages || [])];
          setActiveGroupCache(groupId, {
            ...liveGrp,
            messages: combined,
            hasMoreMessages: Boolean(olderRes.hasMoreMessages),
            oldestMessageId: combined[0]?.id ?? liveGrp.oldestMessageId,
          });
        } else {
          setActiveGroupCache(groupId, {
            ...liveGrp,
            hasMoreMessages: Boolean(olderRes.hasMoreMessages),
          });
        }
      } else {
        setActiveGroupCache(groupId, { ...liveGrp, hasMoreMessages: false });
      }
      return true;
    } catch {
      if (targetId !== undefined && !request.signal.aborted) pushToast('加载历史消息失败，请重试', 'info');
      return false;
    } finally {
      if (olderRequestRef.current === request) {
        olderRequestRef.current = null;
        setLoadingOlder(false);
      }
    }
  }, [activeGroupIdRef, currentGroupRef, setActiveGroupCache, pushToast]);

  const loadOlderMessages = useCallback(async () => { await loadHistory(); }, [loadHistory]);

  const dispatchMessagePayload = useCallback(
    async (
      tempId: string,
      payload: {
        content: string;
        trackId: string | null;
        replyToId: number | null;
        attachmentIds: string[];
        clientMessageId: string;
      },
      groupId: string,
    ) => {
      try {
        const res = await api.sendMessage(groupId, payload);
        if (activeGroupIdRef.current === groupId &&
          (!res?.message || !applyPushedMessagesToActiveGroup(groupId, [res.message]))) {
          await loadGroupDetail(groupId, { silent: true, skipInvites: true });
        }
        setOptimisticMsgs((prev) => prev.filter((m) => m._tempId !== tempId));
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : '发送失败';
        setOptimisticMsgs((prev) =>
          prev.map((m) =>
            m._tempId === tempId ? { ...m, _pending: false, _failed: true, _errorText: errMsg } : m,
          ),
        );
        pushToast(errMsg, 'error');
      }
    },
    [applyPushedMessagesToActiveGroup, loadGroupDetail, pushToast],
  );

  const handleSend = useCallback(
    async (rawText: string) => {
      const grp = currentGroupRef.current;
      const groupId = activeGroupIdRef.current;
      if (!grp || !groupId) return;
      const content = rawText.trim();
      const atts = pendingAttachmentsRef.current;
      if (!content && atts.length === 0) return;

      const clientMessageId = generateClientMessageId();
      const tempId = clientMessageId;
      const selTrack = selectedTrackIdRef.current;
      const trackId = selTrack !== 'ALL' ? selTrack : grp.state?.tracks?.[0]?.id || null;
      const myId = grp.viewer?.memberId || 'owner';
      const meMem = grp.members.find((m) => m.memberId === myId);
      const curReply = replyToRef.current;

      const payload = {
        content: content || (atts.length ? '（发送了附件）' : ''),
        trackId,
        replyToId: curReply?.id || null,
        attachmentIds: atts.map((a) => a.id),
        clientMessageId,
      };

      const optimistic: HubMessage = {
        id: -Date.now(),
        clientMessageId,
        memberId: myId,
        senderName: meMem?.name || authMetaRef.current?.account?.profile?.name || '我',
        senderAvatar: meMem?.avatar || authMetaRef.current?.account?.profile?.avatar || null,
        type: 'chat',
        content: payload.content,
        trackId,
        replyTo: curReply
          ? { id: curReply.id, senderName: curReply.senderName, content: curReply.content }
          : null,
        attachments: [...atts],
        createdAt: new Date().toISOString(),
        _pending: true,
        _tempId: tempId,
        _rawPayload: payload,
      };

      setOptimisticMsgs((prev) => [...prev, optimistic]);
      setReplyTo(null);
      setPendingAttachments([]);
      onDismissAllMentions();
      setSending(true);
      isNearBottomRef.current = true;
      requestAnimationFrame(() => scrollToBottom('smooth'));

      try {
        await dispatchMessagePayload(tempId, payload, groupId);
      } finally {
        setSending(false);
      }
    },
    [
      activeGroupIdRef,
      currentGroupRef,
      authMetaRef,
      onDismissAllMentions,
      scrollToBottom,
      dispatchMessagePayload,
    ],
  );

  const retryPendingMessage = useCallback(
    async (tempId: string) => {
      const groupId = activeGroupIdRef.current;
      if (!groupId) return;
      const found = optimisticMsgsRef.current.find((m) => m._tempId === tempId);
      if (!found || !found._rawPayload) return;
      setOptimisticMsgs((prev) =>
        prev.map((m) => (m._tempId === tempId ? { ...m, _pending: true, _failed: false, _errorText: undefined } : m)),
      );
      await dispatchMessagePayload(
        tempId,
        found._rawPayload as {
          content: string;
          trackId: string | null;
          replyToId: number | null;
          attachmentIds: string[];
          clientMessageId: string;
        },
        groupId,
      );
    },
    [activeGroupIdRef, dispatchMessagePayload],
  );

  const dismissPendingMessage = useCallback((tempId: string) => {
    setOptimisticMsgs((prev) => prev.filter((m) => m._tempId !== tempId));
  }, []);

  const handleUploadFiles = useCallback(
    async (files: FileList | File[]) => {
      const grp = currentGroupRef.current;
      const groupId = activeGroupIdRef.current;
      if (!grp || !groupId) return;
      const list = Array.from(files);
      if (list.length === 0) return;
      setUploading(true);
      try {
        const selTrack = selectedTrackIdRef.current;
        const trackId = selTrack !== 'ALL' ? selTrack : grp.state?.tracks?.[0]?.id || null;
        let uploadedCount = 0;
        for (const file of list) {
          if (file.size > MAX_CLIENT_ATTACHMENT_BYTES) {
            pushToast(`${file.name} 超过 15MB 限制`, 'error');
            continue;
          }
          const base64Data = await fileToBase64(file);
          const { attachment } = await api.uploadAttachment(groupId, {
            name: file.name || `upload_${Date.now()}.bin`,
            mimeType: file.type || 'application/octet-stream',
            base64Data,
            trackId,
          });
          setPendingAttachments((prev) => [...prev, attachment]);
          uploadedCount += 1;
        }
        if (uploadedCount > 0) {
          pushToast(`已上传 ${uploadedCount} 个附件，发送消息时附带`, 'success');
        }
      } catch (err) {
        pushToast(err instanceof Error ? err.message : '附件上传失败', 'error');
      } finally {
        setUploading(false);
      }
    },
    [activeGroupIdRef, currentGroupRef, pushToast],
  );

  const handleResolveBlocker = useCallback(
    async (m: HubMessage, payload: ResolveBlockerPayload) => {
      const groupId = activeGroupIdRef.current;
      if (!groupId) return;
      try {
        const res = await api.resolveBlocker(groupId, m.id, payload);
        if (res.blocker?.blockerStatus === 'resolved') {
          pushToast(
            payload.action === 'extend' ? '已拍板续批轮次并恢复推进' : '已拍板解决该卡点',
            'success',
          );
        } else {
          pushToast('已暂缓该卡点，待后续确认', 'info');
        }
        await loadGroupDetail(groupId, { skipInvites: true });
        await loadGroups();
      } catch (err) {
        pushToast(err instanceof Error ? err.message : '拍板失败', 'error');
      }
    },
    [activeGroupIdRef, loadGroupDetail, loadGroups, pushToast],
  );

  const handleToggleExpand = useCallback((id: number) => {
    setExpandedMsgIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const handleCancelReply = useCallback(() => setReplyTo(null), []);
  const handleRemoveAttachment = useCallback((id: string) => {
    setPendingAttachments((prev) => prev.filter((a) => a.id !== id));
  }, []);
  const handleScrollBottomClick = useCallback(() => scrollToBottom('smooth'), [scrollToBottom]);

  const scheduleJumpCheck = useCallback(
    (msgId: number, delayMs: number) => {
      const id = window.setTimeout(() => {
        jumpTimersRef.current.delete(id);
        if (!chatListRef.current?.scrollToMessageId(msgId)) {
          pushToast(`未在当前列表中找到消息 #${msgId}`, 'info');
        }
      }, delayMs);
      jumpTimersRef.current.add(id);
    },
    [chatListRef, pushToast],
  );

  const jumpToMessage = useCallback(
    (msgId: number) => {
      if (chatListRef.current?.scrollToMessageId(msgId)) return;

      const allMsgs = currentGroupRef.current?.messages || [];
      if (allMsgs.some((m) => m.id === msgId)) {
        if (selectedTrackIdRef.current !== 'ALL') {
          handleSelectTrack('ALL');
        }
        scheduleJumpCheck(msgId, 120);
      } else if (currentGroupRef.current?.hasMoreMessages && activeGroupIdRef.current &&
        msgId > 0 && msgId < (allMsgs[0]?.id || 0)) {
        const groupId = activeGroupIdRef.current;
        void loadHistory(msgId).then((loaded) => {
          if (!loaded || activeGroupIdRef.current !== groupId) return;
          if (selectedTrackIdRef.current !== 'ALL') handleSelectTrack('ALL');
          scheduleJumpCheck(msgId, 180);
        });
      } else {
        pushToast(`未在当前列表中找到消息 #${msgId}`, 'info');
      }
    },
    [
      chatListRef,
      currentGroupRef,
      activeGroupIdRef,
      handleSelectTrack,
      scheduleJumpCheck,
      loadHistory,
      pushToast,
    ],
  );

  return {
    selectedTrackId,
    replyTo,
    setReplyTo,
    pendingAttachments,
    uploading,
    sending,
    firstItemIndex,
    loadingOlder,
    expandedMsgIds,
    visibleMessages,
    visibleMessagesRef,
    memberMap,
    openBlockers,
    hasServerOlder,
    isNearBottomRef,
    reconcileOptimisticMessages,
    resetMessagesForGroupSwitch,
    resetFirstItemIndex,
    handleAtBottomChange,
    handleSelectTrack,
    scrollToBottom,
    applyPushedMessagesToActiveGroup,
    loadOlderMessages,
    handleSend,
    retryPendingMessage,
    dismissPendingMessage,
    handleUploadFiles,
    handleResolveBlocker,
    handleToggleExpand,
    handleCancelReply,
    handleRemoveAttachment,
    handleScrollBottomClick,
    jumpToMessage,
  };
}
