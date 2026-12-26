import core from '../../hub-core.js';

export const WAKE_KINDS = new Set([
  'message', 'blocker', 'blocker_resolved',
  'member_removed', 'member_joined', 'member_updated', 'member_left',
  'meta_updated', 'track_created', 'track_updated', 'track_deleted', 'state_updated',
  'group_dissolved', 'turn_finished', 'bridge_push',
]);

export const GLOBAL_SYSTEM_EVENTS = new Set([
  'profile_change', 'member_joined', 'member_removed', 'member_left',
  'group_meta_updated', 'group_paused', 'group_resumed',
  'track_created', 'track_updated', 'track_deleted',
]);

export const HUMAN_PRESENCE_TTL_MS = 20_000;

/**
 * Shared ephemeral AI live-activity hub (0 SQLite writes).
 * Used uniformly by `HubRoomDO`, `GroupRoomDO`, and `NodeHubService`.
 */
export class LiveActivityHub {
  constructor(emitEvent) {
    this.emitEvent = emitEvent;
    this.entries = new Map();
  }

  set(groupId, memberId, info = {}) {
    if (!groupId || !memberId) return null;
    const now = Date.now();
    const phaseRaw = String(info.phase || 'thinking').trim().toLowerCase();
    const phase = ['thinking', 'tool', 'streaming', 'idle'].includes(phaseRaw) ? phaseRaw : 'thinking';
    const key = `${groupId}:${memberId}`;
    if (phase === 'idle') {
      const existed = this.entries.delete(key);
      const cleared = {
        groupId,
        memberId,
        phase: 'idle',
        active: false,
        updatedAt: new Date(now).toISOString(),
      };
      if (existed || info.forceBroadcast) {
        this.emitEvent({ groupId, kind: 'agent_activity', activity: cleared });
      }
      return cleared;
    }
    const ttlMs = Math.max(5_000, Math.min(90_000, Number(info.ttlMs) || 45_000));
    const item = {
      groupId,
      memberId,
      memberName: String(info.memberName || '').trim().slice(0, 64),
      memberAvatar: info.memberAvatar || null,
      trackId: info.trackId ? String(info.trackId).slice(0, 64) : null,
      phase,
      active: true,
      text: String(info.text || '').replace(/\r/g, '').trim().slice(0, 200),
      toolName: info.toolName ? String(info.toolName).replace(/[\r\n\t]+/g, ' ').trim().slice(0, 64) : null,
      preview: info.preview ? String(info.preview).replace(/\r/g, '').trim().slice(0, 600) : '',
      updatedAt: new Date(now).toISOString(),
      expiresAt: now + ttlMs,
    };
    this.entries.set(key, item);
    this.emitEvent({ groupId, kind: 'agent_activity', activity: item });
    return item;
  }

  clear(groupId, memberId) {
    if (!groupId || !memberId) return false;
    const key = `${groupId}:${memberId}`;
    const existed = this.entries.delete(key);
    if (existed) {
      this.emitEvent({
        groupId,
        kind: 'agent_activity',
        activity: {
          groupId,
          memberId,
          phase: 'idle',
          active: false,
          updatedAt: new Date(nowIsoMs()).toISOString(),
        },
      });
    }
    return existed;
  }

  clearGroup(groupId) {
    if (!groupId) return;
    const prefix = `${groupId}:`;
    for (const k of [...this.entries.keys()]) {
      if (k.startsWith(prefix)) this.entries.delete(k);
    }
  }

  clearAll() {
    this.entries.clear();
  }

  list(groupId) {
    if (!groupId || this.entries.size === 0) return [];
    const now = Date.now();
    const prefix = `${groupId}:`;
    const out = [];
    for (const [k, item] of this.entries.entries()) {
      if (item.expiresAt <= now) {
        this.entries.delete(k);
        continue;
      }
      if (k.startsWith(prefix)) out.push(item);
    }
    out.sort((a, b) => String(a.updatedAt).localeCompare(String(b.updatedAt)));
    return out;
  }
}

function nowIsoMs() {
  return Date.now();
}

/**
 * Shared Bridge telemetry & push update coordinator.
 */
