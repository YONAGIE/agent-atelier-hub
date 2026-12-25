import type {
  AiInviteRecord,
  AttachmentRecord,
  AuthMeResponse,
  BridgePanelData,
  GroupDetail,
  GroupMember,
  GroupOverview,
  GroupSummary,
  HubMessage,
  HumanInviteCardRecord,
  MemberSessionHistory,
  RemoteHubEntry,
  RoleMeta,
  SyncConflictSummary,
  SyncStatusData,
  TaskStateMeta,
  TrackItem,
  UserAccount,
} from '@/types/hub';

export class ApiError extends Error {
  status: number;
  data: unknown;

  constructor(status: number, message: string, data?: unknown) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.data = data;
  }
}

export function isAbortError(err: unknown): boolean {
  return Boolean(
    err &&
      typeof err === 'object' &&
      (('name' in err && (err as { name?: unknown }).name === 'AbortError') ||
        ('code' in err && (err as { code?: unknown }).code === 20)),
  );
}

const DEFAULT_TIMEOUT_MS = 12_000;

export function apiPrefix(remoteHubId?: string | null): string {
  return remoteHubId ? `/api/remotes/${encodeURIComponent(remoteHubId)}` : '';
}

export function attachmentUrl(
  groupId: string,
  attachmentId: string,
  opts?: { download?: boolean; remoteHubId?: string | null },
): string {
  const base = `${apiPrefix(opts?.remoteHubId)}/api/groups/${encodeURIComponent(groupId)}/attachments/${encodeURIComponent(attachmentId)}`;
  return opts?.download ? `${base}?download=1` : base;
}

async function requestJson<T>(
  path: string,
  opts: {
    method?: 'GET' | 'POST' | 'PATCH' | 'DELETE';
    body?: unknown;
    remoteHubId?: string | null;
    signal?: AbortSignal;
    timeoutMs?: number;
  } = {},
): Promise<T> {
  const rawMethod = opts.method || 'GET';
  const headers: Record<string, string> = {};
  let fetchMethod: string = rawMethod;

  // Tunnel PATCH / DELETE via X-HTTP-Method-Override on POST for compatibility with restrictive proxies
  if (rawMethod === 'PATCH' || rawMethod === 'DELETE') {
    fetchMethod = 'POST';
    headers['X-HTTP-Method-Override'] = rawMethod;
  }

  let bodyStr: string | undefined;
  if (opts.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    bodyStr = JSON.stringify(opts.body);
  }

  const url = `${apiPrefix(opts.remoteHubId)}${path}`;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const controller = new AbortController();
  let timedOut = false;

  const onExternalAbort = () => controller.abort();
  if (opts.signal) {
    if (opts.signal.aborted) {
      controller.abort();
    } else {
      opts.signal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }
  const timer =
    timeoutMs > 0
      ? window.setTimeout(() => {
          timedOut = true;
          controller.abort();
        }, timeoutMs)
      : null;

  let res: Response;
  try {
    res = await fetch(url, {
      method: fetchMethod,
      headers,
      body: bodyStr,
      credentials: 'same-origin',
      signal: controller.signal,
    });
  } catch (err) {
    if (timedOut && !opts.signal?.aborted) {
      throw new ApiError(408, '网络请求超时，请检查网络或点击重试');
    }
    throw err;
  } finally {
    if (timer !== null) window.clearTimeout(timer);
    if (opts.signal) opts.signal.removeEventListener('abort', onExternalAbort);
  }

  const text = await res.text();
  let data: unknown = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = { error: text };
    }
  }
  if (!res.ok) {
    const errMsg =
      (data && typeof data === 'object' && 'error' in data && typeof (data as { error: unknown }).error === 'string'
        ? (data as { error: string }).error
        : null) ||
      (data && typeof data === 'object' && 'message' in data && typeof (data as { message: unknown }).message === 'string'
        ? (data as { message: string }).message
        : null) ||
      `请求失败 (${res.status})`;
    throw new ApiError(res.status, errMsg, data);
  }
  return data as T;
}

