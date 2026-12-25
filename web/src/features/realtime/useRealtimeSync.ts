import { useCallback, useEffect, useRef } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { GroupDetail, GroupSummary, HubMessage, LiveActivityItem } from '@/types/hub';
import { groupCache } from '@/lib/groupCache';
import { hubQueryKeys } from '@/lib/queryClient';
import { useHubStore } from '@/store/useHubStore';

export interface UseRealtimeSyncParams {
  authenticated: boolean;
  booting: boolean;
  activeGroupId: string | null;
  activeGroupIdRef: React.MutableRefObject<string | null>;
  lastDetailAtRef: React.MutableRefObject<number>;
  mainStageRef: React.RefObject<HTMLElement | null>;
  loadGroups: () => Promise<GroupSummary[]>;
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
  booting,
  activeGroupId,
  activeGroupIdRef,
  lastDetailAtRef,
  mainStageRef,
  loadGroups,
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
    if (!authenticated) {
      store.setRealtimeTransport('none');
      return;
    }

    const SAFETY_POLL_TICK_MS = 3500;
    const SAFETY_SSE_STREAM_MS = 15000;
    const SAFETY_WS_STREAM_MS = 45000;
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
    let backoffMs = 1500;
    let needsCatchup = false;

    let pendingDetail = false;
    let pendingGroups = false;
    let pendingInvites = false;
    let detailBusy = false;
    let groupsBusy = false;
    let lastGroupsAt = Date.now();

    const flushRefresh = () => {
      debounceTimer = null;
      if (closed || document.hidden) {
        pendingDetail = false;
        pendingGroups = false;
        pendingInvites = false;
        return;
      }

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
      if (closed || document.hidden) return;
      if (opts.detail) pendingDetail = true;
      if (opts.groups) pendingGroups = true;
      if (opts.invites) pendingInvites = true;
      const canRunNow = (pendingDetail && !detailBusy) || (pendingGroups && !groupsBusy);
      if (canRunNow && debounceTimer === null) {
        debounceTimer = window.setTimeout(flushRefresh, BATCH_MS);
      }
    };