export class BridgeCoordinator {
  constructor({ emitEvent, getLatestVersion }) {
    this.emitEvent = emitEvent;
    this.getLatestVersion = getLatestVersion;
    this.registry = new core.BridgeTelemetryRegistry();
  }

  extractHeaders(request) {
    return this.registry.extractHeaders(request);
  }

  recordWait(groupId, memberId, meta) {
    const res = this.registry.recordWait(groupId, memberId, meta);
    if (res.changed) this.emitEvent({ groupId, kind: 'bridge_updated' });
    return res;
  }

  recordStatus(groupId, memberId, payload) {
    const res = this.registry.recordStatus(groupId, memberId, payload);
    if (res.changed) this.emitEvent({ groupId, kind: 'bridge_updated' });
    return res;
  }

  queueUpdate(groupId, memberIds, { force = true, requestedBy = 'owner', requestedByName = '' } = {}) {
    const latestVersion = this.getLatestVersion();
    const pushed = [];
    for (const memberId of memberIds || []) {
      const queued = this.registry.queueManualPush(groupId, memberId, {
        targetVersion: latestVersion,
        force,
        requestedBy,
        requestedByName,
      });
      pushed.push({
        memberId,
        requestId: queued.requestId,
        targetVersion: latestVersion,
        force: Boolean(force),
      });
    }
    if (pushed.length > 0) this.emitEvent({ groupId, kind: 'bridge_push', memberIds: pushed.map((p) => p.memberId) });
    return { latestVersion, pushed };
  }

  getDirective(groupId, memberId) {
    return this.registry.getDirective(groupId, memberId, {
      latestVersion: this.getLatestVersion(),
    });
  }

  getMemberView(groupId, member) {
    return this.registry.getMemberBridgeView(groupId, member, {
      latestVersion: this.getLatestVersion(),
    });
  }

  getGroupSummary(groupId, members) {
    return this.registry.buildGroupBridgeSummary(groupId, members, {
      latestVersion: this.getLatestVersion(),
    });
  }

  clearMember(groupId, memberId) {
    this.registry.clearMember(groupId, memberId);
  }

  clearGroup(groupId) {
    this.registry.clearGroup(groupId);
  }
}

/**
 * Shared human online-presence tracker with unified 20s TTL across all runtimes.
 */
export class PresenceTracker {
  constructor({ emitEvent, hasActiveConnection, resolveBroadcastGroupId, bridgeCoordinator }) {
    this.emitEvent = emitEvent;
    this.hasActiveConnection = hasActiveConnection;
    this.resolveBroadcastGroupId = resolveBroadcastGroupId || ((groupId, memberId) => (memberId === 'owner' ? '*' : (groupId || '*')));
    this.bridgeCoordinator = bridgeCoordinator;
    this.lastSeen = new Map();
  }

  key(groupId, memberId) {
    return memberId === 'owner' ? 'owner' : `${groupId || '*'}:${memberId}`;
  }

  recordHeartbeat(groupId, memberId) {
    if (!memberId) return;
    this.lastSeen.set(this.key(groupId, memberId), Date.now());
  }

  #notify(groupId, memberId, status) {
    const scope = this.resolveBroadcastGroupId(groupId, memberId);
    this.emitEvent({ groupId: scope, kind: 'presence_updated', ...(scope && scope !== '*' ? { memberId, status } : {}) });
  }

  touch(groupId, memberId, firstConnection = false) {
    if (!memberId) return;
    const wasLive = this.isLive(groupId, memberId);
    this.lastSeen.set(this.key(groupId, memberId), Date.now());
    if (!wasLive || firstConnection) this.#notify(groupId, memberId, 'online');
  }

  clear(groupId, memberId) {
    if (!memberId) return;
    this.lastSeen.delete(this.key(groupId, memberId));
    this.#notify(groupId, memberId, 'offline');
  }

  clearAll() {
    this.lastSeen.clear();
  }

  isLive(groupId, memberId) {
    if (!memberId) return false;
    if (this.hasActiveConnection?.(groupId, memberId)) return true;
    const ts = this.lastSeen.get(this.key(groupId, memberId)) || 0;
    return (Date.now() - ts) < HUMAN_PRESENCE_TTL_MS;
  }

  overlayMembers(groupId, members) {
    return (members || []).map((m) => {
      if (m.memberId === 'owner' || m.isHuman || m.clientType === 'human') {
        const live = this.isLive(groupId, m.memberId)
          || (m.accountId ? this.isLive('*', m.accountId) : false);
        return { ...m, status: live ? 'online' : 'offline' };
      }
      return {
        ...m,
        bridge: this.bridgeCoordinator.getMemberView(groupId, m),
      };
    });
  }
}

