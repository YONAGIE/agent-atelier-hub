import { create } from 'zustand';
import type { LiveActivityItem, ReadReceiptEntry } from '@/types/hub';

export type RealtimeStatus = 'connected' | 'connecting' | 'reconnecting' | 'offline';
export type RealtimeTransport = 'ws' | 'sse' | 'none';
export type RoomWsStatus = 'connected' | 'connecting' | 'disconnected';

export const EMPTY_ACTIVITIES: LiveActivityItem[] = [];
export const EMPTY_RECEIPTS: Record<string, ReadReceiptEntry> = {};

interface HubRuntimeState {
  quotaResetAt: number;
  setQuotaResetAt: (timestamp: number) => void;
  sseStatus: RealtimeStatus;
  realtimeTransport: RealtimeTransport;
  roomWsStatus: RoomWsStatus;
  liveActivitiesByGroup: Record<string, LiveActivityItem[]>;
  readReceiptsByGroup: Record<string, Record<string, ReadReceiptEntry>>;
  showScrollBottom: boolean;
  unreadBelowCount: number;

  setSseStatus: (status: RealtimeStatus | ((prev: RealtimeStatus) => RealtimeStatus)) => void;
  setRealtimeTransport: (transport: RealtimeTransport) => void;
  setRoomWsStatus: (status: RoomWsStatus) => void;
  hydrateGroupRuntime: (
    groupId: string,
    data: {
      liveActivities?: LiveActivityItem[];
      readReceipts?: Record<string, ReadReceiptEntry>;
    },
  ) => void;
  applyLiveActivity: (activity: LiveActivityItem) => void;
  clearMembersLiveActivity: (groupId: string, memberIds: string[]) => void;
  patchReadReceipt: (
    groupId: string,
    readerId: string,
    lastReadId: number,
    lastReadAt?: string,
  ) => void;
  setScrollBottom: (show: boolean, resetUnread?: boolean) => void;
  incrementUnreadBelow: (delta: number) => void;
  resetScrollState: () => void;
  resetAll: () => void;
}

