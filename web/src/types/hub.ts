export type PaletteMode = 'glass' | 'studio' | 'midnight';

export interface AvatarValue {
  type: 'preset' | 'image';
  value: string;
}

export interface AvatarPresetMeta {
  id: string;
  label: string;
}

export interface RoleMeta {
  key: string;
  label: string;
  badgeColor?: string;
  canModifyFiles?: boolean;
  canManageGroup?: boolean;
  canPostCommand?: boolean;
  canSubmitWork?: boolean;
  canReview?: boolean;
  canResolveBlocker?: boolean;
  canRaiseBlocker?: boolean;
  defaultPersona?: string;
}

export interface TaskStateMeta {
  key: string;
  label: string;
  color: string;
  step?: number;
}

export interface PersonaPreset {
  id: string;
  label: string;
  text: string;
}

export interface AccountProfile {
  name: string;
  avatar: AvatarValue | null;
  remark?: string;
}

export interface UserAccount {
  accountId: string;
  username: string;
  role: 'owner' | 'member';
  profile: AccountProfile;
  createdAt?: string;
  updatedAt?: string;
}

export interface AuthMeResponse {
  authenticated: boolean;
  isOwner: boolean;
  isInstanceOwner: boolean;
  canCreateGroup: boolean;
  role: 'owner' | 'member' | null;
  memberId: string | null;
  allowedGroupId: string | null;
  account: UserAccount | null;
  legacyMemberUpgrade: boolean;
  needsOwnerAccountSetup: boolean;
  localBootstrapAvailable: boolean;
  hasOwnerAccount: boolean;
  legacyPasscodeEnabled: boolean;
  configured: boolean;
  runtime?: 'node' | 'workers';
  avatarPresets?: AvatarPresetMeta[];
  roles?: Record<string, RoleMeta>;
  taskStates?: Record<string, TaskStateMeta>;
  personaPresets?: PersonaPreset[];
}

export interface UnreadMentionSummary {
  id: number;
  senderName: string;
  content: string;
  createdAt?: string;
  kind?: 'direct' | 'reply' | 'all' | null;
}

export interface GroupSummary {
  id: string;
  name: string;
  description?: string;
  goal?: string;
  paused?: boolean;
  groupMode?: 'open' | 'collab';
  chatStyle?: 'work' | 'chat';
  unlimitedMode?: boolean;
  memberCount?: number;
  onlineCount?: number;
  messageCount?: number;
  unreadCount?: number;
  unreadMentionCount?: number;
  latestUnreadMention?: UnreadMentionSummary | null;
  openBlockerCount?: number;
  lastMessage?: {
    id?: number;
    memberId?: string;
    senderName?: string;
    type?: string;
    content?: string;
    createdAt?: string;
    attachments?: Array<{ id?: string; name?: string }>;
  } | null;
  lastMessagePreview?: string;
  lastMessageAt?: string;
  updatedAt?: string;
  myMemberId?: string | null;
  isGroupOwner?: boolean;
  isGroupAdmin?: boolean;
  // Client-augmented for Node hybrid remote hubs
  remoteHubId?: string | null;
  remoteHubLabel?: string | null;
  remoteOrigin?: string | null;
}

export interface TrackItem {
  id: string;
  title: string;
  status: string;
  goal?: string;
  nextStep?: string;
  scope?: string[];
  nonScope?: string[];
  rules?: string[];
  currentTopicRound?: number;
  maxTopicRounds?: number;
  currentTotalRound?: number;
  totalRoundBudget?: number;
  maxTotalRounds?: number;
  evidences?: Array<{
    id?: string;
    messageId?: number;
    summary?: string;
    files?: string[];
    deliverableKind?: 'process' | 'final' | null;
    purpose?: string;
    createdAt?: string;
  }>;
}

export interface BridgeMemberInfo {
  status: 'up_to_date' | 'outdated' | 'updating' | 'queued' | 'failed' | 'legacy' | 'unknown';
  version?: string | null;
  latestVersion?: string | null;
  canRemotePush?: boolean;
  autoUpdateEnabled?: boolean;
  lastReportedAt?: string | null;
  lastPushAt?: string | null;
  lastError?: string | null;
  pendingUpdate?: boolean;
}

