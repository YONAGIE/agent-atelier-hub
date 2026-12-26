import { Suspense, lazy, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { X } from 'lucide-react';
import type {
  AuthMeResponse,
  GroupDetail,
  GroupMember,
  GroupSummary,
  HubMessage,
  PaletteMode,
  RoleMeta,
  TaskStateMeta,
} from '@/types/hub';
import { api } from '@/api/client';
import { groupCache } from '@/lib/groupCache';
import { hubQueryKeys, queryClient } from '@/lib/queryClient';
import { buildHandoffPrompt } from '@/lib/prompts';
import { copyToClipboard } from '@/lib/utils';
import { MemberStatusPopover } from '@/components/MemberStatusPopover';
import { OnboardingModals } from '@/components/OnboardingModals';
import {
  MessageContextMenu,
  TextSelectModal,
  type ContextMenuState,
} from '@/components/MessageContextMenu';
import type { UiPrefs } from '@/components/SettingsModal';
import type { PushToastFn } from '@/features/mentions/useMentionAlerts';

const MemberDetailModal = lazy(() =>
  import('@/components/MemberDetailModal').then((m) => ({ default: m.MemberDetailModal })),
);
const CreateGroupModal = lazy(() =>
  import('@/components/CreateGroupModal').then((m) => ({ default: m.CreateGroupModal })),
);
const GroupStatusModal = lazy(() =>
  import('@/components/GroupStatusModal').then((m) => ({ default: m.GroupStatusModal })),
);
const RedispatchModal = lazy(() =>
  import('@/components/RedispatchModal').then((m) => ({ default: m.RedispatchModal })),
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

export function useWorkspaceModalState() {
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

  return {
    createGroupOpen,
    setCreateGroupOpen,
    groupStatusOpen,
    setGroupStatusOpen,
    timelineOpen,
    setTimelineOpen,
    commandOpen,
    setCommandOpen,
    settingsOpen,
    setSettingsOpen,
    aiInviteOpen,
    setAiInviteOpen,
    humanInviteOpen,
    setHumanInviteOpen,
    bridgeOpen,
    setBridgeOpen,
    selectedMemberId,
    setSelectedMemberId,
    redispatchTarget,
    setRedispatchTarget,
    contextMenu,
    setContextMenu,
    textSelectMessage,
    setTextSelectMessage,
    lightboxSrc,
    setLightboxSrc,
    statusCard,
    setStatusCard,
  };
}

export type WorkspaceModalState = ReturnType<typeof useWorkspaceModalState>;

export interface WorkspaceModalsProps {
  modals: WorkspaceModalState;
  authMeta: AuthMeResponse;
  activeOrigin: string;
  groups: GroupSummary[];
  activeGroupId: string | null;
  currentGroup: GroupDetail | null;
  memberMap: Record<string, GroupMember>;
  roles: Record<string, RoleMeta>;
  taskStates: Record<string, TaskStateMeta>;
  palette: PaletteMode;
  uiPrefs: UiPrefs;
  postJoinWelcome: { groupId: string; groupName: string } | null;
  onDismissPostJoin: () => void;
  onPaletteChange: (p: PaletteMode) => void;
  onUiPrefsChange: (next: UiPrefs) => void;
  onSetAuthMeta: (me: AuthMeResponse) => void;
  onBootstrapForce: () => Promise<void>;
  onLogout: () => Promise<void>;
  onSelectGroup: (g: GroupSummary) => Promise<void>;
  onSelectTrack: (trackId: string) => void;
  onMentionMember: (name: string) => void;
  onJumpToMessage: (msgId: number) => void;
  onReplyMessage: (m: HubMessage) => void;
  onGroupCreated: (created: GroupDetail) => Promise<void>;
  onGroupDeletedEmpty: () => void;
  onRefreshGroups: () => Promise<GroupSummary[]>;
  onRestore: () => void;
  onRefreshActiveGroup: (groupId: string) => Promise<void>;
  onRefreshInvites: (groupId: string, canManage: boolean) => Promise<void>;
  onToast: PushToastFn;
}

export function WorkspaceModals(p: WorkspaceModalsProps) {
  const m = p.modals;
  return (
    <>
      {p.currentGroup && (
        <MemberStatusPopover
          member={m.statusCard ? p.memberMap[m.statusCard.memberId] || null : null}
          anchorRect={m.statusCard?.rect || null}
          groupId={p.currentGroup.meta.id}
          roles={p.roles}
          tracks={p.currentGroup.state?.tracks || []}
          onClose={() => m.setStatusCard(null)}
        />
      )}

      <OnboardingModals
        authMeta={p.authMeta}
        postJoinWelcome={p.postJoinWelcome}
        onDismissPostJoin={p.onDismissPostJoin}
        onOpenAiInvite={() => m.setAiInviteOpen(true)}
        onCompletedAccount={p.onBootstrapForce}
        onToast={p.onToast}
      />

      <Suspense fallback={null}>
        {m.createGroupOpen && (
          <CreateGroupModal
            open={m.createGroupOpen}
            onOpenChange={m.setCreateGroupOpen}
            onCreated={p.onGroupCreated}
            onToast={p.onToast}
          />
        )}

        {m.groupStatusOpen && (
          <GroupStatusModal
            open={m.groupStatusOpen}
            onOpenChange={m.setGroupStatusOpen}
            group={p.currentGroup}
            taskStates={p.taskStates}
            onRefresh={async () => {
              await p.onRefreshGroups();
              if (p.activeGroupId) await p.onRefreshActiveGroup(p.activeGroupId);
            }}
            onGroupDeleted={async () => {
              if (p.activeGroupId) {
                queryClient.removeQueries({ queryKey: hubQueryKeys.group(p.activeGroupId), exact: true });
                groupCache.deleteGroup(p.activeGroupId);
              }
              const remaining = await p.onRefreshGroups();
              if (remaining[0]) await p.onSelectGroup(remaining[0]);
              else p.onGroupDeletedEmpty();
            }}
            onToast={p.onToast}
          />
        )}

        {m.timelineOpen && (
          <TimelineOverlay
            open={m.timelineOpen}
            onOpenChange={m.setTimelineOpen}
            group={p.currentGroup}
            onJumpToMessage={p.onJumpToMessage}
          />
        )}

        {Boolean(m.selectedMemberId) && (
          <MemberDetailModal
            member={m.selectedMemberId ? p.memberMap[m.selectedMemberId] || null : null}
            group={p.currentGroup}
            roles={p.roles}
            personaPresets={p.authMeta.personaPresets || []}
            onClose={() => m.setSelectedMemberId(null)}
            onUpdated={async () => {
              await p.onRefreshGroups();
              if (p.activeGroupId) await p.onRefreshActiveGroup(p.activeGroupId);
            }}
            onOpenBridge={() => m.setBridgeOpen(true)}
            onToast={p.onToast}
          />
        )}

        {m.aiInviteOpen && (
          <AiInviteModal
            open={m.aiInviteOpen}
            onOpenChange={m.setAiInviteOpen}
            group={p.currentGroup}
            activeOrigin={p.activeOrigin}
            roles={p.roles}
            onCreated={async () => {
              if (p.activeGroupId) {
                await p.onRefreshInvites(p.activeGroupId, Boolean(p.currentGroup?.viewer?.canManageGroup));
              }
            }}
            onToast={p.onToast}
          />
        )}

        {m.humanInviteOpen && (
          <HumanInviteModal
            open={m.humanInviteOpen}
            onOpenChange={m.setHumanInviteOpen}
            group={p.currentGroup}
            onCreated={async () => {
              if (p.activeGroupId) {
                await p.onRefreshInvites(p.activeGroupId, Boolean(p.currentGroup?.viewer?.canManageGroup));
              }
            }}
            onToast={p.onToast}
          />
        )}

        {m.bridgeOpen && (
          <BridgeModal
            open={m.bridgeOpen}
            onOpenChange={m.setBridgeOpen}
            group={p.currentGroup}
            activeOrigin={p.activeOrigin}
            onToast={p.onToast}
          />
        )}

        {Boolean(m.redispatchTarget && p.currentGroup && p.activeGroupId) && (
          <RedispatchModal
            message={m.redispatchTarget}
            members={p.currentGroup!.members}
            groupId={p.activeGroupId!}
            onClose={() => m.setRedispatchTarget(null)}
            onDone={() => p.onRefreshActiveGroup(p.activeGroupId!)}
            onToast={p.onToast}
          />
        )}

        {m.commandOpen && (
          <CommandPalette
            open={m.commandOpen}
            onOpenChange={m.setCommandOpen}
            groups={p.groups}
            currentGroup={p.currentGroup}
            canCreateGroup={p.authMeta.canCreateGroup}
            onSelectGroup={p.onSelectGroup}
            onSelectTrack={p.onSelectTrack}
            onMentionMember={p.onMentionMember}
            onPaletteChange={p.onPaletteChange}
            onCreateGroup={() => m.setCreateGroupOpen(true)}
            onOpenGroupStatus={() => m.setGroupStatusOpen(true)}
            onOpenTimeline={() => m.setTimelineOpen(true)}
            onOpenBridge={() => m.setBridgeOpen(true)}
            onOpenSettings={() => m.setSettingsOpen(true)}
          />
        )}

        {m.settingsOpen && (
          <SettingsModal
            open={m.settingsOpen}
            onOpenChange={m.setSettingsOpen}
            authMeta={p.authMeta}
            palette={p.palette}
            onPaletteChange={p.onPaletteChange}
            uiPrefs={p.uiPrefs}
            onUiPrefsChange={p.onUiPrefsChange}
            onRefreshAuth={async () => {
              const me = await api.me();
              p.onSetAuthMeta(me);
            }}
            onRefreshGroups={async (restored) => {
              if (restored) p.onRestore();
              await p.onRefreshGroups();
              if (p.activeGroupId) await p.onRefreshActiveGroup(p.activeGroupId);
            }}
            onLogout={async () => {
              try {
                await p.onLogout();
              } catch (error) {
                p.onToast(error instanceof Error ? error.message : '退出登录失败，请重试', 'error');
                return;
              }
              m.setSettingsOpen(false);
              p.onToast('已安全退出登录', 'info');
            }}
            onToast={p.onToast}
          />
        )}
      </Suspense>

      <MessageContextMenu
        state={m.contextMenu}
        canManageGroup={Boolean(p.currentGroup?.viewer?.canManageGroup)}
        onClose={() => m.setContextMenu(null)}
        onReply={p.onReplyMessage}
        onCopyAll={async (msg) => {
          if (await copyToClipboard(msg.content || '')) p.onToast('已复制全文', 'success');
        }}
        onCopySelection={async (txt) => {
          if (await copyToClipboard(txt)) p.onToast('已复制所选文字', 'success');
        }}
        onSelectText={m.setTextSelectMessage}
        onCopyHandoff={async (msg) => {
          const txt = buildHandoffPrompt(msg, p.currentGroup, p.activeOrigin);
          if (await copyToClipboard(txt)) p.onToast('已复制接手口令', 'success');
        }}
        onRedispatch={m.setRedispatchTarget}
      />

      <TextSelectModal
        message={m.textSelectMessage}
        onClose={() => m.setTextSelectMessage(null)}
        onToast={p.onToast}
      />

      <AnimatePresence>
        {m.lightboxSrc && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            onClick={() => m.setLightboxSrc(null)}
            className="fixed inset-0 z-[90] flex items-center justify-center bg-black/78 p-4 backdrop-blur-sm cursor-zoom-out"
          >
            <button
              type="button"
              onClick={() => m.setLightboxSrc(null)}
              aria-label="关闭预览"
              className="fixed top-5 right-5 flex h-10 w-10 items-center justify-center rounded-full bg-white/15 text-white hover:bg-white/25 cursor-pointer"
            >
              <X className="h-5 w-5" />
            </button>
            <img
              src={m.lightboxSrc}
              alt="图片预览"
              onClick={(e) => e.stopPropagation()}
              className="max-h-[90vh] max-w-[92vw] rounded-2xl shadow-2xl object-contain"
            />
          </motion.div>
        )}
      </AnimatePresence>
    </>
  );
}
