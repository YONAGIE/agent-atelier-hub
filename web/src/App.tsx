import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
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
import { APPLE_EASE, cn, copyToClipboard, fileToBase64, generateClientMessageId } from '@/lib/utils';
import { TooltipProvider } from '@/components/ui/Tooltip';
import { ToastStack, type ToastItem } from '@/components/ui/Toast';
import { AuthScreen } from '@/components/AuthScreen';
import { OnboardingModals } from '@/components/OnboardingModals';
import { Sidebar, groupCompositeKey } from '@/components/Sidebar';
import { ChatHeader } from '@/components/ChatHeader';
import { BlockerBanner } from '@/components/BlockerBanner';
import { ChatMessage } from '@/components/ChatMessage';
import { Composer } from '@/components/Composer';
import { Inspector } from '@/components/Inspector';
import { MemberStatusPopover } from '@/components/MemberStatusPopover';
import { MemberDetailModal } from '@/components/MemberDetailModal';
import { CreateGroupModal, GroupStatusModal, RedispatchModal } from '@/components/GroupModals';
import { AiInviteModal, HumanInviteModal } from '@/components/InviteModals';
import { BridgeModal } from '@/components/BridgeModal';
import { TimelineOverlay } from '@/components/TimelineOverlay';
import { CommandPalette } from '@/components/CommandPalette';
import { SettingsModal, type UiPrefs } from '@/components/SettingsModal';
import {
  MessageContextMenu,
  TextSelectModal,
  type ContextMenuState,
} from '@/components/MessageContextMenu';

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
        soundNotify: Boolean(parsed.soundNotify),
      };
    }
  } catch {
    // Ignore
  }
  return { autoCollapseLong: true, soundNotify: false };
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
  const [draft, setDraft] = useState('');
  const [replyTo, setReplyTo] = useState<HubMessage | null>(null);
  const [pendingAttachments, setPendingAttachments] = useState<AttachmentRecord[]>([]);
  const [uploading, setUploading] = useState(false);
  const [sending, setSending] = useState(false);
  const [optimisticMsgs, setOptimisticMsgs] = useState<HubMessage[]>([]);
  const [expandedMsgIds, setExpandedMsgIds] = useState<Set<number>>(() => new Set());
  const [showScrollBottom, setShowScrollBottom] = useState(false);
  const [unreadBelowCount, setUnreadBelowCount] = useState(0);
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
  const [selectedMember, setSelectedMember] = useState<GroupMember | null>(null);
  const [redispatchTarget, setRedispatchTarget] = useState<HubMessage | null>(null);
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  const [textSelectMessage, setTextSelectMessage] = useState<HubMessage | null>(null);
  const [lightboxSrc, setLightboxSrc] = useState<string | null>(null);
  const [statusCard, setStatusCard] = useState<{ member: GroupMember; rect: DOMRect } | null>(null);
  const [postJoinWelcome, setPostJoinWelcome] = useState<{ groupId: string; groupName: string } | null>(null);

  // ===== Refs =====
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const isNearBottomRef = useRef(true);
  const lastMsgCountRef = useRef(0);
  const activeTargetRef = useRef(activeTarget);
  activeTargetRef.current = activeTarget;

  // ===== Toast helper =====
  const pushToast = useCallback((message: string, tone: 'info' | 'success' | 'error' = 'info') => {
    const id = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    setToasts((prev) => [...prev.slice(-3), { id, message, tone }]);
    setTimeout(() => {
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, 3400);
  }, []);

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

      setGroups(merged);
      return merged;
    },
    [remotes],
  );

  const loadGroupDetail = useCallback(
    async (groupId: string, remoteHubId: string | null = null, opts?: { silent?: boolean }) => {
      try {
        const detail = await api.getGroup(groupId, remoteHubId);
        // Only apply if still focused on this group
        const cur = activeTargetRef.current;
        if (cur && (cur.id !== groupId || cur.remoteHubId !== remoteHubId)) return;

        setCurrentGroup(detail);
        if (detail.roles) setRoles(detail.roles);
        if (detail.taskStates) setTaskStates(detail.taskStates);

        // Clean reconciled optimistic messages
        const persistedClientIds = new Set(
          (detail.messages || []).map((m) => m.clientMessageId).filter(Boolean),
        );
        if (persistedClientIds.size > 0) {
          setOptimisticMsgs((prev) =>
            prev.filter((m) => !m.clientMessageId || !persistedClientIds.has(m.clientMessageId)),
          );
        }

        // Load invites in parallel (best effort)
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

        // Mark latest message read
        const latestMsg = detail.messages?.[detail.messages.length - 1];
        if (latestMsg && latestMsg.id > 0) {
          api.markRead(groupId, latestMsg.id, remoteHubId).catch(() => {});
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

  // ===== Real-time SSE + Polling Fallback =====
  useEffect(() => {
    if (!authMeta?.authenticated) return;
    let closed = false;
    let es: EventSource | null = null;
    let reconnectTimer: number | null = null;
    let pollTimer: number | null = null;
    let backoffMs = 1500;

    const refreshActive = () => {
      loadGroups().catch(() => {});
      const cur = activeTargetRef.current;
      if (cur) {
        loadGroupDetail(cur.id, cur.remoteHubId, { silent: true });
      }
    };

    const connect = () => {
      if (closed) return;
      try {
        es = new EventSource('/api/events');
        es.onopen = () => {
          backoffMs = 1500;
        };
        es.onmessage = (ev) => {
          try {
            const payload = JSON.parse(ev.data || '{}');
            if (payload.kind === 'ping' || payload.type === 'ping') return;
          } catch {
            // Non-JSON keepalive
          }
          refreshActive();
        };
        es.onerror = () => {
          es?.close();
          es = null;
          if (!closed) {
            reconnectTimer = window.setTimeout(connect, backoffMs);
            backoffMs = Math.min(15000, backoffMs * 1.6);
          }
        };
      } catch {
        // Fallback polling will keep it fresh
      }
    };

    connect();
    pollTimer = window.setInterval(refreshActive, 15000);

    return () => {
      closed = true;
      es?.close();
      if (reconnectTimer) window.clearTimeout(reconnectTimer);
      if (pollTimer) window.clearInterval(pollTimer);
    };
  }, [authMeta?.authenticated, loadGroups, loadGroupDetail]);

  // ===== Visible Messages & Auto-Scroll =====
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

  const handleScroll = () => {
    const el = scrollContainerRef.current;
    if (!el) return;
    const distFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    const near = distFromBottom < 96;
    isNearBottomRef.current = near;
    setShowScrollBottom(!near);
    if (near) setUnreadBelowCount(0);
  };

  // ===== Select Group =====
  const handleSelectGroup = async (g: GroupSummary) => {
    const next = {
      id: g.id,
      remoteHubId: g.remoteHubId || null,
      remoteOrigin: g.remoteOrigin || null,
    };
    setActiveTarget(next);
    activeTargetRef.current = next;
    setSelectedTrackId('ALL');
    setReplyTo(null);
    setPendingAttachments([]);
    setOptimisticMsgs([]);
    lastMsgCountRef.current = 0;
    setMobileView('chat');
    await loadGroupDetail(next.id, next.remoteHubId);
  };

  // ===== Send / Retry / Dismiss Optimistic Message =====
  const dispatchMessagePayload = async (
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
      await loadGroupDetail(target.id, target.remoteHubId, { silent: true });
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
  };

  const handleSend = async () => {
    if (!currentGroup || !activeTarget) return;
    const content = draft.trim();
    if (!content && pendingAttachments.length === 0) return;

    const clientMessageId = generateClientMessageId();
    const tempId = clientMessageId;
    const trackId = selectedTrackId !== 'ALL' ? selectedTrackId : currentGroup.state?.tracks?.[0]?.id || null;
    const myId = currentGroup.viewer?.memberId || 'owner';
    const meMem = currentGroup.members.find((m) => m.memberId === myId);

    const payload = {
      content: content || (pendingAttachments.length ? '（发送了附件）' : ''),
      trackId,
      replyToId: replyTo?.id || null,
      attachmentIds: pendingAttachments.map((a) => a.id),
      clientMessageId,
    };

    const optimistic: HubMessage = {
      id: -Date.now(),
      clientMessageId,
      memberId: myId,
      senderName: meMem?.name || authMeta?.account?.profile?.name || '我',
      senderAvatar: meMem?.avatar || authMeta?.account?.profile?.avatar || null,
      type: 'chat',
      content: payload.content,
      trackId,
      replyTo: replyTo
        ? { id: replyTo.id, senderName: replyTo.senderName, content: replyTo.content }
        : null,
      attachments: [...pendingAttachments],
      createdAt: new Date().toISOString(),
      _pending: true,
      _tempId: tempId,
      _rawPayload: payload,
    };

    setOptimisticMsgs((prev) => [...prev, optimistic]);
    setDraft('');
    setReplyTo(null);
    setPendingAttachments([]);
    setSending(true);
    isNearBottomRef.current = true;
    requestAnimationFrame(() => scrollToBottom('smooth'));

    try {
      await dispatchMessagePayload(tempId, payload, activeTarget);
    } finally {
      setSending(false);
    }
  };

  const retryPendingMessage = async (tempId: string) => {
    if (!activeTarget) return;
    const found = optimisticMsgs.find((m) => m._tempId === tempId);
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
      activeTarget,
    );
  };

  const dismissPendingMessage = (tempId: string) => {
    setOptimisticMsgs((prev) => prev.filter((m) => m._tempId !== tempId));
  };

  // ===== Upload Attachments =====
  const handleUploadFiles = async (files: FileList | File[]) => {
    if (!currentGroup || !activeTarget) return;
    const list = Array.from(files);
    if (list.length === 0) return;
    setUploading(true);
    try {
      const trackId = selectedTrackId !== 'ALL' ? selectedTrackId : currentGroup.state?.tracks?.[0]?.id || null;
      for (const file of list) {
        if (file.size > 12 * 1024 * 1024) {
          pushToast(`${file.name} 超过 12MB 限制`, 'error');
          continue;
        }
        const contentBase64 = await fileToBase64(file);
        const { attachment } = await api.uploadAttachment(
          activeTarget.id,
          {
            name: file.name || `upload_${Date.now()}.bin`,
            mimeType: file.type || 'application/octet-stream',
            contentBase64,
            trackId,
          },
          activeTarget.remoteHubId,
        );
        setPendingAttachments((prev) => [...prev, attachment]);
      }
      pushToast(`已上传 ${list.length} 个附件，发送消息时附带`, 'success');
    } catch (err) {
      pushToast(err instanceof Error ? err.message : '附件上传失败', 'error');
    } finally {
      setUploading(false);
    }
  };

  // ===== Jump to Message + Highlight Flash =====
  const jumpToMessage = (msgId: number) => {
    const el = scrollContainerRef.current?.querySelector(`[data-msg-id="${msgId}"]`) as HTMLElement | null;
    if (!el) {
      if (selectedTrackId !== 'ALL') {
        setSelectedTrackId('ALL');
        setTimeout(() => jumpToMessage(msgId), 120);
      } else {
        pushToast(`未在当前列表中找到消息 #${msgId}`, 'info');
      }
      return;
    }
    el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    el.classList.remove('msg-flash');
    void el.offsetWidth;
    el.classList.add('msg-flash');
  };

  // ===== Mention Helper =====
  const handleMentionMember = (name: string) => {
    setDraft((prev) => {
      const needsSpace = prev.length > 0 && !prev.endsWith(' ');
      return `${prev}${needsSpace ? ' ' : ''}@${name} `;
    });
    requestAnimationFrame(() => textareaRef.current?.focus());
  };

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
  const openBlockers = (currentGroup?.openBlockers || []).filter(
    (b) => selectedTrackId === 'ALL' || !b.trackId || b.trackId === selectedTrackId,
  );
  const memberMap = Object.fromEntries((currentGroup?.members || []).map((m) => [m.memberId, m]));

  return (
    <TooltipProvider>
      <ToastStack items={toasts} onDismiss={dismissToast} />

      {/* Main Floating Apple Liquid Glass 3-Panel Shell */}
      <div className="relative flex h-dvh w-full overflow-hidden md:p-[10px] md:gap-0">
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
            'md:hidden fixed inset-0 z-10 transition-opacity duration-200',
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

        {/* CENTER STAGE: Floating Apple Liquid Glass Chat Canvas */}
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
            'relative flex min-w-0 flex-1 flex-col overflow-hidden',
            'bg-[var(--bg-canvas-solid)] md:bg-[var(--bg-canvas)] md:apple-glass md:rounded-[22px] md:border md:border-[var(--glass-rim)]',
            mobileView === 'list' ? 'hidden md:flex' : 'flex fixed inset-0 z-20 md:relative md:inset-auto',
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

              {/* Messages Stream (scrolls smoothly behind top header & floating bottom composer dock!) */}
              <div
                ref={scrollContainerRef}
                onScroll={handleScroll}
                className="min-h-0 flex-1 overflow-y-auto pt-4 pb-[156px]"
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
                    visibleMessages.map((msg) => {
                      const myId = currentGroup.viewer?.memberId || 'owner';
                      const isMe = msg.memberId === myId;
                      return (
                        <ChatMessage
                          key={msg._tempId || msg.id}
                          message={msg}
                          groupId={currentGroup.meta.id}
                          remoteHubId={activeTarget?.remoteHubId}
                          isMe={isMe}
                          canManageGroup={Boolean(currentGroup.viewer?.canManageGroup)}
                          senderMember={memberMap[msg.memberId] || null}
                          members={currentGroup.members}
                          readReceipts={currentGroup.state?.readReceipts}
                          expanded={!uiPrefs.autoCollapseLong || expandedMsgIds.has(msg.id)}
                          onToggleExpand={(id) => {
                            setExpandedMsgIds((prev) => {
                              const next = new Set(prev);
                              if (next.has(id)) next.delete(id);
                              else next.add(id);
                              return next;
                            });
                          }}
                          onJumpToMessage={jumpToMessage}
                          onOpenContextMenu={(m, x, y, selectedText) => {
                            setContextMenu({ message: m, x, y, selectedText });
                          }}
                          onResolveBlocker={async (m, payload) => {
                            if (!activeTarget) return;
                            try {
                              await api.resolveBlocker(activeTarget.id, m.id, payload, activeTarget.remoteHubId);
                              pushToast('已拍板解决该卡点', 'success');
                              await loadGroupDetail(activeTarget.id, activeTarget.remoteHubId);
                            } catch (err) {
                              pushToast(err instanceof Error ? err.message : '拍板失败', 'error');
                            }
                          }}
                          onRetryPending={retryPendingMessage}
                          onDismissPending={dismissPendingMessage}
                          onOpenLightbox={(src) => setLightboxSrc(src)}
                          onAvatarClick={(mem, anchorEl) => {
                            setStatusCard({ member: mem, rect: anchorEl.getBoundingClientRect() });
                          }}
                          onToast={pushToast}
                        />
                      );
                    })
                  )}
                </div>
              </div>

              {/* Floating Liquid Glass Composer Dock */}
              <Composer
                groupId={currentGroup.meta.id}
                remoteHubId={activeTarget?.remoteHubId}
                value={draft}
                onChange={setDraft}
                onSend={handleSend}
                sending={sending}
                disabled={false}
                replyTo={replyTo}
                onCancelReply={() => setReplyTo(null)}
                pendingAttachments={pendingAttachments}
                onUploadFiles={handleUploadFiles}
                onRemoveAttachment={(id) => setPendingAttachments((prev) => prev.filter((a) => a.id !== id))}
                uploading={uploading}
                members={currentGroup.members}
                showScrollBottom={showScrollBottom}
                unreadBelowCount={unreadBelowCount}
                onScrollToBottom={() => scrollToBottom('smooth')}
                textareaRef={textareaRef}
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
              onSelectMember={setSelectedMember}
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
                    setSelectedMember(m);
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

      {/* Pure Read-Only Avatar Status Popover */}
      {currentGroup && (
        <MemberStatusPopover
          member={statusCard?.member || null}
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

      <CreateGroupModal
        open={createGroupOpen}
        onOpenChange={setCreateGroupOpen}
        onCreated={async (created) => {
          await loadGroups();
          const next = { id: created.meta.id, remoteHubId: null, remoteOrigin: null };
          setActiveTarget(next);
          activeTargetRef.current = next;
          setCurrentGroup(created);
          setSelectedTrackId('ALL');
          setMobileView('chat');
        }}
        onToast={pushToast}
      />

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

      <TimelineOverlay
        open={timelineOpen}
        onOpenChange={setTimelineOpen}
        group={currentGroup}
        onJumpToMessage={jumpToMessage}
      />

      <MemberDetailModal
        member={selectedMember}
        group={currentGroup}
        remoteHubId={activeTarget?.remoteHubId}
        roles={roles}
        personaPresets={authMeta.personaPresets || []}
        onClose={() => setSelectedMember(null)}
        onUpdated={async () => {
          await loadGroups();
          if (activeTarget) await loadGroupDetail(activeTarget.id, activeTarget.remoteHubId);
        }}
        onOpenBridge={() => setBridgeOpen(true)}
        onToast={pushToast}
      />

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

      <BridgeModal
        open={bridgeOpen}
        onOpenChange={setBridgeOpen}
        group={currentGroup}
        remoteHubId={activeTarget?.remoteHubId}
        activeOrigin={activeOrigin}
        onToast={pushToast}
      />

      {currentGroup && activeTarget && (
        <RedispatchModal
          message={redispatchTarget}
          members={currentGroup.members}
          groupId={activeTarget.id}
          remoteHubId={activeTarget.remoteHubId}
          onClose={() => setRedispatchTarget(null)}
          onDone={() => loadGroupDetail(activeTarget.id, activeTarget.remoteHubId)}
          onToast={pushToast}
        />
      )}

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

      {/* Message Right-Click / Touch Long-Press Context Menu & Free Text Selection Modal */}
      <MessageContextMenu
        state={contextMenu}
        canManageGroup={Boolean(currentGroup?.viewer?.canManageGroup)}
        onClose={() => setContextMenu(null)}
        onReply={(m) => {
          setReplyTo(m);
          requestAnimationFrame(() => textareaRef.current?.focus());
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