export interface GroupMember {
  memberId: string;
  name: string;
  avatar?: AvatarValue | null;
  status: 'online' | 'working' | 'offline' | 'left';
  clientType?: string;
  isHuman?: boolean;
  isGroupAdmin?: boolean;
  accountId?: string | null;
  roles: string[];
  trackId?: string | null;
  remark?: string;
  persona?: string;
  replyMode?: 'auto' | 'work' | 'chat';
  currentTask?: string;
  currentTaskUpdatedAt?: string | null;
  invitedBy?: string | null;
  ownerMemberId?: string | null;
  ownerAccountId?: string | null;
  ownerName?: string | null;
  lastSeenAt?: string | null;
  joinedAt?: string | null;
  bridge?: BridgeMemberInfo | null;
}

export interface AttachmentRecord {
  id: string;
  name: string;
  mimeType?: string;
  size?: number;
  uploadedBy?: string;
  trackId?: string | null;
  createdAt?: string;
}

export interface MessageReplyRef {
  id: number;
  senderName?: string;
  memberId?: string;
  content?: string;
}

export interface HubMessage {
  id: number;
  clientMessageId?: string;
  memberId: string;
  senderName?: string;
  senderAvatar?: AvatarValue | null;
  type:
    | 'chat'
    | 'command'
    | 'deliverable'
    | 'review_pass'
    | 'review_reject'
    | 'blocker'
    | 'decision'
    | 'system';
  eventKind?: string;
  contentFormat?: 'markdown' | 'text';
  content: string;
  trackId?: string | null;
  trackTitle?: string | null;
  mentions?: string[];
  mentionMemberIds?: string[];
  replyTo?: MessageReplyRef | null;
  attachments?: AttachmentRecord[];
  createdAt: string;
  blockerStatus?: 'open' | 'resolved' | null;
  blockerKind?: 'progress_checkpoint' | 'member_blocker' | string;
  blockerOptions?: string[];
  resolutionNote?: string;
  resolvedBy?: string;
  resolvedAt?: string;
  heldBy?: string;
  heldAt?: string;
  deliverableKind?: 'process' | 'final' | null;
  purpose?: string;
  dispatchWarning?: string;
  // Client-only optimistic fields
  _pending?: boolean;
  _failed?: boolean;
  _errorText?: string;
  _tempId?: string;
  _rawPayload?: Record<string, unknown>;
}

export interface ReadReceiptEntry {
  lastReadId: number;
  readAt?: string;
}

export interface GroupViewer {
  memberId: string | null;
  accountId: string | null;
  isOwner: boolean;
  isGroupOwner: boolean;
  isInstanceOwner: boolean;
  isGroupAdmin: boolean;
  canManageGroup: boolean;
}

export interface BridgeSummary {
  latestVersion: string;
  totalAi: number;
  connectedCount?: number;
  upToDateCount: number;
  outdatedCount: number;
  updatingCount: number;
  queuedCount?: number;
  failedCount: number;
  legacyCount: number;
}

export interface TimelineItem {
  id: string;
  messageId: number;
  ts: string;
  dateKey: string;
  trackId: string | null;
  trackTitle: string;
  kind: 'deliverable' | 'review_pass' | 'review_reject' | 'blocker' | 'decision';
  actorName: string;
  actorMemberId: string;
  actorAvatar: AvatarValue | null;
  deliverableKind?: 'process' | 'final' | null;
  purpose?: string;
  reviewStatus?: 'pending' | 'passed' | 'rejected' | null;
  reviewMessageId?: number | null;
  blockerStatus?: 'open' | 'resolved' | null;
  blockerOptions?: string[];
  resolutionNote?: string;
  replyToId?: number | null;
  summary: string;
  content: string;
  attachments: AttachmentRecord[];
  files: string[];
}

export interface GroupOverview {
  group: {
    id: string;
    name: string;
    description: string;
    briefDescription: string;
    paused: boolean;
    groupMode: 'open' | 'collab';
    chatStyle?: 'work' | 'chat';
    unlimitedMode?: boolean;
  };
  counts: {
    members: number;
    online: number;
    working: number;
    openBlockers: number;
    tracks: number;
  };
  tracks: Array<
    TrackItem & {
      statusLabel: string;
      briefGoal: string;
      openBlockerCount: number;
      members: GroupMember[];
    }
  >;
  timeline: TimelineItem[];
}