export const api = {
  // ===== Auth & Account =====
  me: (opts?: { timeoutMs?: number }) => requestJson<AuthMeResponse>('/api/auth/me', opts),

  login: (payload: { username?: string; password?: string; passcode?: string }) =>
    requestJson<{ ok: boolean; role?: string; isOwner?: boolean; account?: UserAccount }>('/api/auth/login', {
      method: 'POST',
      body: payload,
    }),

  logout: () => requestJson<{ ok: boolean }>('/api/auth/logout', { method: 'POST' }),

  bootstrapOwner: (payload: {
    username: string;
    password: string;
    name?: string;
    avatar?: { type: 'preset' | 'image'; value: string } | null;
    remark?: string;
  }) =>
    requestJson<{ ok: boolean; account: UserAccount }>('/api/auth/bootstrap-owner', {
      method: 'POST',
      body: payload,
    }),

  setupOwner: (payload: {
    username: string;
    password: string;
    name?: string;
    avatar?: { type: 'preset' | 'image'; value: string } | null;
    remark?: string;
  }) =>
    requestJson<{ ok: boolean; account: UserAccount }>('/api/auth/setup-owner', {
      method: 'POST',
      body: payload,
    }),

  upgradeLegacyMember: (payload: {
    username: string;
    password: string;
    name?: string;
    avatar?: { type: 'preset' | 'image'; value: string } | null;
    remark?: string;
  }) =>
    requestJson<{ ok: boolean; account: UserAccount; member: GroupMember }>('/api/auth/upgrade-legacy-member', {
      method: 'POST',
      body: payload,
    }),

  updateProfile: (payload: {
    username?: string;
    name?: string;
    avatar?: { type: 'preset' | 'image'; value: string } | null;
    remark?: string;
    currentPassword?: string;
    newPassword?: string;
  }) =>
    requestJson<{ ok: boolean; account: UserAccount }>('/api/auth/profile', {
      method: 'PATCH',
      body: payload,
    }),

  peekHumanInvite: (code: string) =>
    requestJson<{
      valid: boolean;
      code: string;
      groupId: string;
      groupName: string;
      groupDescription?: string;
      isGroupAdmin: boolean;
      expiresAt?: string | number | null;
      avatarPresets?: Array<{ id: string; label: string }>;
    }>(`/api/human-invites/${encodeURIComponent(code)}`),

  redeemHumanInvite: (payload: {
    code: string;
    mode: 'register' | 'login';
    username: string;
    password: string;
    name?: string;
    avatar?: { type: 'preset' | 'image'; value: string } | null;
    remark?: string;
  }) =>
    requestJson<{
      ok: boolean;
      groupId: string;
      groupName: string;
      tracks: Array<{ id: string; title: string }>;
      account: UserAccount;
      member: GroupMember;
    }>('/api/human-invites/redeem', {
      method: 'POST',
      body: payload,
    }),

  resetPassword: (payload: { code: string; newPassword: string }) =>
    requestJson<{ ok: boolean; account: UserAccount }>('/api/auth/reset-password', {
      method: 'POST',
      body: payload,
    }),

  issueResetCode: (accountId: string) =>
    requestJson<{ ok: boolean; code: string; username: string; expiresAt: number; resetUrl: string }>(
      `/api/auth/accounts/${encodeURIComponent(accountId)}/reset-code`,
      { method: 'POST', body: {} },
    ),

  // ===== Groups =====
  listGroups: (remoteHubId?: string | null, opts?: { signal?: AbortSignal; timeoutMs?: number }) =>
    requestJson<{
      groups: GroupSummary[];
      roles?: Record<string, RoleMeta>;
      taskStates?: Record<string, TaskStateMeta>;
    }>('/api/groups', { remoteHubId, signal: opts?.signal, timeoutMs: opts?.timeoutMs }),

  createGroup: (
    payload: {
      name: string;
      description?: string;
      groupMode?: 'open' | 'collab';
      chatStyle?: 'work' | 'chat';
      unlimitedMode?: boolean;
      trackTitle?: string;
      goal?: string;
      rules?: string[];
      maxTopicRounds?: number;
      maxTotalRounds?: number;
    },
    remoteHubId?: string | null,
  ) => requestJson<GroupDetail>('/api/groups', { method: 'POST', body: payload, remoteHubId }),

  getGroup: (
    groupId: string,
    remoteHubId?: string | null,
    opts?: {
      limit?: number;
      afterId?: number;
      beforeId?: number;
      lite?: boolean;
      signal?: AbortSignal;
      timeoutMs?: number;
    },
  ) => {
    const qs = new URLSearchParams();
    if (opts?.limit && opts.limit > 0) qs.set('limit', String(opts.limit));
    if (opts?.afterId && opts.afterId > 0) qs.set('afterId', String(opts.afterId));
    if (opts?.beforeId && opts.beforeId > 0) qs.set('beforeId', String(opts.beforeId));
    if (opts?.lite) qs.set('lite', '1');
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return requestJson<GroupDetail>(`/api/groups/${encodeURIComponent(groupId)}${suffix}`, {
      remoteHubId,
      signal: opts?.signal,
      timeoutMs: opts?.timeoutMs,
    });
  },

  updateGroupMeta: (
    groupId: string,
    payload: {
      name?: string;
      description?: string;
      paused?: boolean;
      groupMode?: 'open' | 'collab';
      chatStyle?: 'work' | 'chat';
      unlimitedMode?: boolean;
    },
    remoteHubId?: string | null,
  ) =>
    requestJson<{ meta: GroupDetail['meta'] }>(`/api/groups/${encodeURIComponent(groupId)}`, {
      method: 'PATCH',
      body: payload,
      remoteHubId,
    }),

  deleteGroup: (groupId: string, remoteHubId?: string | null) =>
    requestJson<{ dissolved: unknown }>(`/api/groups/${encodeURIComponent(groupId)}`, {
      method: 'DELETE',
      remoteHubId,
    }),

  getOverview: (groupId: string, remoteHubId?: string | null) =>
    requestJson<GroupOverview>(`/api/groups/${encodeURIComponent(groupId)}/overview`, { remoteHubId }),

  // ===== Tracks =====
  createTrack: (
    groupId: string,
    payload: {
      title: string;
      goal?: string;
      rules?: string[];
      scope?: string[];
      nonScope?: string[];
      maxTopicRounds?: number;
      maxTotalRounds?: number;
    },
    remoteHubId?: string | null,
  ) =>
    requestJson<{ track: TrackItem }>(`/api/groups/${encodeURIComponent(groupId)}/tracks`, {
      method: 'POST',
      body: payload,
      remoteHubId,
    }),

  updateTrack: (
    groupId: string,
    trackId: string,
    payload: Partial<TrackItem> & { resetTopicRound?: boolean; extendTotalRounds?: boolean },
    remoteHubId?: string | null,
  ) =>
    requestJson<{ track: TrackItem }>(
      `/api/groups/${encodeURIComponent(groupId)}/tracks/${encodeURIComponent(trackId)}`,
      { method: 'PATCH', body: payload, remoteHubId },
    ),

  deleteTrack: (groupId: string, trackId: string, remoteHubId?: string | null) =>
    requestJson<{ removed: unknown }>(
      `/api/groups/${encodeURIComponent(groupId)}/tracks/${encodeURIComponent(trackId)}`,
      { method: 'DELETE', remoteHubId },
    ),

  // ===== Messages, Attachments, Blockers =====
  sendMessage: (
    groupId: string,
    payload: {
      content: string;
      type?: HubMessage['type'];
      trackId?: string | null;
      replyToId?: number | null;
      attachmentIds?: string[];
      clientMessageId?: string;
    },
    remoteHubId?: string | null,
  ) =>
    requestJson<{ message: HubMessage; deduplicated?: boolean }>(
      `/api/groups/${encodeURIComponent(groupId)}/messages`,
      { method: 'POST', body: payload, remoteHubId },
    ),

  redispatchMessage: (
    groupId: string,
    msgId: number,
    payload: { targetMemberId?: string | null; note?: string },
    remoteHubId?: string | null,
  ) =>
    requestJson<{ message: HubMessage }>(
      `/api/groups/${encodeURIComponent(groupId)}/messages/${msgId}/redispatch`,
      { method: 'POST', body: payload, remoteHubId },
    ),

  markRead: (groupId: string, upToMessageId: number, remoteHubId?: string | null) =>
    requestJson<{ receipt: unknown }>(`/api/groups/${encodeURIComponent(groupId)}/read`, {
      method: 'POST',
      body: { upToMessageId },
      remoteHubId,
    }),

  resolveBlocker: (
    groupId: string,
    msgId: number,
    payload: {
      action?: 'resolve' | 'hold' | 'extend';
      decisionText?: string;
      nextStatus?: string;
      extendTotalRounds?: boolean;
      resetTopicRound?: boolean;
    },
    remoteHubId?: string | null,
  ) =>
    requestJson<{ blocker: HubMessage; decisionMessage?: HubMessage | null }>(
      `/api/groups/${encodeURIComponent(groupId)}/blockers/${msgId}/resolve`,
      { method: 'POST', body: payload, remoteHubId },
    ),

  uploadAttachment: (
    groupId: string,
    payload: { name: string; mimeType: string; base64Data: string; trackId?: string | null },
    remoteHubId?: string | null,
  ) =>
    requestJson<{ attachment: AttachmentRecord }>(`/api/groups/${encodeURIComponent(groupId)}/attachments`, {
      method: 'POST',
      body: payload,
      remoteHubId,
      timeoutMs: 60_000,
    }),

  // ===== Members & Sessions =====
  updateMember: (
    groupId: string,
    memberId: string,
    payload: {
      name?: string;
      remark?: string;
      persona?: string;
      roles?: string[];
      trackId?: string | null;
      isGroupAdmin?: boolean;
      replyMode?: string;
      avatar?: { type: 'preset' | 'image'; value: string } | null;
    },
    remoteHubId?: string | null,
  ) =>
    requestJson<{ member: GroupMember }>(
      `/api/groups/${encodeURIComponent(groupId)}/members/${encodeURIComponent(memberId)}`,
      { method: 'PATCH', body: payload, remoteHubId },
    ),

  removeMember: (groupId: string, memberId: string, remoteHubId?: string | null) =>
    requestJson<{ removed: unknown }>(
      `/api/groups/${encodeURIComponent(groupId)}/members/${encodeURIComponent(memberId)}`,
      { method: 'DELETE', remoteHubId },
    ),

  leaveGroup: (groupId: string, memberId: string, remoteHubId?: string | null) =>
    requestJson<{ member: GroupMember }>(
      `/api/groups/${encodeURIComponent(groupId)}/members/${encodeURIComponent(memberId)}/leave`,
      { method: 'POST', body: {}, remoteHubId },
    ),

  createReconnectCode: (
    groupId: string,
    memberId: string,
    payload?: { expiresInMinutes?: number },
    remoteHubId?: string | null,
  ) =>
    requestJson<{
      reconnect: { code: string; expiresAt?: number; memberName: string };
      redeemUrl: string;
      skillUrl: string;
      prompt: string;
    }>(`/api/groups/${encodeURIComponent(groupId)}/members/${encodeURIComponent(memberId)}/reconnect-code`, {
      method: 'POST',
      body: payload || {},
      remoteHubId,
    }),

  getMemberSession: (groupId: string, memberId: string, remoteHubId?: string | null) =>
    requestJson<{
      member?: GroupMember;
      history?: MemberSessionHistory;
      memberId?: string;
      updatedAt?: string | null;
      turns?: MemberSessionHistory['turns'];
    }>(
      `/api/groups/${encodeURIComponent(groupId)}/members/${encodeURIComponent(memberId)}/session`,
      { remoteHubId },
    ),

  // ===== Invites =====
  listInvites: (groupId: string, remoteHubId?: string | null) =>
    requestJson<{ invites: AiInviteRecord[]; skillUrl: string }>(
      `/api/groups/${encodeURIComponent(groupId)}/invites`,
      { remoteHubId },
    ),

  createInvite: (
    groupId: string,
    payload: { trackId?: string | null; roles?: string[]; maxUses?: number; expiresInMinutes?: number },
    remoteHubId?: string | null,
  ) =>
    requestJson<{ invite: AiInviteRecord; skillUrl: string; redeemUrl: string }>(
      `/api/groups/${encodeURIComponent(groupId)}/invites`,
      { method: 'POST', body: payload, remoteHubId },
    ),

  revokeInvite: (groupId: string, code: string, remoteHubId?: string | null) =>
    requestJson<{ ok: boolean }>(
      `/api/groups/${encodeURIComponent(groupId)}/invites/${encodeURIComponent(code)}`,
      { method: 'DELETE', remoteHubId },
    ),

  listHumanInviteCards: (groupId: string, remoteHubId?: string | null) =>
    requestJson<{ cards: HumanInviteCardRecord[] }>(
      `/api/groups/${encodeURIComponent(groupId)}/human-invite-cards`,
      { remoteHubId },
    ),

  createHumanInviteCard: (
    groupId: string,
    payload: { isGroupAdmin?: boolean; maxUses?: number; expiresInMinutes?: number },
    remoteHubId?: string | null,
  ) =>
    requestJson<{ card: HumanInviteCardRecord; groupName: string; joinUrl: string }>(
      `/api/groups/${encodeURIComponent(groupId)}/human-invite-cards`,
      { method: 'POST', body: payload, remoteHubId },
    ),

  revokeHumanInviteCard: (groupId: string, code: string, remoteHubId?: string | null) =>
    requestJson<{ ok: boolean }>(
      `/api/groups/${encodeURIComponent(groupId)}/human-invite-cards/${encodeURIComponent(code)}`,
      { method: 'DELETE', remoteHubId },
    ),

  // ===== Bridge (#471) =====
  getBridgePanel: (groupId: string, remoteHubId?: string | null) =>
    requestJson<BridgePanelData>(`/api/groups/${encodeURIComponent(groupId)}/bridge`, { remoteHubId }),

  pushBulkBridgeUpdates: (
    groupId: string,
    payload: { mode?: 'outdated_or_failed' | 'all'; force?: boolean; memberIds?: string[] },
    remoteHubId?: string | null,
  ) =>
    requestJson<{
      ok: boolean;
      latestVersion: string;
      pushed: string[];
      skippedLegacy: Array<{ memberId: string; name: string; status: string }>;
    }>(`/api/groups/${encodeURIComponent(groupId)}/bridge-update`, {
      method: 'POST',
      body: payload,
      remoteHubId,
    }),

  pushSingleBridgeUpdate: (
    groupId: string,
    memberId: string,
    payload?: { force?: boolean },
    remoteHubId?: string | null,
  ) =>
    requestJson<{
      ok: boolean;
      latestVersion: string;
      pushed: string[];
      legacy?: boolean;
      message?: string;
    }>(`/api/groups/${encodeURIComponent(groupId)}/members/${encodeURIComponent(memberId)}/bridge-update`, {
      method: 'POST',
      body: payload || { force: true },
      remoteHubId,
    }),

  // ===== Sync Provider =====
  getSyncStatus: () => requestJson<{ status: SyncStatusData }>('/api/sync/status'),

  getSyncConflict: () =>
    requestJson<{ conflict: boolean; summary: SyncConflictSummary | null; status: SyncStatusData }>(
      '/api/sync/conflict',
    ),

  resolveSyncConflict: (payload: {
    action: 'overwrite_remote' | 'overwrite_local' | 'keep_local_paused';
    snapshotToken: string;
  }) =>
    requestJson<{ ok: boolean; status: SyncStatusData }>('/api/sync/resolve-conflict', {
      method: 'POST',
      body: payload,
      timeoutMs: 60_000,
    }),

  triggerSyncPush: () =>
    requestJson<{ result: unknown; status: SyncStatusData }>('/api/sync', {
      method: 'POST',
      body: {},
      timeoutMs: 60_000,
    }),

  triggerSyncPull: () =>
    requestJson<{ result: unknown; status: SyncStatusData }>('/api/sync/pull', {
      method: 'POST',
      body: {},
      timeoutMs: 60_000,
    }),

  updateSyncConfig: (maxRetries: number) =>
    requestJson<{ ok: boolean; status: SyncStatusData }>('/api/sync/config', {
      method: 'PATCH',
      body: { maxRetries },
    }),

  // ===== Remote Hubs (Node Runtime Only) =====
  listRemotes: () => requestJson<{ enabled: boolean; remotes: RemoteHubEntry[] }>('/api/remotes'),

  connectRemote: (payload: { origin: string; username: string; password: string; label?: string }) =>
    requestJson<{ ok: boolean; remote: RemoteHubEntry }>('/api/remotes/connect', {
      method: 'POST',
      body: payload,
    }),

  disconnectRemote: (remoteId: string) =>
    requestJson<{ ok: boolean }>(`/api/remotes/${encodeURIComponent(remoteId)}`, { method: 'DELETE' }),
};
