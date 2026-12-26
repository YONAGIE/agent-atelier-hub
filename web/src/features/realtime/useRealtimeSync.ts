import { useCallback, useEffect, useRef } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { GroupDetail, GroupSummary, HubMessage, LiveActivityItem } from '@/types/hub';
import { groupCache } from '@/lib/groupCache';
import { hubQueryKeys } from '@/lib/queryClient';
import { useHubStore } from '@/store/useHubStore';
import { mergePushedMessages } from '../messages/messageMerge';
import {
  BACKGROUND_GRACE_MS, HEALTHY_POLL_MS, INITIAL_RETRY_MS, nextRetryMs,
  changesDirectory, createStreamBackoff, hasMessageGap, patchInactiveSummary,
} from './policy';

export interface UseRealtimeSyncParams {
  authenticated: boolean;
  quotaResetAt: number;
  currentGroupRef: React.MutableRefObject<GroupDetail | null>;
  onSyncGroupListMentions: (groups: GroupSummary[]) => void;
  booting: boolean;
  activeGroupId: string | null;
  activeGroupIdRef: React.MutableRefObject<string | null>;
  lastDetailAtRef: React.MutableRefObject<number>;
  mainStageRef: React.RefObject<HTMLElement | null>;
  loadGroups: () => Promise<GroupSummary[]>;
  invalidateRestoredGroups: () => void;
  onSessionEnded: () => void;
  loadGroupDetail: (
    groupId: string,
    opts?: { silent?: boolean; skipInvites?: boolean; forceFull?: boolean; isSwitch?: boolean },
  ) => Promise<void>;
  applyPushedMessagesToActiveGroup: (
    groupId: string,
    incomingMsgs: HubMessage[],
    updatedBlocker?: HubMessage | null,
  ) => boolean;
  mutateGroupsCache: (updater: (prev: GroupSummary[]) => GroupSummary[]) => void;
}