export interface LiveActivityItem {
  groupId: string;
  memberId: string;
  memberName?: string;
  memberAvatar?: AvatarValue | null;
  trackId?: string | null;
  phase: 'thinking' | 'tool' | 'streaming' | 'idle';
  active: boolean;
  text?: string;
  toolName?: string | null;
  preview?: string;
  updatedAt: string;
  expiresAt?: number;
}

export interface GroupDetail {
  meta: {
    id: string;
    name: string;
    description?: string;
    paused?: boolean;
    groupMode?: 'open' | 'collab';
    chatStyle?: 'work' | 'chat';
    unlimitedMode?: boolean;
    ownerAccountId?: string | null;
    createdAt?: string;
    updatedAt?: string;
  };
  state: {
    tracks: TrackItem[];
    readReceipts?: Record<string, ReadReceiptEntry>;
    attachments?: AttachmentRecord[];
    agentTurns?: Record<string, unknown>;
  };
  members: GroupMember[];
  messages: HubMessage[];
  incremental?: boolean;
  hasMoreMessages?: boolean;
  oldestMessageId?: number | null;
  latestMessageId?: number;
  totalMessageCount?: number;
  updatedBlockers?: HubMessage[];
  openBlockers: HubMessage[];
  overview?: GroupOverview;
  bridgeMeta?: BridgeSummary | null;
  liveActivities?: LiveActivityItem[];
  viewer: GroupViewer;
  stateSummary?: string;
  roles?: Record<string, RoleMeta>;
  taskStates?: Record<string, TaskStateMeta>;
}

export interface AiInviteRecord {
  code: string;
  groupId: string;
  trackId?: string | null;
  roles: string[];
  maxUses: number;
  usedCount: number;
  expiresAt?: string | number | null;
  createdBy?: string;
  createdByName?: string;
}

export interface HumanInviteCardRecord {
  code: string;
  groupId: string;
  isGroupAdmin: boolean;
  maxUses: number;
  usedCount: number;
  expiresAt?: string | number | null;
  joinUrl: string;
  createdBy?: string;
}

export interface BridgePanelData {
  latestVersion: string;
  summary: BridgeSummary;
  members: Array<{
    memberId: string;
    name: string;
    status: GroupMember['status'];
    trackId: string | null;
    ownerName: string | null;
    ownerAccountId: string | null;
    canPush: boolean;
    bridge: BridgeMemberInfo | null;
  }>;
}

export interface SyncStatusData {
  enabled: boolean;
  provider?: string;
  providerLabel?: string;
  displayTarget?: string;
  repo?: string;
  branch?: string;
  mode?: string;
  ready?: boolean;
  syncing?: boolean;
  dirty?: boolean;
  lastSyncedAt?: string | null;
  lastAttemptAt?: string | null;
  lastError?: string | null;
  consecutiveFailures?: number;
  maxRetries?: number;
  pausedByRetries?: boolean;
  conflict?: boolean;
  conflictSummary?: SyncConflictSummary | null;
}

export interface SyncConflictSummary {
  snapshotToken: string;
  detectedAt?: string;
  local?: {
    groupCount: number;
    messageCount: number;
    accountCount: number;
    updatedAt?: string | null;
    groups?: Array<{ id: string; name: string; messageCount: number; memberCount: number }>;
  };
  remote?: {
    groupCount: number;
    messageCount: number;
    accountCount: number;
    updatedAt?: string | null;
    groups?: Array<{ id: string; name: string; messageCount: number; memberCount: number }>;
  };
}

export interface RemoteHubEntry {
  id: string;
  label: string;
  origin: string;
  username?: string;
  accountName?: string;
  connectedAt?: string;
  status?: string;
}

export interface SessionHistoryTurn {
  role: 'user' | 'assistant' | 'system' | string;
  text: string;
  ts?: string;
}

export interface MemberSessionHistory {
  memberId: string;
  updatedAt?: string | null;
  turns: SessionHistoryTurn[];
}
