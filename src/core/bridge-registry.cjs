'use strict';

const crypto = require('node:crypto');

const BRIDGE_VERSION = '2.6.0';
const BRIDGE_VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const BRIDGE_STALE_MS = 90_000;
const BRIDGE_UPDATING_TTL_MS = 90_000;
const BRIDGE_PUSH_DEFAULT_TTL_MS = 30 * 60_000;

function sanitizeBridgeVersion(value) {
  if (typeof value !== 'string') return null;
  const clean = value.trim();
  if (!clean || clean.length > 32 || !BRIDGE_VERSION_RE.test(clean)) return null;
  return clean;
}

function parseBridgeVersion(value) {
  const clean = sanitizeBridgeVersion(value);
  if (!clean) return null;
  const m = clean.match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/);
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    pre: m[4] ? m[4].split('.').map((p) => (/^\d+$/.test(p) ? Number(p) : p)) : [],
  };
}

function compareBridgeVersions(a, b) {
  const va = parseBridgeVersion(a);
  const vb = parseBridgeVersion(b);
  if (!va || !vb) return null;
  if (va.major !== vb.major) return va.major > vb.major ? 1 : -1;
  if (va.minor !== vb.minor) return va.minor > vb.minor ? 1 : -1;
  if (va.patch !== vb.patch) return va.patch > vb.patch ? 1 : -1;
  const aPre = va.pre.length > 0;
  const bPre = vb.pre.length > 0;
  if (!aPre && !bPre) return 0;
  if (!aPre) return 1;
  if (!bPre) return -1;
  const len = Math.max(va.pre.length, vb.pre.length);
  for (let i = 0; i < len; i++) {
    const x = va.pre[i];
    const y = vb.pre[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    if (x === y) continue;
    if (typeof x === 'number' && typeof y === 'number') return x > y ? 1 : -1;
    return String(x) > String(y) ? 1 : -1;
  }
  return 0;
}

function extractBridgeVersion(sourceText) {
  if (typeof sourceText !== 'string' || !sourceText) return null;
  const head = sourceText.slice(0, 6000);
  const match = head.match(/\bconst\s+BRIDGE_VERSION\s*=\s*['"]([^'"]{1,32})['"]/);
  return match ? sanitizeBridgeVersion(match[1]) : null;
}

function sanitizeShortToken(value, maxLen = 64) {
  if (typeof value !== 'string') return null;
  const clean = value.trim().replace(/[\r\n\t]+/g, ' ');
  if (!clean) return null;
  return clean.slice(0, maxLen);
}

class BridgeTelemetryRegistry {
  constructor() {
    this.entries = new Map();
  }

  key(groupId, memberId) {
    return `${groupId}:${memberId}`;
  }

  extractHeaders(request) {
    const get = (name) => {
      try {
        return request?.headers?.get?.(name) || '';
      } catch {
        return '';
      }
    };
    const version = sanitizeBridgeVersion(get('X-Bridge-Version'));
    const platform = sanitizeShortToken(get('X-Bridge-Platform'), 32);
    const rawMode = sanitizeShortToken(get('X-Bridge-Mode'), 24);
    const mode = rawMode === 'supervised' || rawMode === 'standalone' ? rawMode : null;
    const rawAuto = get('X-Bridge-Auto-Update').trim();
    const autoUpdate = rawAuto === '0' || rawAuto === 'false' ? false : (rawAuto === '1' || rawAuto === 'true' ? true : null);
    const ackRequestId = sanitizeShortToken(get('X-Bridge-Ack-Request'), 64);
    const skipAutoVersion = sanitizeBridgeVersion(get('X-Bridge-Skip-Auto-Version'));
    const hasAny = Boolean(version || platform || mode || autoUpdate !== null || ackRequestId || skipAutoVersion);
    return { hasAny, version, platform, mode, autoUpdate, ackRequestId, skipAutoVersion };
  }

  #ensure(groupId, memberId) {
    const k = this.key(groupId, memberId);
    let entry = this.entries.get(k);
    if (!entry) {
      entry = {
        version: null,
        platform: null,
        mode: null,
        autoUpdate: true,
        lastSeenAt: 0,
        updateState: 'idle',
        updateTarget: null,
        updateError: null,
        failedVersion: null,
        updatedAt: 0,
        skipAutoVersion: null,
        lastAckRequestId: null,
        pendingPush: null,
      };
      this.entries.set(k, entry);
    }
    return entry;
  }

  #pruneExpired(entry, now) {
    let changed = false;
    if (entry.pendingPush && now >= entry.pendingPush.expiresAt) {
      entry.pendingPush = null;
      if (entry.updateState === 'queued') {
        entry.updateState = 'idle';
        entry.updateTarget = null;
      }
      changed = true;
    }
    if (entry.updateState === 'updating' && entry.updatedAt && (now - entry.updatedAt) > BRIDGE_UPDATING_TTL_MS) {
      entry.updateState = 'idle';
      changed = true;
    }
    return changed;
  }

  recordWait(groupId, memberId, meta = {}, { now = Date.now() } = {}) {
    if (!groupId || !memberId || memberId === 'owner') return { changed: false, entry: null };
    const k = this.key(groupId, memberId);
    const existed = this.entries.has(k);
    const entry = this.#ensure(groupId, memberId);
    const wasConnected = existed && entry.lastSeenAt > 0 && (now - entry.lastSeenAt) < BRIDGE_STALE_MS;
    const prevSig = JSON.stringify([
      entry.version, entry.platform, entry.mode, entry.autoUpdate,
      entry.updateState, entry.updateTarget, entry.updateError,
      entry.pendingPush?.requestId || null,
    ]);

    this.#pruneExpired(entry, now);
    const version = sanitizeBridgeVersion(meta.version);
    if (version) entry.version = version;
    const platform = sanitizeShortToken(meta.platform, 32);
    if (platform) entry.platform = platform;
    if (meta.mode === 'supervised' || meta.mode === 'standalone') entry.mode = meta.mode;
    if (typeof meta.autoUpdate === 'boolean') entry.autoUpdate = meta.autoUpdate;
    entry.skipAutoVersion = sanitizeBridgeVersion(meta.skipAutoVersion) || null;
    entry.lastSeenAt = now;

    const ackRequestId = sanitizeShortToken(meta.ackRequestId, 64);
    if (ackRequestId) {
      entry.lastAckRequestId = ackRequestId;
      if (entry.pendingPush && entry.pendingPush.requestId === ackRequestId) {
        entry.pendingPush = null;
        if (entry.updateState !== 'failed') {
          entry.updateState = 'updated';
          entry.updateError = null;
          entry.updatedAt = now;
        }
      }
    }
    if (
      entry.pendingPush
      && !entry.pendingPush.force
      && entry.version
      && entry.pendingPush.targetVersion
      && compareBridgeVersions(entry.version, entry.pendingPush.targetVersion) >= 0
    ) {
      entry.lastAckRequestId = entry.pendingPush.requestId;
      entry.pendingPush = null;
      entry.updateState = 'updated';
      entry.updateError = null;
      entry.updatedAt = now;
    }
    if (
      entry.updateState === 'updating'
      && entry.version
      && entry.updateTarget
      && compareBridgeVersions(entry.version, entry.updateTarget) >= 0
      && (!entry.pendingPush || !entry.pendingPush.force)
    ) {
      entry.updateState = 'updated';
      entry.updateError = null;
      entry.failedVersion = null;
      entry.updatedAt = now;
    } else if (
      entry.updateState === 'failed'
      && entry.version
      && entry.updateTarget
      && compareBridgeVersions(entry.version, entry.updateTarget) >= 0
      && (!entry.failedVersion || compareBridgeVersions(entry.version, entry.failedVersion) > 0)
    ) {
      entry.updateState = 'updated';
      entry.updateError = null;
      entry.failedVersion = null;
      entry.updatedAt = now;
    }

    const nextSig = JSON.stringify([
      entry.version, entry.platform, entry.mode, entry.autoUpdate,
      entry.updateState, entry.updateTarget, entry.updateError,
      entry.pendingPush?.requestId || null,
    ]);
    const changed = !existed || !wasConnected || prevSig !== nextSig;
    return { changed, entry };
  }

  recordStatus(groupId, memberId, payload = {}, { now = Date.now() } = {}) {
    if (!groupId || !memberId || memberId === 'owner') return { changed: false, entry: null };
    const entry = this.#ensure(groupId, memberId);
    this.#pruneExpired(entry, now);

    const version = sanitizeBridgeVersion(payload.version || payload.bridgeVersion);
    if (version) entry.version = version;
    const platform = sanitizeShortToken(payload.platform, 32);
    if (platform) entry.platform = platform;
    if (payload.mode === 'supervised' || payload.mode === 'standalone') entry.mode = payload.mode;
    if (typeof payload.autoUpdate === 'boolean') entry.autoUpdate = payload.autoUpdate;
    entry.lastSeenAt = now;

    const state = ['idle', 'updating', 'updated', 'failed'].includes(payload.state) ? payload.state : 'idle';
    const targetVersion = sanitizeBridgeVersion(payload.targetVersion) || entry.updateTarget || null;
    const requestId = sanitizeShortToken(payload.requestId, 64);
    const errorText = sanitizeShortToken(payload.error || payload.reason, 240);

    if (state === 'updating') {
      entry.updateState = 'updating';
      entry.updateTarget = targetVersion;
      entry.updateError = null;
      entry.failedVersion = null;
      entry.updatedAt = now;
    } else if (state === 'updated') {
      if (requestId) {
        entry.lastAckRequestId = requestId;
        if (entry.pendingPush && entry.pendingPush.requestId === requestId) {
          entry.pendingPush = null;
        }
      }
      entry.updateState = 'updated';
      entry.updateTarget = targetVersion;
      entry.updateError = null;
      entry.failedVersion = null;
      entry.updatedAt = now;
    } else if (state === 'failed') {
      if (requestId) {
        entry.lastAckRequestId = requestId;
        if (entry.pendingPush && entry.pendingPush.requestId === requestId) {
          entry.pendingPush = null;
        }
      }
      entry.updateState = 'failed';
      entry.updateTarget = targetVersion;
      entry.updateError = errorText || '桥接脚本热更新失败';
      entry.failedVersion = entry.version || null;
      entry.updatedAt = now;
    } else {
      entry.updateState = 'idle';
      entry.updatedAt = now;
    }
    return { changed: true, entry };
  }

  queueManualPush(groupId, memberId, {
    targetVersion = BRIDGE_VERSION,
    force = true,
    requestedBy = 'owner',
    requestedByName = '',
    ttlMs = BRIDGE_PUSH_DEFAULT_TTL_MS,
    now = Date.now(),
  } = {}) {
    const entry = this.#ensure(groupId, memberId);
    const cleanTarget = sanitizeBridgeVersion(targetVersion) || BRIDGE_VERSION;
    const requestId = `upd_${now.toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
    const pendingPush = {
      requestId,
      targetVersion: cleanTarget,
      force: Boolean(force),
      requestedBy: sanitizeShortToken(requestedBy, 64) || 'owner',
      requestedByName: sanitizeShortToken(requestedByName, 64) || '',
      requestedAt: now,
      expiresAt: now + Math.max(60_000, Math.min(24 * 60 * 60_000, Number(ttlMs) || BRIDGE_PUSH_DEFAULT_TTL_MS)),
    };
    entry.pendingPush = pendingPush;
    entry.updateState = 'queued';
    entry.updateTarget = cleanTarget;
    entry.updateError = null;
    entry.updatedAt = now;
    entry.skipAutoVersion = null;
    return { requestId, pendingPush, entry };
  }

  getDirective(groupId, memberId, { latestVersion = BRIDGE_VERSION, now = Date.now() } = {}) {
    const cleanLatest = sanitizeBridgeVersion(latestVersion) || BRIDGE_VERSION;
    const entry = this.entries.get(this.key(groupId, memberId));
    if (entry) this.#pruneExpired(entry, now);
    const currentVersion = entry?.version || null;
    const cmp = currentVersion ? compareBridgeVersions(cleanLatest, currentVersion) : null;
    const updateAvailable = cmp === 1;
    const bridgeInfo = {
      latestVersion: cleanLatest,
      currentVersion,
      updateAvailable,
    };

    if (entry?.pendingPush && entry.pendingPush.requestId !== entry.lastAckRequestId) {
      return {
        immediate: true,
        bridgeInfo,
        bridgeUpdate: {
          action: 'reload',
          mode: 'manual',
          requestId: entry.pendingPush.requestId,
          targetVersion: entry.pendingPush.targetVersion || cleanLatest,
          force: Boolean(entry.pendingPush.force),
          scriptPath: '/hub-bridge.js',
        },
      };
    }

    if (
      updateAvailable
      && entry
      && entry.autoUpdate !== false
      && entry.skipAutoVersion !== cleanLatest
      && !(entry.updateState === 'failed' && entry.updateTarget === cleanLatest)
    ) {
      return {
        immediate: true,
        bridgeInfo,
        bridgeUpdate: {
          action: 'reload',
          mode: 'auto',
          requestId: null,
          targetVersion: cleanLatest,
          force: false,
          scriptPath: '/hub-bridge.js',
        },
      };
    }

    return {
      immediate: false,
      bridgeInfo,
      bridgeUpdate: null,
    };
  }

  getMemberBridgeView(groupId, member, { latestVersion = BRIDGE_VERSION, now = Date.now() } = {}) {
    if (!member || member.memberId === 'owner' || member.isHuman || member.clientType === 'human') {
      return null;
    }
    const cleanLatest = sanitizeBridgeVersion(latestVersion) || BRIDGE_VERSION;
    const entry = this.entries.get(this.key(groupId, member.memberId));
    if (entry) this.#pruneExpired(entry, now);
    const version = entry?.version || null;
    const connected = Boolean(entry && entry.lastSeenAt > 0 && (now - entry.lastSeenAt) < BRIDGE_STALE_MS);
    const activePending = entry?.pendingPush && now < entry.pendingPush.expiresAt ? entry.pendingPush : null;

    let status = 'legacy';
    if (entry?.updateState === 'updating') {
      status = 'updating';
    } else if (activePending) {
      status = 'queued';
    } else if (entry?.updateState === 'failed') {
      status = 'failed';
    } else if (version) {
      const cmp = compareBridgeVersions(version, cleanLatest);
      status = cmp !== null && cmp < 0 ? 'outdated' : 'up_to_date';
    }

    return {
      version,
      latestVersion: cleanLatest,
      status,
      connected,
      platform: entry?.platform || null,
      mode: entry?.mode || null,
      autoUpdate: entry ? entry.autoUpdate !== false : null,
      lastSeenAt: entry?.lastSeenAt ? new Date(entry.lastSeenAt).toISOString() : null,
      updateState: entry?.updateState || 'idle',
      updateTarget: entry?.updateTarget || null,
      updateError: entry?.updateError || null,
      updatedAt: entry?.updatedAt ? new Date(entry.updatedAt).toISOString() : null,
      pendingRequestId: activePending?.requestId || null,
      canRemotePush: Boolean(version),
    };
  }

  buildGroupBridgeSummary(groupId, members, { latestVersion = BRIDGE_VERSION, now = Date.now() } = {}) {
    const cleanLatest = sanitizeBridgeVersion(latestVersion) || BRIDGE_VERSION;
    const summary = {
      latestVersion: cleanLatest,
      totalAi: 0,
      connectedCount: 0,
      upToDateCount: 0,
      outdatedCount: 0,
      updatingCount: 0,
      queuedCount: 0,
      failedCount: 0,
      legacyCount: 0,
    };
    for (const m of members || []) {
      const view = m.bridge !== undefined
        ? m.bridge
        : this.getMemberBridgeView(groupId, m, { latestVersion: cleanLatest, now });
      if (!view) continue;
      summary.totalAi += 1;
      if (view.connected) summary.connectedCount += 1;
      if (view.status === 'up_to_date') summary.upToDateCount += 1;
      else if (view.status === 'outdated') summary.outdatedCount += 1;
      else if (view.status === 'updating') summary.updatingCount += 1;
      else if (view.status === 'queued') summary.queuedCount += 1;
      else if (view.status === 'failed') summary.failedCount += 1;
      else summary.legacyCount += 1;
    }
    return summary;
  }

  clearMember(groupId, memberId) {
    if (!groupId || !memberId) return;
    this.entries.delete(this.key(groupId, memberId));
  }

  clearGroup(groupId) {
    if (!groupId) return;
    const prefix = `${groupId}:`;
    for (const k of [...this.entries.keys()]) {
      if (k.startsWith(prefix)) this.entries.delete(k);
    }
  }
}

module.exports = {
  BRIDGE_VERSION,
  BRIDGE_VERSION_RE,
  BRIDGE_STALE_MS,
  BRIDGE_UPDATING_TTL_MS,
  BRIDGE_PUSH_DEFAULT_TTL_MS,
  sanitizeBridgeVersion,
  parseBridgeVersion,
  compareBridgeVersions,
  extractBridgeVersion,
  sanitizeShortToken,
  BridgeTelemetryRegistry,
};