    const handleIncomingRaw = (rawData: string) => {
      if (closed || document.hidden) return;
      if (!rawData || rawData === 'pong') return;
      let payload: {
        kind?: string;
        type?: string;
        groupId?: string;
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

      // Ephemeral zero-RTT AI live processing / streaming preview -> Zustand leaf slice ONLY
      if (kind === 'agent_activity' && payload.activity) {
        useHubStore.getState().applyLiveActivity(payload.activity);
        return;
      }

      const curId = activeGroupIdRef.current;
      const touchesCurrent =
        Boolean(curId) && (!payload.groupId || payload.groupId === '*' || payload.groupId === curId);
      const touchesInvites =
        kind.includes('member') || kind.includes('invite') || kind.includes('meta');
      const touchesGroups = kind !== 'read_updated';

      // Zero-RTT Fast Path for read_updated -> Zustand leaf slice + cache only (0 HTTP!)
      if (kind === 'read_updated' && payload.readerId && typeof payload.lastReadId === 'number' && payload.groupId) {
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
        return;
      }

      // Zero-RTT Fast Path: directly apply embedded message/blocker payload without an extra HTTP GET
      const isPureMessageEvent =
        (kind === 'message' || kind === 'blocker' || kind === 'blocker_resolved' || kind === 'blocker_held') &&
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
            return;
          }
        } else if (incomingList.length > 0) {
          const newest = incomingList[incomingList.length - 1];
          const mergeIntoDetail = (prev: GroupDetail): GroupDetail => {
            const seen = new Set((prev.messages || []).map((m) => m.id));
            const nextMsgs = [...(prev.messages || [])];
            for (const m of incomingList) {
              if (!seen.has(m.id)) {
                seen.add(m.id);
                nextMsgs.push(m);
              }
            }
            return {
              ...prev,
              messages: nextMsgs,
              latestMessageId: Math.max(prev.latestMessageId || 0, newest.id),
            };
          };
          groupCache.patchGroupMem(payload.groupId, mergeIntoDetail);
          qc.setQueryData<GroupDetail>(hubQueryKeys.group(payload.groupId), (prev) =>
            prev ? mergeIntoDetail(prev) : prev,
          );
          mutateGroupsCache((prev) =>
            prev.map((g) => {
              if (g.id !== payload.groupId) return g;
              const prevLastId = Number(g.lastMessage?.id || 0);
              const isNewer = newest.id > prevLastId;
              return {
                ...g,
                lastMessage: isNewer ? newest : g.lastMessage,
                updatedAt: isNewer ? newest.createdAt || g.updatedAt : g.updatedAt,
                unreadCount:
                  (g.unreadCount || 0) + (isNewer && newest.type !== 'system' ? 1 : 0),
              };
            }),
          );
        }
      }

      scheduleRefresh({ detail: touchesCurrent, groups: touchesGroups, invites: touchesInvites });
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

    const closeStream = () => {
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

    const scheduleReconnect = () => {
      if (closed || document.hidden || reconnectTimer !== null) return;
      reconnectTimer = window.setTimeout(() => {
        reconnectTimer = null;
        connect();
      }, backoffMs);
      backoffMs = Math.min(12000, Math.round(backoffMs * 1.6));
    };

    const connectSse = () => {
      if (closed || document.hidden || es || ws) return;
      try {
        const nextEs = new EventSource('/api/events');
        nextEs.addEventListener('open', () => {
          if (es !== nextEs) return;
          backoffMs = 1500;
          useHubStore.getState().setSseStatus('connected');
          useHubStore.getState().setRealtimeTransport('sse');
          if (needsCatchup) {
            needsCatchup = false;
            scheduleRefresh({ detail: true, groups: true, invites: false });
          }
        });
        nextEs.addEventListener('hub_update', handleIncomingEvent as EventListener);
        nextEs.onmessage = handleIncomingEvent;
        nextEs.onerror = () => {
          if (es !== nextEs) return;
          nextEs.close();
          es = null;
          needsCatchup = true;
          useHubStore
            .getState()
            .setSseStatus(typeof navigator !== 'undefined' && navigator.onLine === false ? 'offline' : 'reconnecting');
          scheduleReconnect();
        };
        es = nextEs;
      } catch {
        needsCatchup = true;
        useHubStore.getState().setSseStatus('reconnecting');
        scheduleReconnect();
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
          backoffMs = 1500;
          useHubStore.getState().setSseStatus('connected');
          useHubStore.getState().setRealtimeTransport('ws');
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
          if (needsCatchup) {
            needsCatchup = false;
            scheduleRefresh({ detail: true, groups: true, invites: false });
          }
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
          needsCatchup = true;
          if (ev.code === 4001) {
            useHubStore.getState().setSseStatus('offline');
            useHubStore.getState().setRealtimeTransport('none');
            return;
          }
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
          scheduleReconnect();
        };
      } catch {
        ws = null;
        wsConsecutiveOpenFails += 1;
        connectSse();
      }
    };

    const connect = () => {
      if (closed || document.hidden || ws || es) return;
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

    const safetyPoll = (force = false) => {
      if (closed || document.hidden) return;
      const now = Date.now();
      const curId = activeGroupIdRef.current;
      const hasWsStream = ws?.readyState === WebSocket.OPEN;
      const hasSseStream = es?.readyState === EventSource.OPEN;
      const hasLocalStream = hasWsStream || hasSseStream;
      const interval = hasWsStream
        ? SAFETY_WS_STREAM_MS
        : hasSseStream
          ? SAFETY_SSE_STREAM_MS
          : SAFETY_POLL_TICK_MS;
      const detailInterval = force ? BATCH_MS : interval;
      const groupsInterval = force ? BATCH_MS : curId ? interval * (hasLocalStream ? 2 : 3) : interval;
      const detailDue = Boolean(curId) && now - lastDetailAtRef.current >= detailInterval;
      const groupsDue = now - lastGroupsAt >= groupsInterval;
      if (detailDue || groupsDue) {
        scheduleRefresh({ detail: detailDue, groups: groupsDue, invites: false });
      }
    };

    reconnectSseRef.current = () => {
      backoffMs = 1500;
      wsConsecutiveOpenFails = 0;
      needsCatchup = true;
      closeStream();
      connect();
      safetyPoll(true);
    };

    const onVisibilityChange = () => {
      if (document.hidden) {
        needsCatchup = true;
        closeStream();
      } else {
        wsConsecutiveOpenFails = 0;
        connect();
        safetyPoll(true);
      }
    };

    const onFocusOrOnline = () => {
      if (document.hidden) return;
      const hasOpenStream = ws?.readyState === WebSocket.OPEN || es?.readyState === EventSource.OPEN;
      if (!ws && !es) wsConsecutiveOpenFails = 0;
      connect();
      const now = Date.now();
      if (!hasOpenStream || needsCatchup || now - lastDetailAtRef.current >= 30_000) {
        safetyPoll(true);
      }
    };

    const onOffline = () => {
      useHubStore.getState().setSseStatus('offline');
      useHubStore.getState().setRealtimeTransport('none');
      needsCatchup = true;
      closeStream();
    };

    connect();
    pollTimer = window.setInterval(() => safetyPoll(false), SAFETY_POLL_TICK_MS);
    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('focus', onFocusOrOnline);
    window.addEventListener('online', onFocusOrOnline);
    window.addEventListener('offline', onOffline);
    window.addEventListener('pagehide', closeStream);

    return () => {
      closed = true;
      handleRealtimeRawRef.current = () => {};
      closeStream();
      if (debounceTimer !== null) window.clearTimeout(debounceTimer);
      if (pollTimer !== null) window.clearInterval(pollTimer);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('focus', onFocusOrOnline);
      window.removeEventListener('online', onFocusOrOnline);
      window.removeEventListener('offline', onOffline);
      window.removeEventListener('pagehide', closeStream);
    };
  }, [
    authenticated,
    qc,
    activeGroupIdRef,
    lastDetailAtRef,
    loadGroups,
    loadGroupDetail,
    applyPushedMessagesToActiveGroup,
    mutateGroupsCache,
  ]);

  // Isolated Per-Group PartyServer Room WebSocket (`/api/groups/:groupId/ws`)
  useEffect(() => {
    const store = useHubStore.getState();
    if (!authenticated || !activeGroupId || typeof WebSocket !== 'function') {
      store.setRoomWsStatus('disconnected');
      return;
    }

    let closed = false;
    let roomWs: WebSocket | null = null;
    let pingTimer: number | null = null;
    let pongTimer: number | null = null;
    let reconnectTimer: number | null = null;
    let backoffMs = 1500;
    let consecutiveFails = 0;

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
      if (closed || document.hidden || roomWs) return;
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        useHubStore.getState().setRoomWsStatus('disconnected');
        return;
      }
      try {
        useHubStore.getState().setRoomWsStatus('connecting');
        const wsProto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
        const roomUrl = `${wsProto}//${window.location.host}/api/groups/${encodeURIComponent(activeGroupId)}/ws`;
        const nextWs = new WebSocket(roomUrl);
        let opened = false;
        roomWs = nextWs;

        nextWs.onopen = () => {
          if (roomWs !== nextWs) return;
          opened = true;
          consecutiveFails = 0;
          backoffMs = 1500;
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
          if (closed || document.hidden || ev.code === 4001 || ev.code === 4004) return;
          if (!opened) {
            consecutiveFails += 1;
            if (consecutiveFails >= 3) return;
          }
          reconnectTimer = window.setTimeout(() => {
            reconnectTimer = null;
            connectRoom();
          }, backoffMs);
          backoffMs = Math.min(15000, Math.round(backoffMs * 1.6));
        };
      } catch {
        roomWs = null;
        useHubStore.getState().setRoomWsStatus('disconnected');
      }
    };

    const onVis = () => {
      if (document.hidden) closeRoomWs();
      else {
        consecutiveFails = 0;
        connectRoom();
      }
    };
    const onOnline = () => {
      if (!document.hidden) {
        consecutiveFails = 0;
        connectRoom();
      }
    };

    connectRoom();
    document.addEventListener('visibilitychange', onVis);
    window.addEventListener('online', onOnline);
    window.addEventListener('pagehide', closeRoomWs);

    return () => {
      closed = true;
      closeRoomWs();
      useHubStore.getState().setRoomWsStatus('disconnected');
      document.removeEventListener('visibilitychange', onVis);
      window.removeEventListener('online', onOnline);
      window.removeEventListener('pagehide', closeRoomWs);
    };
  }, [authenticated, activeGroupId]);

  const reconnectStream = useCallback(() => {
    reconnectSseRef.current();
  }, []);

  return { reconnectStream };
}
