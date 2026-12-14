import React, { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { MessageSquare, Plus, Sparkles, Upload, X } from 'lucide-react';
import type {
  AiInviteRecord,
  AttachmentRecord,
  AuthMeResponse,
  GroupDetail,
  GroupMember,
  GroupSummary,
  HubMessage,
  HumanInviteCardRecord,
  PaletteMode,
  RemoteHubEntry,
  RoleMeta,
  TaskStateMeta,
} from '@/types/hub';
import { api } from '@/api/client';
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
  const [selectedTrackId, setSelectedTrackId] = useState<string>('ALL');
  const [invites, setInvites] = useState<AiInviteRecord[]>([]);
  const [humanInviteCards, setHumanInviteCards] = useState<HumanInviteCardRecord[]>([]);

  // ===== Chat & Composer State =====
  const [replyTo, setReplyTo] = useState<HubMessage | null>(null);
  const [pendingAttachments, setPendingAttachments] = useState<AttachmentRecord[]>([]);
  const [uploading, setUploading] = useState(false);
  const [sending, setSending] = useState(false);
  const [optimisticMsgs, setOptimisticMsgs] = useState<HubMessage[]>([]);
  const [visibleLimit, setVisibleLimit] = useState(60);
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
      return merged;
    },
    [remotes, pushToast],
  );

  const loadGroupDetail = useCallback(
    async (
      groupId: string,
      remoteHubId: string | null = null,
      opts?: { silent?: boolean; skipInvites?: boolean; forceFull?: boolean },
    ) => {
      try {
        const prevGroup = currentGroupRef.current;
        const prevTarget = activeTargetRef.current;
        const sameGroupLoaded =
          Boolean(prevGroup) &&
          prevGroup!.meta.id === groupId &&
          (prevTarget?.remoteHubId || null) === (remoteHubId || null);
        const prevMsgs = sameGroupLoaded ? prevGroup!.messages || [] : [];
        const prevMaxId = prevMsgs.length > 0 ? prevMsgs[prevMsgs.length - 1].id : 0;
        const useDelta = sameGroupLoaded && !opts?.forceFull && prevMaxId > 0;

        const detail = await api.getGroup(
          groupId,
          remoteHubId,
          useDelta
            ? { afterId: prevMaxId, lite: true }
            : opts?.forceFull
              ? { lite: true }
              : { limit: 60, lite: true },
        );
        // Only apply if still focused on this group
        const cur = activeTargetRef.current;
        if (cur && (cur.id !== groupId || cur.remoteHubId !== remoteHubId)) return;

        let mergedMessages: HubMessage[];
        let nextHasMore = Boolean(detail.hasMoreMessages);
        let nextOldestId = detail.oldestMessageId ?? null;

        if (detail.incremental && sameGroupLoaded && currentGroupRef.current?.meta.id === groupId) {
          const baseList = currentGroupRef.current.messages || [];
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
          nextHasMore = Boolean(currentGroupRef.current.hasMoreMessages);
          nextOldestId = currentGroupRef.current.oldestMessageId ?? (combined[0]?.id ?? null);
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

        setCurrentGroup(mergedDetail);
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

        // Load invites only when needed (skip on routine message/read SSE ticks)
        if (!opts?.skipInvites) {
          api
            .listInvites(groupId, remoteHubId)
            .then((r) => setInvites(r.invites || []))
            .catch(() => setInvites([]));
          if (detail.viewer?.canManageGroup) {
            api
              .listHumanInviteCards(groupId, remoteHubId)
              .then((r) => setHumanInviteCards(r.cards || []))
              .catch(() => setHumanInviteCards([]));
          } else {
            setHumanInviteCards([]);
          }
        }

        // Track @mentions targeting current human user in the active group
        const msgs = mergedMessages;
        const latestMsg = msgs[msgs.length - 1];
        const maxId = Math.max(latestMsg?.id || 0, detail.latestMessageId || 0);
        const groupKey = `${remoteHubId || 'local'}::${groupId}`;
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
            setPendingMentions((prev) => {
              const seenIds = new Set(prev.map((item) => item.msg.id));
              const mergedHits = [...prev];
              for (const h of newHits) {
                if (!seenIds.has(h.msg.id)) mergedHits.push(h);
              }
              return mergedHits;
            });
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
        if (!opts?.silent) {
          pushToast(err instanceof Error ? err.message : '加载群组详情失败', 'error');
        }
      }
    },
    [pushToast],
  );

  const bootstrapSession = useCallback(
    async (opts?: { joinedGroupId?: string; joinedGroupName?: string; showInviteStep?: boolean }) => {
      try {
        const me = await api.me();
        setAuthMeta(me);
        if (me.roles) setRoles(me.roles);
        if (me.taskStates) setTaskStates(me.taskStates);

        if (me.authenticated) {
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
            await loadGroupDetail(nextTarget.id, nextTarget.remoteHubId);
            if (opts?.joinedGroupId) {
              setMobileView('chat');
            }
          } else {
            setActiveTarget(null);
            setCurrentGroup(null);
          }

          if (opts?.showInviteStep && opts.joinedGroupId) {
            setPostJoinWelcome({
              groupId: opts.joinedGroupId,
              groupName: opts.joinedGroupName || targetGroup?.name || '',
            });
          }
        } else {
          setGroups([]);
          setCurrentGroup(null);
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

  // ===== Real-time SSE (`event: hub_update`) + Safety Poll + Visibility/Focus Catch-up =====
  useEffect(() => {
    if (!authMeta?.authenticated) return;
    const SAFETY_POLL_TICK_MS = 3500;
    const SAFETY_LOCAL_STREAM_MS = 15000;
    const BATCH_MS = 120;

    let closed = false;
    let es: EventSource | null = null;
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
    let lastDetailAt = Date.now();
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
        lastDetailAt = Date.now();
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

    const handleIncomingEvent = (ev: MessageEvent) => {
      if (closed || document.hidden) return;
      let payload: { kind?: string; type?: string; groupId?: string } = {};
      try {
        payload = JSON.parse(ev.data || '{}');
      } catch {
        return;
      }
      const kind = payload.kind || payload.type || '';
      if (kind === 'ping' || kind === 'connected') return;
      const cur = activeTargetRef.current;
      const isRemote = Boolean(cur?.remoteHubId);
      const touchesCurrent =
        Boolean(cur) && !isRemote && (!payload.groupId || payload.groupId === '*' || payload.groupId === cur?.id);
      const touchesInvites =
        kind.includes('member') || kind.includes('invite') || kind.includes('meta');
      const touchesGroups = kind !== 'read_updated';
      scheduleRefresh({ detail: touchesCurrent, groups: touchesGroups, invites: touchesInvites });
    };

    const closeStream = () => {
      if (reconnectTimer !== null) {
        window.clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      if (es) {
        try {
          es.close();
        } catch {
          // Ignore
        }
        es = null;
      }
    };

    const connect = () => {
      if (closed || document.hidden || es) return;
      try {
        const nextEs = new EventSource('/api/events');
        nextEs.addEventListener('open', () => {
          if (es !== nextEs) return;
          backoffMs = 1500;
          if (needsCatchup) {
            needsCatchup = false;
            scheduleRefresh({ detail: true, groups: true, invites: false });
          }
        });
        // Backend (Node & Cloudflare Workers) broadcasts named `event: hub_update` frames
        nextEs.addEventListener('hub_update', handleIncomingEvent as EventListener);
        // Keep unnamed `message` handler as forward-compatible fallback
        nextEs.onmessage = handleIncomingEvent;
        nextEs.onerror = () => {
          if (es !== nextEs) return;
          nextEs.close();
          es = null;
          needsCatchup = true;
          if (!closed && !document.hidden) {
            reconnectTimer = window.setTimeout(() => {
              reconnectTimer = null;
              connect();
            }, backoffMs);
            backoffMs = Math.min(12000, Math.round(backoffMs * 1.6));
          }
        };
        es = nextEs;
      } catch {
        needsCatchup = true;
      }
    };

    const safetyPoll = (force = false) => {
      if (closed) return;
      const now = Date.now();
      if (document.hidden) {
        // Lightweight background poll every 15s so document.title & desktop @mention alerts stay live in background tabs
        if (!groupsBusy && now - lastGroupsAt >= SAFETY_LOCAL_STREAM_MS) {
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
      const hasLocalStream = !isRemote && es?.readyState === EventSource.OPEN;
      const interval = hasLocalStream ? SAFETY_LOCAL_STREAM_MS : SAFETY_POLL_TICK_MS;
      const detailInterval = force ? BATCH_MS : interval;
      const groupsInterval = force ? BATCH_MS : cur ? interval * (hasLocalStream ? 2 : 3) : interval;
      const detailDue = Boolean(cur) && now - lastDetailAt >= detailInterval;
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
        connect();
        safetyPoll(true);
      }
    };

    const onFocusOrOnline = () => {
      if (!document.hidden) {
        connect();
        safetyPoll(true);
      }
    };

    connect();
    pollTimer = window.setInterval(() => safetyPoll(false), SAFETY_POLL_TICK_MS);
    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('focus', onFocusOrOnline);
    window.addEventListener('online', onFocusOrOnline);
    window.addEventListener('pagehide', closeStream);

    return () => {
      closed = true;
      closeStream();
      if (debounceTimer !== null) window.clearTimeout(debounceTimer);
      if (pollTimer !== null) window.clearInterval(pollTimer);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('focus', onFocusOrOnline);
      window.removeEventListener('online', onFocusOrOnline);
      window.removeEventListener('pagehide', closeStream);
    };
  }, [authMeta?.authenticated, loadGroups, loadGroupDetail]);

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

  const scrollToBottom = useCallback((behavior: ScrollBehavior = 'smooth') => {
    const el = scrollContainerRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior });
    setUnreadBelowCount(0);
    setShowScrollBottom(false);
    isNearBottomRef.current = true;
  }, []);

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
    if (el.scrollTop < 80 && hasAnyOlderMessages) {
      void loadOlderMessages();
    }
  }, [hasAnyOlderMessages, loadOlderMessages]);

  // ===== Select Group =====
  const handleSelectGroup = useCallback(
    async (g: GroupSummary) => {
      const next = {
        id: g.id,
        remoteHubId: g.remoteHubId || null,
        remoteOrigin: g.remoteOrigin || null,
      };
      setActiveTarget(next);
      activeTargetRef.current = next;
      setSelectedTrackId('ALL');
      setVisibleLimit(60);
      setReplyTo(null);
      setPendingAttachments([]);
      setOptimisticMsgs([]);
      setPendingMentions([]);
      lastMsgCountRef.current = 0;
      isNearBottomRef.current = true;
      setMobileView('chat');
      await loadGroupDetail(next.id, next.remoteHubId);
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
        await api.sendMessage(target.id, payload, target.remoteHubId);
        await loadGroupDetail(target.id, target.remoteHubId, { silent: true, skipInvites: true });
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
    [loadGroupDetail, pushToast],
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
                await loadGroupDetail(activeTarget.id, activeTarget.remoteHubId);
              }}
              onRevokeHumanCard={async (code) => {
                if (!activeTarget) return;
                await api.revokeHumanInviteCard(activeTarget.id, code, activeTarget.remoteHubId);
                pushToast('已吊销该真人邀请卡', 'success');
                await loadGroupDetail(activeTarget.id, activeTarget.remoteHubId);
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
                    await loadGroupDetail(activeTarget.id, activeTarget.remoteHubId);
                  }}
                  onRevokeHumanCard={async (code) => {
                    if (!activeTarget) return;
                    await api.revokeHumanInviteCard(activeTarget.id, code, activeTarget.remoteHubId);
                    pushToast('已吊销该真人邀请卡', 'success');
                    await loadGroupDetail(activeTarget.id, activeTarget.remoteHubId);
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
              const remaining = await loadGroups();
              if (remaining[0]) {
                await handleSelectGroup(remaining[0]);
              } else {
                setActiveTarget(null);
                setCurrentGroup(null);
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
              if (activeTarget) await loadGroupDetail(activeTarget.id, activeTarget.remoteHubId);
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
              if (activeTarget) await loadGroupDetail(activeTarget.id, activeTarget.remoteHubId);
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
