import React, { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { AlertCircle, ChevronLeft, Plus, RefreshCw, Sparkles, Upload, WifiOff, X } from 'lucide-react';
import type {
  AiInviteRecord,
  AttachmentRecord,
  AuthMeResponse,
  GroupDetail,
  GroupMember,
  GroupSummary,
  HubMessage,
  HumanInviteCardRecord,
  LiveActivityItem,
  PaletteMode,
  RoleMeta,
  TaskStateMeta,
} from '@/types/hub';
import { ApiError, api, isAbortError } from '@/api/client';
import { groupCache } from '@/lib/groupCache';
import { hubQueryKeys, queryClient } from '@/lib/queryClient';
import { buildHandoffPrompt } from '@/lib/prompts';
import {
  checkMessageMentionsMe,
  mentionTagLabel,
  playMentionChime,
  sendBrowserMentionNotification,
} from '@/lib/mentions';
import { APPLE_EASE, cn, copyToClipboard, fileToBase64, generateClientMessageId } from '@/lib/utils';
import { useHubStore } from '@/store/useHubStore';
import { TooltipProvider } from '@/components/ui/Tooltip';
import { ToastStack, type ToastItem } from '@/components/ui/Toast';
import { AuthScreen } from '@/components/AuthScreen';
import { OnboardingModals } from '@/components/OnboardingModals';
import { Sidebar } from '@/components/Sidebar';
import { ChatHeader } from '@/components/ChatHeader';
import { BlockerBanner } from '@/components/BlockerBanner';
import { MentionBanner, type PendingMentionItem } from '@/components/MentionBanner';
import type { ResolveBlockerPayload } from '@/components/ChatMessage';
import {
  BASE_FIRST_ITEM_INDEX,
  ChatMessageList,
  type ChatMessageListHandle,
} from '@/components/ChatMessageList';
import { Composer, type ComposerHandle } from '@/components/Composer';
import { Inspector } from '@/components/Inspector';
import { MemberStatusPopover } from '@/components/MemberStatusPopover';
import type { UiPrefs } from '@/components/SettingsModal';
import {
  MessageContextMenu,
  TextSelectModal,
  type ContextMenuState,
} from '@/components/MessageContextMenu';

// Lazy-load secondary modals & overlays to cut initial mobile JS parse dramatically
const MemberDetailModal = lazy(() =>
  import('@/components/MemberDetailModal').then((m) => ({ default: m.MemberDetailModal })),
);
const CreateGroupModal = lazy(() =>
  import('@/components/GroupModals').then((m) => ({ default: m.CreateGroupModal })),
);
const GroupStatusModal = lazy(() =>
  import('@/components/GroupModals').then((m) => ({ default: m.GroupStatusModal })),
);
const RedispatchModal = lazy(() =>
  import('@/components/GroupModals').then((m) => ({ default: m.RedispatchModal })),
);
const AiInviteModal = lazy(() =>
  import('@/components/InviteModals').then((m) => ({ default: m.AiInviteModal })),
);
const HumanInviteModal = lazy(() =>
  import('@/components/InviteModals').then((m) => ({ default: m.HumanInviteModal })),
);
const BridgeModal = lazy(() =>
  import('@/components/BridgeModal').then((m) => ({ default: m.BridgeModal })),
);
const TimelineOverlay = lazy(() =>
  import('@/components/TimelineOverlay').then((m) => ({ default: m.TimelineOverlay })),
);
const CommandPalette = lazy(() =>
  import('@/components/CommandPalette').then((m) => ({ default: m.CommandPalette })),
);
const SettingsModal = lazy(() =>
  import('@/components/SettingsModal').then((m) => ({ default: m.SettingsModal })),
);

const EMPTY_NUM_SET = new Set<number>();
const MENTION_FLASH_MS = 4000;

function readStoredPalette(): PaletteMode {
  try {
    const p = localStorage.getItem('hub_palette');
    if (p === 'glass' || p === 'studio' || p === 'midnight') return p;
  } catch {
    // Ignore
  }
  return 'glass';
}

function readStoredNumber(key: string, fallback: number, min: number, max: number): number {
  try {
    const v = Number(localStorage.getItem(key));
    if (Number.isFinite(v) && v >= min && v <= max) return v;
  } catch {
    // Ignore
  }
  return fallback;
}

function readUiPrefs(): UiPrefs {
  try {
    const raw = localStorage.getItem('hub_ui_prefs');
    if (raw) {
      const parsed = JSON.parse(raw);
      return {
        autoCollapseLong: parsed.autoCollapseLong !== false,
        soundNotify: parsed.soundNotify !== false,
      };
    }
  } catch {
    // Ignore
  }
  return { autoCollapseLong: true, soundNotify: true };
}

/**
 * Isolated Zustand subscriber for WebSocket / SSE connection warnings.
 * Keeps connection status transitions from re-rendering the entire App tree.
 */
const RealtimeStatusBar = React.memo(function RealtimeStatusBar({
  onReconnect,
}: {
  onReconnect: () => void;
}) {
  const sseStatus = useHubStore((s) => s.sseStatus);
  if (sseStatus !== 'reconnecting' && sseStatus !== 'offline') return null;

  return (
    <div
      role="status"
      data-testid="sse-status-bar"
      className="flex shrink-0 items-center justify-between gap-2 border-b border-amber-500/25 bg-amber-500/12 px-3.5 py-1.5 text-[12px] text-amber-800 dark:text-amber-200"
    >
      <span className="flex min-w-0 items-center gap-1.5 truncate">
        <WifiOff className="h-3.5 w-3.5 shrink-0" />
        <span className="truncate">
          {sseStatus === 'offline' ? '当前网络已断开，消息将在恢复后同步' : '实时连接已断开，正在自动重连…'}
        </span>
      </span>
      <button
        type="button"
        onClick={onReconnect}
        className="inline-flex shrink-0 items-center gap-1 rounded-full bg-amber-500/20 hover:bg-amber-500/30 px-2.5 py-0.5 text-[11.5px] font-medium transition-colors cursor-pointer"
      >
        <RefreshCw className="h-3 w-3" />
        立即重连
      </button>
    </div>
  );
});

export function App() {
  // ===== Appearance & Layout State =====
  const [palette, setPalette] = useState<PaletteMode>(readStoredPalette);
  const [uiPrefs, setUiPrefs] = useState<UiPrefs>(readUiPrefs);
  const [sidebarWidth, setSidebarWidth] = useState(() => readStoredNumber('hub_sidebar_w', 276, 220, 380));
  const [inspectorWidth, setInspectorWidth] = useState(() => readStoredNumber('hub_inspector_w', 292, 240, 400));
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [isDesktopLg, setIsDesktopLg] = useState(() => window.innerWidth >= 1024);
  const [inspectorOpen, setInspectorOpen] = useState(() => window.innerWidth >= 1080);
  const [mobileView, setMobileView] = useState<'list' | 'chat'>('list');

  useEffect(() => {
    const mq = window.matchMedia('(min-width: 1024px)');
    const onChange = (e: MediaQueryListEvent) => {
      setIsDesktopLg(e.matches);
      if (!e.matches) setInspectorOpen(false);
    };
    setIsDesktopLg(mq.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  // Lock mobile viewport height to visualViewport so virtual keyboard & URL bar never cause layout jumps
  useEffect(() => {
    const root = document.documentElement;
    let rafId: number | null = null;
    const syncViewport = () => {
      rafId = null;
      const vv = window.visualViewport;
      const isMobileWidth = window.innerWidth < 768;
      if (vv && isMobileWidth) {
        root.style.setProperty('--app-vh', `${Math.round(vv.height)}px`);
        if (window.scrollY !== 0 || window.scrollX !== 0) {
          window.scrollTo(0, 0);
        }
      } else {
        root.style.removeProperty('--app-vh');
      }
    };
    const scheduleSync = () => {
      if (rafId !== null) return;
      rafId = requestAnimationFrame(syncViewport);
    };
    syncViewport();
    const vv = window.visualViewport;
    vv?.addEventListener('resize', scheduleSync);
    vv?.addEventListener('scroll', scheduleSync);
    window.addEventListener('resize', scheduleSync);
    window.addEventListener('orientationchange', scheduleSync);
    return () => {
      if (rafId !== null) cancelAnimationFrame(rafId);
      vv?.removeEventListener('resize', scheduleSync);
      vv?.removeEventListener('scroll', scheduleSync);
      window.removeEventListener('resize', scheduleSync);
      window.removeEventListener('orientationchange', scheduleSync);
      root.style.removeProperty('--app-vh');
    };
  }, []);

  // ===== Auth & Global Data =====
  const [booting, setBooting] = useState(true);
  const [bootError, setBootError] = useState<string | null>(null);
  const [bootRetrying, setBootRetrying] = useState(false);
  const bootInFlightRef = useRef(false);
  const [authMeta, setAuthMeta] = useState<AuthMeResponse | null>(null);
  const [roles, setRoles] = useState<Record<string, RoleMeta>>({});
  const [taskStates, setTaskStates] = useState<Record<string, TaskStateMeta>>({});
  const [groups, setGroups] = useState<GroupSummary[]>([]);
  const [groupQuery, setGroupQuery] = useState('');
  const [syncHasConflict, setSyncHasConflict] = useState(false);

  // ===== Active Group State =====
  const [activeGroupId, setActiveGroupId] = useState<string | null>(null);
  const [currentGroup, setCurrentGroup] = useState<GroupDetail | null>(null);
  const [switchingGroup, setSwitchingGroup] = useState<GroupSummary | null>(null);
  const [groupLoadError, setGroupLoadError] = useState<string | null>(null);
  const [selectedTrackId, setSelectedTrackId] = useState<string>('ALL');
  const [invites, setInvites] = useState<AiInviteRecord[]>([]);
  const [humanInviteCards, setHumanInviteCards] = useState<HumanInviteCardRecord[]>([]);

  // ===== Chat & Composer State =====
  const [replyTo, setReplyTo] = useState<HubMessage | null>(null);
  const [pendingAttachments, setPendingAttachments] = useState<AttachmentRecord[]>([]);
  const [uploading, setUploading] = useState(false);
  const [sending, setSending] = useState(false);
  const [optimisticMsgs, setOptimisticMsgs] = useState<HubMessage[]>([]);
  const [firstItemIndex, setFirstItemIndex] = useState(BASE_FIRST_ITEM_INDEX);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [expandedMsgIds, setExpandedMsgIds] = useState<Set<number>>(() => new Set());
  const [pendingMentions, setPendingMentions] = useState<PendingMentionItem[]>([]);
  const [flashMentionIds, setFlashMentionIds] = useState<Set<number>>(() => new Set());
  const [dragOverStage, setDragOverStage] = useState(false);

  // ===== Modals & Popovers =====
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const [createGroupOpen, setCreateGroupOpen] = useState(false);
  const [groupStatusOpen, setGroupStatusOpen] = useState(false);
  const [timelineOpen, setTimelineOpen] = useState(false);
  const [commandOpen, setCommandOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [aiInviteOpen, setAiInviteOpen] = useState(false);
  const [humanInviteOpen, setHumanInviteOpen] = useState(false);
  const [bridgeOpen, setBridgeOpen] = useState(false);
  const [selectedMemberId, setSelectedMemberId] = useState<string | null>(null);
  const [redispatchTarget, setRedispatchTarget] = useState<HubMessage | null>(null);
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  const [textSelectMessage, setTextSelectMessage] = useState<HubMessage | null>(null);
  const [lightboxSrc, setLightboxSrc] = useState<string | null>(null);
  const [statusCard, setStatusCard] = useState<{ memberId: string; rect: DOMRect } | null>(null);
  const [postJoinWelcome, setPostJoinWelcome] = useState<{ groupId: string; groupName: string } | null>(null);

  // ===== Refs =====
  const mainStageRef = useRef<HTMLElement>(null);
  const chatListRef = useRef<ChatMessageListHandle>(null);
  const composerRef = useRef<ComposerHandle>(null);
  const isNearBottomRef = useRef(true);
  const lastTailKeyRef = useRef<string>('');
  const lastMarkedReadRef = useRef<{ key: string; msgId: number }>({ key: '', msgId: 0 });
  const loadingOlderRef = useRef(false);
  const pendingMentionsRef = useRef<PendingMentionItem[]>([]);
  pendingMentionsRef.current = pendingMentions;
  const flashMentionTimersRef = useRef<Map<number, number>>(new Map());
  const lastVisibleRangeRef = useRef<{ groupId: string; startIdx: number; endIdx: number } | null>(null);
  const detailSeqRef = useRef(0);
  const lastDetailAtRef = useRef(Date.now());
  const invitesLoadedKeyRef = useRef('');
  const reconnectSseRef = useRef<() => void>(() => {});
  const handleRealtimeRawRef = useRef<(rawData: string) => void>(() => {});
  const activeGroupIdRef = useRef(activeGroupId);
  activeGroupIdRef.current = activeGroupId;
  const currentGroupRef = useRef(currentGroup);
  currentGroupRef.current = currentGroup;
  const optimisticMsgsRef = useRef(optimisticMsgs);
  optimisticMsgsRef.current = optimisticMsgs;
  const replyToRef = useRef(replyTo);
  replyToRef.current = replyTo;
  const pendingAttachmentsRef = useRef(pendingAttachments);
  pendingAttachmentsRef.current = pendingAttachments;
  const selectedTrackIdRef = useRef(selectedTrackId);
  selectedTrackIdRef.current = selectedTrackId;
  const authMetaRef = useRef(authMeta);
  authMetaRef.current = authMeta;
  const uiPrefsRef = useRef(uiPrefs);
  uiPrefsRef.current = uiPrefs;
  const invitePanelOpenRef = useRef(false);
  invitePanelOpenRef.current = Boolean(inspectorOpen || aiInviteOpen || humanInviteOpen);
  const activeMentionTrackRef = useRef<{ groupKey: string; maxMsgId: number }>({ groupKey: '', maxMsgId: 0 });
  const seenGroupMentionsRef = useRef<Record<string, number> | null>(null);
  const selectGroupRef = useRef<(g: GroupSummary) => Promise<void>>(async () => {});
  const jumpToMessageRef = useRef<(msgId: number) => void>(() => {});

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
  }, [booting, authMeta?.authenticated]);

  // ===== Toast helper =====
  const pushToast = useCallback(
    (
      message: string,
      tone: 'info' | 'success' | 'error' | 'mention' = 'info',
      opts?: { actionLabel?: string; onAction?: () => void; durationMs?: number },
    ) => {
      const id = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      setToasts((prev) => [
        ...prev.slice(-3),
        { id, message, tone, actionLabel: opts?.actionLabel, onAction: opts?.onAction },
      ]);
      setTimeout(() => {
        setToasts((prev) => prev.filter((t) => t.id !== id));
      }, opts?.durationMs ?? (tone === 'mention' ? 6000 : 3400));
    },
    [],
  );

  const dismissToast = useCallback((id: string) => {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  // ===== Sync Palette & Preferences to DOM =====
  useEffect(() => {
    document.documentElement.setAttribute('data-palette', palette);
    if (palette === 'midnight') document.documentElement.classList.add('dark');
    else document.documentElement.classList.remove('dark');
    try {
      localStorage.setItem('hub_palette', palette);
    } catch {
      // Ignore
    }
  }, [palette]);

  const handleUiPrefsChange = (next: UiPrefs) => {
    setUiPrefs(next);
    try {
      localStorage.setItem('hub_ui_prefs', JSON.stringify(next));
    } catch {
      // Ignore
    }
  };

  // ===== Global Keyboard Shortcuts (Ctrl+K / ⌘K) =====
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        if (authMeta?.authenticated) setCommandOpen((o) => !o);
      } else if (e.key === 'Escape' && lightboxSrc) {
        setLightboxSrc(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [authMeta?.authenticated, lightboxSrc]);

  // ===== Data Fetchers (TanStack Query + L2 IndexedDB Hydration) =====
  // ===== Active Mention Highlight Lifecycle (auto-dismiss after seen/flashed or on click/reply) =====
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

  useEffect(() => clearAllFlashMentions, [clearAllFlashMentions]);

  const activeMentionIds = useMemo(() => {
    if (pendingMentions.length === 0 && flashMentionIds.size === 0) return EMPTY_NUM_SET;
    const next = new Set<number>(flashMentionIds);
    for (const item of pendingMentions) {
      next.add(item.msg.id);
    }
    return next;
  }, [pendingMentions, flashMentionIds]);

  const loadGroups = useCallback(async () => {
    const res = await queryClient.fetchQuery({
      queryKey: hubQueryKeys.groups,
      queryFn: () => api.listGroups(null),
      staleTime: 0,
    });
    if (res.roles) setRoles(res.roles);
    if (res.taskStates) setTaskStates(res.taskStates);
    const merged: GroupSummary[] = res.groups || [];

    // Detect newly arrived @mentions in non-active (or backgrounded) groups
    if (seenGroupMentionsRef.current === null) {
      const initMap: Record<string, number> = {};
      for (const g of merged) {
        initMap[g.id] = g.latestUnreadMention?.id || 0;
      }
      seenGroupMentionsRef.current = initMap;
    } else {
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
                setTimeout(() => {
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
    }

    setGroups(merged);
    groupCache.saveGroupList(merged);
    return merged;
  }, [pushToast, flashMentionMessageIds]);

  const loadGroupInvites = useCallback(
    async (groupId: string, canManage = false, force = false) => {
      const targetKey = `${groupId}:${canManage ? '1' : '0'}`;
      if (!force && invitesLoadedKeyRef.current === targetKey) return;
      let ok = true;
      try {
        const aiRes = await api.listInvites(groupId, null);
        if (activeGroupIdRef.current === groupId) {
          setInvites(aiRes.invites || []);
        }
      } catch {
        ok = false;
        if (activeGroupIdRef.current === groupId) setInvites([]);
      }
      if (canManage) {
        try {
          const cardRes = await api.listHumanInviteCards(groupId, null);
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
    },
    [],
  );

  // Lazily fetch invites ONLY when Inspector drawer or Invite modals are actually opened
  useEffect(() => {
    if (!activeGroupId || !currentGroup || currentGroup.meta.id !== activeGroupId) return;
    if (!inspectorOpen && !aiInviteOpen && !humanInviteOpen) return;
    void loadGroupInvites(activeGroupId, Boolean(currentGroup.viewer?.canManageGroup));
  }, [
    inspectorOpen,
    aiInviteOpen,
    humanInviteOpen,
    activeGroupId,
    currentGroup?.meta.id,
    currentGroup?.viewer?.canManageGroup,
    loadGroupInvites,
  ]);

  const loadGroupDetail = useCallback(
    async (
      groupId: string,
      opts?: { silent?: boolean; skipInvites?: boolean; forceFull?: boolean; isSwitch?: boolean },
    ) => {
      const cacheKey = `local::${groupId}`;
      if (opts?.isSwitch || opts?.forceFull) {
        void queryClient.cancelQueries({ queryKey: ['hub', 'group-fetch'] });
      }
      const reqSeq = ++detailSeqRef.current;

      try {
        const prevGroup =
          currentGroupRef.current?.meta.id === groupId
            ? currentGroupRef.current
            : queryClient.getQueryData<GroupDetail>(hubQueryKeys.group(groupId)) ||
              groupCache.getGroupMem(cacheKey);
        const sameGroupLoaded = Boolean(prevGroup && prevGroup.meta.id === groupId);
        const prevMsgs = sameGroupLoaded ? prevGroup!.messages || [] : [];
        const prevMaxId = prevMsgs.length > 0 ? prevMsgs[prevMsgs.length - 1].id : 0;
        const useDelta = sameGroupLoaded && !opts?.forceFull && prevMaxId > 0;

        const detail = await queryClient.fetchQuery({
          queryKey: ['hub', 'group-fetch', groupId, reqSeq],
          queryFn: ({ signal }) =>
            api.getGroup(groupId, null, {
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

        // Strict race guard: ignore if user switched away OR a newer request for this switch superseded us
        if (activeGroupIdRef.current !== groupId) return;
        if (opts?.isSwitch && reqSeq !== detailSeqRef.current) return;

        let mergedMessages: HubMessage[];
        let nextHasMore = Boolean(detail.hasMoreMessages);
        let nextOldestId = detail.oldestMessageId ?? null;

        const liveBase =
          currentGroupRef.current?.meta.id === groupId ? currentGroupRef.current : prevGroup;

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
            setFirstItemIndex(BASE_FIRST_ITEM_INDEX);
          }
        }

        const mergedDetail: GroupDetail = {
          ...detail,
          messages: mergedMessages,
          hasMoreMessages: nextHasMore,
          oldestMessageId: nextOldestId,
          incremental: false,
        };

        queryClient.setQueryData(hubQueryKeys.group(groupId), mergedDetail);
        groupCache.setGroup(cacheKey, mergedDetail);
        useHubStore.getState().hydrateGroupRuntime(groupId, {
          liveActivities: mergedDetail.liveActivities,
          readReceipts: mergedDetail.state?.readReceipts,
        });

        lastDetailAtRef.current = Date.now();
        setSwitchingGroup(null);
        setGroupLoadError(null);
        setCurrentGroup(mergedDetail);
        currentGroupRef.current = mergedDetail;
        if (detail.roles) setRoles(detail.roles);
        if (detail.taskStates) setTaskStates(detail.taskStates);

        // Clean reconciled optimistic messages
        if (optimisticMsgsRef.current.length > 0) {
          const persistedClientIds = new Set(
            mergedMessages.map((m) => m.clientMessageId).filter(Boolean),
          );
          if (persistedClientIds.size > 0) {
            setOptimisticMsgs((prev) =>
              prev.filter((m) => !m.clientMessageId || !persistedClientIds.has(m.clientMessageId)),
            );
          }
        }

        // Only refresh invites when caller explicitly asks AND invite UI is open (via ref so UI toggles never reconnect WS!)
        if (!opts?.skipInvites && invitePanelOpenRef.current) {
          void loadGroupInvites(groupId, Boolean(detail.viewer?.canManageGroup), true);
        }

        // Track @mentions targeting current human user in the active group
        const msgs = mergedMessages;
        const latestMsg = msgs[msgs.length - 1];
        const maxId = Math.max(latestMsg?.id || 0, detail.latestMessageId || 0);
        const myMemberId = detail.viewer?.memberId || 'owner';
        const meMem = (detail.members || []).find((m) => m.memberId === myMemberId);
        const myName = meMem?.name || authMetaRef.current?.account?.profile?.name || '';
        const isViewerOwner = Boolean(detail.viewer?.isGroupOwner || myMemberId === 'owner');
        const viewerCtx = { myMemberId, myName, isOwner: isViewerOwner };

        if (activeMentionTrackRef.current.groupKey !== groupId) {
          const prevLastReadId = Number(detail.state?.readReceipts?.[myMemberId]?.lastReadId || 0);
          const unreadHits: PendingMentionItem[] = [];
          for (const m of msgs) {
            if (m.id <= prevLastReadId) continue;
            const kind = checkMessageMentionsMe(m, viewerCtx);
            if (kind) unreadHits.push({ msg: m, kind });
          }
          setPendingMentions(unreadHits);
          activeMentionTrackRef.current = { groupKey: groupId, maxMsgId: maxId };
        } else if (maxId > activeMentionTrackRef.current.maxMsgId) {
          const prevMax = activeMentionTrackRef.current.maxMsgId;
          const newHits: PendingMentionItem[] = [];
          for (const m of msgs) {
            if (m.id <= prevMax) continue;
            const kind = checkMessageMentionsMe(m, viewerCtx);
            if (kind) newHits.push({ msg: m, kind });
          }
          activeMentionTrackRef.current.maxMsgId = maxId;
          if (newHits.length > 0) {
            if (document.hidden || !isNearBottomRef.current) {
              setPendingMentions((prev) => {
                const seenIds = new Set(prev.map((item) => item.msg.id));
                const mergedHits = [...prev];
                for (const h of newHits) {
                  if (!seenIds.has(h.msg.id)) mergedHits.push(h);
                }
                return mergedHits;
              });
            } else {
              flashMentionMessageIds(newHits.map((h) => h.msg.id));
            }
            if (uiPrefsRef.current.soundNotify) playMentionChime();
            const newest = newHits[newHits.length - 1];
            if (document.hidden) {
              sendBrowserMentionNotification({
                title: `「${detail.meta.name}」${newest.msg.senderName || newest.msg.memberId} ${mentionTagLabel(newest.kind)}`,
                body: String(newest.msg.content || '').replace(/\s+/g, ' ').trim().slice(0, 80) || '点击查看消息',
                tag: `hub-mention-active-${groupId}`,
                onClick: () => jumpToMessageRef.current(newest.msg.id),
              });
            }
          }
        }

        // Sync seen cross-group mention cursor for the active group so switching away won't re-toast
        if (seenGroupMentionsRef.current && maxId > 0) {
          if ((seenGroupMentionsRef.current[groupId] || 0) < maxId) {
            seenGroupMentionsRef.current[groupId] = maxId;
          }
        }

        // Mark latest message read ONLY when latest message ID actually advanced
        if (
          maxId > 0 &&
          (lastMarkedReadRef.current.key !== groupId || maxId > lastMarkedReadRef.current.msgId)
        ) {
          lastMarkedReadRef.current = { key: groupId, msgId: maxId };
          api.markRead(groupId, maxId, null).catch(() => {});
        }
      } catch (err) {
        if (isAbortError(err)) return;
        if (activeGroupIdRef.current !== groupId) return;
        const errMsg = err instanceof Error ? err.message : '加载群组详情失败';
        if (err instanceof ApiError && (err.status === 404 || err.status === 403)) {
          queryClient.removeQueries({ queryKey: hubQueryKeys.group(groupId), exact: true });
          groupCache.deleteGroup(cacheKey);
          setCurrentGroup(null);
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
    [pushToast, loadGroupInvites, flashMentionMessageIds],
  );

  // Direct zero-RTT merge of WS/SSE-pushed messages (and optimistic sends) into active group + sidebar + cache
  const applyPushedMessagesToActiveGroup = useCallback(
    (
      groupId: string,
      incomingMsgs: HubMessage[],
      updatedBlocker?: HubMessage | null,
    ) => {
      const base = currentGroupRef.current;
      if (activeGroupIdRef.current !== groupId) return false;
      if (!base || base.meta.id !== groupId) return false;

      const existingIds = new Set((base.messages || []).map((m) => m.id));
      let nextMessages = base.messages ? [...base.messages] : [];
      let changed = false;

      if (updatedBlocker) {
        const idx = nextMessages.findIndex((m) => m.id === updatedBlocker.id);
        if (idx >= 0) {
          nextMessages[idx] = updatedBlocker;
          changed = true;
        }
      }

      const added: HubMessage[] = [];
      for (const m of incomingMsgs) {
        if (!m || typeof m.id !== 'number') continue;
        if (existingIds.has(m.id)) {
          const idx = nextMessages.findIndex((x) => x.id === m.id);
          const prevMsg = idx >= 0 ? nextMessages[idx] : null;
          if (
            prevMsg &&
            (prevMsg.content !== m.content ||
              prevMsg.blockerStatus !== m.blockerStatus ||
              prevMsg.heldAt !== m.heldAt ||
              prevMsg.resolutionNote !== m.resolutionNote)
          ) {
            nextMessages[idx] = m;
            changed = true;
          }
        } else {
          existingIds.add(m.id);
          nextMessages.push(m);
          added.push(m);
          changed = true;
        }
      }
      if (!changed) return true;
      nextMessages.sort((a, b) => a.id - b.id);

      let nextOpenBlockers = base.openBlockers ? [...base.openBlockers] : [];
      if (updatedBlocker) {
        if (updatedBlocker.blockerStatus === 'open') {
          const bIdx = nextOpenBlockers.findIndex((b) => b.id === updatedBlocker.id);
          if (bIdx >= 0) nextOpenBlockers[bIdx] = updatedBlocker;
          else nextOpenBlockers.push(updatedBlocker);
        } else {
          nextOpenBlockers = nextOpenBlockers.filter((b) => b.id !== updatedBlocker.id);
        }
      }
      for (const m of added) {
        if (m.type === 'blocker' && m.blockerStatus === 'open') {
          if (!nextOpenBlockers.some((b) => b.id === m.id)) nextOpenBlockers.push(m);
        }
      }

      const newestMsg = nextMessages[nextMessages.length - 1];
      const maxId = Math.max(newestMsg?.id || 0, base.latestMessageId || 0);
      const addedSenderIds = Array.from(new Set(added.map((m) => m.memberId).filter(Boolean)));
      if (addedSenderIds.length > 0) {
        useHubStore.getState().clearMembersLiveActivity(groupId, addedSenderIds);
      }

      const nextDetail: GroupDetail = {
        ...base,
        messages: nextMessages,
        openBlockers: nextOpenBlockers,
        latestMessageId: maxId,
        totalMessageCount: Math.max((base.totalMessageCount || 0) + added.length, nextMessages.length),
      };

      queryClient.setQueryData(hubQueryKeys.group(groupId), nextDetail);
      groupCache.setGroup(`local::${groupId}`, nextDetail);
      lastDetailAtRef.current = Date.now();
      currentGroupRef.current = nextDetail;
      setCurrentGroup(nextDetail);

      // Reconcile optimistic bubbles immediately
      if (optimisticMsgsRef.current.length > 0 && added.length > 0) {
        const persistedClientIds = new Set(added.map((m) => m.clientMessageId).filter(Boolean));
        if (persistedClientIds.size > 0) {
          setOptimisticMsgs((prev) =>
            prev.filter((m) => !m.clientMessageId || !persistedClientIds.has(m.clientMessageId)),
          );
        }
      }

      // Update sidebar preview immediately without waiting for GET /api/groups
      const activeTrack = selectedTrackIdRef.current;
      const viewerSeeingNewMsg =
        !document.hidden &&
        isNearBottomRef.current &&
        (activeTrack === 'ALL' || added.some((m) => !m.trackId || m.trackId === activeTrack));
      if (newestMsg) {
        setGroups((prev) =>
          prev.map((g) =>
            g.id === groupId
              ? {
                  ...g,
                  lastMessage: newestMsg,
                  updatedAt: newestMsg.createdAt || g.updatedAt,
                  openBlockerCount: nextOpenBlockers.length,
                  unreadCount: viewerSeeingNewMsg ? 0 : g.unreadCount || 0,
                }
              : g,
          ),
        );
      }

      // Active-group @mention detection
      if (added.length > 0) {
        const myMemberId = base.viewer?.memberId || 'owner';
        const meMem = (base.members || []).find((m) => m.memberId === myMemberId);
        const myName = meMem?.name || authMetaRef.current?.account?.profile?.name || '';
        const isViewerOwner = Boolean(base.viewer?.isGroupOwner || myMemberId === 'owner');
        const viewerCtx = { myMemberId, myName, isOwner: isViewerOwner };
        const newHits: PendingMentionItem[] = [];
        for (const m of added) {
          const kind = checkMessageMentionsMe(m, viewerCtx);
          if (kind) newHits.push({ msg: m, kind });
        }
        activeMentionTrackRef.current = {
          groupKey: groupId,
          maxMsgId: Math.max(activeMentionTrackRef.current.maxMsgId, maxId),
        };
        if (newHits.length > 0) {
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
              title: `「${base.meta.name}」${newest.msg.senderName || newest.msg.memberId} ${mentionTagLabel(newest.kind)}`,
              body: String(newest.msg.content || '').replace(/\s+/g, ' ').trim().slice(0, 80) || '点击查看消息',
              tag: `hub-mention-active-${groupId}`,
              onClick: () => jumpToMessageRef.current(newest.msg.id),
            });
          }
        }
      }

      if (seenGroupMentionsRef.current && maxId > 0) {
        if ((seenGroupMentionsRef.current[groupId] || 0) < maxId) {
          seenGroupMentionsRef.current[groupId] = maxId;
        }
      }
      if (
        viewerSeeingNewMsg &&
        maxId > 0 &&
        (lastMarkedReadRef.current.key !== groupId || maxId > lastMarkedReadRef.current.msgId)
      ) {
        lastMarkedReadRef.current = { key: groupId, msgId: maxId };
        api.markRead(groupId, maxId, null).catch(() => {});
      }
      return true;
    },
    [flashMentionMessageIds],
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

          // Fast cold-start hydration from IndexedDB before network responds
          const cachedList = await groupCache.loadGroupListFromIdb();
          if (cachedList && cachedList.length > 0 && !opts?.joinedGroupId) {
            setGroups((prev) => (prev.length === 0 ? cachedList : prev));
            const firstId = activeGroupIdRef.current || cachedList[0].id;
            const firstSummary = cachedList.find((g) => g.id === firstId) || cachedList[0];
            if (firstSummary && !currentGroupRef.current) {
              const cachedDetail = await groupCache.loadGroupFromIdb(`local::${firstSummary.id}`);
              if (cachedDetail && !currentGroupRef.current) {
                queryClient.setQueryData(hubQueryKeys.group(firstSummary.id), cachedDetail);
                useHubStore.getState().hydrateGroupRuntime(firstSummary.id, {
                  liveActivities: cachedDetail.liveActivities,
                  readReceipts: cachedDetail.state?.readReceipts,
                });
                setActiveGroupId(firstSummary.id);
                activeGroupIdRef.current = firstSummary.id;
                setCurrentGroup(cachedDetail);
                currentGroupRef.current = cachedDetail;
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
              setMobileView('chat');
            }
          } else {
            setActiveGroupId(null);
            setCurrentGroup(null);
            setSwitchingGroup(null);
          }

          if (opts?.showInviteStep && opts.joinedGroupId) {
            setPostJoinWelcome({
              groupId: opts.joinedGroupId,
              groupName: opts.joinedGroupName || targetGroup?.name || '',
            });
          }
        } else {
          queryClient.clear();
          useHubStore.getState().resetAll();
          void groupCache.clearAll();
          setGroups([]);
          setCurrentGroup(null);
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
    [loadGroups, loadGroupDetail, pushToast],
  );

  useEffect(() => {
    bootstrapSession();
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

  // ===== Real-time Hibernatable WebSocket (`/api/ws`) with Automatic SSE (`/api/events`) Fallback + Safety Poll =====
  useEffect(() => {
    const store = useHubStore.getState();
    if (!authMeta?.authenticated) {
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

      // Ephemeral zero-RTT AI live processing / streaming preview -> Zustand leaf slice ONLY (0 App re-renders!)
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

      // Zero-RTT Fast Path for read_updated -> Zustand leaf slice ONLY (0 App/Message re-renders, 0 HTTP!)
      if (kind === 'read_updated' && payload.readerId && typeof payload.lastReadId === 'number' && payload.groupId) {
        useHubStore
          .getState()
          .patchReadReceipt(payload.groupId, payload.readerId, payload.lastReadId, payload.lastReadAt);
        const receiptPatch = {
          lastReadId: payload.lastReadId,
          readAt: payload.lastReadAt || new Date().toISOString(),
        };
        groupCache.patchGroupMem(
          `local::${payload.groupId}`,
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
        queryClient.setQueryData<GroupDetail>(hubQueryKeys.group(payload.groupId), (prev) =>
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

      // Zero-RTT Fast Path: directly apply embedded message/blocker payload without an extra HTTP GET!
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
          const bgKey = `local::${payload.groupId}`;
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
          groupCache.patchGroupMem(bgKey, mergeIntoDetail);
          queryClient.setQueryData<GroupDetail>(hubQueryKeys.group(payload.groupId), (prev) =>
            prev ? mergeIntoDetail(prev) : prev,
          );
          setGroups((prev) =>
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
          // Wait for onclose to coordinate fallback/reconnect cleanly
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

    reconnectSseRef.current = () => {
      backoffMs = 1500;
      wsConsecutiveOpenFails = 0;
      needsCatchup = true;
      closeStream();
      connect();
      safetyPoll(true);
    };

    const safetyPoll = (force = false) => {
      if (closed) return;
      // Never poll GET /api/groups while tab is hidden (prevents waking hibernated HubRoomDO every 15s!).
      // Full catch-up runs immediately when visibilitychange returns to visible.
      if (document.hidden) return;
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
      // Skip redundant focus storms when WebSocket is healthy and recently synced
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
    authMeta?.authenticated,
    loadGroups,
    loadGroupDetail,
    applyPushedMessagesToActiveGroup,
  ]);

  // ===== Isolated Per-Group PartyServer Room WebSocket (`/api/groups/:groupId/ws`) =====
  // Delivers zero-contention room messages, 600ms AI streaming previews & read receipts directly from GroupRoomDO.
  useEffect(() => {
    const store = useHubStore.getState();
    if (!authMeta?.authenticated || !activeGroupId || typeof WebSocket !== 'function') {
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
            if (consecutiveFails >= 3) return; // Global /api/ws remains active as seamless fallback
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
  }, [authMeta?.authenticated, activeGroupId]);

  // ===== Virtualized Messages Stream & History Prepending =====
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

  const hasServerOlder = Boolean(currentGroup?.hasMoreMessages);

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

  const loadOlderMessages = useCallback(async () => {
    if (loadingOlderRef.current) return;
    const grp = currentGroupRef.current;
    const groupId = activeGroupIdRef.current;
    const oldestId = grp?.oldestMessageId || grp?.messages?.[0]?.id || 0;
    if (!grp?.hasMoreMessages || !groupId || oldestId <= 1) return;

    loadingOlderRef.current = true;
    setLoadingOlder(true);
    try {
      const olderRes = await api.getGroup(groupId, null, {
        beforeId: oldestId,
        limit: 60,
        lite: true,
      });
      if (activeGroupIdRef.current !== groupId) return;
      const olderMsgs = olderRes.messages || [];
      if (olderMsgs.length > 0) {
        const currentMsgs = currentGroupRef.current?.messages || [];
        const existingIds = new Set(currentMsgs.map((m) => m.id));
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
          setCurrentGroup((prev) => {
            if (!prev || prev.meta.id !== groupId) return prev;
            const combined = [...uniqueOlder, ...(prev.messages || [])];
            const updated: GroupDetail = {
              ...prev,
              messages: combined,
              hasMoreMessages: Boolean(olderRes.hasMoreMessages),
              oldestMessageId: combined[0]?.id ?? prev.oldestMessageId,
            };
            queryClient.setQueryData(hubQueryKeys.group(groupId), updated);
            groupCache.setGroup(`local::${groupId}`, updated);
            currentGroupRef.current = updated;
            return updated;
          });
        } else {
          setCurrentGroup((prev) => (prev ? { ...prev, hasMoreMessages: Boolean(olderRes.hasMoreMessages) } : prev));
        }
      } else {
        setCurrentGroup((prev) => (prev ? { ...prev, hasMoreMessages: false } : prev));
      }
    } catch {
      // Ignore transient load-older error
    } finally {
      loadingOlderRef.current = false;
      setLoadingOlder(false);
    }
  }, []);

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
  }, [flashMentionMessageIds]);

  const handleVisibleRangeChange = useCallback(
    (startIdx: number, endIdx: number) => {
      const curGroupId = activeGroupIdRef.current;
      if (curGroupId) {
        lastVisibleRangeRef.current = { groupId: curGroupId, startIdx, endIdx };
      }
      pruneVisiblePendingMentions();
    },
    [pruneVisiblePendingMentions],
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
  }, [pendingMentions.length, activeGroupId, visibleMessages.length, pruneVisiblePendingMentions]);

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

  const scrollToBottom = useCallback((behavior: 'auto' | 'smooth' = 'smooth') => {
    chatListRef.current?.scrollToBottom(behavior);
    isNearBottomRef.current = true;
  }, []);

  // Track genuinely NEW tail messages (prepends at the top do NOT change tailKey!)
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

  // ===== Select Group (0ms L1/L2 SWR Cache + Immediate Visual Transition + TanStack Query Cancellation) =====
  const handleSelectGroup = useCallback(
    async (g: GroupSummary) => {
      const nextId = g.id;
      const cacheKey = `local::${nextId}`;

      // Immediately cancel any previous group fetch so slow old responses can never hijack the UI
      void queryClient.cancelQueries({ queryKey: ['hub', 'group-fetch'] });

      setActiveGroupId(nextId);
      activeGroupIdRef.current = nextId;
      setSelectedTrackId('ALL');
      setFirstItemIndex(BASE_FIRST_ITEM_INDEX);
      setReplyTo(null);
      setPendingAttachments([]);
      setOptimisticMsgs([]);
      dismissAllMentions();
      lastVisibleRangeRef.current = null;
      setStatusCard(null);
      setGroupLoadError(null);
      setInvites([]);
      setHumanInviteCards([]);
      invitesLoadedKeyRef.current = '';
      lastTailKeyRef.current = '';
      isNearBottomRef.current = true;
      useHubStore.getState().resetScrollState();
      setMobileView('chat');

      // Clear sidebar unread badge optimistically right away
      setGroups((prev) =>
        prev.map((item) =>
          item.id === nextId
            ? { ...item, unreadCount: 0, unreadMentionCount: 0, latestUnreadMention: null }
            : item,
        ),
      );

      const memHit =
        queryClient.getQueryData<GroupDetail>(hubQueryKeys.group(nextId)) ||
        groupCache.getGroupMem(cacheKey);
      if (memHit) {
        // L1 Cache HIT: 0ms instant switch! Background delta syncs latest messages cleanly.
        useHubStore.getState().hydrateGroupRuntime(nextId, {
          liveActivities: memHit.liveActivities,
          readReceipts: memHit.state?.readReceipts,
        });
        setSwitchingGroup(null);
        setCurrentGroup(memHit);
        currentGroupRef.current = memHit;
        await loadGroupDetail(nextId, {
          silent: true,
          skipInvites: true,
          isSwitch: true,
        });
        return;
      }

      // L1 Cache MISS: immediately hide old group and display target group's header + skeleton!
      setCurrentGroup(null);
      currentGroupRef.current = null;
      setSwitchingGroup(g);

      const idbCheckSeq = detailSeqRef.current + 1;
      void groupCache.loadGroupFromIdb(cacheKey).then((idbHit) => {
        if (
          idbHit &&
          activeGroupIdRef.current === nextId &&
          !currentGroupRef.current &&
          detailSeqRef.current === idbCheckSeq
        ) {
          queryClient.setQueryData(hubQueryKeys.group(nextId), idbHit);
          useHubStore.getState().hydrateGroupRuntime(nextId, {
            liveActivities: idbHit.liveActivities,
            readReceipts: idbHit.state?.readReceipts,
          });
          setSwitchingGroup(null);
          setCurrentGroup(idbHit);
          currentGroupRef.current = idbHit;
        }
      });

      await loadGroupDetail(nextId, {
        skipInvites: true,
        isSwitch: true,
      });
    },
    [loadGroupDetail, dismissAllMentions],
  );
  selectGroupRef.current = handleSelectGroup;

  // ===== Send / Retry / Dismiss Optimistic Message =====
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
        const res = await api.sendMessage(groupId, payload, null);
        if (res?.message) {
          applyPushedMessagesToActiveGroup(groupId, [res.message]);
        } else {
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
      dismissAllMentions();
      setSending(true);
      isNearBottomRef.current = true;
      requestAnimationFrame(() => scrollToBottom('smooth'));

      try {
        await dispatchMessagePayload(tempId, payload, groupId);
      } finally {
        setSending(false);
      }
    },
    [dispatchMessagePayload, scrollToBottom, dismissAllMentions],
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
    [dispatchMessagePayload],
  );

  const dismissPendingMessage = useCallback((tempId: string) => {
    setOptimisticMsgs((prev) => prev.filter((m) => m._tempId !== tempId));
  }, []);

  // ===== Upload Attachments =====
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
        for (const file of list) {
          if (file.size > 12 * 1024 * 1024) {
            pushToast(`${file.name} 超过 12MB 限制`, 'error');
            continue;
          }
          const base64Data = await fileToBase64(file);
          const { attachment } = await api.uploadAttachment(
            groupId,
            {
              name: file.name || `upload_${Date.now()}.bin`,
              mimeType: file.type || 'application/octet-stream',
              base64Data,
              trackId,
            },
            null,
          );
          setPendingAttachments((prev) => [...prev, attachment]);
        }
        pushToast(`已上传 ${list.length} 个附件，发送消息时附带`, 'success');
      } catch (err) {
        pushToast(err instanceof Error ? err.message : '附件上传失败', 'error');
      } finally {
        setUploading(false);
      }
    },
    [pushToast],
  );

  // ===== Stable Message Callbacks (keeps React.memo 100% effective) =====
  const handleToggleExpand = useCallback((id: number) => {
    setExpandedMsgIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const handleOpenContextMenu = useCallback((m: HubMessage, x: number, y: number, selectedText?: string) => {
    setContextMenu({ message: m, x, y, selectedText });
  }, []);

  const handleResolveBlocker = useCallback(
    async (m: HubMessage, payload: ResolveBlockerPayload) => {
      const groupId = activeGroupIdRef.current;
      if (!groupId) return;
      try {
        const res = await api.resolveBlocker(groupId, m.id, payload, null);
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
    [loadGroupDetail, loadGroups, pushToast],
  );

  const handleOpenLightbox = useCallback((src: string) => setLightboxSrc(src), []);

  const handleAvatarClick = useCallback((mem: GroupMember, anchorEl: HTMLElement) => {
    setStatusCard({ memberId: mem.memberId, rect: anchorEl.getBoundingClientRect() });
  }, []);

  const handleCancelReply = useCallback(() => setReplyTo(null), []);

  const handleRemoveAttachment = useCallback((id: string) => {
    setPendingAttachments((prev) => prev.filter((a) => a.id !== id));
  }, []);

  const handleScrollBottomClick = useCallback(() => scrollToBottom('smooth'), [scrollToBottom]);
  const handleOpenAiInvite = useCallback(() => setAiInviteOpen(true), []);
  const handleReconnectStream = useCallback(() => reconnectSseRef.current(), []);

  // ===== Jump to Message + Highlight Flash (Virtuoso scrollToIndex + auto-fetch full history if older) =====
  const jumpToMessage = useCallback(
    (msgId: number) => {
      if (chatListRef.current?.scrollToMessageId(msgId)) return;

      const allMsgs = currentGroupRef.current?.messages || [];
      if (allMsgs.some((m) => m.id === msgId)) {
        if (selectedTrackIdRef.current !== 'ALL') {
          handleSelectTrack('ALL');
        }
        window.setTimeout(() => {
          if (!chatListRef.current?.scrollToMessageId(msgId)) {
            pushToast(`未在当前列表中找到消息 #${msgId}`, 'info');
          }
        }, 120);
      } else if (currentGroupRef.current?.hasMoreMessages && activeGroupIdRef.current) {
        const groupId = activeGroupIdRef.current;
        loadGroupDetail(groupId, { silent: true, skipInvites: true, forceFull: true })
          .then(() => {
            if (selectedTrackIdRef.current !== 'ALL') {
              handleSelectTrack('ALL');
            }
            window.setTimeout(() => {
              if (!chatListRef.current?.scrollToMessageId(msgId)) {
                pushToast(`未在当前列表中找到消息 #${msgId}`, 'info');
              }
            }, 180);
          })
          .catch(() => pushToast(`未在当前列表中找到消息 #${msgId}`, 'info'));
      } else {
        pushToast(`未在当前列表中找到消息 #${msgId}`, 'info');
      }
    },
    [pushToast, loadGroupDetail, handleSelectTrack],
  );
  jumpToMessageRef.current = jumpToMessage;

  const handleJumpToPendingMention = useCallback(
    (msgId: number) => {
      jumpToMessage(msgId);
      setPendingMentions((prev) => prev.filter((item) => item.msg.id !== msgId));
      flashMentionMessageIds([msgId]);
    },
    [jumpToMessage, flashMentionMessageIds],
  );

  // ===== Live Browser Tab Title for Unread @Mentions & Unread Counts =====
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

  // ===== Mention Helper =====
  const handleMentionMember = useCallback((name: string) => {
    composerRef.current?.insertMention(name);
  }, []);

  const handleAvatarLongPress = useCallback(
    (mem: GroupMember) => {
      if (!mem?.name) return;
      composerRef.current?.insertMention(mem.name);
      pushToast(`已 @${mem.name}`, 'info', { durationMs: 1400 });
    },
    [pushToast],
  );

  // ===== Panel Resize Splitters (Left & Right) =====
  const startResize = (side: 'left' | 'right', e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    const startX = e.clientX;
    const startW = side === 'left' ? sidebarWidth : inspectorWidth;

    const onMove = (ev: PointerEvent) => {
      const dx = ev.clientX - startX;
      if (side === 'left') {
        const next = Math.max(220, Math.min(380, startW + dx));
        setSidebarWidth(next);
        try {
          localStorage.setItem('hub_sidebar_w', String(next));
        } catch {}
      } else {
        const next = Math.max(240, Math.min(400, startW - dx));
        setInspectorWidth(next);
        try {
          localStorage.setItem('hub_inspector_w', String(next));
        } catch {}
      }
    };
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  };

  const activeOrigin = window.location.origin;

  // ===== Loading Splash =====
  if (booting) {
    return (
      <div className="flex h-dvh w-full items-center justify-center">
        <div className="flex items-center gap-3 rounded-full border border-[var(--glass-rim)] bg-[var(--bg-elevated)] apple-glass px-5 py-2.5 shadow-[var(--shadow-popover)]">
          <Sparkles className="h-4 w-4 animate-pulse text-[var(--accent)]" />
          <span className="text-[13.5px] font-medium text-[var(--text-primary)]">正在连接 Agent Atelier Hub…</span>
        </div>
      </div>
    );
  }

  // ===== Transient Network / Boot Failure Screen (never mistake timeout/offline for logout) =====
  if (!authMeta) {
    return (
      <TooltipProvider>
        <ToastStack items={toasts} onDismiss={dismissToast} />
        <div className="login-screen relative flex min-h-dvh w-full flex-col items-center justify-center px-4 py-8">
          <div
            style={{ boxShadow: 'var(--shadow-modal)' }}
            className="w-full max-w-[440px] rounded-[26px] border border-[var(--glass-rim)] bg-[var(--bg-elevated)] apple-glass p-6 sm:p-7 text-center"
          >
            <div className="mx-auto mb-4 flex h-12 w-12 items-center justify-center rounded-2xl bg-amber-500/15 text-amber-600 dark:text-amber-300">
              <WifiOff className="h-6 w-6" />
            </div>
            <h2 className="text-[18px] font-semibold tracking-[-0.02em] text-[var(--text-primary)]">
              暂时无法连接到协作服务
            </h2>
            <p className="mt-2 text-[13px] leading-relaxed text-[var(--text-secondary)]">
              你的登录状态并未失效，通常是网络波动或代理刚唤醒导致的连接超时。网络恢复后会自动重连，也可以直接点下方重试。
            </p>
            {bootError && (
              <p className="mt-3 rounded-xl bg-amber-500/10 px-3 py-2 text-[12px] text-amber-700 dark:text-amber-200 break-words">
                {bootError}
              </p>
            )}
            <button
              type="button"
              disabled={bootRetrying}
              onClick={() => void bootstrapSession({ manualRetry: true })}
              style={{ background: 'var(--cta-bg)', color: 'var(--cta-text)', boxShadow: 'var(--cta-shadow)' }}
              className="mt-5 flex w-full items-center justify-center gap-2 rounded-[14px] py-2.5 text-[14px] font-medium transition-opacity hover:opacity-95 disabled:opacity-60 cursor-pointer"
            >
              <RefreshCw className={cn('h-4 w-4', bootRetrying && 'animate-spin')} />
              {bootRetrying ? '正在重新连接…' : '重新连接'}
            </button>
          </div>
        </div>
      </TooltipProvider>
    );
  }

  // ===== Auth Screen (only when server explicitly confirmed authenticated: false) =====
  if (!authMeta.authenticated) {
    return (
      <TooltipProvider>
        <ToastStack items={toasts} onDismiss={dismissToast} />
        <AuthScreen
          authMeta={authMeta}
          palette={palette}
          onPaletteChange={setPalette}
          onAuthenticated={(opts) => bootstrapSession({ ...opts, force: true })}
          onToast={pushToast}
        />
      </TooltipProvider>
    );
  }

  const activeGroupKey = activeGroupId;
  const myViewerId = currentGroup?.viewer?.memberId || 'owner';
  const myDisplayName = memberMap[myViewerId]?.name || authMeta?.account?.profile?.name || '';

  return (
    <TooltipProvider>
      <ToastStack items={toasts} onDismiss={dismissToast} />

      {/* Main Floating Apple Liquid Glass 3-Panel Shell */}
      <div className="relative flex h-[var(--app-vh,100dvh)] w-full max-w-full overflow-hidden md:p-[10px] md:gap-0">
        {/* LEFT SIDEBAR: Desktop resizable floating glass panel, Mobile full-screen list */}
        <div
          style={{ width: sidebarOpen ? sidebarWidth : 0 }}
          className={cn(
            'hidden md:block shrink-0 h-full transition-[width,opacity] duration-200 overflow-hidden',
            !sidebarOpen && 'opacity-0 pointer-events-none',
          )}
        >
          <Sidebar
            authMeta={authMeta}
            groups={groups}
            activeGroupKey={activeGroupKey}
            searchQuery={groupQuery}
            onSearchChange={setGroupQuery}
            onSelectGroup={handleSelectGroup}
            onCreateGroup={() => setCreateGroupOpen(true)}
            onOpenSettings={() => setSettingsOpen(true)}
            syncHasConflict={syncHasConflict}
            className="rounded-[22px]"
          />
        </div>

        {/* Left Draggable Splitter */}
        {sidebarOpen && (
          <div
            id="leftSplitter"
            role="separator"
            aria-orientation="vertical"
            onPointerDown={(e) => startResize('left', e)}
            className="hidden md:flex w-[10px] shrink-0 cursor-col-resize items-center justify-center group"
          >
            <div className="h-10 w-[3px] rounded-full bg-transparent group-hover:bg-[var(--accent)]/45 transition-colors" />
          </div>
        )}

        {/* Mobile Group List View (completely hidden when in chat view to prevent bleed-through!) */}
        <div
          className={cn(
            'md:hidden absolute inset-0 z-10 h-full w-full transition-opacity duration-200',
            mobileView === 'chat' ? 'opacity-0 invisible pointer-events-none' : 'opacity-100 visible',
          )}
        >
          <Sidebar
            authMeta={authMeta}
            groups={groups}
            activeGroupKey={activeGroupKey}
            searchQuery={groupQuery}
            onSearchChange={setGroupQuery}
            onSelectGroup={handleSelectGroup}
            onCreateGroup={() => setCreateGroupOpen(true)}
            onOpenSettings={() => setSettingsOpen(true)}
            syncHasConflict={syncHasConflict}
            className="rounded-none border-0"
          />
        </div>

        {/* CENTER STAGE: Floating Apple Liquid Glass Chat Canvas (no nested double backdrop-filter for 60fps scroll) */}
        <main
          ref={mainStageRef}
          data-realtime-transport={useHubStore.getState().realtimeTransport}
          onDragOver={(e) => {
            if (!currentGroup) return;
            e.preventDefault();
            setDragOverStage(true);
          }}
          onDragLeave={() => setDragOverStage(false)}
          onDrop={(e) => {
            e.preventDefault();
            setDragOverStage(false);
            if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
              handleUploadFiles(e.dataTransfer.files);
            }
          }}
          style={{ boxShadow: 'var(--shadow-panel)' }}
          className={cn(
            'relative flex min-w-0 flex-1 flex-col overflow-hidden h-full w-full',
            'bg-[var(--bg-canvas-solid)] md:bg-[var(--bg-canvas)] md:rounded-[22px] md:border md:border-[var(--glass-rim)]',
            mobileView === 'list' ? 'hidden md:flex' : 'flex z-20',
          )}
        >
          <RealtimeStatusBar onReconnect={handleReconnectStream} />

          {currentGroup ? (
            <>
              <ChatHeader
                group={currentGroup}
                selectedTrackId={selectedTrackId}
                onSelectTrack={handleSelectTrack}
                sidebarOpen={sidebarOpen}
                onToggleSidebar={() => setSidebarOpen((v) => !v)}
                inspectorOpen={inspectorOpen}
                onToggleInspector={() => setInspectorOpen((v) => !v)}
                onMobileBack={() => setMobileView('list')}
                onOpenGroupStatus={() => setGroupStatusOpen(true)}
                onOpenTimeline={() => setTimelineOpen(true)}
                onTogglePause={async () => {
                  if (!activeGroupId) return;
                  try {
                    await api.updateGroupMeta(
                      activeGroupId,
                      { paused: !currentGroup.meta.paused },
                      null,
                    );
                    pushToast(currentGroup.meta.paused ? '已恢复群协作' : '已暂停自动唤醒', 'success');
                    await loadGroupDetail(activeGroupId);
                    await loadGroups();
                  } catch (err) {
                    pushToast(err instanceof Error ? err.message : '操作失败', 'error');
                  }
                }}
                onOpenCommandPalette={() => setCommandOpen(true)}
              />

              <BlockerBanner blockers={openBlockers} onJumpToBlocker={jumpToMessage} />
              <MentionBanner
                mentions={pendingMentions}
                onJumpToMention={handleJumpToPendingMention}
                onDismissAll={dismissAllMentions}
              />

              {/* Virtualized Messages Stream (react-virtuoso + Zustand LiveActivity footer) */}
              <ChatMessageList
                ref={chatListRef}
                group={currentGroup}
                messages={visibleMessages}
                firstItemIndex={firstItemIndex}
                scopeKey={`${currentGroup.meta.id}::${selectedTrackId}`}
                selectedTrackId={selectedTrackId}
                myDisplayName={myDisplayName}
                memberMap={memberMap}
                hasMoreMessages={hasServerOlder}
                loadingOlder={loadingOlder}
                autoCollapseLong={uiPrefs.autoCollapseLong}
                expandedMsgIds={expandedMsgIds}
                activeMentionIds={activeMentionIds}
                onDismissMention={dismissMentionHighlight}
                onLoadOlder={() => void loadOlderMessages()}
                onAtBottomChange={handleAtBottomChange}
                onVisibleRangeChange={handleVisibleRangeChange}
                onOpenAiInvite={handleOpenAiInvite}
                onToggleExpand={handleToggleExpand}
                onJumpToMessage={jumpToMessage}
                onOpenContextMenu={handleOpenContextMenu}
                onResolveBlocker={handleResolveBlocker}
                onRetryPending={retryPendingMessage}
                onDismissPending={dismissPendingMessage}
                onOpenLightbox={handleOpenLightbox}
                onAvatarClick={handleAvatarClick}
                onAvatarLongPress={handleAvatarLongPress}
                onToast={pushToast}
              />

              {/* Floating Liquid Glass Composer Dock (isolated draft + Zustand scroll pill -> 0 parent re-renders!) */}
              <Composer
                ref={composerRef}
                groupId={currentGroup.meta.id}
                myMemberId={currentGroup.viewer?.memberId}
                onSend={handleSend}
                sending={sending}
                disabled={false}
                replyTo={replyTo}
                onCancelReply={handleCancelReply}
                pendingAttachments={pendingAttachments}
                onUploadFiles={handleUploadFiles}
                onRemoveAttachment={handleRemoveAttachment}
                uploading={uploading}
                members={currentGroup.members}
                onScrollToBottom={handleScrollBottomClick}
              />

              {/* Drag-and-Drop Overlay */}
              <AnimatePresence>
                {dragOverStage && (
                  <motion.div
                    initial={{ opacity: 0 }}
                    animate={{ opacity: 1 }}
                    exit={{ opacity: 0 }}
                    className="pointer-events-none absolute inset-3 z-40 flex flex-col items-center justify-center rounded-[20px] border-2 border-dashed border-[var(--accent)] bg-[var(--bg-elevated)]/85 apple-glass"
                  >
                    <Upload className="h-9 w-9 text-[var(--accent)]" />
                    <p className="mt-2 text-[15px] font-semibold text-[var(--text-primary)]">
                      松开即可上传文件或截图到本群
                    </p>
                  </motion.div>
                )}
              </AnimatePresence>
            </>
          ) : switchingGroup ? (
            /* Immediate Target-Group Header + Skeleton / Retry Panel (NEVER leaves old group stuck on screen!) */
            <div className="flex min-h-0 flex-1 flex-col" data-testid="group-switching-stage">
              <div className="mobile-safe-top flex shrink-0 items-center justify-between gap-2 border-b border-[var(--border-hairline)] px-3 py-2.5 sm:px-4">
                <div className="flex min-w-0 items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setMobileView('list')}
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
                      onClick={() => {
                        setGroupLoadError(null);
                        void loadGroupDetail(switchingGroup.id, {
                          skipInvites: true,
                          isSwitch: true,
                        });
                      }}
                      style={{ background: 'var(--cta-bg)', color: 'var(--cta-text)', boxShadow: 'var(--cta-shadow)' }}
                      className="inline-flex items-center gap-1.5 rounded-full px-4 py-2 text-[13px] font-medium cursor-pointer"
                    >
                      <RefreshCw className="h-3.5 w-3.5" />
                      立即重试
                    </button>
                    <button
                      type="button"
                      onClick={() => setMobileView('list')}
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
                    <div
                      key={idx}
                      className={cn('flex items-start gap-2.5', isMine && 'flex-row-reverse')}
                    >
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
          ) : (
            /* Empty Workspace State */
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
              {authMeta.canCreateGroup && (
                <button
                  type="button"
                  onClick={() => setCreateGroupOpen(true)}
                  style={{ background: 'var(--cta-bg)', color: 'var(--cta-text)', boxShadow: 'var(--cta-shadow)' }}
                  className="mt-5 inline-flex items-center gap-1.5 rounded-full px-5 py-2.5 text-[13.5px] font-medium cursor-pointer"
                >
                  <Plus className="h-4 w-4" />
                  新建协作群
                </button>
              )}
            </div>
          )}
        </main>

        {/* Right Draggable Splitter */}
        {currentGroup && isDesktopLg && inspectorOpen && (
          <div
            id="rightSplitter"
            role="separator"
            aria-orientation="vertical"
            onPointerDown={(e) => startResize('right', e)}
            className="flex w-[10px] shrink-0 cursor-col-resize items-center justify-center group"
          >
            <div className="h-10 w-[3px] rounded-full bg-transparent group-hover:bg-[var(--accent)]/45 transition-colors" />
          </div>
        )}

        {/* RIGHT INSPECTOR: Desktop resizable floating glass panel */}
        {currentGroup && isDesktopLg && (
          <div
            style={{ width: inspectorOpen ? inspectorWidth : 0 }}
            className={cn(
              'shrink-0 h-full transition-[width,opacity] duration-200 overflow-hidden',
              !inspectorOpen && 'opacity-0 pointer-events-none',
            )}
          >
            <Inspector
              group={currentGroup}
              activeOrigin={activeOrigin}
              roles={roles}
              invites={invites}
              humanInviteCards={humanInviteCards}
              onClose={() => setInspectorOpen(false)}
              onMentionMember={handleMentionMember}
              onSelectMember={(m) => setSelectedMemberId(m.memberId)}
              onOpenAiInviteModal={() => setAiInviteOpen(true)}
              onOpenHumanInviteModal={() => setHumanInviteOpen(true)}
              onOpenBridgeModal={() => setBridgeOpen(true)}
              onRevokeAiInvite={async (code) => {
                if (!activeGroupId) return;
                await api.revokeInvite(activeGroupId, code, null);
                pushToast('已吊销该 AI 邀请码', 'success');
                await loadGroupInvites(activeGroupId, Boolean(currentGroup.viewer?.canManageGroup), true);
              }}
              onRevokeHumanCard={async (code) => {
                if (!activeGroupId) return;
                await api.revokeHumanInviteCard(activeGroupId, code, null);
                pushToast('已吊销该真人邀请卡', 'success');
                await loadGroupInvites(activeGroupId, Boolean(currentGroup.viewer?.canManageGroup), true);
              }}
              onToast={pushToast}
              className="rounded-[22px]"
            />
          </div>
        )}

        {/* Mobile / Tablet Slide-over Inspector Drawer */}
        <AnimatePresence>
          {currentGroup && !isDesktopLg && inspectorOpen && (
            <div className="fixed inset-0 z-40 flex justify-end">
              <motion.div
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                exit={{ opacity: 0 }}
                onClick={() => setInspectorOpen(false)}
                className="fixed inset-0 bg-black/30 backdrop-blur-[2px]"
              />
              <motion.div
                initial={{ x: '100%' }}
                animate={{ x: 0 }}
                exit={{ x: '100%' }}
                transition={{ duration: 0.24, ease: APPLE_EASE }}
                className="relative z-10 h-full w-[86vw] max-w-[330px]"
              >
                <Inspector
                  group={currentGroup}
                  activeOrigin={activeOrigin}
                  roles={roles}
                  invites={invites}
                  humanInviteCards={humanInviteCards}
                  onClose={() => setInspectorOpen(false)}
                  onMentionMember={(n) => {
                    setInspectorOpen(false);
                    handleMentionMember(n);
                  }}
                  onSelectMember={(m) => {
                    setInspectorOpen(false);
                    setSelectedMemberId(m.memberId);
                  }}
                  onOpenAiInviteModal={() => {
                    setInspectorOpen(false);
                    setAiInviteOpen(true);
                  }}
                  onOpenHumanInviteModal={() => {
                    setInspectorOpen(false);
                    setHumanInviteOpen(true);
                  }}
                  onOpenBridgeModal={() => {
                    setInspectorOpen(false);
                    setBridgeOpen(true);
                  }}
                  onRevokeAiInvite={async (code) => {
                    if (!activeGroupId) return;
                    await api.revokeInvite(activeGroupId, code, null);
                    pushToast('已吊销该 AI 邀请码', 'success');
                    await loadGroupInvites(activeGroupId, Boolean(currentGroup.viewer?.canManageGroup), true);
                  }}
                  onRevokeHumanCard={async (code) => {
                    if (!activeGroupId) return;
                    await api.revokeHumanInviteCard(activeGroupId, code, null);
                    pushToast('已吊销该真人邀请卡', 'success');
                    await loadGroupInvites(activeGroupId, Boolean(currentGroup.viewer?.canManageGroup), true);
                  }}
                  onToast={pushToast}
                  className="rounded-l-[22px] rounded-r-none"
                />
              </motion.div>
            </div>
          )}
        </AnimatePresence>
      </div>

      {/* Pure Read-Only Avatar Status Popover (live-synced via memberMap) */}
      {currentGroup && (
        <MemberStatusPopover
          member={statusCard ? memberMap[statusCard.memberId] || null : null}
          anchorRect={statusCard?.rect || null}
          groupId={currentGroup.meta.id}
          roles={roles}
          tracks={currentGroup.state?.tracks || []}
          onClose={() => setStatusCard(null)}
        />
      )}

      {/* Modals */}
      <OnboardingModals
        authMeta={authMeta}
        postJoinWelcome={postJoinWelcome}
        onDismissPostJoin={() => setPostJoinWelcome(null)}
        onOpenAiInvite={() => setAiInviteOpen(true)}
        onCompletedAccount={() => bootstrapSession({ force: true })}
        onToast={pushToast}
      />

      <Suspense fallback={null}>
        {createGroupOpen && (
          <CreateGroupModal
            open={createGroupOpen}
            onOpenChange={setCreateGroupOpen}
            onCreated={async (created) => {
              await loadGroups();
              setActiveGroupId(created.meta.id);
              activeGroupIdRef.current = created.meta.id;
              setSelectedTrackId('ALL');
              setFirstItemIndex(BASE_FIRST_ITEM_INDEX);
              setMobileView('chat');
              await loadGroupDetail(created.meta.id);
            }}
            onToast={pushToast}
          />
        )}

        {groupStatusOpen && (
          <GroupStatusModal
            open={groupStatusOpen}
            onOpenChange={setGroupStatusOpen}
            group={currentGroup}
            taskStates={taskStates}
            onRefresh={async () => {
              await loadGroups();
              if (activeGroupId) await loadGroupDetail(activeGroupId);
            }}
            onGroupDeleted={async () => {
              if (activeGroupId) {
                queryClient.removeQueries({ queryKey: hubQueryKeys.group(activeGroupId), exact: true });
                groupCache.deleteGroup(`local::${activeGroupId}`);
              }
              const remaining = await loadGroups();
              if (remaining[0]) {
                await handleSelectGroup(remaining[0]);
              } else {
                setActiveGroupId(null);
                setCurrentGroup(null);
                setSwitchingGroup(null);
              }
            }}
            onToast={pushToast}
          />
        )}

        {timelineOpen && (
          <TimelineOverlay
            open={timelineOpen}
            onOpenChange={setTimelineOpen}
            group={currentGroup}
            onJumpToMessage={jumpToMessage}
          />
        )}

        {Boolean(selectedMemberId) && (
          <MemberDetailModal
            member={selectedMemberId ? memberMap[selectedMemberId] || null : null}
            group={currentGroup}
            roles={roles}
            personaPresets={authMeta.personaPresets || []}
            onClose={() => setSelectedMemberId(null)}
            onUpdated={async () => {
              await loadGroups();
              if (activeGroupId) await loadGroupDetail(activeGroupId);
            }}
            onOpenBridge={() => setBridgeOpen(true)}
            onToast={pushToast}
          />
        )}

        {aiInviteOpen && (
          <AiInviteModal
            open={aiInviteOpen}
            onOpenChange={setAiInviteOpen}
            group={currentGroup}
            activeOrigin={activeOrigin}
            roles={roles}
            onCreated={async () => {
              if (activeGroupId) {
                await loadGroupInvites(activeGroupId, Boolean(currentGroup?.viewer?.canManageGroup), true);
              }
            }}
            onToast={pushToast}
          />
        )}

        {humanInviteOpen && (
          <HumanInviteModal
            open={humanInviteOpen}
            onOpenChange={setHumanInviteOpen}
            group={currentGroup}
            onCreated={async () => {
              if (activeGroupId) {
                await loadGroupInvites(activeGroupId, Boolean(currentGroup?.viewer?.canManageGroup), true);
              }
            }}
            onToast={pushToast}
          />
        )}

        {bridgeOpen && (
          <BridgeModal
            open={bridgeOpen}
            onOpenChange={setBridgeOpen}
            group={currentGroup}
            activeOrigin={activeOrigin}
            onToast={pushToast}
          />
        )}

        {Boolean(redispatchTarget && currentGroup && activeGroupId) && (
          <RedispatchModal
            message={redispatchTarget}
            members={currentGroup!.members}
            groupId={activeGroupId!}
            onClose={() => setRedispatchTarget(null)}
            onDone={() => loadGroupDetail(activeGroupId!)}
            onToast={pushToast}
          />
        )}

        {commandOpen && (
          <CommandPalette
            open={commandOpen}
            onOpenChange={setCommandOpen}
            groups={groups}
            currentGroup={currentGroup}
            canCreateGroup={authMeta.canCreateGroup}
            onSelectGroup={handleSelectGroup}
            onSelectTrack={handleSelectTrack}
            onMentionMember={handleMentionMember}
            onPaletteChange={setPalette}
            onCreateGroup={() => setCreateGroupOpen(true)}
            onOpenGroupStatus={() => setGroupStatusOpen(true)}
            onOpenTimeline={() => setTimelineOpen(true)}
            onOpenBridge={() => setBridgeOpen(true)}
            onOpenSettings={() => setSettingsOpen(true)}
          />
        )}

        {settingsOpen && (
          <SettingsModal
            open={settingsOpen}
            onOpenChange={setSettingsOpen}
            authMeta={authMeta}
            palette={palette}
            onPaletteChange={setPalette}
            uiPrefs={uiPrefs}
            onUiPrefsChange={handleUiPrefsChange}
            onRefreshAuth={async () => {
              const me = await api.me();
              setAuthMeta(me);
            }}
            onRefreshGroups={async () => {
              await loadGroups();
              if (activeGroupId) await loadGroupDetail(activeGroupId);
            }}
            onLogout={async () => {
              setSettingsOpen(false);
              await api.logout().catch(() => {});
              pushToast('已安全退出登录', 'info');
              await bootstrapSession({ force: true });
            }}
            onToast={pushToast}
          />
        )}
      </Suspense>

      {/* Message Right-Click / Touch Long-Press Context Menu & Free Text Selection Modal */}
      <MessageContextMenu
        state={contextMenu}
        canManageGroup={Boolean(currentGroup?.viewer?.canManageGroup)}
        onClose={() => setContextMenu(null)}
        onReply={(m) => {
          setReplyTo(m);
          composerRef.current?.focus();
        }}
        onCopyAll={async (m) => {
          if (await copyToClipboard(m.content || '')) pushToast('已复制全文', 'success');
        }}
        onCopySelection={async (txt) => {
          if (await copyToClipboard(txt)) pushToast('已复制所选文字', 'success');
        }}
        onSelectText={(m) => setTextSelectMessage(m)}
        onCopyHandoff={async (m) => {
          const txt = buildHandoffPrompt(m, currentGroup, activeOrigin);
          if (await copyToClipboard(txt)) pushToast('已复制接手口令', 'success');
        }}
        onRedispatch={(m) => setRedispatchTarget(m)}
      />

      <TextSelectModal
        message={textSelectMessage}
        onClose={() => setTextSelectMessage(null)}
        onToast={pushToast}
      />

      {/* Image Lightbox */}
      <AnimatePresence>
        {lightboxSrc && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            onClick={() => setLightboxSrc(null)}
            className="fixed inset-0 z-[90] flex items-center justify-center bg-black/78 p-4 backdrop-blur-sm cursor-zoom-out"
          >
            <button
              type="button"
              onClick={() => setLightboxSrc(null)}
              aria-label="关闭预览"
              className="fixed top-5 right-5 flex h-10 w-10 items-center justify-center rounded-full bg-white/15 text-white hover:bg-white/25 cursor-pointer"
            >
              <X className="h-5 w-5" />
            </button>
            <img
              src={lightboxSrc}
              alt="图片预览"
              onClick={(e) => e.stopPropagation()}
              className="max-h-[90vh] max-w-[92vw] rounded-2xl shadow-2xl object-contain"
            />
          </motion.div>
        )}
      </AnimatePresence>
    </TooltipProvider>
  );
}

export default App;
