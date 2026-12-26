import { useCallback, useEffect, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { Upload } from 'lucide-react';
import type { GroupDetail, GroupMember, GroupSummary, HubMessage } from '@/types/hub';
import { api } from '@/api/client';
import { cn } from '@/lib/utils';
import { useHubStore } from '@/store/useHubStore';
import { useWorkspaceLayout } from '@/hooks/useWorkspaceLayout';
import { useToastQueue } from '@/hooks/useToastQueue';
import { useGroupsWorkspace } from '@/features/groups/useGroupsWorkspace';
import { useGroupMessages } from '@/features/messages/useGroupMessages';
import { useMentionAlerts } from '@/features/mentions/useMentionAlerts';
import { useRealtimeSync } from '@/features/realtime/useRealtimeSync';
import { TooltipProvider } from '@/components/ui/Tooltip';
import { ToastStack } from '@/components/ui/Toast';
import { AuthScreen } from '@/components/AuthScreen';
import { SidebarPanel } from '@/components/SidebarPanel';
import { ChatHeader } from '@/components/ChatHeader';
import { BlockerBanner } from '@/components/BlockerBanner';
import { MentionBanner } from '@/components/MentionBanner';
import { ChatMessageList, type ChatMessageListHandle } from '@/components/ChatMessageList';
import { Composer, type ComposerHandle } from '@/components/Composer';
import { InspectorPanel } from '@/components/InspectorPanel';
import { BootErrorScreen, BootSplash, RealtimeStatusBar } from '@/components/AppStatusScreens';
import { EmptyWorkspaceStage, SwitchingGroupStage } from '@/components/SwitchingGroupStage';
import { WorkspaceModals, useWorkspaceModalState } from '@/components/WorkspaceModals';

export function App() {
  const layout = useWorkspaceLayout();
  const modals = useWorkspaceModalState();
  const { toasts, pushToast, dismissToast } = useToastQueue();
  const [groupQuery, setGroupQuery] = useState('');
  const [dragOverStage, setDragOverStage] = useState(false);

  const mainStageRef = useRef<HTMLElement>(null);
  const chatListRef = useRef<ChatMessageListHandle>(null);
  const composerRef = useRef<ComposerHandle>(null);
  const invitePanelOpenRef = useRef(false);
  invitePanelOpenRef.current = Boolean(layout.inspectorOpen || modals.aiInviteOpen || modals.humanInviteOpen);

  // Ref bridges connecting Workspace <-> Messages <-> Mentions without circular dependencies
  const bridgesRef = useRef({
    syncGroupListMentions: (_list: GroupSummary[]) => {},
    syncDetailMentions: (_d: GroupDetail, _maxId: number) => {},
    syncPushedMentions: (_g: GroupDetail, _added: HubMessage[], _maxId: number) => {},
    markSeenGroupMention: (_gid: string, _maxId: number) => {},
    dismissAllMentions: () => {},
    reconcileOptimistic: (_msgs: HubMessage[]) => {},
    resetMessagesSwitch: () => {},
    resetMentionsSwitch: () => {},
    resetFirstItemIndex: () => {},
  });
  const selectGroupRef = useRef<(g: GroupSummary) => Promise<void>>(async () => {});
  const jumpToMessageRef = useRef<(msgId: number) => void>(() => {});

  const onSyncGroupListMentions = useCallback((l: GroupSummary[]) => bridgesRef.current.syncGroupListMentions(l), []);
  const onSyncDetailMentions = useCallback((d: GroupDetail, maxId: number) => bridgesRef.current.syncDetailMentions(d, maxId), []);
  const onSyncPushedMentions = useCallback((g: GroupDetail, added: HubMessage[], maxId: number) => bridgesRef.current.syncPushedMentions(g, added, maxId), []);
  const onMarkSeenGroupMention = useCallback((gid: string, maxId: number) => bridgesRef.current.markSeenGroupMention(gid, maxId), []);
  const onDismissAllMentions = useCallback(() => bridgesRef.current.dismissAllMentions(), []);
  const onReconcileOptimistic = useCallback((msgs: HubMessage[]) => bridgesRef.current.reconcileOptimistic(msgs), []);
  const onResetFirstItemIndex = useCallback(() => bridgesRef.current.resetFirstItemIndex(), []);
  const onEnterMobileChat = useCallback(() => layout.setMobileView('chat'), [layout.setMobileView]);
  const onResetBeforeSwitch = useCallback(() => {
    bridgesRef.current.resetMessagesSwitch();
    bridgesRef.current.resetMentionsSwitch();
    modals.setStatusCard(null);
  }, [modals.setStatusCard]);

  const workspace = useGroupsWorkspace({
    invitePanelOpenRef,
    onSyncGroupListMentions,
    onSyncDetailMentions,
    onReconcileOptimistic,
    onResetBeforeSwitch,
    onResetFirstItemIndex,
    onEnterMobileChat,
    pushToast,
  });
  selectGroupRef.current = workspace.handleSelectGroup;

  useEffect(() => {
    const { activeGroupId, currentGroup, loadGroupInvites } = workspace;
    if (!activeGroupId || !currentGroup || currentGroup.meta.id !== activeGroupId) return;
    if (!layout.inspectorOpen && !modals.aiInviteOpen && !modals.humanInviteOpen) return;
    void loadGroupInvites(activeGroupId, Boolean(currentGroup.viewer?.canManageGroup));
  }, [
    layout.inspectorOpen,
    modals.aiInviteOpen,
    modals.humanInviteOpen,
    workspace.activeGroupId,
    workspace.currentGroup?.meta.id,
    workspace.currentGroup?.viewer?.canManageGroup,
    workspace.loadGroupInvites,
  ]);

  const messages = useGroupMessages({
    activeGroupIdRef: workspace.activeGroupIdRef,
    currentGroup: workspace.currentGroup,
    currentGroupRef: workspace.currentGroupRef,
    authMetaRef: workspace.authMetaRef,
    lastDetailAtRef: workspace.lastDetailAtRef,
    queueRead: workspace.queueRead,
    chatListRef,
    setActiveGroupCache: workspace.setActiveGroupCache,
    mutateGroupsCache: workspace.mutateGroupsCache,
    loadGroupDetail: workspace.loadGroupDetail,
    loadGroups: workspace.loadGroups,
    onSyncPushedMentions,
    onMarkSeenGroupMention,
    onDismissAllMentions,
    pushToast,
  });
  bridgesRef.current.reconcileOptimistic = messages.reconcileOptimisticMessages;
  bridgesRef.current.resetMessagesSwitch = messages.resetMessagesForGroupSwitch;
  bridgesRef.current.resetFirstItemIndex = messages.resetFirstItemIndex;
  jumpToMessageRef.current = messages.jumpToMessage;

  const mentions = useMentionAlerts({
    groups: workspace.groups,
    activeGroupId: workspace.activeGroupId,
    activeGroupIdRef: workspace.activeGroupIdRef,
    visibleMessagesLength: messages.visibleMessages.length,
    visibleMessagesRef: messages.visibleMessagesRef,
    authMetaRef: workspace.authMetaRef,
    uiPrefsRef: layout.uiPrefsRef,
    isNearBottomRef: messages.isNearBottomRef,
    selectGroupRef,
    jumpToMessageRef,
    pushToast,
  });
  bridgesRef.current.syncGroupListMentions = mentions.syncGroupListMentions;
  bridgesRef.current.syncDetailMentions = mentions.syncDetailMentions;
  bridgesRef.current.syncPushedMentions = mentions.syncPushedMentions;
  bridgesRef.current.markSeenGroupMention = mentions.markSeenGroupMention;
  bridgesRef.current.dismissAllMentions = mentions.dismissAllMentions;
  bridgesRef.current.resetMentionsSwitch = mentions.resetMentionsForGroupSwitch;

  const { reconnectStream } = useRealtimeSync({
    authenticated: Boolean(workspace.authMeta?.authenticated),
    quotaResetAt: workspace.quotaResetAt,
    onSyncGroupListMentions,
    currentGroupRef: workspace.currentGroupRef,
    booting: workspace.booting,
    activeGroupId: workspace.activeGroupId,
    activeGroupIdRef: workspace.activeGroupIdRef,
    lastDetailAtRef: workspace.lastDetailAtRef,
    mainStageRef,
    loadGroups: workspace.loadGroups,
    invalidateRestoredGroups: workspace.invalidateRestoredGroups,
    onSessionEnded: workspace.endSession,
    loadGroupDetail: workspace.loadGroupDetail,
    applyPushedMessagesToActiveGroup: messages.applyPushedMessagesToActiveGroup,
    mutateGroupsCache: workspace.mutateGroupsCache,
  });

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        if (workspace.authMeta?.authenticated) modals.setCommandOpen((o) => !o);
      } else if (e.key === 'Escape' && modals.lightboxSrc) {
        modals.setLightboxSrc(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [workspace.authMeta?.authenticated, modals.lightboxSrc, modals.setCommandOpen, modals.setLightboxSrc]);

  const handleOpenContextMenu = useCallback(
    (m: HubMessage, x: number, y: number, selectedText?: string) => modals.setContextMenu({ message: m, x, y, selectedText }),
    [modals.setContextMenu],
  );
  const handleAvatarClick = useCallback(
    (mem: GroupMember, anchorEl: HTMLElement) => modals.setStatusCard({ memberId: mem.memberId, rect: anchorEl.getBoundingClientRect() }),
    [modals.setStatusCard],
  );
  const handleMentionMember = useCallback((name: string) => composerRef.current?.insertMention(name), []);
  const handleAvatarLongPress = useCallback(
    (mem: GroupMember) => {
      if (!mem?.name) return;
      composerRef.current?.insertMention(mem.name);
      pushToast(`已 @${mem.name}`, 'info', { durationMs: 1400 });
    },
    [pushToast],
  );
  const handleOpenAiInvite = useCallback(() => modals.setAiInviteOpen(true), [modals.setAiInviteOpen]);
  const handleOpenCreateGroup = useCallback(() => modals.setCreateGroupOpen(true), [modals.setCreateGroupOpen]);
  const handleOpenSettings = useCallback(() => modals.setSettingsOpen(true), [modals.setSettingsOpen]);

  const handleRevokeAiInvite = useCallback(
    async (code: string) => {
      const gid = workspace.activeGroupIdRef.current;
      if (!gid) return;
      await api.revokeInvite(gid, code);
      pushToast('已吊销该 AI 邀请码', 'success');
      await workspace.loadGroupInvites(gid, Boolean(workspace.currentGroupRef.current?.viewer?.canManageGroup), true);
    },
    [workspace.activeGroupIdRef, workspace.currentGroupRef, workspace.loadGroupInvites, pushToast],
  );

  const handleRevokeHumanCard = useCallback(
    async (code: string) => {
      const gid = workspace.activeGroupIdRef.current;
      if (!gid) return;
      await api.revokeHumanInviteCard(gid, code);
      pushToast('已吊销该真人邀请卡', 'success');
      await workspace.loadGroupInvites(gid, Boolean(workspace.currentGroupRef.current?.viewer?.canManageGroup), true);
    },
    [workspace.activeGroupIdRef, workspace.currentGroupRef, workspace.loadGroupInvites, pushToast],
  );

  if (workspace.booting) return <BootSplash />;
  if (!workspace.authMeta) {
    return (
      <BootErrorScreen
        toasts={toasts}
        onDismissToast={dismissToast}
        bootError={workspace.bootError}
        bootRetrying={workspace.bootRetrying}
        onRetry={() => void workspace.bootstrapSession({ manualRetry: true })}
      />
    );
  }
  if (!workspace.authMeta.authenticated) {
    return (
      <TooltipProvider>
        <ToastStack items={toasts} onDismiss={dismissToast} />
        <AuthScreen
          authMeta={workspace.authMeta}
          palette={layout.palette}
          onPaletteChange={layout.setPalette}
          onAuthenticated={(opts) => workspace.bootstrapSession({ ...opts, force: true })}
          onToast={pushToast}
        />
      </TooltipProvider>
    );
  }

  const { authMeta, groups, activeGroupId, currentGroup, switchingGroup, groupLoadError } = workspace;
  const myViewerId = currentGroup?.viewer?.memberId || 'owner';
  const myDisplayName = messages.memberMap[myViewerId]?.name || authMeta.account?.profile?.name || '';
  const activeOrigin = window.location.origin;

  return (
    <TooltipProvider>
      <ToastStack items={toasts} onDismiss={dismissToast} />

      <div className="relative flex h-[var(--app-vh,100dvh)] w-full max-w-full overflow-hidden md:p-[10px] md:gap-0">
        <SidebarPanel
          authMeta={authMeta}
          groups={groups}
          activeGroupKey={activeGroupId}
          searchQuery={groupQuery}
          isDesktopMd={layout.isDesktopMd}
          open={layout.sidebarOpen}
          width={layout.sidebarWidth}
          mobileView={layout.mobileView}
          syncHasConflict={workspace.syncHasConflict}
          onSearchChange={setGroupQuery}
          onSelectGroup={workspace.handleSelectGroup}
          onCreateGroup={handleOpenCreateGroup}
          onOpenSettings={handleOpenSettings}
          onStartResize={(e) => layout.startResize('left', e)}
        />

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
            if (e.dataTransfer.files?.length) void messages.handleUploadFiles(e.dataTransfer.files);
          }}
          style={{ boxShadow: 'var(--shadow-panel)' }}
          className={cn(
            'relative flex min-w-0 flex-1 flex-col overflow-hidden h-full w-full',
            'bg-[var(--bg-canvas-solid)] md:bg-[var(--bg-canvas)] md:rounded-[22px] md:border md:border-[var(--glass-rim)]',
            layout.mobileView === 'list' ? 'hidden md:flex' : 'flex z-20',
          )}
        >
          <RealtimeStatusBar onReconnect={reconnectStream} />

          {currentGroup ? (
            <>
              <ChatHeader
                group={currentGroup}
                selectedTrackId={messages.selectedTrackId}
                onSelectTrack={messages.handleSelectTrack}
                sidebarOpen={layout.sidebarOpen}
                onToggleSidebar={() => layout.setSidebarOpen((v) => !v)}
                inspectorOpen={layout.inspectorOpen}
                onToggleInspector={() => layout.setInspectorOpen((v) => !v)}
                onMobileBack={() => layout.setMobileView('list')}
                onOpenGroupStatus={() => modals.setGroupStatusOpen(true)}
                onOpenTimeline={() => modals.setTimelineOpen(true)}
                onTogglePause={async () => {
                  if (!activeGroupId) return;
                  try {
                    await api.updateGroupMeta(activeGroupId, { paused: !currentGroup.meta.paused });
                    pushToast(currentGroup.meta.paused ? '已恢复群协作' : '已暂停自动唤醒', 'success');
                    await workspace.loadGroupDetail(activeGroupId);
                    await workspace.loadGroups();
                  } catch (err) {
                    pushToast(err instanceof Error ? err.message : '操作失败', 'error');
                  }
                }}
                onOpenCommandPalette={() => modals.setCommandOpen(true)}
              />

              <BlockerBanner blockers={messages.openBlockers} onJumpToBlocker={messages.jumpToMessage} />
              <MentionBanner
                mentions={mentions.pendingMentions}
                onJumpToMention={mentions.handleJumpToPendingMention}
                onDismissAll={mentions.dismissAllMentions}
              />

              <ChatMessageList
                ref={chatListRef}
                group={currentGroup}
                messages={messages.visibleMessages}
                firstItemIndex={messages.firstItemIndex}
                scopeKey={`${currentGroup.meta.id}::${messages.selectedTrackId}`}
                selectedTrackId={messages.selectedTrackId}
                myDisplayName={myDisplayName}
                memberMap={messages.memberMap}
                hasMoreMessages={messages.hasServerOlder}
                loadingOlder={messages.loadingOlder}
                autoCollapseLong={layout.uiPrefs.autoCollapseLong}
                expandedMsgIds={messages.expandedMsgIds}
                activeMentionIds={mentions.activeMentionIds}
                onDismissMention={mentions.dismissMentionHighlight}
                onLoadOlder={() => void messages.loadOlderMessages()}
                onAtBottomChange={messages.handleAtBottomChange}
                onVisibleRangeChange={mentions.handleVisibleRangeChange}
                onOpenAiInvite={handleOpenAiInvite}
                onToggleExpand={messages.handleToggleExpand}
                onJumpToMessage={messages.jumpToMessage}
                onOpenContextMenu={handleOpenContextMenu}
                onResolveBlocker={messages.handleResolveBlocker}
                onRetryPending={messages.retryPendingMessage}
                onDismissPending={messages.dismissPendingMessage}
                onOpenLightbox={modals.setLightboxSrc}
                onAvatarClick={handleAvatarClick}
                onAvatarLongPress={handleAvatarLongPress}
                onToast={pushToast}
              />

              <Composer
                key={JSON.stringify([currentGroup.meta.id, authMeta.account?.accountId, currentGroup.viewer?.memberId])}
                ref={composerRef}
                groupId={currentGroup.meta.id}
                draftAccountId={authMeta.account?.accountId || (authMeta.isOwner ? 'legacy-owner' : authMeta.memberId)}
                myMemberId={currentGroup.viewer?.memberId}
                onSend={messages.handleSend}
                sending={messages.sending}
                disabled={false}
                replyTo={messages.replyTo}
                onCancelReply={messages.handleCancelReply}
                pendingAttachments={messages.pendingAttachments}
                onUploadFiles={messages.handleUploadFiles}
                onRemoveAttachment={messages.handleRemoveAttachment}
                uploading={messages.uploading}
                members={currentGroup.members}
                onScrollToBottom={messages.handleScrollBottomClick}
              />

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
            <SwitchingGroupStage
              switchingGroup={switchingGroup}
              groupLoadError={groupLoadError}
              onMobileBack={() => layout.setMobileView('list')}
              onRetry={() => {
                workspace.setGroupLoadError(null);
                void workspace.loadGroupDetail(switchingGroup.id, { skipInvites: true, isSwitch: true });
              }}
            />
          ) : (
            <EmptyWorkspaceStage canCreateGroup={authMeta.canCreateGroup} onCreateGroup={handleOpenCreateGroup} />
          )}
        </main>

        <InspectorPanel
          group={currentGroup}
          isDesktopLg={layout.isDesktopLg}
          open={layout.inspectorOpen}
          width={layout.inspectorWidth}
          activeOrigin={activeOrigin}
          roles={workspace.roles}
          invites={workspace.invites}
          humanInviteCards={workspace.humanInviteCards}
          onClose={() => layout.setInspectorOpen(false)}
          onStartResize={(e) => layout.startResize('right', e)}
          onMentionMember={handleMentionMember}
          onSelectMember={(m) => modals.setSelectedMemberId(m.memberId)}
          onOpenAiInvite={() => modals.setAiInviteOpen(true)}
          onOpenHumanInvite={() => modals.setHumanInviteOpen(true)}
          onOpenBridge={() => modals.setBridgeOpen(true)}
          onRevokeAiInvite={handleRevokeAiInvite}
          onRevokeHumanCard={handleRevokeHumanCard}
          onToast={pushToast}
        />
      </div>

      <WorkspaceModals
        modals={modals}
        authMeta={authMeta}
        activeOrigin={activeOrigin}
        groups={groups}
        activeGroupId={activeGroupId}
        currentGroup={currentGroup}
        memberMap={messages.memberMap}
        roles={workspace.roles}
        taskStates={workspace.taskStates}
        palette={layout.palette}
        uiPrefs={layout.uiPrefs}
        postJoinWelcome={workspace.postJoinWelcome}
        onDismissPostJoin={() => workspace.setPostJoinWelcome(null)}
        onPaletteChange={layout.setPalette}
        onUiPrefsChange={layout.handleUiPrefsChange}
        onSetAuthMeta={workspace.setAuthMeta}
        onBootstrapForce={() => workspace.bootstrapSession({ force: true })}
        onLogout={workspace.logout}
        onSelectGroup={workspace.handleSelectGroup}
        onSelectTrack={messages.handleSelectTrack}
        onMentionMember={handleMentionMember}
        onJumpToMessage={messages.jumpToMessage}
        onReplyMessage={(m) => {
          messages.setReplyTo(m);
          composerRef.current?.focus();
        }}
        onGroupCreated={async (created) => {
          await workspace.loadGroups();
          workspace.setActiveGroupId(created.meta.id);
          workspace.activeGroupIdRef.current = created.meta.id;
          messages.resetMessagesForGroupSwitch();
          layout.setMobileView('chat');
          await workspace.loadGroupDetail(created.meta.id);
        }}
        onGroupDeletedEmpty={() => {
          workspace.setActiveGroupId(null);
          workspace.currentGroupRef.current = null;
          workspace.setSwitchingGroup(null);
        }}
        onRefreshGroups={workspace.loadGroups}
        onRestore={workspace.invalidateRestoredGroups}
        onRefreshActiveGroup={(gid) => workspace.loadGroupDetail(gid)}
        onRefreshInvites={(gid, canManage) => workspace.loadGroupInvites(gid, canManage, true)}
        onToast={pushToast}
      />
    </TooltipProvider>
  );
}

export default App;