export const useHubStore = create<HubRuntimeState>((set) => ({
  quotaResetAt: 0,
  setQuotaResetAt: (timestamp) => set({ quotaResetAt: timestamp }),
  sseStatus: 'connecting',
  realtimeTransport: 'none',
  roomWsStatus: 'disconnected',
  liveActivitiesByGroup: {},
  readReceiptsByGroup: {},
  showScrollBottom: false,
  unreadBelowCount: 0,

  setSseStatus: (status) =>
    set((state) => {
      const next = typeof status === 'function' ? status(state.sseStatus) : status;
      return next === state.sseStatus ? state : { sseStatus: next };
    }),

  setRealtimeTransport: (transport) =>
    set((state) => (state.realtimeTransport === transport ? state : { realtimeTransport: transport })),

  setRoomWsStatus: (status) =>
    set((state) => (state.roomWsStatus === status ? state : { roomWsStatus: status })),

  hydrateGroupRuntime: (groupId, data) =>
    set((state) => {
      let changed = false;
      let nextActivities = state.liveActivitiesByGroup;
      let nextReceipts = state.readReceiptsByGroup;

      if (data.liveActivities !== undefined) {
        const now = Date.now();
        const activeList = (data.liveActivities || []).filter(
          (item) => item && item.active && item.phase !== 'idle' && (!item.expiresAt || item.expiresAt > now),
        );
        const prev = state.liveActivitiesByGroup[groupId] || EMPTY_ACTIVITIES;
        if (prev.length !== activeList.length || activeList.length > 0) {
          nextActivities = { ...state.liveActivitiesByGroup, [groupId]: activeList };
          changed = true;
        }
      }

      if (data.readReceipts !== undefined) {
        const prev = state.readReceiptsByGroup[groupId] || EMPTY_RECEIPTS;
        const incoming = data.readReceipts || {};
        // Merge monotonically so out-of-order HTTP responses never regress fresher WS read receipts
        let merged = prev;
        let receiptChanged = false;
        for (const [readerId, entry] of Object.entries(incoming)) {
          const prevEntry = merged[readerId];
          const nextId = Number(entry?.lastReadId || 0);
          if (!prevEntry || Number(prevEntry.lastReadId || 0) < nextId) {
            if (!receiptChanged) {
              merged = { ...merged };
              receiptChanged = true;
            }
            merged[readerId] = entry;
          }
        }
        if (receiptChanged || !(groupId in state.readReceiptsByGroup)) {
          nextReceipts = { ...state.readReceiptsByGroup, [groupId]: merged };
          changed = true;
        }
      }

      return changed
        ? {
            liveActivitiesByGroup: nextActivities,
            readReceiptsByGroup: nextReceipts,
          }
        : state;
    }),

  applyLiveActivity: (activity) =>
    set((state) => {
      if (!activity || !activity.groupId || !activity.memberId) return state;
      const prevList = state.liveActivitiesByGroup[activity.groupId] || EMPTY_ACTIVITIES;
      const now = Date.now();
      const cleaned = prevList.filter(
        (item) => item.memberId !== activity.memberId && (!item.expiresAt || item.expiresAt > now),
      );
      const nextList =
        activity.active && activity.phase !== 'idle' ? [...cleaned, activity] : cleaned;
      return {
        liveActivitiesByGroup: {
          ...state.liveActivitiesByGroup,
          [activity.groupId]: nextList,
        },
      };
    }),

  clearMembersLiveActivity: (groupId, memberIds) =>
    set((state) => {
      if (!groupId || memberIds.length === 0) return state;
      const prevList = state.liveActivitiesByGroup[groupId];
      if (!prevList || prevList.length === 0) return state;
      const drop = new Set(memberIds);
      const nextList = prevList.filter((item) => !drop.has(item.memberId));
      if (nextList.length === prevList.length) return state;
      return {
        liveActivitiesByGroup: {
          ...state.liveActivitiesByGroup,
          [groupId]: nextList,
        },
      };
    }),

  patchReadReceipt: (groupId, readerId, lastReadId, lastReadAt) =>
    set((state) => {
      if (!groupId || !readerId || !Number.isFinite(lastReadId)) return state;
      const prevGroup = state.readReceiptsByGroup[groupId] || EMPTY_RECEIPTS;
      const prevEntry = prevGroup[readerId];
      if (prevEntry && Number(prevEntry.lastReadId || 0) >= lastReadId) return state;
      return {
        readReceiptsByGroup: {
          ...state.readReceiptsByGroup,
          [groupId]: {
            ...prevGroup,
            [readerId]: {
              lastReadId,
              readAt: lastReadAt || new Date().toISOString(),
            },
          },
        },
      };
    }),

  setScrollBottom: (show, resetUnread = false) =>
    set((state) => {
      const nextUnread = resetUnread ? 0 : state.unreadBelowCount;
      if (state.showScrollBottom === show && state.unreadBelowCount === nextUnread) return state;
      return { showScrollBottom: show, unreadBelowCount: nextUnread };
    }),

  incrementUnreadBelow: (delta) =>
    set((state) => {
      if (delta <= 0) return state;
      return {
        showScrollBottom: true,
        unreadBelowCount: state.unreadBelowCount + delta,
      };
    }),

  resetScrollState: () =>
    set((state) =>
      !state.showScrollBottom && state.unreadBelowCount === 0
        ? state
        : { showScrollBottom: false, unreadBelowCount: 0 },
    ),

  resetAll: () =>
    set({
      sseStatus: 'connecting',
      realtimeTransport: 'none',
      roomWsStatus: 'disconnected',
      liveActivitiesByGroup: {},
      readReceiptsByGroup: {},
      showScrollBottom: false,
      unreadBelowCount: 0,
    }),
}));
