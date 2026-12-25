import { useCallback, useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type {
  AiInviteRecord,
  AuthMeResponse,
  GroupDetail,
  GroupSummary,
  HubMessage,
  HumanInviteCardRecord,
  RoleMeta,
  TaskStateMeta,
} from '@/types/hub';
import { ApiError, api, isAbortError } from '@/api/client';
import { groupCache } from '@/lib/groupCache';
import { hubQueryKeys } from '@/lib/queryClient';
import { useHubStore } from '@/store/useHubStore';
import type { PushToastFn } from '@/features/mentions/useMentionAlerts';

const EMPTY_GROUPS: GroupSummary[] = [];

export interface UseGroupsWorkspaceParams {
  invitePanelOpenRef: React.MutableRefObject<boolean>;
  onSyncGroupListMentions: (groups: GroupSummary[]) => void;
  onSyncDetailMentions: (detail: GroupDetail, maxId: number) => void;
  onReconcileOptimistic: (messages: HubMessage[]) => void;
  onResetBeforeSwitch: () => void;
  onResetFirstItemIndex: () => void;
  onEnterMobileChat: () => void;
  pushToast: PushToastFn;
}

export function useGroupsWorkspace({
  invitePanelOpenRef,
  onSyncGroupListMentions,
  onSyncDetailMentions,
  onReconcileOptimistic,
  onResetBeforeSwitch,
  onResetFirstItemIndex,
  onEnterMobileChat,
  pushToast,
}: UseGroupsWorkspaceParams) {
  const qc = useQueryClient();

  const [booting, setBooting] = useState(true);
  const [bootError, setBootError] = useState<string | null>(null);
  const [bootRetrying, setBootRetrying] = useState(false);
  const bootInFlightRef = useRef(false);

  const [authMeta, setAuthMeta] = useState<AuthMeResponse | null>(null);
  const authMetaRef = useRef<AuthMeResponse | null>(authMeta);
  authMetaRef.current = authMeta;

  const [roles, setRoles] = useState<Record<string, RoleMeta>>({});
  const [taskStates, setTaskStates] = useState<Record<string, TaskStateMeta>>({});
  const [syncHasConflict, setSyncHasConflict] = useState(false);

  const [activeGroupId, setActiveGroupId] = useState<string | null>(null);
  const activeGroupIdRef = useRef<string | null>(activeGroupId);
  activeGroupIdRef.current = activeGroupId;

  const [switchingGroup, setSwitchingGroup] = useState<GroupSummary | null>(null);
  const [groupLoadError, setGroupLoadError] = useState<string | null>(null);
  const [invites, setInvites] = useState<AiInviteRecord[]>([]);
  const [humanInviteCards, setHumanInviteCards] = useState<HumanInviteCardRecord[]>([]);
  const [postJoinWelcome, setPostJoinWelcome] = useState<{ groupId: string; groupName: string } | null>(null);

  // Single Source of Truth via TanStack Query cache (no duplicate useState mirrors!)
  const { data: groups = EMPTY_GROUPS } = useQuery<GroupSummary[]>({
    queryKey: hubQueryKeys.groups,
    queryFn: async () => {
      const res = await api.listGroups();
      return res.groups || [];
    },
    enabled: false,
  });

  const { data: currentGroup = null } = useQuery<GroupDetail | null>({
    queryKey: activeGroupId ? hubQueryKeys.group(activeGroupId) : (['hub', 'group', '__none__'] as const),
    queryFn: async () => (activeGroupId ? api.getGroup(activeGroupId, { limit: 60, lite: true }) : null),
    enabled: false,
  });

  const currentGroupRef = useRef<GroupDetail | null>(currentGroup);
  currentGroupRef.current = currentGroup;

  const detailSeqRef = useRef(0);
  const lastDetailAtRef = useRef(Date.now());
  const lastMarkedReadRef = useRef<{ key: string; msgId: number }>({ key: '', msgId: 0 });
  const invitesLoadedKeyRef = useRef('');

  const mutateGroupsCache = useCallback(
    (updater: (prev: GroupSummary[]) => GroupSummary[]) => {
      qc.setQueryData<GroupSummary[]>(hubQueryKeys.groups, (prev) => {
        const next = updater(prev || []);
        groupCache.saveGroupList(next);
        return next;
      });
    },
    [qc],
  );

  const setActiveGroupCache = useCallback(
    (groupId: string, nextDetail: GroupDetail) => {
      qc.setQueryData<GroupDetail>(hubQueryKeys.group(groupId), nextDetail);
      groupCache.setGroup(groupId, nextDetail);
      if (activeGroupIdRef.current === groupId) {
        currentGroupRef.current = nextDetail;
      }
    },
    [qc],
  );

  const loadGroups = useCallback(async () => {
    const res = await api.listGroups();
    if (res.roles) setRoles(res.roles);
    if (res.taskStates) setTaskStates(res.taskStates);
    const merged: GroupSummary[] = res.groups || [];

    onSyncGroupListMentions(merged);
    qc.setQueryData<GroupSummary[]>(hubQueryKeys.groups, merged);
    groupCache.saveGroupList(merged);
    return merged;
  }, [qc, onSyncGroupListMentions]);

  const loadGroupInvites = useCallback(async (groupId: string, canManage = false, force = false) => {
    const targetKey = `${groupId}:${canManage ? '1' : '0'}`;
    if (!force && invitesLoadedKeyRef.current === targetKey) return;
    let ok = true;
    try {
      const aiRes = await api.listInvites(groupId);
      if (activeGroupIdRef.current === groupId) {
        setInvites(aiRes.invites || []);
      }
    } catch {
      ok = false;
      if (activeGroupIdRef.current === groupId) setInvites([]);
    }
    if (canManage) {
      try {
        const cardRes = await api.listHumanInviteCards(groupId);
        if (activeGroupIdRef.current === groupId) {
          setHumanInviteCards(cardRes.cards || []);
        }
      } catch {
        ok = false;
        if (activeGroupIdRef.current === groupId) setHumanInviteCards([]);
      }
    } else if (activeGroupIdRef.current === groupId) {
      setHumanInviteCards([]);
    }
    if (ok) {
      invitesLoadedKeyRef.current = targetKey;
    }
  }, []);

  const loadGroupDetail = useCallback(
    async (
      groupId: string,
      opts?: { silent?: boolean; skipInvites?: boolean; forceFull?: boolean; isSwitch?: boolean },
    ) => {
      if (opts?.isSwitch || opts?.forceFull) {
        void qc.cancelQueries({ queryKey: ['hub', 'group-fetch'] });
      }
      const reqSeq = ++detailSeqRef.current;

      try {
        const prevGroup =
          currentGroupRef.current?.meta.id === groupId
            ? currentGroupRef.current
            : qc.getQueryData<GroupDetail>(hubQueryKeys.group(groupId)) || groupCache.getGroupMem(groupId);
        const sameGroupLoaded = Boolean(prevGroup && prevGroup.meta.id === groupId);
        const prevMsgs = sameGroupLoaded ? prevGroup!.messages || [] : [];
        const prevMaxId = prevMsgs.length > 0 ? prevMsgs[prevMsgs.length - 1].id : 0;
        const useDelta = sameGroupLoaded && !opts?.forceFull && prevMaxId > 0;

        const detail = await qc.fetchQuery({
          queryKey: ['hub', 'group-fetch', groupId, reqSeq],
          queryFn: ({ signal }) =>
            api.getGroup(groupId, {
              ...(useDelta
                ? { afterId: prevMaxId, lite: true }
                : opts?.forceFull
                  ? { lite: true }
                  : { limit: 60, lite: true }),
              signal,
              timeoutMs: 10_000,
            }),
          staleTime: 0,
          gcTime: 0,
        });

        if (activeGroupIdRef.current !== groupId) return;
        if (opts?.isSwitch && reqSeq !== detailSeqRef.current) return;

        let mergedMessages: HubMessage[];
        let nextHasMore = Boolean(detail.hasMoreMessages);
        let nextOldestId = detail.oldestMessageId ?? null;

        const liveBase = currentGroupRef.current?.meta.id === groupId ? currentGroupRef.current : prevGroup;

        if (detail.incremental && liveBase && liveBase.meta.id === groupId) {
          const baseList = liveBase.messages || [];
          const blockerUpdateMap = new Map<number, HubMessage>();
          for (const b of detail.updatedBlockers || []) {
            blockerUpdateMap.set(b.id, b);
          }
          const seenIds = new Set<number>();
          const combined: HubMessage[] = [];
          for (const m of baseList) {
            seenIds.add(m.id);
            combined.push(blockerUpdateMap.get(m.id) || m);
          }
          for (const incoming of detail.messages || []) {
            if (!seenIds.has(incoming.id)) {
              seenIds.add(incoming.id);
              combined.push(incoming);
            }
          }
          mergedMessages = combined;
          nextHasMore = Boolean(liveBase.hasMoreMessages);
          nextOldestId = liveBase.oldestMessageId ?? (combined[0]?.id ?? null);
        } else {
          mergedMessages = detail.messages || [];
          if (opts?.forceFull) {
            onResetFirstItemIndex();
          }
        }

        const mergedDetail: GroupDetail = {
          ...detail,
          messages: mergedMessages,
          hasMoreMessages: nextHasMore,
          oldestMessageId: nextOldestId,
          incremental: false,
        };

        setActiveGroupCache(groupId, mergedDetail);
        useHubStore.getState().hydrateGroupRuntime(groupId, {
          liveActivities: mergedDetail.liveActivities,
          readReceipts: mergedDetail.state?.readReceipts,
        });

        lastDetailAtRef.current = Date.now();
        setSwitchingGroup(null);
        setGroupLoadError(null);
        if (detail.roles) setRoles(detail.roles);
        if (detail.taskStates) setTaskStates(detail.taskStates);

        onReconcileOptimistic(mergedMessages);

        if (!opts?.skipInvites && invitePanelOpenRef.current) {
          void loadGroupInvites(groupId, Boolean(detail.viewer?.canManageGroup), true);
        }

        const latestMsg = mergedMessages[mergedMessages.length - 1];
        const maxId = Math.max(latestMsg?.id || 0, detail.latestMessageId || 0);
        onSyncDetailMentions(mergedDetail, maxId);

        if (
          maxId > 0 &&
          (lastMarkedReadRef.current.key !== groupId || maxId > lastMarkedReadRef.current.msgId)
        ) {
          lastMarkedReadRef.current = { key: groupId, msgId: maxId };
          api.markRead(groupId, maxId).catch(() => {});
        }
      } catch (err) {
        if (isAbortError(err)) return;
        if (activeGroupIdRef.current !== groupId) return;
        const errMsg = err instanceof Error ? err.message : '加载群组详情失败';
        if (err instanceof ApiError && (err.status === 404 || err.status === 403)) {
          qc.removeQueries({ queryKey: hubQueryKeys.group(groupId), exact: true });
          groupCache.deleteGroup(groupId);
          currentGroupRef.current = null;
          setGroupLoadError(errMsg);
          pushToast(errMsg, 'error');
          return;
        }
        if (!currentGroupRef.current || currentGroupRef.current.meta.id !== groupId) {
          setGroupLoadError(errMsg);
        }
        if (!opts?.silent) {
          pushToast(errMsg, 'error');
        }
      }
    },
    [
      qc,
      setActiveGroupCache,
      onResetFirstItemIndex,
      onReconcileOptimistic,
      invitePanelOpenRef,
      loadGroupInvites,
      onSyncDetailMentions,
      pushToast,
    ],
  );

  const handleSelectGroup = useCallback(
    async (g: GroupSummary) => {
      const nextId = g.id;
      void qc.cancelQueries({ queryKey: ['hub', 'group-fetch'] });

      setActiveGroupId(nextId);
      activeGroupIdRef.current = nextId;
      onResetBeforeSwitch();
      setGroupLoadError(null);
      setInvites([]);
      setHumanInviteCards([]);
      invitesLoadedKeyRef.current = '';
      onEnterMobileChat();

      mutateGroupsCache((prev) =>
        prev.map((item) =>
          item.id === nextId
            ? { ...item, unreadCount: 0, unreadMentionCount: 0, latestUnreadMention: null }
            : item,
        ),
      );

      const memHit =
        qc.getQueryData<GroupDetail>(hubQueryKeys.group(nextId)) || groupCache.getGroupMem(nextId);
      if (memHit) {
        setActiveGroupCache(nextId, memHit);
        useHubStore.getState().hydrateGroupRuntime(nextId, {
          liveActivities: memHit.liveActivities,
          readReceipts: memHit.state?.readReceipts,
        });
        setSwitchingGroup(null);
        await loadGroupDetail(nextId, { silent: true, skipInvites: true, isSwitch: true });
        return;
      }

      currentGroupRef.current = null;
      setSwitchingGroup(g);

      const idbCheckSeq = detailSeqRef.current + 1;
      void groupCache.loadGroupFromIdb(nextId).then((idbHit) => {
        if (
          idbHit &&
          activeGroupIdRef.current === nextId &&
          !currentGroupRef.current &&
          detailSeqRef.current === idbCheckSeq
        ) {
          setActiveGroupCache(nextId, idbHit);
          useHubStore.getState().hydrateGroupRuntime(nextId, {
            liveActivities: idbHit.liveActivities,
            readReceipts: idbHit.state?.readReceipts,
          });
          setSwitchingGroup(null);
        }
      });

      await loadGroupDetail(nextId, { skipInvites: true, isSwitch: true });
    },
    [
      qc,
      onResetBeforeSwitch,
      onEnterMobileChat,
      mutateGroupsCache,
      setActiveGroupCache,
      loadGroupDetail,
    ],
  );

  const bootstrapSession = useCallback(
    async (opts?: {
      joinedGroupId?: string;
      joinedGroupName?: string;
      showInviteStep?: boolean;
      manualRetry?: boolean;
      force?: boolean;
    }) => {
      if (bootInFlightRef.current && !opts?.force) return;
      bootInFlightRef.current = true;
      if (opts?.manualRetry) setBootRetrying(true);
      try {
        const retryDelays = [900, 2000];
        let me: AuthMeResponse | null = null;
        let lastErr: unknown = null;
        for (let attempt = 0; attempt <= retryDelays.length; attempt++) {
          try {
            me = await api.me({ timeoutMs: 15_000 });
            break;
          } catch (err) {
            lastErr = err;
            if (
              err instanceof ApiError &&
              err.status >= 400 &&
              err.status < 500 &&
              err.status !== 408 &&
              err.status !== 429
            ) {
              throw err;
            }
            if (attempt < retryDelays.length) {
              await new Promise((resolve) => window.setTimeout(resolve, retryDelays[attempt]));
            }
          }
        }
        if (!me) throw lastErr || new Error('无法连接服务端');

        setBootError(null);
        setAuthMeta(me);
        if (me.roles) setRoles(me.roles);
        if (me.taskStates) setTaskStates(me.taskStates);

        if (me.authenticated) {
          const ns = me.account?.accountId || (me.isOwner ? 'legacy-owner' : 'human-session');
          groupCache.setNamespace(ns);

          const cachedList = await groupCache.loadGroupListFromIdb();
          if (cachedList && cachedList.length > 0 && !opts?.joinedGroupId) {
            qc.setQueryData<GroupSummary[]>(hubQueryKeys.groups, (prev) =>
              !prev || prev.length === 0 ? cachedList : prev,
            );
            const firstId = activeGroupIdRef.current || cachedList[0].id;
            const firstSummary = cachedList.find((g) => g.id === firstId) || cachedList[0];
            if (firstSummary && !currentGroupRef.current) {
              const cachedDetail = await groupCache.loadGroupFromIdb(firstSummary.id);
              if (cachedDetail && !currentGroupRef.current) {
                setActiveGroupCache(firstSummary.id, cachedDetail);
                useHubStore.getState().hydrateGroupRuntime(firstSummary.id, {
                  liveActivities: cachedDetail.liveActivities,
                  readReceipts: cachedDetail.state?.readReceipts,
                });
                setActiveGroupId(firstSummary.id);
                activeGroupIdRef.current = firstSummary.id;
                setBooting(false);
              }
            }
          }

          if (me.isInstanceOwner) {
            api
              .getSyncStatus()
              .then(({ status }) => setSyncHasConflict(Boolean(status.conflict || status.mode === 'conflict_paused')))
              .catch(() => {});
          }
          const groupList = await loadGroups();

          const preferredId = opts?.joinedGroupId || activeGroupIdRef.current || groupList[0]?.id || null;
          const targetGroup = groupList.find((g) => g.id === preferredId) || groupList[0] || null;
          if (targetGroup) {
            setActiveGroupId(targetGroup.id);
            activeGroupIdRef.current = targetGroup.id;
            await loadGroupDetail(targetGroup.id, { skipInvites: true, isSwitch: true });
            if (opts?.joinedGroupId) {
              onEnterMobileChat();
            }
          } else {
            setActiveGroupId(null);
            currentGroupRef.current = null;
            setSwitchingGroup(null);
          }

          if (opts?.showInviteStep && opts.joinedGroupId) {
            setPostJoinWelcome({
              groupId: opts.joinedGroupId,
              groupName: opts.joinedGroupName || targetGroup?.name || '',
            });
          }
        } else {
          qc.clear();
          useHubStore.getState().resetAll();
          void groupCache.clearAll();
          currentGroupRef.current = null;
          setSwitchingGroup(null);
          setGroupLoadError(null);
          setActiveGroupId(null);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : '无法连接服务端';
        if (!authMetaRef.current) {
          setBootError(msg);
        }
        pushToast(msg, 'error');
      } finally {
        bootInFlightRef.current = false;
        setBooting(false);
        setBootRetrying(false);
      }
    },
    [qc, setActiveGroupCache, loadGroups, loadGroupDetail, onEnterMobileChat, pushToast],
  );

  // Initial boot
  useEffect(() => {
    void bootstrapSession();
  }, []);

  // Auto-recover from transient boot network/VPN blips without dropping login state
  useEffect(() => {
    if (authMeta || !bootError) return;
    const retry = () => {
      if (document.visibilityState === 'hidden') return;
      void bootstrapSession({ manualRetry: true });
    };
    window.addEventListener('online', retry);
    document.addEventListener('visibilitychange', retry);
    return () => {
      window.removeEventListener('online', retry);
      document.removeEventListener('visibilitychange', retry);
    };
  }, [authMeta, bootError, bootstrapSession]);

  return {
    booting,
    bootError,
    bootRetrying,
    authMeta,
    setAuthMeta,
    authMetaRef,
    roles,
    taskStates,
    syncHasConflict,
    groups,
    activeGroupId,
    setActiveGroupId,
    activeGroupIdRef,
    currentGroup,
    currentGroupRef,
    switchingGroup,
    setSwitchingGroup,
    groupLoadError,
    setGroupLoadError,
    invites,
    humanInviteCards,
    postJoinWelcome,
    setPostJoinWelcome,
    lastDetailAtRef,
    lastMarkedReadRef,
    mutateGroupsCache,
    setActiveGroupCache,
    loadGroups,
    loadGroupDetail,
    loadGroupInvites,
    handleSelectGroup,
    bootstrapSession,
  };
}