export function useRealtimeSync({
  authenticated,
  quotaResetAt,
  currentGroupRef,
  onSyncGroupListMentions,
  booting,
  activeGroupId,
  activeGroupIdRef,
  lastDetailAtRef,
  mainStageRef,
  loadGroups,
  invalidateRestoredGroups,
  onSessionEnded,
  loadGroupDetail,
  applyPushedMessagesToActiveGroup,
  mutateGroupsCache,
}: UseRealtimeSyncParams) {
  const qc = useQueryClient();
  const reconnectSseRef = useRef<() => void>(() => {});
  const handleRealtimeRawRef = useRef<(rawData: string) => void>(() => {});

  // Keep <main data-realtime-transport="..." data-room-ws="..."> synced without triggering App re-renders
  useEffect(() => {
    const syncTransportAttrs = (transport: string, roomWs: string) => {
      if (mainStageRef.current) {
        mainStageRef.current.dataset.realtimeTransport = transport;
        mainStageRef.current.dataset.roomWs = roomWs;
      }
    };
    const init = useHubStore.getState();
    syncTransportAttrs(init.realtimeTransport, init.roomWsStatus);
    return useHubStore.subscribe((state) => syncTransportAttrs(state.realtimeTransport, state.roomWsStatus));
  }, [booting, authenticated, mainStageRef]);

  // Global Hibernatable WebSocket (`/api/ws`) with Automatic SSE (`/api/events`) Fallback + Visibility-Aware Safety Poll
  useEffect(() => {
    const store = useHubStore.getState();
    if (!authenticated || quotaResetAt) {
      store.setRealtimeTransport('none');
      return;
    }

    const WS_PING_MS = 25000;
    const WS_PONG_TIMEOUT_MS = 10000;
    const BATCH_MS = 120;

    let closed = false;
    let ws: WebSocket | null = null;
    let es: EventSource | null = null;
    let wsOpened = false;
    let wsConsecutiveOpenFails = 0;
    let wsPingTimer: number | null = null;
    let wsPongTimer: number | null = null;
    let reconnectTimer: number | null = null;
    let debounceTimer: number | null = null;
    let pollTimer: number | null = null;
    let hiddenTimer: number | null = null;
    const reconnectBackoff = createStreamBackoff();
    let pollDelay = INITIAL_RETRY_MS;
    let needsCatchup = false;
    let sessionExpired = false;

    let pendingDetail = false;
    let pendingGroups = false;
    let pendingInvites = false;
    let detailBusy = false;
    let groupsBusy = false;
    let lastGroupsAt = Date.now();
    let lastFallbackAt = Number.NEGATIVE_INFINITY;

    const flushRefresh = () => {
      debounceTimer = null;
      if (closed || sessionExpired || document.hidden || !navigator.onLine || useHubStore.getState().quotaResetAt) return;

      const curId = activeGroupIdRef.current;
      if (pendingDetail && !detailBusy && curId) {
        const wantInvites = pendingInvites;
        pendingDetail = false;
        pendingInvites = false;
        detailBusy = true;
        lastDetailAtRef.current = Date.now();
        loadGroupDetail(curId, { silent: true, skipInvites: !wantInvites })
          .catch(() => {})
          .finally(() => {
            detailBusy = false;
            if (!closed && (pendingDetail || pendingGroups) && debounceTimer === null) {
              debounceTimer = window.setTimeout(flushRefresh, BATCH_MS);
            }
          });
      }

      if (pendingGroups && !groupsBusy) {
        pendingGroups = false;
        groupsBusy = true;
        lastGroupsAt = Date.now();
        loadGroups()
          .catch(() => {})
          .finally(() => {
            groupsBusy = false;
            if (!closed && (pendingDetail || pendingGroups) && debounceTimer === null) {
              debounceTimer = window.setTimeout(flushRefresh, BATCH_MS);
            }
          });
      }
    };

    const scheduleRefresh = (opts: { detail?: boolean; groups?: boolean; invites?: boolean }) => {
      if (closed) return;
      if (opts.detail) pendingDetail = true;
      if (opts.groups) pendingGroups = true;
      if (opts.invites) pendingInvites = true;
      if (document.hidden || !navigator.onLine) return;
      const canRunNow = (pendingDetail && !detailBusy) || (pendingGroups && !groupsBusy);
      if (canRunNow && debounceTimer === null) {
        debounceTimer = window.setTimeout(flushRefresh, BATCH_MS);
      }
    };

    const handleIncomingRaw = (rawData: string) => {
      if (closed) return;
      if (!rawData || rawData === 'pong') return;
      let payload: {
        kind?: string;
        type?: string;
        groupId?: string;
        memberId?: string;
        status?: 'online' | 'offline';
        message?: HubMessage;
        extraMessage?: HubMessage;
        updatedBlocker?: HubMessage;
        messageTruncated?: boolean;
        latestMessageId?: number;
        readerId?: string;
        lastReadId?: number;
        lastReadAt?: string;
        activity?: LiveActivityItem;
      } = {};
      try {
        payload = JSON.parse(rawData);
      } catch {
        return;
      }
      const kind = payload.kind || payload.type || '';
      if (kind === 'ping' || kind === 'pong' || kind === 'connected') return;
      if (kind === 'github_pulled') {
        invalidateRestoredGroups();
        scheduleRefresh({ detail: true, groups: true, invites: true });
        return;
      }

      // Ephemeral zero-RTT AI live processing / streaming preview -> Zustand leaf slice ONLY
      if (kind === 'agent_activity' && payload.activity) {
        useHubStore.getState().applyLiveActivity(payload.activity);
        return;
      }

      const curId = activeGroupIdRef.current;
      const touchesCurrent =
        Boolean(curId) && (!payload.groupId || payload.groupId === '*' || payload.groupId === curId);
      const touchesInvites = changesDirectory(kind) || kind.includes('invite');

      // Older servers and wildcard events may omit the member. Reconcile these
      // on the next safety refresh instead of fanning out an HTTP request.
      if (kind === 'presence_updated') {
        const { groupId, memberId, status } = payload;
        if (!groupId || groupId === '*' || !memberId || (status !== 'online' && status !== 'offline')) return;
        const key = hubQueryKeys.group(groupId);
        const detail = qc.getQueryData<GroupDetail>(key) || groupCache.getGroupMem(groupId);
        const member = detail?.members.find((m) => m.memberId === memberId || m.accountId === memberId);
        if (!detail || !member || member.status === status || member.status === 'left') return;
        const members = detail.members.map((m) => m === member ? { ...m, status } : m);
        const nextDetail = { ...detail, members };
        if (currentGroupRef.current?.meta.id === groupId) currentGroupRef.current = nextDetail;
        groupCache.patchGroupMem(groupId, () => nextDetail, { persist: false });
        qc.setQueryData(key, nextDetail);
        const onlineCount = members.filter((m) => m.status === 'online' || m.status === 'working').length;
        mutateGroupsCache((prev) => prev.map((g) => g.id === groupId ? { ...g, onlineCount } : g));
        return;
      }
      if (kind === 'session_synced' || kind === 'attachment_uploaded' || kind === 'bridge_push') return;

      // Zero-RTT Fast Path for read_updated -> Zustand leaf slice + cache only (0 HTTP!)
      if (kind === 'read_updated') {
        if (!payload.readerId || typeof payload.lastReadId !== 'number' || !payload.groupId) return;
        useHubStore
          .getState()
          .patchReadReceipt(payload.groupId, payload.readerId, payload.lastReadId, payload.lastReadAt);
        const receiptPatch = {
          lastReadId: payload.lastReadId,
          readAt: payload.lastReadAt || new Date().toISOString(),
        };
        groupCache.patchGroupMem(
          payload.groupId,
          (prev) => ({
            ...prev,
            state: {
              ...prev.state,
              readReceipts: {
                ...(prev.state?.readReceipts || {}),
                [payload.readerId!]: receiptPatch,
              },
            },
          }),
          { persist: false },
        );
        qc.setQueryData<GroupDetail>(hubQueryKeys.group(payload.groupId), (prev) =>
          prev
            ? {
                ...prev,
                state: {
                  ...prev.state,
                  readReceipts: {
                    ...(prev.state?.readReceipts || {}),
                    [payload.readerId!]: receiptPatch,
                  },
                },
              }
            : prev,
        );
        const summary = groupCache.getGroupListMem()?.find((g) => g.id === payload.groupId);
        if (summary?.myMemberId === payload.readerId && summary.unreadCount &&
          payload.lastReadId >= (summary.lastMessage?.id || 0)) {
          mutateGroupsCache((prev) => prev.map((g) => g.id === payload.groupId
            ? { ...g, unreadCount: 0, unreadMentionCount: 0, latestUnreadMention: null } : g));
        }
        return;
      }

      // Zero-RTT Fast Path: directly apply embedded message/blocker payload without an extra HTTP GET
      const isMessage = kind === 'message' || kind === 'blocker' || kind === 'blocker_resolved' || kind === 'blocker_held';
      const isPureMessageEvent = isMessage &&
        !payload.messageTruncated &&
        Boolean(payload.message || payload.updatedBlocker);

      if (isPureMessageEvent && payload.groupId && payload.groupId !== '*') {
        const incomingList: HubMessage[] = [];
        if (payload.message) incomingList.push(payload.message);
        if (payload.extraMessage) incomingList.push(payload.extraMessage);

        if (touchesCurrent && curId) {
          const applied = applyPushedMessagesToActiveGroup(
            curId,
            incomingList,
            payload.updatedBlocker || null,
          );
          if (applied) {
            lastDetailAtRef.current = Date.now();
            if (document.hidden) pendingDetail = true;
            return;
          }
        } else {
          const mergeIntoDetail = (prev: GroupDetail): GroupDetail =>
            hasMessageGap(prev, incomingList)
              ? prev
              : mergePushedMessages(prev, incomingList, payload.updatedBlocker).nextDetail;
          groupCache.patchGroupMem(payload.groupId, mergeIntoDetail);
          qc.setQueryData<GroupDetail>(hubQueryKeys.group(payload.groupId), (prev) =>
            prev ? mergeIntoDetail(prev) : prev,
          );
          mutateGroupsCache((prev) => prev.map((g) => g.id === payload.groupId
            ? patchInactiveSummary(g, incomingList, payload.updatedBlocker) : g));
          onSyncGroupListMentions(groupCache.getGroupListMem() || []);
          return;
        }
      }

      scheduleRefresh({
        detail: touchesCurrent,
        groups: changesDirectory(kind) || (isMessage && !touchesCurrent && Date.now() - lastGroupsAt >= 60_000),
        invites: touchesCurrent && touchesInvites,
      });
    };

    const handleIncomingEvent = (ev: MessageEvent) => {
      handleIncomingRaw(typeof ev.data === 'string' ? ev.data : '');
    };
    handleRealtimeRawRef.current = handleIncomingRaw;

    const clearWsTimers = () => {
      if (wsPingTimer !== null) {
        window.clearInterval(wsPingTimer);
        wsPingTimer = null;
      }
      if (wsPongTimer !== null) {
        window.clearTimeout(wsPongTimer);
        wsPongTimer = null;
      }
    };

    const stopPoll = () => {
      if (pollTimer !== null) window.clearTimeout(pollTimer);
      pollTimer = null;
    };

    const connected = () => ws?.readyState === 1 || es?.readyState === 1;

    // At most one outstanding poll timer, independent of WS/SSE retry attempts.
    const armPoll = () => {
      if (closed || sessionExpired || document.hidden || !navigator.onLine || pollTimer !== null) return;
      pollTimer = window.setTimeout(() => {
        pollTimer = null;
        // The timeout already enforces the exponential backoff. Only suppress
        // a near-duplicate if a push or manual action updated us in the meantime.
        const delay = (connected() ? HEALTHY_POLL_MS : INITIAL_RETRY_MS) - 500;
        const now = Date.now();
        scheduleRefresh({
          detail: Boolean(activeGroupIdRef.current) && now - lastDetailAtRef.current >= delay,
          groups: now - lastGroupsAt >= delay,
        });
        if (!connected()) {
          lastFallbackAt = now;
          pollDelay = nextRetryMs(pollDelay);
        }
        armPoll();
      }, connected() ? HEALTHY_POLL_MS : pollDelay);
    };

    const onStreamConnected = (transport: 'ws' | 'sse') => {
      reconnectBackoff.opened();
      useHubStore.getState().setSseStatus('connected');
      useHubStore.getState().setRealtimeTransport(transport);
      if (needsCatchup) {
        needsCatchup = false;
        // The fallback poll and the successful retry can land together.
        // Reuse the poll when it has just refreshed the same snapshot.
        const now = Date.now();
        const recentlyPolled = now - lastFallbackAt < 1_000;
        scheduleRefresh({
          detail: Boolean(activeGroupIdRef.current) && (!recentlyPolled || lastDetailAtRef.current < lastFallbackAt),
          groups: !recentlyPolled || lastGroupsAt < lastFallbackAt,
        });
        lastFallbackAt = Number.NEGATIVE_INFINITY;
      }
      stopPoll();
      armPoll();
    };

    const onStreamLost = () => {
      const delay = reconnectBackoff.failed();
      if (!needsCatchup) {
        stopPoll();
        pollDelay = delay;
      }
      needsCatchup = true;
      useHubStore.getState().setRealtimeTransport('none');
      armPoll();
      return delay;
    };

    const closeStream = () => {
      stopPoll();
      clearWsTimers();
      if (reconnectTimer !== null) {
        window.clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      if (ws) {
        const prevWs = ws;
        ws = null;
        wsOpened = false;
        try {
          prevWs.onopen = null;
          prevWs.onmessage = null;
          prevWs.onerror = null;
          prevWs.onclose = null;
          prevWs.close();
        } catch {
          // Ignore
        }
      }
      if (es) {
        const prevEs = es;
        es = null;
        try {
          prevEs.close();
        } catch {
          // Ignore
        }
      }
    };

    const scheduleReconnect = (delay: number) => {
      if (closed || sessionExpired || document.hidden || reconnectTimer !== null) return;
      reconnectTimer = window.setTimeout(() => {
        reconnectTimer = null;
        connect();
      }, delay);
    };

    const connectSse = () => {
      if (closed || document.hidden || es || ws) return;
      try {
        const nextEs = new EventSource('/api/events');
        nextEs.addEventListener('open', () => {
          if (es !== nextEs) return;
          onStreamConnected('sse');
        });
        nextEs.addEventListener('hub_update', handleIncomingEvent as EventListener);
        nextEs.onmessage = handleIncomingEvent;
        nextEs.onerror = () => {
          if (es !== nextEs) return;
          nextEs.close();
          es = null;
          const delay = onStreamLost();
          useHubStore
            .getState()
            .setSseStatus(typeof navigator !== 'undefined' && navigator.onLine === false ? 'offline' : 'reconnecting');
          scheduleReconnect(delay);
        };
        es = nextEs;
      } catch {
        const delay = onStreamLost();
        useHubStore.getState().setSseStatus('reconnecting');
        scheduleReconnect(delay);
      }
    };

    const connectWs = () => {
      if (closed || document.hidden || ws || es) return;
      if (typeof WebSocket !== 'function') {
        connectSse();
        return;
      }
      try {
        const wsProto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
        const wsUrl = `${wsProto}//${window.location.host}/api/ws`;
        const nextWs = new WebSocket(wsUrl);
        wsOpened = false;
        ws = nextWs;

        nextWs.onopen = () => {
          if (ws !== nextWs) return;
          wsOpened = true;
          wsConsecutiveOpenFails = 0;
          onStreamConnected('ws');
          clearWsTimers();
          wsPingTimer = window.setInterval(() => {
            if (ws !== nextWs || nextWs.readyState !== WebSocket.OPEN) return;
            try {
              nextWs.send('ping');
              if (wsPongTimer !== null) window.clearTimeout(wsPongTimer);
              wsPongTimer = window.setTimeout(() => {
                wsPongTimer = null;
                if (ws === nextWs) {
                  try {
                    nextWs.close();
                  } catch {
                    // Ignore
                  }
                }
              }, WS_PONG_TIMEOUT_MS);
            } catch {
              // Ignore
            }
          }, WS_PING_MS);
        };

        nextWs.onmessage = (ev) => {
          if (ws !== nextWs) return;
          if (wsPongTimer !== null) {
            window.clearTimeout(wsPongTimer);
            wsPongTimer = null;
          }
          const raw = typeof ev.data === 'string' ? ev.data : '';
          if (raw === 'pong') return;
          handleIncomingRaw(raw);
        };

        nextWs.onerror = () => {
          // Handled cleanly in onclose
        };

        nextWs.onclose = (ev) => {
          if (ws !== nextWs) return;
          clearWsTimers();
          const wasOpen = wsOpened;
          ws = null;
          wsOpened = false;
          if (ev.code === 4001) {
            sessionExpired = true;
            closeStream();
            onSessionEnded();
            return;
          }
          const delay = onStreamLost();
          if (!wasOpen) {
            wsConsecutiveOpenFails += 1;
            if (wsConsecutiveOpenFails >= 2) {
              useHubStore.getState().setSseStatus('reconnecting');
              connectSse();
              return;
            }
          }
          useHubStore
            .getState()
            .setSseStatus(typeof navigator !== 'undefined' && navigator.onLine === false ? 'offline' : 'reconnecting');
          scheduleReconnect(delay);
        };
      } catch {
        ws = null;
        wsConsecutiveOpenFails += 1;
        connectSse();
      }
    };

    const connect = () => {
      if (closed || sessionExpired || document.hidden || ws || es || reconnectTimer !== null) return;
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        useHubStore.getState().setSseStatus('offline');
        useHubStore.getState().setRealtimeTransport('none');
        needsCatchup = true;
        return;
      }
      useHubStore
        .getState()
        .setSseStatus((prev) => (prev === 'connected' ? 'connected' : needsCatchup ? 'reconnecting' : 'connecting'));
      if (wsConsecutiveOpenFails >= 2) {
        connectSse();
      } else {
        connectWs();
      }
    };

    reconnectSseRef.current = () => {
      if (sessionExpired) return;
      reconnectBackoff.reset();
      pollDelay = INITIAL_RETRY_MS;
      wsConsecutiveOpenFails = 0;
      needsCatchup = true;
      closeStream();
      connect();
      armPoll();
    };

    const onFocusOrOnline = () => {
      if (document.hidden || sessionExpired) return;
      if (hiddenTimer !== null) window.clearTimeout(hiddenTimer);
      hiddenTimer = null;
      connect();
      armPoll();
      if (!connected()) return; // onopen owns reconnect catch-up
      const now = Date.now();
      scheduleRefresh({
        detail: Boolean(activeGroupIdRef.current) && now - lastDetailAtRef.current >= HEALTHY_POLL_MS,
        groups: now - lastGroupsAt >= HEALTHY_POLL_MS,
      });
    };

    const onOffline = () => {
      useHubStore.getState().setSseStatus('offline');
      useHubStore.getState().setRealtimeTransport('none');
      needsCatchup = true;
      closeStream();
    };

    const onVisibilityChange = () => {
      if (!document.hidden) {
        onFocusOrOnline();
      } else {
        stopPoll();
        if (hiddenTimer === null) {
          hiddenTimer = window.setTimeout(() => {
            hiddenTimer = null;
            if (document.hidden) onOffline();
          }, BACKGROUND_GRACE_MS);
        }
      }
    };

    connect();
    armPoll();
    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('focus', onFocusOrOnline);
    window.addEventListener('online', onFocusOrOnline);
    window.addEventListener('offline', onOffline);
    window.addEventListener('pagehide', onOffline);
    window.addEventListener('pageshow', onFocusOrOnline);

    return () => {
      closed = true;
      handleRealtimeRawRef.current = () => {};
      reconnectSseRef.current = () => {};
      closeStream();
      if (debounceTimer !== null) window.clearTimeout(debounceTimer);
      if (hiddenTimer !== null) window.clearTimeout(hiddenTimer);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('focus', onFocusOrOnline);
      window.removeEventListener('online', onFocusOrOnline);
      window.removeEventListener('offline', onOffline);
      window.removeEventListener('pagehide', onOffline);
      window.removeEventListener('pageshow', onFocusOrOnline);
    };
  }, [
    authenticated,
    quotaResetAt,
    currentGroupRef,
    onSyncGroupListMentions,
    qc,
    activeGroupIdRef,
    lastDetailAtRef,
    loadGroups,
    invalidateRestoredGroups,
    onSessionEnded,
    loadGroupDetail,
    applyPushedMessagesToActiveGroup,
    mutateGroupsCache,
  ]);

  // Isolated Per-Group PartyServer Room WebSocket (`/api/groups/:groupId/ws`)
  useEffect(() => {
    const store = useHubStore.getState();
    if (!authenticated || quotaResetAt || !activeGroupId || typeof WebSocket !== 'function') {
      store.setRoomWsStatus('disconnected');
      return;
    }

    let closed = false;
    let roomWs: WebSocket | null = null;
    let pingTimer: number | null = null;
    let pongTimer: number | null = null;
    let reconnectTimer: number | null = null;
    let hiddenTimer: number | null = null;
    const roomBackoff = createStreamBackoff();
    let roomRevoked = false;

    const clearTimers = () => {
      if (pingTimer !== null) {
        window.clearInterval(pingTimer);
        pingTimer = null;
      }
      if (pongTimer !== null) {
        window.clearTimeout(pongTimer);
        pongTimer = null;
      }
      if (reconnectTimer !== null) {
        window.clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
    };

    const closeRoomWs = () => {
      clearTimers();
      useHubStore.getState().setRoomWsStatus('disconnected');
      if (roomWs) {
        const prev = roomWs;
        roomWs = null;
        try {
          prev.onopen = null;
          prev.onmessage = null;
          prev.onerror = null;
          prev.onclose = null;
          prev.close();
        } catch {
          // Ignore
        }
      }
    };

    const connectRoom = () => {
      if (closed || roomRevoked || document.hidden || roomWs || reconnectTimer !== null) return;
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        useHubStore.getState().setRoomWsStatus('disconnected');
        return;
      }
      try {
        useHubStore.getState().setRoomWsStatus('connecting');
        const wsProto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
        const roomUrl = `${wsProto}//${window.location.host}/api/groups/${encodeURIComponent(activeGroupId)}/ws`;
        const nextWs = new WebSocket(roomUrl);
        roomWs = nextWs;

        nextWs.onopen = () => {
          if (roomWs !== nextWs) return;
          roomBackoff.opened();
          useHubStore.getState().setRoomWsStatus('connected');
          clearTimers();
          pingTimer = window.setInterval(() => {
            if (roomWs !== nextWs || nextWs.readyState !== WebSocket.OPEN) return;
            try {
              nextWs.send('ping');
              if (pongTimer !== null) window.clearTimeout(pongTimer);
              pongTimer = window.setTimeout(() => {
                pongTimer = null;
                if (roomWs === nextWs) {
                  try {
                    nextWs.close();
                  } catch {
                    // Ignore
                  }
                }
              }, 10_000);
            } catch {
              // Ignore
            }
          }, 25000);
        };

        nextWs.onmessage = (ev) => {
          if (roomWs !== nextWs) return;
          if (pongTimer !== null) {
            window.clearTimeout(pongTimer);
            pongTimer = null;
          }
          const raw = typeof ev.data === 'string' ? ev.data : '';
          if (!raw || raw === 'pong') return;
          handleRealtimeRawRef.current(raw);
        };

        nextWs.onerror = () => {
          // Handled cleanly in onclose
        };

        nextWs.onclose = (ev) => {
          if (roomWs !== nextWs) return;
          clearTimers();
          roomWs = null;
          useHubStore.getState().setRoomWsStatus('disconnected');
          // A room can be removed independently of the account. Do not let a
          // focus/online event reopen it or evict the session in other rooms.
          roomRevoked = ev.code === 4001 || ev.code === 4004;
          if (closed || document.hidden || roomRevoked) return;
          reconnectTimer = window.setTimeout(() => {
            reconnectTimer = null;
            connectRoom();
          }, roomBackoff.failed());
        };
      } catch {
        roomWs = null;
        useHubStore.getState().setRoomWsStatus('disconnected');
      }
    };

    const onVis = () => {
      if (hiddenTimer !== null) window.clearTimeout(hiddenTimer);
      hiddenTimer = null;
      if (!document.hidden) {
        connectRoom();
      } else {
        hiddenTimer = window.setTimeout(() => {
          hiddenTimer = null;
          if (document.hidden) closeRoomWs();
        }, BACKGROUND_GRACE_MS);
      }
    };

    connectRoom();
    document.addEventListener('visibilitychange', onVis);
    window.addEventListener('online', connectRoom);
    window.addEventListener('offline', closeRoomWs);
    window.addEventListener('pagehide', closeRoomWs);
    window.addEventListener('pageshow', connectRoom);

    return () => {
      closed = true;
      closeRoomWs();
      if (hiddenTimer !== null) window.clearTimeout(hiddenTimer);
      document.removeEventListener('visibilitychange', onVis);
      window.removeEventListener('online', connectRoom);
      window.removeEventListener('offline', closeRoomWs);
      window.removeEventListener('pagehide', closeRoomWs);
      window.removeEventListener('pageshow', connectRoom);
    };
  }, [authenticated, activeGroupId, quotaResetAt]);

  const reconnectStream = useCallback(() => {
    reconnectSseRef.current();
  }, []);

  return { reconnectStream };
}