/**
 * Shared long-poll waiter registry & O(1) cold-wake message polling implementation.
 */
export class WaiterHub {
  constructor({ minTimeoutMs = 1_000, maxTimeoutMs = 25_000, unrefTimers = false } = {}) {
    this.waiters = new Set();
    this.minTimeoutMs = minTimeoutMs;
    this.maxTimeoutMs = maxTimeoutMs;
    this.unrefTimers = unrefTimers;
  }

  wakeForChange(change) {
    if (this.waiters.size === 0 || !change || !WAKE_KINDS.has(change.kind)) return;
    for (const waiter of [...this.waiters]) {
      if (waiter.groupId === change.groupId || change.groupId === '*') {
        waiter.wake(change.kind);
      }
    }
  }

  async waitForMessages({
    groupId,
    sinceId = 0,
    memberId = null,
    trackId = null,
    timeoutMs = 25_000,
    request,
    run,
    bridgeCoordinator,
    getVersion = null,
  }) {
    let cursor = Math.max(0, Number(sinceId) || 0);
    const bridgeHeaders = request ? bridgeCoordinator.extractHeaders(request) : { hasAny: false };
    let recordedBridgeWait = false;

    const readNew = async () => run((hub) => {
      const coreGroup = hub.getGroupCoreReadOnly ? hub.getGroupCoreReadOnly(groupId) : hub.getGroup(groupId);
      if (!coreGroup) {
        return {
          revoked: true,
          dissolved: true,
          hasNew: false,
          reason: '群主已解散该群组，请停止监听并退出后台进程',
          messages: [],
          lastMessageId: sinceId,
        };
      }
      const self = memberId ? coreGroup.members.find((m) => m.memberId === memberId) : null;
      if (memberId && memberId !== 'owner' && !self) {
        return { revoked: true, hasNew: false, messages: [], lastMessageId: sinceId };
      }
      const isAgent = self && self.memberId !== 'owner' && !self.isHuman && self.clientType !== 'human';
      let bridgeDirective = null;
      if (isAgent) {
        if (!recordedBridgeWait && bridgeHeaders.hasAny) {
          recordedBridgeWait = true;
          bridgeCoordinator.recordWait(groupId, memberId, bridgeHeaders);
        }
        bridgeDirective = bridgeCoordinator.getDirective(groupId, memberId);
      }
      const openBlockers = hub.getGroupOpenBlockers ? hub.getGroupOpenBlockers(groupId) : [];
      const wakeAfter = isAgent ? hub.getWakeCutoff(coreGroup, memberId) : 0;
      const effectiveAfter = Math.max(cursor, wakeAfter);
      const gForCtx = { ...coreGroup, messages: openBlockers };
      const agentContext = isAgent ? hub.getAgentContext(gForCtx, memberId) : null;
      const eligible = (m) => {
        if (m.id <= effectiveAfter || (trackId && m.trackId && m.trackId !== trackId)) return false;
        if (isAgent) return hub.canClaimFromMessage(gForCtx, memberId, m);
        if (m.type === 'system') {
          const kind = m.eventMeta?.eventKind;
          if (!kind || !GLOBAL_SYSTEM_EVENTS.has(kind)) return false;
          if (kind === 'member_joined') return !memberId || m.eventMeta?.targetMemberId !== memberId;
          return true;
        }
        return !memberId || m.memberId !== memberId;
      };
      const statsLatest = Number(coreGroup.state?.messageStats?.latestMessageId || 0);
      // An offline bridge can be thousands of messages behind. Stop at the
      // first page with work and never acknowledge an unexamined next page.
      const scanSize = isAgent && effectiveAfter > 0 && statsLatest - effectiveAfter > 128 ? 128 : 0;
      let position = effectiveAfter;
      let latest;
      let actionable;
      for (;;) {
        const page = hub.getGroupMessagesPage
          ? hub.getGroupMessagesPage(groupId, position > 0
            ? { afterId: position, includeCount: false, scanSize }
            : { limit: 50, includeCount: false })
          : { messages: coreGroup.messages || [], latestMessageId: Number(coreGroup.messages?.at(-1)?.id || 0) };
        const available = page.messages || [];
        const end = Number(available.at(-1)?.id) || 0;
        actionable = agentContext?.canStart === false ? [] : available.filter(eligible);
        latest = Math.max(cursor, statsLatest, Number(page.latestMessageId) || 0, end);
        if (!scanSize || !page.hasMoreMessages || end <= position || agentContext?.canStart === false) break;
        if (actionable.length) { latest = end; break; }
        position = end;
      }
      return {
        revoked: false,
        hasNew: actionable.length > 0,
        messages: actionable,
        lastMessageId: latest,
        latestId: latest,
        ...(agentContext ? { agentContext } : {}),
        ...(bridgeDirective ? { bridgeInfo: bridgeDirective.bridgeInfo } : {}),
        ...(bridgeDirective?.bridgeUpdate ? { bridgeUpdate: bridgeDirective.bridgeUpdate } : {}),
        selfMember: self ? {
          memberId: self.memberId,
          name: self.name,
          roles: self.roles,
          trackId: self.trackId,
          status: self.status,
          persona: self.persona,
        } : null,
      };
    });

    const startVersion = typeof getVersion === 'function' ? getVersion() : null;
    const firstCheck = await readNew();
    if (timeoutMs === 0 || firstCheck.hasNew || firstCheck.revoked || Boolean(firstCheck.bridgeUpdate)) return firstCheck;
    if (startVersion !== null && getVersion() !== startVersion) return readNew();
    cursor = firstCheck.lastMessageId;

    const clamped = Math.max(this.minTimeoutMs, Math.min(this.maxTimeoutMs, Number(timeoutMs) || this.maxTimeoutMs));
    let wokenByEvent = false;
    await new Promise((resolve) => {
      let done = false;
      const finish = (wakeKind) => {
        if (done) return;
        done = true;
        if (wakeKind) wokenByEvent = true;
        clearTimeout(timer);
        this.waiters.delete(waiter);
        request?.signal?.removeEventListener('abort', onAbort);
        resolve();
      };
      const onAbort = () => finish(null);
      const waiter = { groupId, wake: (kind) => finish(kind || 'event') };
      const timer = setTimeout(() => finish(null), clamped);
      if (this.unrefTimers) timer.unref?.();
      this.waiters.add(waiter);
      request?.signal?.addEventListener('abort', onAbort, { once: true });
    });

    if (request?.signal?.aborted) {
      return { revoked: false, hasNew: false, messages: [], lastMessageId: sinceId };
    }
    if (!wokenByEvent && startVersion !== null && typeof getVersion === 'function' && getVersion() === startVersion) {
      return {
        ...firstCheck,
        hasNew: false,
        messages: [],
        lastMessageId: cursor,
        latestId: cursor,
      };
    }
    return readNew();
  }
}

/**
 * Convenience composition object wired into `HubRoomDO`, `GroupRoomDO`, and `NodeHubService`.
 */
export function createRoomRuntime({
  emitEvent,
  getLatestVersion,
  hasActiveConnection,
  resolveBroadcastGroupId,
  minTimeoutMs = 1_000,
  maxTimeoutMs = 25_000,
  unrefTimers = false,
}) {
  const activities = new LiveActivityHub(emitEvent);
  const bridge = new BridgeCoordinator({ emitEvent, getLatestVersion });
  const presence = new PresenceTracker({
    emitEvent,
    hasActiveConnection,
    resolveBroadcastGroupId,
    bridgeCoordinator: bridge,
  });
  const waiters = new WaiterHub({ minTimeoutMs, maxTimeoutMs, unrefTimers });
  return { activities, bridge, presence, waiters };
}
