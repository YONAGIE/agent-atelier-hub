import React, { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { AlertCircle, ChevronLeft, MessageSquare, Plus, RefreshCw, Sparkles, Upload, WifiOff, X } from 'lucide-react';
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
  RemoteHubEntry,
  RoleMeta,
  TaskStateMeta,
} from '@/types/hub';
import { ApiError, api, isAbortError } from '@/api/client';
import { groupCache } from '@/lib/groupCache';
import { buildHandoffPrompt } from '@/lib/prompts';
import {
  checkMessageMentionsMe,
  mentionTagLabel,
  playMentionChime,
  sendBrowserMentionNotification,
} from '@/lib/mentions';
import { APPLE_EASE, cn, copyToClipboard, fileToBase64, generateClientMessageId } from '@/lib/utils';
import { TooltipProvider } from '@/components/ui/Tooltip';
import { ToastStack, type ToastItem } from '@/components/ui/Toast';
import { AuthScreen } from '@/components/AuthScreen';
import { OnboardingModals } from '@/components/OnboardingModals';
import { Sidebar, groupCompositeKey } from '@/components/Sidebar';
import { ChatHeader } from '@/components/ChatHeader';
import { BlockerBanner } from '@/components/BlockerBanner';
import { MentionBanner, type PendingMentionItem } from '@/components/MentionBanner';
import { ChatMessage, type ResolveBlockerPayload } from '@/components/ChatMessage';
import { LiveActivityList } from '@/components/LiveActivityList';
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
  const [authMeta, setAuthMeta] = useState<AuthMeResponse | null>(null);
  const [roles, setRoles] = useState<Record<string, RoleMeta>>({});
  const [taskStates, setTaskStates] = useState<Record<string, TaskStateMeta>>({});
  const [groups, setGroups] = useState<GroupSummary[]>([]);
  const [groupQuery, setGroupQuery] = useState('');
  const [remotes, setRemotes] = useState<RemoteHubEntry[]>([]);
  const [remoteHubsEnabled, setRemoteHubsEnabled] = useState(false);
  const [syncHasConflict, setSyncHasConflict] = useState(false);

  // ===== Active Group State =====
  const [activeTarget, setActiveTarget] = useState<{
    id: string;
    remoteHubId: string | null;
    remoteOrigin: string | null;
  } | null>(null);
  const [currentGroup, setCurrentGroup] = useState<GroupDetail | null>(null);
  const [switchingGroup, setSwitchingGroup] = useState<GroupSummary | null>(null);
  const [groupLoadError, setGroupLoadError] = useState<string | null>(null);
  const [sseStatus, setSseStatus] = useState<'connected' | 'connecting' | 'reconnecting' | 'offline'>('connecting');
  const [realtimeTransport, setRealtimeTransport] = useState<'ws' | 'sse' | 'none'>('none');
  const [selectedTrackId, setSelectedTrackId] = useState<string>('ALL');
  const [invites, setInvites] = useState<AiInviteRecord[]>([]);
  const [humanInviteCards, setHumanInviteCards] = useState<HumanInviteCardRecord[]>([]);

  // ===== Chat & Composer State =====
  const [replyTo, setReplyTo] = useState<HubMessage | null>(null);
  const [pendingAttachments, setPendingAttachments] = useState<AttachmentRecord[]>([]);
  const [uploading, setUploading] = useState(false);
  const [sending, setSending] = useState(false);
  const [optimisticMsgs, setOptimisticMsgs] = useState<HubMessage[]>([]);
  const [visibleLimit, setVisibleLimit] = useState(25);
  const [expandedMsgIds, setExpandedMsgIds] = useState<Set<number>>(() => new Set());
  const [showScrollBottom, setShowScrollBottom] = useState(false);
  const [unreadBelowCount, setUnreadBelowCount] = useState(0);
  const [pendingMentions, setPendingMentions] = useState<PendingMentionItem[]>([]);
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
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const composerRef = useRef<ComposerHandle>(null);
  const isNearBottomRef = useRef(true);
  const lastMsgCountRef = useRef(0);
  const lastMarkedReadRef = useRef<{ key: string; msgId: number }>({ key: '', msgId: 0 });
  const loadingOlderRef = useRef(false);
  const scrollPruneRafRef = useRef<number | null>(null);
  const pendingMentionsCountRef = useRef(0);
  pendingMentionsCountRef.current = pendingMentions.length;
  const detailAbortRef = useRef<AbortController | null>(null);
  const detailSeqRef = useRef(0);
  const lastDetailAtRef = useRef(Date.now());
  const invitesLoadedKeyRef = useRef('');
  const reconnectSseRef = useRef<() => void>(() => {});
  const activeTargetRef = useRef(activeTarget);
  activeTargetRef.current = activeTarget;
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
  const activeMentionTrackRef = useRef<{ groupKey: string; maxMsgId: number }>({ groupKey: '', maxMsgId: 0 });
  const seenGroupMentionsRef = useRef<Record<string, number> | null>(null);
  const selectGroupRef = useRef<(g: GroupSummary) => Promise<void>>(async () => {});
  const jumpToMessageRef = useRef<(msgId: number) => void>(() => {});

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

  // ===== Data Fetchers =====
  const loadRemotes = useCallback(async (me: AuthMeResponse | null): Promise<RemoteHubEntry[]> => {
    if (!me?.authenticated || !me.isInstanceOwner) {
      setRemotes([]);
      setRemoteHubsEnabled(false);
      return [];
    }
    try {
      const res = await api.listRemotes();
      setRemoteHubsEnabled(Boolean(res.enabled));
      setRemotes(res.remotes || []);
      return res.remotes || [];
    } catch {
      setRemoteHubsEnabled(false);
      setRemotes([]);
      return [];
    }
  }, []);

  const loadGroups = useCallback(
    async (remoteListOverride?: RemoteHubEntry[]) => {
      const localRes = await api.listGroups(null);
      if (localRes.roles) setRoles(localRes.roles);
      if (localRes.taskStates) setTaskStates(localRes.taskStates);
      const merged: GroupSummary[] = (localRes.groups || []).map((g) => ({
        ...g,
        remoteHubId: null,
        remoteHubLabel: null,
        remoteOrigin: null,
      }));

      const activeRemotes = remoteListOverride ?? remotes;
      if (activeRemotes.length > 0) {
        const remoteResults = await Promise.allSettled(
          activeRemotes.map(async (r) => {
            const res = await api.listGroups(r.id);
            return (res.groups || []).map((g) => ({
              ...g,
              remoteHubId: r.id,
              remoteHubLabel: r.label || r.origin,
              remoteOrigin: r.origin,
            }));
          }),
        );
        for (const r of remoteResults) {
          if (r.status === 'fulfilled') merged.push(...r.value);
        }
      }

      // Detect newly arrived @mentions in non-active (or backgrounded) groups
      if (seenGroupMentionsRef.current === null) {
        const initMap: Record<string, number> = {};
        for (const g of merged) {
          initMap[groupCompositeKey(g)] = g.latestUnreadMention?.id || 0;
        }
        seenGroupMentionsRef.current = initMap;
      } else {
        const seen = seenGroupMentionsRef.current;
        const cur = activeTargetRef.current;
        for (const g of merged) {
          const k = groupCompositeKey(g);
          const lm = g.latestUnreadMention;
          const prevId = seen[k] || 0;
          if (lm && lm.id > prevId) {
            seen[k] = lm.id;
            const isCurrentVisible =
              Boolean(cur && cur.id === g.id && (cur.remoteHubId || null) === (g.remoteHubId || null)) &&
              !document.hidden;
            if (!isCurrentVisible) {
              if (uiPrefsRef.current.soundNotify) playMentionChime();
              const tag = mentionTagLabel(lm.kind);
              const openTarget = () => {
                selectGroupRef.current(g).then(() => {
                  setTimeout(() => jumpToMessageRef.current(lm.id), 180);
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
                  tag: `hub-mention-${k}`,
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
    },
    [remotes, pushToast],
  );

  const loadGroupInvites = useCallback(
    async (groupId: string, remoteHubId: string | null = null, canManage = false, force = false) => {
      const cacheKey = `${remoteHubId || 'local'}::${groupId}`;
      if (!force && invitesLoadedKeyRef.current === cacheKey) return;
      invitesLoadedKeyRef.current = cacheKey;
      try {
        const aiRes = await api.listInvites(groupId, remoteHubId);
        if (activeTargetRef.current?.id === groupId && (activeTargetRef.current?.remoteHubId || null) === (remoteHubId || null)) {
          setInvites(aiRes.invites || []);
        }
      } catch {
        if (activeTargetRef.current?.id === groupId) setInvites([]);
      }
      if (canManage) {
        try {
          const cardRes = await api.listHumanInviteCards(groupId, remoteHubId);
          if (activeTargetRef.current?.id === groupId && (activeTargetRef.current?.remoteHubId || null) === (remoteHubId || null)) {
            setHumanInviteCards(cardRes.cards || []);
          }
        } catch {
          if (activeTargetRef.current?.id === groupId) setHumanInviteCards([]);
        }
      } else if (activeTargetRef.current?.id === groupId) {
        setHumanInviteCards([]);
      }
    },
    [],
  );

  // Lazily fetch invites ONLY when Inspector drawer or Invite modals are actually opened
  useEffect(() => {
    if (!activeTarget || !currentGroup || currentGroup.meta.id !== activeTarget.id) return;
    if (!inspectorOpen && !aiInviteOpen && !humanInviteOpen) return;
    void loadGroupInvites(
      activeTarget.id,
      activeTarget.remoteHubId,
      Boolean(currentGroup.viewer?.canManageGroup),
    );
  }, [
    inspectorOpen,
    aiInviteOpen,
    humanInviteOpen,
    activeTarget?.id,
    activeTarget?.remoteHubId,
    currentGroup?.meta.id,
    currentGroup?.viewer?.canManageGroup,
    loadGroupInvites,
  ]);

  const loadGroupDetail = useCallback(
    async (
      groupId: string,
      remoteHubId: string | null = null,
      opts?: { silent?: boolean; skipInvites?: boolean; forceFull?: boolean; isSwitch?: boolean },
    ) => {
      const cacheKey = `${remoteHubId || 'local'}::${groupId}`;
      if (opts?.isSwitch || opts?.forceFull) {
        detailAbortRef.current?.abort();
      }
      const controller = new AbortController();
      if (opts?.isSwitch || !detailAbortRef.current || detailAbortRef.current.signal.aborted) {
        detailAbortRef.current = controller;
      }
      const reqSeq = ++detailSeqRef.current;

      try {
        const prevGroup =
          currentGroupRef.current?.meta.id === groupId &&
          (activeTargetRef.current?.remoteHubId || null) === (remoteHubId || null)
            ? currentGroupRef.current
            : groupCache.getGroupMem(cacheKey);
        const sameGroupLoaded = Boolean(prevGroup && prevGroup.meta.id === groupId);
        const prevMsgs = sameGroupLoaded ? prevGroup!.messages || [] : [];
        const prevMaxId = prevMsgs.length > 0 ? prevMsgs[prevMsgs.length - 1].id : 0;
        const useDelta = sameGroupLoaded && !opts?.forceFull && prevMaxId > 0;

        const detail = await api.getGroup(groupId, remoteHubId, {
          ...(useDelta
            ? { afterId: prevMaxId, lite: true }
            : opts?.forceFull
              ? { lite: true }
              : { limit: 60, lite: true }),
          signal: controller.signal,
          timeoutMs: 10_000,
        });

        // Strict race guard: ignore if user switched away OR a newer request for this switch superseded us
        const cur = activeTargetRef.current;
        if (!cur || cur.id !== groupId || (cur.remoteHubId || null) !== (remoteHubId || null)) return;
        if (opts?.isSwitch && reqSeq !== detailSeqRef.current) return;

        let mergedMessages: HubMessage[];
        let nextHasMore = Boolean(detail.hasMoreMessages);
        let nextOldestId = detail.oldestMessageId ?? null;

        const liveBase =
          currentGroupRef.current?.meta.id === groupId
            ? currentGroupRef.current
            : prevGroup;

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
        }

        const mergedDetail: GroupDetail = {
          ...detail,
          messages: mergedMessages,
          hasMoreMessages: nextHasMore,
          oldestMessageId: nextOldestId,
          incremental: false,
        };

        groupCache.setGroup(cacheKey, mergedDetail);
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

        // Only refresh invites when caller explicitly asks AND invite UI is open
        if (!opts?.skipInvites && (inspectorOpen || aiInviteOpen || humanInviteOpen)) {
          void loadGroupInvites(groupId, remoteHubId, Boolean(detail.viewer?.canManageGroup), true);
        }

        // Track @mentions targeting current human user in the active group
        const msgs = mergedMessages;
        const latestMsg = msgs[msgs.length - 1];
        const maxId = Math.max(latestMsg?.id || 0, detail.latestMessageId || 0);
        const groupKey = cacheKey;
        const myMemberId = detail.viewer?.memberId || 'owner';
        const meMem = (detail.members || []).find((m) => m.memberId === myMemberId);
        const myName = meMem?.name || authMetaRef.current?.account?.profile?.name || '';
        const isViewerOwner = Boolean(detail.viewer?.isGroupOwner || myMemberId === 'owner');
        const viewerCtx = { myMemberId, myName, isOwner: isViewerOwner };

        if (activeMentionTrackRef.current.groupKey !== groupKey) {
          const prevLastReadId = Number(detail.state?.readReceipts?.[myMemberId]?.lastReadId || 0);
          const unreadHits: PendingMentionItem[] = [];
          for (const m of msgs) {
            if (m.id <= prevLastReadId) continue;
            const kind = checkMessageMentionsMe(m, viewerCtx);
            if (kind) unreadHits.push({ msg: m, kind });
          }
          setPendingMentions(unreadHits);
          activeMentionTrackRef.current = { groupKey, maxMsgId: maxId };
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
            // Only show top MentionBanner if user is scrolled up or tab is hidden (if already at bottom looking at chat, user sees it directly!)
            if (document.hidden || !isNearBottomRef.current) {
              setPendingMentions((prev) => {
                const seenIds = new Set(prev.map((item) => item.msg.id));
                const mergedHits = [...prev];
                for (const h of newHits) {
                  if (!seenIds.has(h.msg.id)) mergedHits.push(h);
                }
                return mergedHits;
              });
            }
            if (uiPrefsRef.current.soundNotify) playMentionChime();
            const newest = newHits[newHits.length - 1];
            if (document.hidden) {
              sendBrowserMentionNotification({
                title: `「${detail.meta.name}」${newest.msg.senderName || newest.msg.memberId} ${mentionTagLabel(newest.kind)}`,
                body: String(newest.msg.content || '').replace(/\s+/g, ' ').trim().slice(0, 80) || '点击查看消息',
                tag: `hub-mention-active-${groupKey}`,
                onClick: () => jumpToMessageRef.current(newest.msg.id),
              });
            }
          }
        }

        // Sync seen cross-group mention cursor for the active group so switching away won't re-toast
        if (seenGroupMentionsRef.current && maxId > 0) {
          const compositeKey = remoteHubId ? `${remoteHubId}::${groupId}` : groupId;
          if ((seenGroupMentionsRef.current[compositeKey] || 0) < maxId) {
            seenGroupMentionsRef.current[compositeKey] = maxId;
          }
        }

        // Mark latest message read ONLY when latest message ID actually advanced
        if (
          maxId > 0 &&
          (lastMarkedReadRef.current.key !== groupKey || maxId > lastMarkedReadRef.current.msgId)
        ) {
          lastMarkedReadRef.current = { key: groupKey, msgId: maxId };
          api.markRead(groupId, maxId, remoteHubId).catch(() => {});
        }
      } catch (err) {
        if (isAbortError(err)) return;
        const cur = activeTargetRef.current;
        if (!cur || cur.id !== groupId || (cur.remoteHubId || null) !== (remoteHubId || null)) return;
        const errMsg = err instanceof Error ? err.message : '加载群组详情失败';
        if (err instanceof ApiError && (err.status === 404 || err.status === 403)) {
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
    [pushToast, inspectorOpen, aiInviteOpen, humanInviteOpen, loadGroupInvites],
  );

  // Direct zero-RTT merge of SSE-pushed messages (and optimistic sends) into active group + sidebar + cache
  const applyPushedMessagesToActiveGroup = useCallback(
    (
      groupId: string,
      remoteHubId: string | null,
      incomingMsgs: HubMessage[],
      updatedBlocker?: HubMessage | null,
    ) => {
      const cur = activeTargetRef.current;
      const base = currentGroupRef.current;
      if (!cur || cur.id !== groupId || (cur.remoteHubId || null) !== (remoteHubId || null)) return false;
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
      const addedSenderIds = new Set(added.map((m) => m.memberId).filter(Boolean));
      const nextLiveActivities =
        addedSenderIds.size > 0 && Array.isArray(base.liveActivities)
          ? base.liveActivities.filter((item) => !addedSenderIds.has(item.memberId))
          : base.liveActivities;
      const nextDetail: GroupDetail = {
        ...base,
        messages: nextMessages,
        openBlockers: nextOpenBlockers,
        liveActivities: nextLiveActivities,
        latestMessageId: maxId,
        totalMessageCount: Math.max((base.totalMessageCount || 0) + added.length, nextMessages.length),
      };

      const groupKey = `${remoteHubId || 'local'}::${groupId}`;
      groupCache.setGroup(groupKey, nextDetail);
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
      if (newestMsg) {
        setGroups((prev) =>
          prev.map((g) =>
            g.id === groupId && (g.remoteHubId || null) === (remoteHubId || null)
              ? {
                  ...g,
                  lastMessage: newestMsg,
                  updatedAt: newestMsg.createdAt || g.updatedAt,
                  openBlockerCount: nextOpenBlockers.length,
                  unreadCount: 0,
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
          groupKey,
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
          }
          if (uiPrefsRef.current.soundNotify) playMentionChime();
          const newest = newHits[newHits.length - 1];
          if (document.hidden) {
            sendBrowserMentionNotification({
              title: `「${base.meta.name}」${newest.msg.senderName || newest.msg.memberId} ${mentionTagLabel(newest.kind)}`,
              body: String(newest.msg.content || '').replace(/\s+/g, ' ').trim().slice(0, 80) || '点击查看消息',
              tag: `hub-mention-active-${groupKey}`,
              onClick: () => jumpToMessageRef.current(newest.msg.id),
            });
          }
        }
      }

      if (seenGroupMentionsRef.current && maxId > 0) {
        const compositeKey = remoteHubId ? `${remoteHubId}::${groupId}` : groupId;
        if ((seenGroupMentionsRef.current[compositeKey] || 0) < maxId) {
          seenGroupMentionsRef.current[compositeKey] = maxId;
        }
      }
      if (
        maxId > 0 &&
        (lastMarkedReadRef.current.key !== groupKey || maxId > lastMarkedReadRef.current.msgId)
      ) {
        lastMarkedReadRef.current = { key: groupKey, msgId: maxId };
        api.markRead(groupId, maxId, remoteHubId).catch(() => {});
      }
      return true;
    },
    [],
  );

  const applyLiveActivityToActiveGroup = useCallback((activity: LiveActivityItem) => {
    if (!activity || !activity.groupId || !activity.memberId) return;
    const cur = activeTargetRef.current;
    const base = currentGroupRef.current;
    if (!cur || cur.remoteHubId || cur.id !== activity.groupId) return;
    if (!base || base.meta.id !== activity.groupId) return;

    const prevList = Array.isArray(base.liveActivities) ? base.liveActivities : [];
    const now = Date.now();
    const cleaned = prevList.filter(
      (item) => item.memberId !== activity.memberId && (!item.expiresAt || item.expiresAt > now),
    );
    const nextList =
      activity.active && activity.phase !== 'idle' ? [...cleaned, activity] : cleaned;
    const nextDetail: GroupDetail = {
      ...base,
      liveActivities: nextList,
    };
    currentGroupRef.current = nextDetail;
    setCurrentGroup(nextDetail);
  }, []);

  const bootstrapSession = useCallback(
    async (opts?: { joinedGroupId?: string; joinedGroupName?: string; showInviteStep?: boolean }) => {
      try {
        const me = await api.me();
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
            const firstId = activeTargetRef.current?.id || cachedList[0].id;
            const firstSummary = cachedList.find((g) => g.id === firstId) || cachedList[0];
            if (firstSummary && !currentGroupRef.current) {
              const cKey = `${firstSummary.remoteHubId || 'local'}::${firstSummary.id}`;
              const cachedDetail = await groupCache.loadGroupFromIdb(cKey);
              if (cachedDetail && !currentGroupRef.current) {
                const initTarget = {
                  id: firstSummary.id,
                  remoteHubId: firstSummary.remoteHubId || null,
                  remoteOrigin: firstSummary.remoteOrigin || null,
                };
                setActiveTarget(initTarget);
                activeTargetRef.current = initTarget;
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
          const remoteList = await loadRemotes(me);
          const groupList = await loadGroups(remoteList);

          const preferredId = opts?.joinedGroupId || activeTargetRef.current?.id || groupList[0]?.id || null;
          const targetGroup = groupList.find((g) => g.id === preferredId) || groupList[0] || null;
          if (targetGroup) {
            const nextTarget = {
              id: targetGroup.id,
              remoteHubId: targetGroup.remoteHubId || null,
              remoteOrigin: targetGroup.remoteOrigin || null,
            };
            setActiveTarget(nextTarget);
            activeTargetRef.current = nextTarget;
            await loadGroupDetail(nextTarget.id, nextTarget.remoteHubId, { skipInvites: true, isSwitch: true });
            if (opts?.joinedGroupId) {
              setMobileView('chat');
            }
          } else {
            setActiveTarget(null);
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
          void groupCache.clearAll();
          setGroups([]);
          setCurrentGroup(null);
          setSwitchingGroup(null);
          setGroupLoadError(null);
          setActiveTarget(null);
        }
      } catch (err) {
        pushToast(err instanceof Error ? err.message : '无法连接服务端', 'error');
      } finally {
        setBooting(false);
      }
    },
    [loadGroups, loadGroupDetail, loadRemotes, pushToast],
  );

  useEffect(() => {
    bootstrapSession();
  }, []);

  // ===== Real-time Hibernatable WebSocket (`/api/ws`) with Automatic SSE (`/api/events`) Fallback + Safety Poll =====
  useEffect(() => {
    if (!authMeta?.authenticated) {
      setRealtimeTransport('none');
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

      const cur = activeTargetRef.current;
      if (pendingDetail && !detailBusy && cur) {
        const wantInvites = pendingInvites;
        pendingDetail = false;
        pendingInvites = false;
        detailBusy = true;
        lastDetailAtRef.current = Date.now();
        loadGroupDetail(cur.id, cur.remoteHubId, { silent: true, skipInvites: !wantInvites })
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

      // Ephemeral zero-RTT AI live processing / streaming preview update (ZERO HTTP calls!)
      if (kind === 'agent_activity' && payload.activity) {
        applyLiveActivityToActiveGroup(payload.activity);
        return;
      }

      const cur = activeTargetRef.current;
      const isRemote = Boolean(cur?.remoteHubId);
      const touchesCurrent =
        Boolean(cur) && !isRemote && (!payload.groupId || payload.groupId === '*' || payload.groupId === cur?.id);
      const touchesInvites =
        kind.includes('member') || kind.includes('invite') || kind.includes('meta');
      const touchesGroups = kind !== 'read_updated';

      // Zero-RTT Fast Path for read_updated: patch readReceipts in-place without triggering a redundant GET /group!
      if (kind === 'read_updated' && payload.readerId && typeof payload.lastReadId === 'number' && payload.groupId) {
        if (touchesCurrent && cur && currentGroupRef.current?.meta.id === cur.id) {
          const base = currentGroupRef.current;
          const prevEntry = base.state?.readReceipts?.[payload.readerId];
          if (!prevEntry || Number(prevEntry.lastReadId || 0) < payload.lastReadId) {
            const nextReceipts = {
              ...(base.state?.readReceipts || {}),
              [payload.readerId]: {
                lastReadId: payload.lastReadId,
                lastReadAt: payload.lastReadAt || new Date().toISOString(),
              },
            };
            const nextDetail: GroupDetail = {
              ...base,
              state: { ...base.state, readReceipts: nextReceipts },
            };
            groupCache.setGroup(`local::${cur.id}`, nextDetail);
            currentGroupRef.current = nextDetail;
            setCurrentGroup(nextDetail);
          }
          return;
        }
        groupCache.patchGroupMem(`local::${payload.groupId}`, (prev) => ({
          ...prev,
          state: {
            ...prev.state,
            readReceipts: {
              ...(prev.state?.readReceipts || {}),
              [payload.readerId!]: {
                lastReadId: payload.lastReadId!,
                lastReadAt: payload.lastReadAt || new Date().toISOString(),
              },
            },
          },
        }));
        return;
      }

      // Zero-RTT Fast Path: directly apply embedded message/blocker payload to active group without an extra HTTP GET!
      const isPureMessageEvent =
        (kind === 'message' || kind === 'blocker' || kind === 'blocker_resolved' || kind === 'blocker_held') &&
        !payload.messageTruncated &&
        Boolean(payload.message || payload.updatedBlocker);

      if (isPureMessageEvent && payload.groupId && payload.groupId !== '*') {
        const incomingList: HubMessage[] = [];
        if (payload.message) incomingList.push(payload.message);
        if (payload.extraMessage) incomingList.push(payload.extraMessage);

        if (touchesCurrent && cur) {
          const applied = applyPushedMessagesToActiveGroup(
            cur.id,
            null,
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
          groupCache.patchGroupMem(bgKey, (prev) => {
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
          });
          setGroups((prev) =>
            prev.map((g) =>
              g.id === payload.groupId && !g.remoteHubId
                ? {
                    ...g,
                    lastMessage: newest,
                    updatedAt: newest.createdAt || g.updatedAt,
                    unreadCount: (g.unreadCount || 0) + (newest.type === 'system' ? 0 : 1),
                  }
                : g,
            ),
          );
        }
      }

      scheduleRefresh({ detail: touchesCurrent, groups: touchesGroups, invites: touchesInvites });
    };

    const handleIncomingEvent = (ev: MessageEvent) => {
      handleIncomingRaw(typeof ev.data === 'string' ? ev.data : '');
    };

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
          setSseStatus('connected');
          setRealtimeTransport('sse');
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
          setSseStatus(typeof navigator !== 'undefined' && navigator.onLine === false ? 'offline' : 'reconnecting');
          scheduleReconnect();
        };
        es = nextEs;
      } catch {
        needsCatchup = true;
        setSseStatus('reconnecting');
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
          setSseStatus('connected');
          setRealtimeTransport('ws');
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
          // 4001 indicates session revoked/expired: stop spinning WebSocket until next login
          if (ev.code === 4001) {
            setSseStatus('offline');
            setRealtimeTransport('none');
            return;
          }
          if (!wasOpen) {
            wsConsecutiveOpenFails += 1;
            if (wsConsecutiveOpenFails >= 2) {
              // Proxy/network blocked WebSocket upgrade -> fall back smoothly to SSE
              setSseStatus('reconnecting');
              connectSse();
              return;
            }
          }
          setSseStatus(typeof navigator !== 'undefined' && navigator.onLine === false ? 'offline' : 'reconnecting');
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
        setSseStatus('offline');
        setRealtimeTransport('none');
        needsCatchup = true;
        return;
      }
      setSseStatus((prev) => (prev === 'connected' ? 'connected' : needsCatchup ? 'reconnecting' : 'connecting'));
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
      const now = Date.now();
      if (document.hidden) {
        if (!groupsBusy && now - lastGroupsAt >= SAFETY_SSE_STREAM_MS) {
          groupsBusy = true;
          lastGroupsAt = now;
          loadGroups()
            .catch(() => {})
            .finally(() => {
              groupsBusy = false;
            });
        }
        return;
      }
      const cur = activeTargetRef.current;
      const isRemote = Boolean(cur?.remoteHubId);
      const hasWsStream = !isRemote && ws?.readyState === WebSocket.OPEN;
      const hasSseStream = !isRemote && es?.readyState === EventSource.OPEN;
      const hasLocalStream = hasWsStream || hasSseStream;
      const interval = hasWsStream
        ? SAFETY_WS_STREAM_MS
        : hasSseStream
          ? SAFETY_SSE_STREAM_MS
          : SAFETY_POLL_TICK_MS;
      const detailInterval = force ? BATCH_MS : interval;
      const groupsInterval = force ? BATCH_MS : cur ? interval * (hasLocalStream ? 2 : 3) : interval;
      const detailDue = Boolean(cur) && now - lastDetailAtRef.current >= detailInterval;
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
      if (!document.hidden) {
        if (!ws && !es) wsConsecutiveOpenFails = 0;
        connect();
        safetyPoll(true);
      }
    };

    const onOffline = () => {
      setSseStatus('offline');
      setRealtimeTransport('none');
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
    applyLiveActivityToActiveGroup,
  ]);

  // ===== Visible Messages (Progressive Window) & Auto-Scroll =====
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

  const hasServerOlder = Boolean(currentGroup?.hasMoreMessages);
  const hiddenOlderCount = Math.max(0, visibleMessages.length - visibleLimit);
  const hasAnyOlderMessages = hiddenOlderCount > 0 || hasServerOlder;
  const renderedMessages = useMemo(
    () => (hiddenOlderCount > 0 ? visibleMessages.slice(-visibleLimit) : visibleMessages),
    [visibleMessages, visibleLimit, hiddenOlderCount],
  );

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
    const el = scrollContainerRef.current;
    const prevHeight = el?.scrollHeight || 0;
    const prevTop = el?.scrollTop || 0;

    if (hiddenOlderCount > 0) {
      loadingOlderRef.current = true;
      setVisibleLimit((n) => n + 60);
      requestAnimationFrame(() => {
        if (el) {
          el.scrollTop = prevTop + (el.scrollHeight - prevHeight);
        }
        loadingOlderRef.current = false;
      });
      return;
    }

    const grp = currentGroupRef.current;
    const target = activeTargetRef.current;
    const oldestId = grp?.oldestMessageId || grp?.messages?.[0]?.id || 0;
    if (!grp?.hasMoreMessages || !target || oldestId <= 1) return;

    loadingOlderRef.current = true;
    try {
      const olderRes = await api.getGroup(target.id, target.remoteHubId, {
        beforeId: oldestId,
        limit: 60,
        lite: true,
      });
      if (activeTargetRef.current?.id !== target.id) return;
      const olderMsgs = olderRes.messages || [];
      if (olderMsgs.length > 0) {
        setVisibleLimit((n) => n + olderMsgs.length);
        setCurrentGroup((prev) => {
          if (!prev || prev.meta.id !== target.id) return prev;
          const existingIds = new Set((prev.messages || []).map((m) => m.id));
          const uniqueOlder = olderMsgs.filter((m) => !existingIds.has(m.id));
          const combined = [...uniqueOlder, ...(prev.messages || [])];
          return {
            ...prev,
            messages: combined,
            hasMoreMessages: Boolean(olderRes.hasMoreMessages),
            oldestMessageId: combined[0]?.id ?? prev.oldestMessageId,
          };
        });
        requestAnimationFrame(() => {
          if (el) {
            el.scrollTop = prevTop + (el.scrollHeight - prevHeight);
          }
        });
      } else {
        setCurrentGroup((prev) => (prev ? { ...prev, hasMoreMessages: false } : prev));
      }
    } catch {
      // Ignore transient load-older error
    } finally {
      loadingOlderRef.current = false;
    }
  }, [hiddenOlderCount]);

  const pruneVisibleMentions = useCallback(() => {
    const container = scrollContainerRef.current;
    if (!container || document.hidden) return;
    const cRect = container.getBoundingClientRect();
    if (cRect.height <= 0) return;
    setPendingMentions((prev) => {
      if (prev.length === 0) return prev;
      const remaining = prev.filter((item) => {
        const el = container.querySelector<HTMLElement>(`[data-msg-id="${item.msg.id}"]`);
        if (!el) return true;
        const mRect = el.getBoundingClientRect();
        const isVisibleInViewport = mRect.top < cRect.bottom - 12 && mRect.bottom > cRect.top + 12;
        return !isVisibleInViewport;
      });
      return remaining.length === prev.length ? prev : remaining;
    });
  }, []);

  useEffect(() => {
    if (pendingMentions.length === 0) return;
    const timer = window.setTimeout(() => {
      requestAnimationFrame(() => pruneVisibleMentions());
    }, 180);
    return () => window.clearTimeout(timer);
  }, [pendingMentions.length, currentGroup?.meta.id, visibleMessages.length, pruneVisibleMentions]);

  const scrollToBottom = useCallback(
    (behavior: ScrollBehavior = 'smooth') => {
      const el = scrollContainerRef.current;
      if (!el) return;
      el.scrollTo({ top: el.scrollHeight, behavior });
      setUnreadBelowCount(0);
      setShowScrollBottom(false);
      isNearBottomRef.current = true;
      window.setTimeout(() => pruneVisibleMentions(), 160);
    },
    [pruneVisibleMentions],
  );

  useEffect(() => {
    const count = visibleMessages.length;
    const prevCount = lastMsgCountRef.current;
    lastMsgCountRef.current = count;
    if (count > prevCount) {
      if (isNearBottomRef.current || prevCount === 0) {
        requestAnimationFrame(() => scrollToBottom(prevCount === 0 ? 'auto' : 'smooth'));
      } else {
        setUnreadBelowCount((n) => n + (count - prevCount));
        setShowScrollBottom(true);
      }
    }
  }, [visibleMessages.length, scrollToBottom]);

  const handleScroll = useCallback(() => {
    const el = scrollContainerRef.current;
    if (!el) return;
    const distFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    const near = distFromBottom < 96;
    isNearBottomRef.current = near;
    setShowScrollBottom((prev) => (prev === !near ? prev : !near));
    if (near) setUnreadBelowCount((prev) => (prev === 0 ? prev : 0));
    if (pendingMentionsCountRef.current > 0 && scrollPruneRafRef.current === null) {
      scrollPruneRafRef.current = requestAnimationFrame(() => {
        scrollPruneRafRef.current = null;
        pruneVisibleMentions();
      });
    }
    if (el.scrollTop < 80 && hasAnyOlderMessages) {
      void loadOlderMessages();
    }
  }, [hasAnyOlderMessages, loadOlderMessages, pruneVisibleMentions]);

  // ===== Select Group (0ms L1/L2 SWR Cache + Immediate Visual Transition + Strict Abort Race Guard) =====
  const handleSelectGroup = useCallback(
    async (g: GroupSummary) => {
      const next = {
        id: g.id,
        remoteHubId: g.remoteHubId || null,
        remoteOrigin: g.remoteOrigin || null,
      };
      const cacheKey = `${next.remoteHubId || 'local'}::${next.id}`;

      // Immediately cancel any previous group fetch so slow old responses can never hijack the UI
      detailAbortRef.current?.abort();

      setActiveTarget(next);
      activeTargetRef.current = next;
      setSelectedTrackId('ALL');
      setVisibleLimit(25);
      setReplyTo(null);
      setPendingAttachments([]);
      setOptimisticMsgs([]);
      setPendingMentions([]);
      setStatusCard(null);
      setGroupLoadError(null);
      setInvites([]);
      setHumanInviteCards([]);
      invitesLoadedKeyRef.current = '';
      lastMsgCountRef.current = 0;
      isNearBottomRef.current = true;
      setMobileView('chat');

      // Clear sidebar unread badge optimistically right away
      setGroups((prev) =>
        prev.map((item) =>
          item.id === g.id && (item.remoteHubId || null) === (g.remoteHubId || null)
            ? { ...item, unreadCount: 0, unreadMentionCount: 0, latestUnreadMention: null }
            : item,
        ),
      );

      const memHit = groupCache.getGroupMem(cacheKey);
      if (memHit) {
        // L1 Cache HIT: 0ms instant switch! Background delta syncs latest messages cleanly.
        setSwitchingGroup(null);
        setCurrentGroup(memHit);
        currentGroupRef.current = memHit;
        await loadGroupDetail(next.id, next.remoteHubId, {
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
          activeTargetRef.current?.id === next.id &&
          (activeTargetRef.current?.remoteHubId || null) === next.remoteHubId &&
          !currentGroupRef.current &&
          detailSeqRef.current === idbCheckSeq
        ) {
          setSwitchingGroup(null);
          setCurrentGroup(idbHit);
          currentGroupRef.current = idbHit;
        }
      });

      await loadGroupDetail(next.id, next.remoteHubId, {
        skipInvites: true,
        isSwitch: true,
      });
    },
    [loadGroupDetail],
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
      target: { id: string; remoteHubId: string | null },
    ) => {
      try {
        const res = await api.sendMessage(target.id, payload, target.remoteHubId);
        if (res?.message) {
          applyPushedMessagesToActiveGroup(target.id, target.remoteHubId, [res.message]);
        } else {
          await loadGroupDetail(target.id, target.remoteHubId, { silent: true, skipInvites: true });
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
      const target = activeTargetRef.current;
      if (!grp || !target) return;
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
      setPendingMentions([]);
      setSending(true);
      isNearBottomRef.current = true;
      requestAnimationFrame(() => scrollToBottom('smooth'));

      try {
        await dispatchMessagePayload(tempId, payload, target);
      } finally {
        setSending(false);
      }
    },
    [dispatchMessagePayload, scrollToBottom],
  );

  const retryPendingMessage = useCallback(
    async (tempId: string) => {
      const target = activeTargetRef.current;
      if (!target) return;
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
        target,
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
      const target = activeTargetRef.current;
      if (!grp || !target) return;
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
            target.id,
            {
              name: file.name || `upload_${Date.now()}.bin`,
              mimeType: file.type || 'application/octet-stream',
              base64Data,
              trackId,
            },
            target.remoteHubId,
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
      const target = activeTargetRef.current;
      if (!target) return;
      try {
        const res = await api.resolveBlocker(target.id, m.id, payload, target.remoteHubId);
        if (res.blocker?.blockerStatus === 'resolved') {
          pushToast(
            payload.action === 'extend' ? '已拍板续批轮次并恢复推进' : '已拍板解决该卡点',
            'success',
          );
        } else {
          pushToast('已暂缓该卡点，待后续确认', 'info');
        }
        await loadGroupDetail(target.id, target.remoteHubId, { skipInvites: true });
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

  // ===== Jump to Message + Highlight Flash (auto-expands window if older) =====
  const jumpToMessage = useCallback(
    (msgId: number) => {
      const scrollAndFlash = () => {
        const el = scrollContainerRef.current?.querySelector(`[data-msg-id="${msgId}"]`) as HTMLElement | null;
        if (!el) return false;
        el.scrollIntoView({ behavior: 'smooth', block: 'center' });
        el.classList.remove('msg-flash');
        void el.offsetWidth;
        el.classList.add('msg-flash');
        return true;
      };
      if (scrollAndFlash()) return;

      // Expand track filter & progressive window if target exists in history
      const allMsgs = currentGroupRef.current?.messages || [];
      const idx = allMsgs.findIndex((m) => m.id === msgId);
      if (idx >= 0) {
        if (selectedTrackIdRef.current !== 'ALL') setSelectedTrackId('ALL');
        const needed = allMsgs.length - idx + 20;
        setVisibleLimit((cur) => Math.max(cur, needed));
        setTimeout(() => {
          if (!scrollAndFlash()) pushToast(`未在当前列表中找到消息 #${msgId}`, 'info');
        }, 120);
      } else if (currentGroupRef.current?.hasMoreMessages && activeTargetRef.current) {
        const tgt = activeTargetRef.current;
        loadGroupDetail(tgt.id, tgt.remoteHubId, { silent: true, skipInvites: true, forceFull: true })
          .then(() => {
            if (selectedTrackIdRef.current !== 'ALL') setSelectedTrackId('ALL');
            setVisibleLimit((cur) => Math.max(cur, (currentGroupRef.current?.messages?.length || 200) + 20));
            setTimeout(() => {
              if (!scrollAndFlash()) pushToast(`未在当前列表中找到消息 #${msgId}`, 'info');
            }, 180);
          })
          .catch(() => pushToast(`未在当前列表中找到消息 #${msgId}`, 'info'));
      } else {
        pushToast(`未在当前列表中找到消息 #${msgId}`, 'info');
      }
    },
    [pushToast, loadGroupDetail],
  );
  jumpToMessageRef.current = jumpToMessage;

  const handleJumpToPendingMention = useCallback(
    (msgId: number) => {
      jumpToMessage(msgId);
      setPendingMentions((prev) => prev.filter((item) => item.msg.id !== msgId));
    },
    [jumpToMessage],
  );

  // ===== Live Browser Tab Title for Unread @Mentions & Unread Counts =====
  useEffect(() => {
    const activeKey = activeTarget
      ? activeTarget.remoteHubId
        ? `${activeTarget.remoteHubId}::${activeTarget.id}`
        : activeTarget.id
      : null;
    let otherMentions = 0;
    let otherUnread = 0;
    for (const g of groups) {
      if (groupCompositeKey(g) === activeKey) continue;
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
  }, [groups, activeTarget, pendingMentions.length]);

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

  const activeOrigin = activeTarget?.remoteOrigin || window.location.origin;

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

  // ===== Auth Screen =====
  if (!authMeta?.authenticated) {
    return (
      <TooltipProvider>
        <ToastStack items={toasts} onDismiss={dismissToast} />
        <AuthScreen
          authMeta={
            authMeta || {
              authenticated: false,
              isOwner: false,
              isInstanceOwner: false,
              canCreateGroup: false,
              role: null,
              memberId: null,
              allowedGroupId: null,
              account: null,
              legacyMemberUpgrade: false,
              needsOwnerAccountSetup: false,
              localBootstrapAvailable: false,
              hasOwnerAccount: false,
              legacyPasscodeEnabled: true,
              configured: true,
            }
          }
          palette={palette}
          onPaletteChange={setPalette}
          onAuthenticated={(opts) => bootstrapSession(opts)}
          onToast={pushToast}
        />
      </TooltipProvider>
    );
  }

  const activeGroupKey = activeTarget
    ? groupCompositeKey({ id: activeTarget.id, remoteHubId: activeTarget.remoteHubId })
    : null;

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
            palette={palette}
            onPaletteChange={setPalette}
            onOpenSettings={() => setSettingsOpen(true)}
            onLogout={async () => {
              await api.logout().catch(() => {});
              pushToast('已安全退出登录', 'info');
              await bootstrapSession();
            }}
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
            palette={palette}
            onPaletteChange={setPalette}
            onOpenSettings={() => setSettingsOpen(true)}
            onLogout={async () => {
              await api.logout().catch(() => {});
              pushToast('已安全退出登录', 'info');
              await bootstrapSession();
            }}
            syncHasConflict={syncHasConflict}
            className="rounded-none border-0"
          />
        </div>

        {/* CENTER STAGE: Floating Apple Liquid Glass Chat Canvas (no nested double backdrop-filter for 60fps scroll) */}
        <main
          data-realtime-transport={realtimeTransport}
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
          {(sseStatus === 'reconnecting' || sseStatus === 'offline') && (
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
                onClick={() => reconnectSseRef.current()}
                className="inline-flex shrink-0 items-center gap-1 rounded-full bg-amber-500/20 hover:bg-amber-500/30 px-2.5 py-0.5 text-[11.5px] font-medium transition-colors cursor-pointer"
              >
                <RefreshCw className="h-3 w-3" />
                立即重连
              </button>
            </div>
          )}

          {currentGroup ? (
            <>
              <ChatHeader
                group={currentGroup}
                selectedTrackId={selectedTrackId}
                onSelectTrack={setSelectedTrackId}
                sidebarOpen={sidebarOpen}
                onToggleSidebar={() => setSidebarOpen((v) => !v)}
                inspectorOpen={inspectorOpen}
                onToggleInspector={() => setInspectorOpen((v) => !v)}
                onMobileBack={() => setMobileView('list')}
                onOpenGroupStatus={() => setGroupStatusOpen(true)}
                onOpenTimeline={() => setTimelineOpen(true)}
                onTogglePause={async () => {
                  if (!activeTarget) return;
                  try {
                    await api.updateGroupMeta(
                      activeTarget.id,
                      { paused: !currentGroup.meta.paused },
                      activeTarget.remoteHubId,
                    );
                    pushToast(currentGroup.meta.paused ? '已恢复群协作' : '已暂停自动唤醒', 'success');
                    await loadGroupDetail(activeTarget.id, activeTarget.remoteHubId);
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
                onDismissAll={() => setPendingMentions([])}
              />

              {/* Messages Stream (in-flow above mobile composer; scrolls behind desktop floating composer dock) */}
              <div
                ref={scrollContainerRef}
                onScroll={handleScroll}
                className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden pt-3 sm:pt-4 pb-3 md:pb-[156px]"
              >
                <div className="mx-auto max-w-[860px]">
                  {visibleMessages.length === 0 ? (
                    <div className="flex flex-col items-center justify-center px-6 py-20 text-center">
                      <div className="flex h-12 w-12 items-center justify-center rounded-2xl bg-[var(--accent-soft)] text-[var(--accent)]">
                        <MessageSquare className="h-6 w-6" />
                      </div>
                      <h3 className="mt-4 text-[16px] font-semibold text-[var(--text-primary)]">
                        {currentGroup.meta.name} 已准备就绪
                      </h3>
                      <p className="mt-1.5 max-w-[360px] text-[13px] text-[var(--text-secondary)] leading-relaxed">
                        发一条消息或 @点名 你的 AI 成员开始协作；也可以先生成 AI 邀请码接入更多会话。
                      </p>
                      <button
                        type="button"
                        onClick={() => setAiInviteOpen(true)}
                        style={{ background: 'var(--cta-bg)', color: 'var(--cta-text)', boxShadow: 'var(--cta-shadow)' }}
                        className="mt-4 inline-flex items-center gap-1.5 rounded-full px-4 py-2 text-[13px] font-medium cursor-pointer"
                      >
                        <Plus className="h-4 w-4" />
                        生成 AI 邀请码
                      </button>
                    </div>
                  ) : (
                    <>
                      {hasAnyOlderMessages && (
                        <div className="mb-3 flex justify-center">
                          <button
                            type="button"
                            onClick={() => void loadOlderMessages()}
                            className="rounded-full border border-[var(--border-hairline)] bg-[var(--bg-subtle)] hover:bg-[var(--bg-hover)] px-3.5 py-1 text-[12px] font-medium text-[var(--text-secondary)] transition-colors cursor-pointer"
                          >
                            {hiddenOlderCount > 0
                              ? `加载更早的消息（还有 ${hiddenOlderCount} 条）`
                              : '加载更早的历史消息'}
                          </button>
                        </div>
                      )}
                      {renderedMessages.map((msg) => {
                        const myId = currentGroup.viewer?.memberId || 'owner';
                        const isMe = msg.memberId === myId;
                        const myDisplayName =
                          memberMap[myId]?.name || authMeta?.account?.profile?.name || '';
                        const isViewerOwner = Boolean(
                          currentGroup.viewer?.isGroupOwner || myId === 'owner',
                        );
                        const mentionKind = isMe
                          ? null
                          : checkMessageMentionsMe(msg, {
                              myMemberId: myId,
                              myName: myDisplayName,
                              isOwner: isViewerOwner,
                            });
                        return (
                          <ChatMessage
                            key={msg._tempId || msg.id}
                            message={msg}
                            groupId={currentGroup.meta.id}
                            remoteHubId={activeTarget?.remoteHubId}
                            isMe={isMe}
                            mentionKind={mentionKind}
                            canManageGroup={Boolean(currentGroup.viewer?.canManageGroup)}
                            senderMember={memberMap[msg.memberId] || null}
                            members={currentGroup.members}
                            readReceipts={currentGroup.state?.readReceipts}
                            expanded={!uiPrefs.autoCollapseLong || expandedMsgIds.has(msg.id)}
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
                        );
                      })}
                    </>
                  )}
                  {currentGroup.liveActivities && currentGroup.liveActivities.length > 0 && (
                    <LiveActivityList
                      activities={currentGroup.liveActivities}
                      memberMap={memberMap}
                      groupId={currentGroup.meta.id}
                      remoteHubId={activeTarget?.remoteHubId}
                      activeTrackFilter={selectedTrackId === 'ALL' ? null : selectedTrackId}
                    />
                  )}
                </div>
              </div>

              {/* Floating Liquid Glass Composer Dock (isolated draft state -> 0 parent re-renders while typing!) */}
              <Composer
                ref={composerRef}
                groupId={currentGroup.meta.id}
                remoteHubId={activeTarget?.remoteHubId}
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
                showScrollBottom={showScrollBottom}
                unreadBelowCount={unreadBelowCount}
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
                        void loadGroupDetail(switchingGroup.id, switchingGroup.remoteHubId || null, {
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
              remoteHubId={activeTarget?.remoteHubId}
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
                if (!activeTarget) return;
                await api.revokeInvite(activeTarget.id, code, activeTarget.remoteHubId);
                pushToast('已吊销该 AI 邀请码', 'success');
                await loadGroupInvites(activeTarget.id, activeTarget.remoteHubId, Boolean(currentGroup.viewer?.canManageGroup), true);
              }}
              onRevokeHumanCard={async (code) => {
                if (!activeTarget) return;
                await api.revokeHumanInviteCard(activeTarget.id, code, activeTarget.remoteHubId);
                pushToast('已吊销该真人邀请卡', 'success');
                await loadGroupInvites(activeTarget.id, activeTarget.remoteHubId, Boolean(currentGroup.viewer?.canManageGroup), true);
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
                  remoteHubId={activeTarget?.remoteHubId}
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
                    if (!activeTarget) return;
                    await api.revokeInvite(activeTarget.id, code, activeTarget.remoteHubId);
                    pushToast('已吊销该 AI 邀请码', 'success');
                    await loadGroupInvites(activeTarget.id, activeTarget.remoteHubId, Boolean(currentGroup.viewer?.canManageGroup), true);
                  }}
                  onRevokeHumanCard={async (code) => {
                    if (!activeTarget) return;
                    await api.revokeHumanInviteCard(activeTarget.id, code, activeTarget.remoteHubId);
                    pushToast('已吊销该真人邀请卡', 'success');
                    await loadGroupInvites(activeTarget.id, activeTarget.remoteHubId, Boolean(currentGroup.viewer?.canManageGroup), true);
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
          remoteHubId={activeTarget?.remoteHubId}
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
        onCompletedAccount={() => bootstrapSession()}
        onToast={pushToast}
      />

      <Suspense fallback={null}>
        {createGroupOpen && (
          <CreateGroupModal
            open={createGroupOpen}
            onOpenChange={setCreateGroupOpen}
            onCreated={async (created) => {
              await loadGroups();
              const next = { id: created.meta.id, remoteHubId: null, remoteOrigin: null };
              setActiveTarget(next);
              activeTargetRef.current = next;
              setSelectedTrackId('ALL');
              setMobileView('chat');
              await loadGroupDetail(created.meta.id, null);
            }}
            onToast={pushToast}
          />
        )}

        {groupStatusOpen && (
          <GroupStatusModal
            open={groupStatusOpen}
            onOpenChange={setGroupStatusOpen}
            group={currentGroup}
            remoteHubId={activeTarget?.remoteHubId}
            taskStates={taskStates}
            onRefresh={async () => {
              await loadGroups();
              if (activeTarget) await loadGroupDetail(activeTarget.id, activeTarget.remoteHubId);
            }}
            onGroupDeleted={async () => {
              if (activeTarget) {
                groupCache.deleteGroup(`${activeTarget.remoteHubId || 'local'}::${activeTarget.id}`);
              }
              const remaining = await loadGroups();
              if (remaining[0]) {
                await handleSelectGroup(remaining[0]);
              } else {
                setActiveTarget(null);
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
            remoteHubId={activeTarget?.remoteHubId}
            onJumpToMessage={jumpToMessage}
          />
        )}

        {Boolean(selectedMemberId) && (
          <MemberDetailModal
            member={selectedMemberId ? memberMap[selectedMemberId] || null : null}
            group={currentGroup}
            remoteHubId={activeTarget?.remoteHubId}
            roles={roles}
            personaPresets={authMeta.personaPresets || []}
            onClose={() => setSelectedMemberId(null)}
            onUpdated={async () => {
              await loadGroups();
              if (activeTarget) await loadGroupDetail(activeTarget.id, activeTarget.remoteHubId);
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
            remoteHubId={activeTarget?.remoteHubId}
            activeOrigin={activeOrigin}
            roles={roles}
            onCreated={async () => {
              if (activeTarget) {
                await loadGroupInvites(activeTarget.id, activeTarget.remoteHubId, Boolean(currentGroup?.viewer?.canManageGroup), true);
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
            remoteHubId={activeTarget?.remoteHubId}
            onCreated={async () => {
              if (activeTarget) {
                await loadGroupInvites(activeTarget.id, activeTarget.remoteHubId, Boolean(currentGroup?.viewer?.canManageGroup), true);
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
            remoteHubId={activeTarget?.remoteHubId}
            activeOrigin={activeOrigin}
            onToast={pushToast}
          />
        )}

        {Boolean(redispatchTarget && currentGroup && activeTarget) && (
          <RedispatchModal
            message={redispatchTarget}
            members={currentGroup!.members}
            groupId={activeTarget!.id}
            remoteHubId={activeTarget!.remoteHubId}
            onClose={() => setRedispatchTarget(null)}
            onDone={() => loadGroupDetail(activeTarget!.id, activeTarget!.remoteHubId)}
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
            onSelectTrack={setSelectedTrackId}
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
            remoteHubsEnabled={remoteHubsEnabled}
            remotes={remotes}
            onRefreshRemotes={async () => {
              await loadRemotes(authMeta);
            }}
            onRefreshAuth={async () => {
              const me = await api.me();
              setAuthMeta(me);
            }}
            onRefreshGroups={async () => {
              await loadGroups();
              if (activeTarget) await loadGroupDetail(activeTarget.id, activeTarget.remoteHubId);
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
