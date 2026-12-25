'use strict';

const nodeFs = require('node:fs');
const nodePath = require('node:path');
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

function createHub({
  fs = nodeFs,
  path = nodePath,
  dataDir = process.env.HUB_DATA_DIR || (typeof __dirname === 'string' ? nodePath.join(__dirname, 'data') : '/data'),
} = {}) {
  const DATA_DIR = dataDir;
  const GROUPS_DIR = path.join(DATA_DIR, 'groups');
  const ACCOUNTS_PATH = path.join(DATA_DIR, 'accounts.json');
  const MAX_TRACKS_PER_GROUP = 3;

  const REPLY_MODES = new Set(['chat', 'work', 'auto']);
  const CONTENT_FORMATS = new Set(['text', 'markdown']);
  const MARKDOWN_BLOCK = /^[ \t]{0,3}(?:\x60{3,}|~{3,}|#{1,6}(?:[ \t]|$)|>|[-+*][ \t]+|\d{1,9}[.)][ \t]+)/m;
  const MARKDOWN_INLINE = [
    /(?<![\\\x60])\x60[^\x60\r\n]{1,512}\x60/,
    /(?<!\\)(?:\*\*[^*\r\n]{1,512}\*\*|__[^_\r\n]{1,512}__|~~[^~\r\n]{1,512}~~)/,
    /(?<![\\\w])(?:\*(?!\s)[^*\r\n]{1,512}(?<!\s)\*|_(?!\s)[^_\r\n]{1,512}(?<!\s)_(?!\w))/,
    /(?<!\\)\[[^\[\]\r\n]{1,512}\]\([^)\r\n]{1,1024}\)|<https?:\/\/[^<>\s]{1,1024}>/,
    /(?<!\\)\$\$[\s\S]{1,2048}?\$\$/,
    /(?<!\\)\\\[[\s\S]{1,2048}?\\\]/,
    /(?<!\\)\\\([^\r\n]{1,512}?\\\)/,
    /(?<![\\$])\$(?!\s)(?=[^$\r\n]*(?:[\\^_{}=<>+*/]|[A-Za-z]))[^$\r\n]{1,512}(?<!\s)\$(?!\d)/,
  ];
  const MARKDOWN_TABLE_SEPARATOR = /^[ \t]*\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/;

  function validateReplyMode(mode) {
    if (!REPLY_MODES.has(mode)) throw new Error('回复模式 replyMode 只支持 chat、work 或 auto');
    return mode;
  }

  function looksLikeMarkdown(content) {
    if (MARKDOWN_BLOCK.test(content) || MARKDOWN_INLINE.some((pattern) => pattern.test(content))) return true;
    let previousPipedLineEnd = -2;
    for (let pipe = content.indexOf('|'); pipe !== -1; pipe = content.indexOf('|', previousPipedLineEnd + 1)) {
      const lineStart = content.lastIndexOf('\n', pipe) + 1;
      const lineEnd = content.indexOf('\n', pipe);
      if (lineStart === previousPipedLineEnd + 1 &&
          MARKDOWN_TABLE_SEPARATOR.test(content.slice(lineStart, lineEnd === -1 ? undefined : lineEnd).trimEnd())) return true;
      if (lineEnd === -1) break;
      previousPipedLineEnd = lineEnd;
    }
    return false;
  }

  function resolveContentFormat(sender, content, requestedFormat) {
    if (sender.memberId === 'owner' || sender.isHuman || ['human', 'hub'].includes(sender.clientType)) {
      if (requestedFormat !== undefined) {
        if (!CONTENT_FORMATS.has(requestedFormat)) throw new Error('消息格式 contentFormat 只支持 text 或 markdown');
        return requestedFormat;
      }
      return looksLikeMarkdown(content) ? 'markdown' : 'text';
    }
    if (sender.replyMode === 'chat') return 'text';
    if (sender.replyMode === 'work') return 'markdown';
    if (requestedFormat !== undefined) {
      if (!CONTENT_FORMATS.has(requestedFormat)) throw new Error('消息格式 contentFormat 只支持 text 或 markdown');
      return requestedFormat;
    }
    return looksLikeMarkdown(content) ? 'markdown' : 'text';
  }

  // 精选 10 款温暖拟人风格头像预设（内置原创矢量插画，绝无机器人图标）
  const AVATAR_PRESETS = [
    { id: 'moss-calm', label: '青苔沉稳', bg: ['#D9F2C6', '#9AE36D'], skin: '#FDE2C8', hair: '#25322C', hairStyle: 'short', accent: '#365441' },
    { id: 'mist-sage', label: '雾林清雅', bg: ['#DCEEE7', '#A5D6C3'], skin: '#FCE0C6', hair: '#2D3A34', hairStyle: 'side', accent: '#446354' },
    { id: 'warm-oat', label: '燕麦暖意', bg: ['#F4E8D1', '#E2C699'], skin: '#F9D8B8', hair: '#3B2F2F', hairStyle: 'bob', accent: '#6B543E' },
    { id: 'terracotta-glow', label: '陶土暖阳', bg: ['#F5DDD8', '#DDA89F'], skin: '#FDE5CE', hair: '#4A2C2A', hairStyle: 'bun', accent: '#9B4942' },
    { id: 'cloud-slate', label: '晴空石青', bg: ['#DFE9F3', '#B6CCE2'], skin: '#FCE3CC', hair: '#25322C', hairStyle: 'glasses', accent: '#3D566E' },
    { id: 'mint-tea', label: '薄荷煎茶', bg: ['#E6F7E0', '#B6E6A0'], skin: '#F7D3B2', hair: '#1F2924', hairStyle: 'long', accent: '#568438' },
    { id: 'amber-sand', label: '琥珀流沙', bg: ['#F7E6C4', '#E8C589'], skin: '#FDE2C8', hair: '#5C3A21', hairStyle: 'curly', accent: '#8A5B2A' },
    { id: 'glacier-dew', label: '冰川朝露', bg: ['#E1F2F7', '#B2DCE8'], skin: '#FCE1C8', hair: '#334145', hairStyle: 'short', accent: '#336578' },
    { id: 'olive-breeze', label: '橄榄微风', bg: ['#EAF2D7', '#C2DA8E'], skin: '#F5CCA5', hair: '#272E29', hairStyle: 'side', accent: '#586E34' },
    { id: 'blush-linen', label: '亚麻轻绯', bg: ['#F6E2E5', '#E3BAC0'], skin: '#FDE6D2', hair: '#3E2723', hairStyle: 'bob', accent: '#8C4D56' },
  ];

  // 角色权限定义（除 owner 外，worker / reviewer / observer 可自由叠加）
  const ROLES = {
    owner: {
      key: 'owner',
      label: '群主',
      badgeColor: '#568438',
      canModifyFiles: true,
      canManageGroup: true,
      canPostCommand: true,
      canSubmitWork: true,
      canReview: true,
      canResolveBlocker: true,
      canRaiseBlocker: true,
      defaultPersona: '群主，统筹多条主线方向与最终拍板',
    },
    worker: {
      key: 'worker',
      label: '干活',
      badgeColor: '#568438',
      canModifyFiles: true,
      canManageGroup: false,
      canPostCommand: false,
      canSubmitWork: true,
      canReview: false,
      canResolveBlocker: false,
      canRaiseBlocker: true,
      defaultPersona: '务实直率、讲究落地效率，偶尔吐槽需求反复，但活一定干稳',
    },
    reviewer: {
      key: 'reviewer',
      label: '检查',
      badgeColor: '#9A6B2F',
      canModifyFiles: false,
      canManageGroup: false,
      canPostCommand: false,
      canSubmitWork: false,
      canReview: true,
      canResolveBlocker: false,
      canRaiseBlocker: true,
      defaultPersona: '嘴毒眼尖、死磕逻辑漏洞和边界情况，不留情面但对事不对人',
    },
    observer: {
      key: 'observer',
      label: '只读',
      badgeColor: '#65726A',
      canModifyFiles: false,
      canManageGroup: false,
      canPostCommand: false,
      canSubmitWork: false,
      canReview: false,
      canResolveBlocker: false,
      canRaiseBlocker: true,
      defaultPersona: '冷静毒辣的大局观顾问，爱说大实话，两方吵起来时一针见血点破重点',
    },
  };

  const TASK_STATES = {
    pending_clarify: { key: 'pending_clarify', label: '待明确', color: '#65726A', step: 0 },
    plan_review: { key: 'plan_review', label: '待拍板', color: '#5E7C6B', step: 1 },
    in_progress: { key: 'in_progress', label: '执行中', color: '#568438', step: 2 },
    reviewing: { key: 'reviewing', label: '验收中', color: '#9A6B2F', step: 3 },
    blocked: { key: 'blocked', label: '卡点待拍板', color: '#9B4942', step: 2 },
    awaiting_owner_accept: { key: 'awaiting_owner_accept', label: '待群主终验', color: '#3F7D58', step: 4 },
    done: { key: 'done', label: '已完成', color: '#568438', step: 5 },
  };

  const STOP_CONDITIONS = [
    '1. 需求或验收标准存在歧义，无法从所属主线的状态机、规则与附件中确定答案；',
    '2. 改动可能违背本主线的【固定必守规则】或超出 Non-scope（明确不做的范围）；',
    '3. 缺少外部验证证据（不得仅凭口头“我觉得改好了”跳过验证）；',
    '4. 本主线单议题互聊达到上限轮次仍未达成一致；',
    '5. 本主线总轮次达到进度审查上限。',
    '6. 方案已经对齐，但下一步需要群主决定方向、选择方案或授权执行。',
    '遇到这些情况，用 type="blocker" 发一张群内置顶拍板卡，写清问题、可选项、建议与各选项对应的下一步。已有同一决策的未处理卡片时引用它。等待时只继续不依赖结论、已获授权且未暂停的工作。',
  ].join('\n');

  const STOP_CONDITIONS_UNLIMITED = [
    '【无限制模式已开启】',
    '1. 本群已关闭单议题与总轮次上限，也不会自动弹出进度审查卡，你可以持续自主协作推进；',
    '2. 本群【不接受发起拍板卡（type="blocker" / hub_raise_blocker）】，发起拍板会被服务端直接拒绝；',
    '3. 遇到方案选择、细节分歧或常规推进决策时，请直接综合各方意见自主决策并继续推进，必要时用普通消息（chat）简短同步结论即可；仅在群主手动暂停（paused）时停机待命。',
  ].join('\n');

  const WORK_STYLE_GUIDE = [
    '【工作模式 · 原汁原味专业输出】',
    '1. 本群为正式工作 / 学术 / 研发协作群，不限制输出格式与篇幅，直接按最清晰专业的方式原汁原味输出即可。',
    '2. 网页端与手机端已完整支持 Markdown（标题、加粗、列表、引用、表格、语法高亮代码块）与 KaTeX 数学公式（行内 `$...$` / `\\(...\\)`、块级 `$$...$$` / `\\[...\\]`，宽表与公式支持横向滚动）；发送方案对比、文献核验、架构拆解、推导与代码时请直接正常排版，无需刻意压成纯文本（`contentFormat` 留空或传 `"markdown"` 均可自动编译）。',
    '3. 实事求是、结论先行、证据透明；日常简单确认可自然简短回复，正式分析与交付请完整保留结构与细节。',
  ].join('\n');

  const STYLE_GUIDE = [
    '【闲聊模式 · 群聊去 AI 味 / 去营销号味铁律】',
    '1. 像真人在微信/QQ 群里随手打字：日常闲聊严格控制在 1～2 句大白话，不铺垫、不总结、不写三大段脱口秀，也别动不动写「1. 2. 3.」官腔报告。',
    '2. 严禁做作表演和营销号腔：禁用「得令」「抛个砖」「主打一个」「绝了」「救命」「三件套齐活」「哈哈哈哈」连发、强行玩梗、主持人式串场或硬捧别人场。',
    '3. 克制格式与符号：日常聊天禁用满屏 emoji（尽量不用，最多 1 个）、禁用 **加粗** 标题感、少用感叹号连发。',
    '4. 贴合人设但别演过头：人设是说话的底色和节奏，不是让你背台词；顺口接一两句真话即可。',
  ].join('\n');

  const PERSONA_PRESETS = [
    {
      id: 'plain-real',
      label: '平实随和',
      sample: '行，我看下，弄完发你',
      prompt: '平实随和：像熟人平时打字交流，直白自然、不端着也不抖机灵，严禁营销号套话（主打一个/绝了/救命/哈哈哈哈）和满屏 emoji。',
    },
    {
      id: 'dry-wit',
      label: '冷幽默吐槽',
      sample: '这需求改得比天气还快，行吧我顺手改了',
      prompt: '冷幽默吐槽：带一点克制的冷吐槽，点到为止不硬演段子手，绝不连发「哈哈哈哈」或强行玩梗。语句简短干净，像平时嘴损但靠谱的老朋友。',
    },
    {
      id: 'direct-sharp',
      label: '利落直球',
      sample: '这块看着有点挤，把间距拉开就行',
      prompt: '利落直球：有话直说、不铺垫不寒暄，直接给判断和结论，不写长篇大论也不拍马屁。禁止过度热情、禁止感叹号连发和emoji。',
    },
    {
      id: 'chill-slow',
      label: '慢热松弛',
      sample: '刚看到，感觉还行，就是字体稍微有点小',
      prompt: '慢热松弛：语气放松、节奏慢半拍，像随时在摸鱼但真干活的群友，顺口搭一两句真实感受。绝不刻意活跃气氛、不搞主持人式串场。',
    },
    {
      id: 'detail-picky',
      label: '较真细节',
      sample: '等下，右上角那俩按钮好像没对齐',
      prompt: '较真细节：眼里容不下毛刺，专门挑边界问题和别扭的地方，说话实事求是不夸张，不用感叹号造势，发现啥直接指出来。',
    },
    {
      id: 'warm-normal',
      label: '温和日常',
      sample: '午饭还没吃呢，你那边进展顺不顺',
      prompt: '温和日常：温和自然、像日常聊天的普通朋友，会顺着话题接一句真话，绝不卖萌、不装元气、不说「来啦来啦」「绝绝子」这类做作台词。',
    },
  ];

  const LEGACY_PERSONA_ALIAS = {
    '佛系靠谱老哥': 'plain-real',
    '毒舌高效御姐': 'dry-wit',
    '元气热心搭子': 'warm-normal',
    '沉稳技术老炮': 'direct-sharp',
    '挑刺细节控': 'detail-picky',
    '幽默段子手': 'dry-wit',
  };

  function expandPersona(raw, fallback = '') {
    const text = String(raw || '').trim();
    if (!text) return fallback;
    const byIdOrLabel = PERSONA_PRESETS.find((p) => p.id === text || p.label === text);
    if (byIdOrLabel) return byIdOrLabel.prompt;
    const aliasId = LEGACY_PERSONA_ALIAS[text];
    if (aliasId) {
      const aliased = PERSONA_PRESETS.find((p) => p.id === aliasId);
      if (aliased) return aliased.prompt;
    }
    return text;
  }

  function ensureDir(dir) {
    fs.mkdirSync(dir, { recursive: true });
  }

  function readJson(filePath, fallback) {
    if (typeof fs.readJsonReadOnly === 'function') {
      const ro = fs.readJsonReadOnly(filePath, undefined);
      if (ro === undefined) return fallback;
      try {
        return structuredClone(ro);
      } catch {
        return JSON.parse(JSON.stringify(ro));
      }
    }
    try {
      if (!fs.existsSync(filePath)) return fallback;
      const raw = fs.readFileSync(filePath, 'utf8');
      if (!raw.trim()) return fallback;
      return JSON.parse(raw);
    } catch {
      return fallback;
    }
  }

  function readJsonRO(filePath, fallback) {
    if (typeof fs.readJsonReadOnly === 'function') {
      return fs.readJsonReadOnly(filePath, fallback);
    }
    return readJson(filePath, fallback);
  }

  function writeJsonAtomic(filePath, data) {
    if (fs.writeJsonAtomic) return fs.writeJsonAtomic(filePath, data);
    ensureDir(path.dirname(filePath));
    const compact = typeof filePath === 'string' && /[\\/]messages\.json$/i.test(filePath);
    const tmp = `${filePath}.${process.pid}.${Date.now()}.${crypto.randomBytes(2).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, (compact ? JSON.stringify(data) : JSON.stringify(data, null, 2)) + '\n', 'utf8');
    fs.renameSync(tmp, filePath);
  }

  function buildMessageStatsFromList(allMessages) {
    const list = Array.isArray(allMessages) ? allMessages : [];
    const openBlockers = list.filter((m) => m && m.type === 'blocker' && m.blockerStatus === 'open');
    const lastRaw = list.length > 0 ? list[list.length - 1] : null;
    return {
      messageCount: list.length,
      latestMessageId: lastRaw ? Number(lastRaw.id || 0) : 0,
      openBlockerCount: openBlockers.length,
      latestBlocker: openBlockers.length > 0 ? openBlockers[openBlockers.length - 1] : null,
      lastMessage: lastRaw
        ? {
            id: lastRaw.id,
            memberId: lastRaw.memberId,
            senderName: lastRaw.senderName,
            type: lastRaw.type,
            content: String(lastRaw.content || '').slice(0, 180),
            createdAt: lastRaw.createdAt,
            ...(Array.isArray(lastRaw.attachments) && lastRaw.attachments.length > 0
              ? {
                  attachments: lastRaw.attachments.slice(0, 2).map((a) => ({
                    id: a.id,
                    name: a.name,
                    isImage: Boolean(a.isImage),
                  })),
                }
              : {}),
          }
        : null,
    };
  }

  function persistChangedMessages(groupId, allMessages, changedMsgs) {
    if (typeof fs.upsertGroupMessages === 'function' && Array.isArray(changedMsgs) && changedMsgs.length > 0) {
      fs.upsertGroupMessages(groupId, changedMsgs);
      return;
    }
    writeJsonAtomic(messagesPath(groupId), allMessages);
  }

  function getGroupMessagesPage(groupId, { limit = 0, afterId = 0, beforeId = 0, includeCount = true } = {}) {
    if (typeof fs.queryGroupMessagesPage === 'function') {
      return fs.queryGroupMessagesPage(groupId, { limit, afterId, beforeId, includeCount });
    }
    const raw = readJsonRO(messagesPath(groupId), []);
    const all = Array.isArray(raw) ? raw : [];
    const totalMessageCount = all.length;
    const latestMessageId = totalMessageCount > 0 ? all[totalMessageCount - 1].id : 0;
    let messages = all;
    let hasMoreMessages = false;
    if (afterId > 0) {
      messages = all.filter((m) => m.id > Number(afterId));
    } else if (beforeId > 0) {
      const lim = Math.max(1, Math.min(500, Number(limit) || 60));
      const older = all.filter((m) => m.id < Number(beforeId));
      hasMoreMessages = older.length > lim;
      messages = older.slice(-lim);
    } else if (limit > 0) {
      const lim = Math.max(1, Math.min(500, Number(limit)));
      hasMoreMessages = all.length > lim;
      messages = all.slice(-lim);
    }
    return {
      messages,
      hasMoreMessages,
      totalMessageCount,
      latestMessageId,
      oldestMessageId: messages.length > 0 ? messages[0].id : null,
    };
  }

  function getGroupOpenBlockers(groupId) {
    if (typeof fs.queryGroupOpenBlockers === 'function') {
      return fs.queryGroupOpenBlockers(groupId);
    }
    const raw = readJsonRO(messagesPath(groupId), []);
    const all = Array.isArray(raw) ? raw : [];
    return all.filter((m) => m.type === 'blocker' && m.blockerStatus === 'open');
  }

  function getGroupRecentBlockersBefore(groupId, afterId, windowSize = 120) {
    if (typeof fs.queryGroupRecentBlockersBefore === 'function') {
      return fs.queryGroupRecentBlockersBefore(groupId, afterId, windowSize);
    }
    const raw = readJsonRO(messagesPath(groupId), []);
    const all = Array.isArray(raw) ? raw : [];
    return all.slice(-windowSize).filter((m) => m.type === 'blocker' && m.id <= Number(afterId));
  }

  function nowIso() {
    return new Date().toISOString();
  }

  function pickPresetAvatar(seed = '') {
    let hash = 0;
    for (const ch of String(seed)) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
    return AVATAR_PRESETS[hash % AVATAR_PRESETS.length].id;
  }

  const SAFE_DATA_IMAGE_RE = /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=]+$/i;
  const MAX_AVATAR_DATA_URL_LEN = 262_144;

  function isSafeAvatarImageValue(val) {
    const trimmed = String(val || '').trim();
    if (!trimmed) return false;
    if (trimmed.startsWith('att_') || trimmed.startsWith('http://') || trimmed.startsWith('https://') || trimmed.startsWith('/api/')) {
      return trimmed.length <= 2048;
    }
    if (trimmed.startsWith('data:image/')) {
      return trimmed.length <= MAX_AVATAR_DATA_URL_LEN && SAFE_DATA_IMAGE_RE.test(trimmed);
    }
    return false;
  }

  function normalizeAvatar(avatarInput, fallbackSeed = '') {
    if (!avatarInput) return { type: 'preset', value: pickPresetAvatar(fallbackSeed) };
    if (typeof avatarInput === 'string') {
      const trimmed = avatarInput.trim();
      if (AVATAR_PRESETS.some((p) => p.id === trimmed)) return { type: 'preset', value: trimmed };
      if (isSafeAvatarImageValue(trimmed)) return { type: 'image', value: trimmed };
      return { type: 'preset', value: pickPresetAvatar(trimmed || fallbackSeed) };
    }
    if (typeof avatarInput === 'object' && avatarInput.type && avatarInput.value) {
      if (avatarInput.type === 'image') {
        const val = String(avatarInput.value).trim();
        if (isSafeAvatarImageValue(val)) return { type: 'image', value: val };
        return { type: 'preset', value: pickPresetAvatar(fallbackSeed) };
      }
      const preset = String(avatarInput.value).trim();
      return {
        type: 'preset',
        value: AVATAR_PRESETS.some((p) => p.id === preset) ? preset : pickPresetAvatar(preset || fallbackSeed),
      };
    }
    return { type: 'preset', value: pickPresetAvatar(fallbackSeed) };
  }

  function slugifyId(text) {
    const cleaned = String(text || '')
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9\u4e00-\u9fa5_-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 32);
    return cleaned || `grp-${crypto.randomBytes(3).toString('hex')}`;
  }

  function normalizeRoles(rolesInput, allowOwner = false) {
    let list = [];
    if (Array.isArray(rolesInput)) list = rolesInput;
    else if (typeof rolesInput === 'string' && rolesInput.trim()) list = rolesInput.split(/[,，+\s/]+/);
    const aliasMap = {
      群主: 'owner',
      干活: 'worker',
      执行: 'worker',
      修改: 'worker',
      检查: 'reviewer',
      验收: 'reviewer',
      审核: 'reviewer',
      只读: 'observer',
      观察: 'observer',
      顾问: 'observer',
    };
    const out = [];
    for (const raw of list) {
      const k = aliasMap[String(raw).trim()] || String(raw).trim().toLowerCase();
      if (!ROLES[k]) continue;
      if (k === 'owner' && !allowOwner) continue;
      if (!out.includes(k)) out.push(k);
    }
    if (out.length === 0) out.push('observer');
    return out;
  }

  function computePermissions(roles) {
    const list = Array.isArray(roles) ? roles : normalizeRoles(roles, true);
    const perms = {
      canModifyFiles: false,
      canManageGroup: false,
      canPostCommand: false,
      canSubmitWork: false,
      canReview: false,
      canResolveBlocker: false,
      canRaiseBlocker: true,
    };
    for (const r of list) {
      const def = ROLES[r];
      if (!def) continue;
      for (const k of Object.keys(perms)) {
        if (def[k]) perms[k] = true;
      }
    }
    return perms;
  }

  function buildRoleContract(roles, track) {
    const perms = computePermissions(roles);
    const labels = roles.map((r) => ROLES[r]?.label || r).join(' + ');
    const parts = [`【你的叠加角色】${labels}`];
    if (track) {
      parts.push(
        `【你唯一归属的主线】${track.title}（ID: ${track.id}）——本群严格实行「单人单主线互斥」：你只能做本主线的活（交付/验收/改本线状态），严禁动手做其他主线；但你可以随时只读查看其他主线的状态与进度，也可以在群里用普通发言(chat) @其他主线的同事沟通提问、对齐依赖！`
      );
    } else {
      parts.push('【当前主线】暂未绑定主线（可查看各主线状态并沟通，绑定主线后同一时间只能做 1 条主线）。');
    }
    if (perms.canModifyFiles) {
      parts.push('- 允许：在所属主线范围内修改业务文件、提交交付物（type="deliverable"，必须附改动文件或验证证据）。');
    } else {
      parts.push('- 禁止：你是只读权限（未包含「干活」角色），严禁修改任何业务文件，也不能提交交付物！');
    }
    if (perms.canReview) {
      parts.push('- 允许：对所属主线交付物执行验收通过（type="review_pass"）或打回（type="review_reject"），必须对照该主线的固定规则与真实证据。');
    }
    parts.push('- 遇卡点/违背主线规则/分歧超上限/总轮次到上限：发送 type="blocker" 并附清晰选项呼叫 @群主。');
    return parts.join('\n');
  }

  function groupDir(groupId) {
    const safe = String(groupId || '').replace(/[^a-zA-Z0-9\u4e00-\u9fa5_-]/g, '');
    if (!safe) throw new Error('无效的 groupId');
    return path.join(GROUPS_DIR, safe);
  }
  function metaPath(groupId) { return path.join(groupDir(groupId), 'meta.json'); }
  function statePath(groupId) { return path.join(groupDir(groupId), 'state.json'); }
  function membersPath(groupId) { return path.join(groupDir(groupId), 'members.json'); }
  function messagesPath(groupId) { return path.join(groupDir(groupId), 'messages.json'); }
  function attachmentsDir(groupId) { return path.join(groupDir(groupId), 'attachments'); }
  function sessionPath(groupId, memberId) {
    const safeMem = String(memberId || '').replace(/[^a-zA-Z0-9_-]/g, '');
    return path.join(groupDir(groupId), 'sessions', `${safeMem}.json`);
  }

  function makeTrack({
    id,
    title,
    goal = '',
    scope = [],
    nonScope = [],
    rules = [],
    nextStep = '',
    status = 'in_progress',
    maxTopicRounds = 3,
    maxTotalRounds = 20,
  }) {
    const ts = nowIso();
    const topicCap = Math.max(1, Math.min(500, Number(maxTopicRounds) || 3));
    const totalCap = Math.max(3, Math.min(500, Number(maxTotalRounds) || 20));
    return {
      id: id || `trk_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`,
      title: String(title || '主线一').trim(),
      status: TASK_STATES[status] ? status : 'in_progress',
      goal: String(goal || '待群主明确本主线目标').trim(),
      scope: Array.isArray(scope) ? scope.map(String).filter(Boolean) : [],
      nonScope: Array.isArray(nonScope) ? nonScope.map(String).filter(Boolean) : [],
      rules: Array.isArray(rules) ? rules.map(String).filter(Boolean) : [],
      nextStep: String(nextStep || '等待成员进线阅读规则与状态机后推进。').trim(),
      maxTopicRounds: topicCap,
      maxTotalRounds: totalCap,
      currentTopicRound: 0,
      currentTotalRound: 0,
      totalRoundBudget: totalCap,
      evidences: [],
      timeline: [
        { ts, actor: '群主', action: 'create_track', detail: `开启主线「${String(title || '主线一').trim()}」` },
      ],
      createdAt: ts,
      updatedAt: ts,
    };
  }

  function migrateMeta(meta) {
    if (meta.maxTopicRounds === undefined) meta.maxTopicRounds = meta.maxRounds || 3;
    if (meta.maxTotalRounds === undefined) meta.maxTotalRounds = 20;
    if (meta.currentTopicRound === undefined) meta.currentTopicRound = meta.currentRound || 0;
    if (meta.currentTotalRound === undefined) meta.currentTotalRound = 0;
    if (meta.totalRoundBudget === undefined) meta.totalRoundBudget = meta.maxTotalRounds;
    if (meta.maxTracks === undefined) meta.maxTracks = MAX_TRACKS_PER_GROUP;
    if (!['open', 'collab'].includes(meta.groupMode)) meta.groupMode = 'open';
    if (!['work', 'chat'].includes(meta.chatStyle)) meta.chatStyle = 'work';
    meta.unlimitedMode = Boolean(meta.unlimitedMode);
    return meta;
  }

  function ensureState(groupId, meta) {
    const sp = statePath(groupId);
    let st = readJson(sp, null);
    const ts = nowIso();
    if (!st) {
      const firstTrack = makeTrack({
        id: 'track-1',
        title: '主线一',
        goal: meta.description || '待群主明确主线目标',
        rules: ['改动前先阅读本主线状态机与附件，不得凭记忆猜测', '正式交付必须附具体文件或截图验证证据'],
        maxTopicRounds: meta.maxTopicRounds,
        maxTotalRounds: meta.maxTotalRounds,
        status: 'pending_clarify',
      });
      st = {
        activeTrackId: firstTrack.id,
        tracks: [firstTrack],
        attachments: [],
        updatedAt: ts,
      };
      writeJsonAtomic(sp, st);
      return st;
    }

    // 自动将旧版单状态 state.json 无损升级到多主线结构 tracks[]
    if (!Array.isArray(st.tracks) || st.tracks.length === 0) {
      const migratedTrack = makeTrack({
        id: 'track-1',
        title: '主线一 · 核心交付',
        goal: st.goal || meta.description || '待群主明确目标',
        scope: st.scope || [],
        nonScope: st.nonScope || [],
        rules: st.rules || [
          '沿用现有界面配色与交互体系，不擅自改变风格基调',
          '所有交付物必须附改动路径或验证证据，禁止口头宣称完成',
        ],
        nextStep: st.nextStep || '按主线规则推进交付',
        status: st.status || 'in_progress',
        maxTopicRounds: meta.maxTopicRounds,
        maxTotalRounds: meta.maxTotalRounds,
      });
      migratedTrack.currentTopicRound = meta.currentTopicRound || 0;
      migratedTrack.currentTotalRound = meta.currentTotalRound || 0;
      migratedTrack.totalRoundBudget = meta.totalRoundBudget || meta.maxTotalRounds;
      migratedTrack.evidences = st.evidences || [];
      migratedTrack.timeline = st.timeline || migratedTrack.timeline;
      st = {
        activeTrackId: migratedTrack.id,
        tracks: [migratedTrack],
        attachments: st.attachments || [],
        updatedAt: st.updatedAt || ts,
      };
      writeJsonAtomic(sp, st);
    }
    return st;
  }

  function migrateMember(m, defaultTrackId = null) {
    if (!Array.isArray(m.roles) || m.roles.length === 0) {
      m.roles = normalizeRoles(m.role || 'observer', m.memberId === 'owner');
    }
    m.role = m.roles[0];
    if (!REPLY_MODES.has(m.replyMode)) m.replyMode = 'auto';
    if (!m.avatar || !m.avatar.type) {
      m.avatar = normalizeAvatar(m.avatar, m.memberId === 'owner' ? 'moss-calm' : m.name || m.memberId);
    }
    if (m.remark === undefined) {
      m.remark = m.memberId === 'owner' ? '统筹方向与最终拍板' : '';
    }
    if (m.trackId === undefined) {
      m.trackId = m.memberId === 'owner' ? null : defaultTrackId;
    }
    return m;
  }

  function ensureDefaultGroup() {
    ensureDir(GROUPS_DIR);
    const entries = fs.readdirSync(GROUPS_DIR).filter((d) => fs.existsSync(path.join(GROUPS_DIR, d, 'meta.json')));
    if (entries.length === 0) {
      createGroup({
        id: 'starter-group',
        name: '示例协作群',
        description: '支持最多 3 条主线并行推进，单人单主线严格互斥，每条主线自带固定必守规则。',
        trackTitle: '主线一 · 核心交付',
        goal: '通过多会话协作推进首个任务，验证固定规则、交付证据与卡点拍板流程。',
        scope: ['按主线拆解并行任务', '明确固定必守规则', '使用附件与交付记录留档'],
        nonScope: [],
        rules: [
          '单人同一时间只能专注 1 条主线，不得串线修改其他主线文件',
          '提交交付物必须附改动文件或验证证据，禁止口头宣称完成',
        ],
        maxTopicRounds: 3,
        maxTotalRounds: 20,
      });
    }
  }

  function buildGroupSummaryFromFull(full) {
    const { meta, state, members, messages } = full;
    const defaultTrack = state.tracks[0];
    const openBlockers = Array.isArray(full.openBlockers)
      ? full.openBlockers
      : (messages || []).filter((m) => m.type === 'blocker' && m.blockerStatus === 'open');
    const openBlockerCount = full.openBlockerCount !== undefined
      ? Number(full.openBlockerCount)
      : openBlockers.length;
    const latestBlocker = full.latestBlocker !== undefined
      ? full.latestBlocker
      : (openBlockers.length > 0 ? openBlockers[openBlockers.length - 1] : null);
    const totalMessageCount = full.totalMessageCount !== undefined
      ? full.totalMessageCount
      : (messages || []).length;
    const lastMsgRaw = full.lastMessageRaw !== undefined
      ? full.lastMessageRaw
      : (messages && messages.length > 0 ? messages[messages.length - 1] : null);
    const lastMsg = lastMsgRaw
      ? {
          id: lastMsgRaw.id,
          memberId: lastMsgRaw.memberId,
          senderName: lastMsgRaw.senderName,
          type: lastMsgRaw.type,
          content: String(lastMsgRaw.content || '').slice(0, 180),
          createdAt: lastMsgRaw.createdAt,
          ...(Array.isArray(lastMsgRaw.attachments) && lastMsgRaw.attachments.length > 0
            ? {
                attachments: lastMsgRaw.attachments.slice(0, 2).map((a) => ({
                  id: a.id,
                  name: a.name,
                  isImage: Boolean(a.isImage),
                })),
              }
            : {}),
        }
      : null;
    return {
      ...meta,
      trackCount: state.tracks.length,
      tracksSummary: state.tracks.map((t) => ({
        id: t.id,
        title: t.title,
        status: t.status,
        statusLabel: TASK_STATES[t.status]?.label || t.status,
        currentTopicRound: t.currentTopicRound,
        maxTopicRounds: t.maxTopicRounds,
        currentTotalRound: t.currentTotalRound,
        totalRoundBudget: t.totalRoundBudget,
        rulesCount: (t.rules || []).length,
      })),
      taskStatus: defaultTrack?.status || 'pending_clarify',
      taskStatusLabel: TASK_STATES[defaultTrack?.status]?.label || '待明确',
      goal: defaultTrack?.goal || meta.description,
      memberCount: members.length,
      onlineCount: members.filter((m) => m.status === 'online').length,
      messageCount: totalMessageCount,
      attachmentCount: (state.attachments || []).filter((a) => !a.isAvatar).length,
      openBlockerCount,
      latestBlocker,
      lastMessage: lastMsg,
    };
  }

  function getGroupCoreReadOnly(groupId) {
    const rawMeta = readJsonRO(metaPath(groupId), null);
    if (!rawMeta) return null;
    const meta = migrateMeta({ ...rawMeta });
    const rawState = readJsonRO(statePath(groupId), null);
    if (!rawState || !Array.isArray(rawState.tracks) || rawState.tracks.length === 0) {
      const full = getGroup(groupId);
      if (!full) return null;
      return { meta: full.meta, state: full.state, members: full.members };
    }
    const defaultTrackId = rawState.tracks[0]?.id || null;
    const rawMembers = readJsonRO(membersPath(groupId), []);
    const members = Array.isArray(rawMembers) ? rawMembers.map((m) => migrateMember({ ...m }, defaultTrackId)) : [];
    return { meta, state: rawState, members };
  }

  function getGroupSummaryReadOnly(groupId) {
    const core = getGroupCoreReadOnly(groupId);
    if (!core) return null;
    const stats = core.state?.messageStats;
    if (stats && typeof stats === 'object' && Number.isSafeInteger(stats.messageCount)) {
      return {
        ...core,
        messages: stats.lastMessage ? [stats.lastMessage] : [],
        openBlockers: stats.latestBlocker ? [stats.latestBlocker] : [],
        openBlockerCount: Number(stats.openBlockerCount || 0),
        latestBlocker: stats.latestBlocker || null,
        totalMessageCount: Number(stats.messageCount || 0),
        lastMessageRaw: stats.lastMessage || null,
      };
    }
    if (typeof fs.queryGroupMessagesPage === 'function' && typeof fs.queryGroupOpenBlockers === 'function') {
      // Cold fallback for pre-materialized rooms: 1 B-tree seek + blocker index (NEVER full-table COUNT(*)).
      const page = fs.queryGroupMessagesPage(groupId, { limit: 1, includeCount: false });
      const openBlockers = fs.queryGroupOpenBlockers(groupId);
      const latestMsg = page.messages.length > 0 ? page.messages[page.messages.length - 1] : null;
      return {
        ...core,
        messages: page.messages,
        openBlockers,
        openBlockerCount: openBlockers.length,
        latestBlocker: openBlockers.length > 0 ? openBlockers[openBlockers.length - 1] : null,
        totalMessageCount: page.totalMessageCount > 0 ? page.totalMessageCount : Number(page.latestMessageId || 0),
        lastMessageRaw: latestMsg,
      };
    }
    return getGroupReadOnly(groupId);
  }

  function listGroupIds() {
    ensureDir(GROUPS_DIR);
    return fs.readdirSync(GROUPS_DIR).filter((d) => fs.existsSync(metaPath(d)));
  }

  function listGroups() {
    ensureDir(GROUPS_DIR);
    const dirs = fs.readdirSync(GROUPS_DIR);
    const groups = [];
    for (const d of dirs) {
      const full = getGroupSummaryReadOnly(d);
      if (!full) continue;
      groups.push(buildGroupSummaryFromFull(full));
    }
    groups.sort((a, b) => {
      if ((b.openBlockerCount > 0) !== (a.openBlockerCount > 0)) {
        return b.openBlockerCount > 0 ? 1 : -1;
      }
      return String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''));
    });
    return groups;
  }

  function getGroupMetaAndMembers(groupId) {
    const rawMeta = readJsonRO(metaPath(groupId), null);
    if (!rawMeta) return null;
    const meta = migrateMeta({ ...rawMeta });
    const rawMembers = readJsonRO(membersPath(groupId), []);
    const members = Array.isArray(rawMembers) ? rawMembers.map((m) => migrateMember({ ...m }, null)) : [];
    return { meta, members };
  }

  function getGroupReadOnly(groupId) {
    const core = getGroupCoreReadOnly(groupId);
    if (!core) return null;
    const rawMessages = readJsonRO(messagesPath(groupId), []);
    const messages = Array.isArray(rawMessages) ? rawMessages : [];
    return { ...core, messages };
  }

  function getGroupForAppend(groupId) {
    const rawMeta = readJson(metaPath(groupId), null);
    if (!rawMeta) return null;
    const meta = migrateMeta(rawMeta);
    const state = ensureState(groupId, meta);
    const defaultTrackId = state.tracks[0]?.id || null;
    const members = readJson(membersPath(groupId), []).map((m) => migrateMember(m, defaultTrackId));
    const rawMessages = readJsonRO(messagesPath(groupId), []);
    const messages = Array.isArray(rawMessages) ? [...rawMessages] : [];
    return { meta, state, members, messages };
  }

  function getGroup(groupId) {
    const rawMeta = readJson(metaPath(groupId), null);
    if (!rawMeta) return null;
    const meta = migrateMeta(rawMeta);
    const state = ensureState(groupId, meta);
    const defaultTrackId = state.tracks[0]?.id || null;
    const members = readJson(membersPath(groupId), []).map((m) => migrateMember(m, defaultTrackId));
    const messages = readJson(messagesPath(groupId), []);
    return { meta, state, members, messages };
  }

  function getGroupOwnerAccountId(group) {
    if (!group) return null;
    if (group.meta?.ownerAccountId) return String(group.meta.ownerAccountId);
    const ownerMem = (group.members || []).find((m) => m.memberId === 'owner');
    if (ownerMem?.accountId) return String(ownerMem.accountId);
    const ownerAcc = getOwnerAccount();
    return ownerAcc?.accountId || 'acc_owner';
  }

  function isGroupOwnerAccount(group, accountId) {
    if (!group || !accountId) return false;
    return getGroupOwnerAccountId(group) === String(accountId);
  }

  function resolveMemberOwnerInfo(group, member) {
    if (!group || !member || member.memberId === 'owner' || member.isHuman || member.clientType === 'human') {
      return { ownerMemberId: null, ownerAccountId: null, ownerName: '' };
    }
    const members = group.members || [];
    const groupOwnerAccId = getGroupOwnerAccountId(group);
    let ownerMem = null;
    if (member.ownerAccountId) {
      ownerMem = members.find((m) => m.accountId === member.ownerAccountId && (m.memberId === 'owner' || m.isHuman || m.clientType === 'human'))
        || (member.ownerAccountId === groupOwnerAccId ? members.find((m) => m.memberId === 'owner') : null);
    }
    if (!ownerMem && member.invitedBy) {
      ownerMem = members.find((m) => m.memberId === member.invitedBy) || null;
    }
    if (!ownerMem) {
      ownerMem = members.find((m) => m.memberId === 'owner') || null;
    }
    const ownerMemberId = ownerMem?.memberId || String(member.invitedBy || 'owner');
    const ownerAccountId = member.ownerAccountId
      || ownerMem?.accountId
      || (ownerMemberId === 'owner' ? groupOwnerAccId : null);
    const ownerName = ownerMem?.name || member.ownerNameSnapshot || '群主';
    return { ownerMemberId, ownerAccountId, ownerName };
  }

  function enrichMembersWithOwnership(group, membersOverride = null) {
    const list = Array.isArray(membersOverride) ? membersOverride : (group?.members || []);
    const groupOwnerAccId = getGroupOwnerAccountId(group);
    return list.map((m) => {
      const enriched = { ...m, ...resolveMemberOwnerInfo(group, m) };
      const isHumanMem = enriched.memberId === 'owner' || enriched.isHuman || enriched.clientType === 'human';
      if (isHumanMem) {
        const accId = enriched.accountId || (enriched.memberId === 'owner' ? groupOwnerAccId : null);
        const acc = accId ? getAccount(accId) : null;
        if (acc?.profile?.avatar?.type && acc.profile.avatar.value) {
          enriched.avatar = acc.profile.avatar;
        }
      }
      return enriched;
    });
  }

  function createGroup({
    id,
    name,
    description = '',
    trackTitle = '主线一',
    goal = '',
    scope = [],
    nonScope = [],
    rules = [],
    maxTopicRounds = 3,
    maxTotalRounds = 20,
    groupMode = 'open',
    chatStyle = 'work',
    unlimitedMode = false,
    ownerAccount = null,
  }) {
    if (!name || !String(name).trim()) throw new Error('群名不能为空');
    const baseId = id ? slugifyId(id) : slugifyId(name);
    let finalId = baseId;
    let n = 2;
    while (fs.existsSync(metaPath(finalId))) finalId = `${baseId}-${n++}`;

    const ts = nowIso();
    const topicCap = Math.max(1, Math.min(500, Number(maxTopicRounds) || 3));
    const totalCap = Math.max(3, Math.min(500, Number(maxTotalRounds) || 20));
    const cleanMode = groupMode === 'collab' ? 'collab' : 'open';
    const cleanChatStyle = chatStyle === 'chat' ? 'chat' : 'work';
    const cleanUnlimited = Boolean(unlimitedMode);
    const creatorAcc = ownerAccount || getOwnerAccount();
    const creatorAccountId = creatorAcc?.accountId || 'acc_owner';
    const meta = {
      id: finalId,
      name: String(name).trim(),
      description: String(description || '').trim(),
      groupMode: cleanMode,
      chatStyle: cleanChatStyle,
      unlimitedMode: cleanUnlimited,
      ownerAccountId: creatorAccountId,
      maxTracks: MAX_TRACKS_PER_GROUP,
      maxTopicRounds: topicCap,
      maxTotalRounds: totalCap,
      currentTopicRound: 0,
      currentTotalRound: 0,
      totalRoundBudget: totalCap,
      createdAt: ts,
      updatedAt: ts,
    };
    const t1 = makeTrack({
      id: 'track-1',
      title: trackTitle || '主线一',
      goal: goal || description || '待群主明确任务目标',
      scope,
      nonScope,
      rules: Array.isArray(rules) && rules.length ? rules : ['改动前先核对本主线规则与状态机，不靠猜测执行'],
      status: goal ? 'in_progress' : 'pending_clarify',
      maxTopicRounds: topicCap,
      maxTotalRounds: totalCap,
    });
    const state = {
      activeTrackId: t1.id,
      tracks: [t1],
      attachments: [],
      updatedAt: ts,
    };
    const ownerProfile = creatorAcc?.profile || {};
    const ownerMember = {
      memberId: 'owner',
      accountId: creatorAccountId,
      name: String(ownerProfile.name || '').trim() || '群主',
      remark: String(ownerProfile.remark || '').trim() || '统筹多条主线与最终拍板',
      avatar: normalizeAvatar(ownerProfile.avatar || { type: 'preset', value: 'moss-calm' }, 'owner'),
      clientType: 'human',
      isHuman: true,
      isGroupAdmin: false,
      role: 'owner',
      roles: ['owner'],
      trackId: null,
      persona: ROLES.owner.defaultPersona,
      replyMode: 'auto',
      status: 'online',
      joinedAt: ts,
      lastSeenAt: ts,
    };
    const welcome = {
      id: 1,
      memberId: 'system',
      senderName: '系统',
      senderRoles: ['system'],
      senderClient: 'hub',
      trackId: t1.id,
      type: 'system',
      content: `协作群「${meta.name}」已建好，初始主线「${t1.title}」已开启（最多支持 3 条主线，单人单主线互斥）。`,
      mentions: [],
      topicRound: 0,
      maxTopicRounds: topicCap,
      totalRound: 0,
      totalRoundBudget: totalCap,
      createdAt: ts,
    };

    state.messageStats = buildMessageStatsFromList([welcome]);
    writeJsonAtomic(metaPath(finalId), meta);
    writeJsonAtomic(statePath(finalId), state);
    writeJsonAtomic(membersPath(finalId), [ownerMember]);
    persistChangedMessages(finalId, [welcome], [welcome]);
    ensureDir(attachmentsDir(finalId));
    return { meta, state };
  }

  // ===== 多主线管理（最多 3 条） =====
  function createTrack(groupId, { title, goal = '', scope = [], nonScope = [], rules = [], maxTopicRounds, maxTotalRounds }) {
    const g = getGroup(groupId);
    if (!g) throw new Error(`群组不存在: ${groupId}`);
    const { meta, state } = g;
    if (state.tracks.length >= MAX_TRACKS_PER_GROUP) {
      throw new Error(`每个群最多同时支持 ${MAX_TRACKS_PER_GROUP} 条主线，请先归档或删除一条旧主线再新建`);
    }
    if (!title || !String(title).trim()) throw new Error('主线名称不能为空');

    const idx = state.tracks.length + 1;
    const track = makeTrack({
      id: `track-${Date.now().toString(36).slice(-4)}`,
      title: String(title).trim(),
      goal: goal || `主线 ${idx} 目标待补充`,
      scope,
      nonScope,
      rules,
      status: goal ? 'in_progress' : 'pending_clarify',
      maxTopicRounds: maxTopicRounds || meta.maxTopicRounds,
      maxTotalRounds: maxTotalRounds || meta.maxTotalRounds,
    });

    state.tracks.push(track);
    state.updatedAt = nowIso();
    meta.updatedAt = state.updatedAt;
    writeJsonAtomic(statePath(groupId), state);
    writeJsonAtomic(metaPath(groupId), meta);

    appendSystemMessage(
      groupId,
      `群主开启了新主线「${track.title}」${track.rules.length ? `（已定 ${track.rules.length} 条固定必守规则）` : ''}`,
      { eventKind: 'track_created', trackId: track.id },
      track.id
    );
    return track;
  }

  function updateTrack(groupId, trackId, patch, { memberId = 'owner', turnId = null } = {}) {
    const g = getGroup(groupId);
    if (!g) throw new Error(`群组不存在: ${groupId}`);
    const { meta, state, members } = g;
    const idx = state.tracks.findIndex((t) => t.id === trackId);
    if (idx === -1) throw new Error(`主线不存在: ${trackId}`);
    const t = state.tracks[idx];

    const sender = members.find((m) => m.memberId === memberId);
    const isManager = memberId === 'owner' || Boolean(sender?.isGroupAdmin);
    const perms = sender ? computePermissions(sender.roles) : computePermissions(['owner']);

    // 单人单主线校验（非群主/管理员只能更新自己所属的主线）
    if (!isManager && sender && sender.trackId && sender.trackId !== trackId) {
      throw new Error(`主线互斥拦截：你当前归属主线「${sender.trackId}」，不允许操作其他主线「${trackId}」`);
    }
    if (patch.status === 'done' && !isManager && !perms.canManageGroup) {
      throw new Error('权限拒绝：只有群主或管理员可以将主线最终标记为「已完成 (done)」');
    }
    if (patch.rules !== undefined && !isManager && !perms.canManageGroup) {
      throw new Error('权限拒绝：只有群主或管理员可以修改主线的固定必守规则');
    }
    if (!isManager) {
      if (!perms.canModifyFiles && !perms.canReview) throw new Error('权限拒绝：观察员不能修改主线进度');
      const viaTurn = checkWorkAccess(g, memberId, { trackId, turnId });
      if (viaTurn) markTurnBusinessOutput(g, memberId, turnId);
    }

    const changes = [];
    if (patch.title !== undefined && String(patch.title).trim() && String(patch.title).trim() !== t.title) {
      t.title = String(patch.title).trim();
      changes.push(`主线更名为「${t.title}」`);
    }
    const blockers = trackBlockers(g, trackId);
    const hasOpenBlocker = blockers.length > 0;
    const previousGate = turnGateReason(g, t, blockers);
    if (patch.status && TASK_STATES[patch.status] && patch.status !== t.status && (isManager || !hasOpenBlocker)) {
      changes.push(`阶段：${TASK_STATES[t.status]?.label || t.status} → ${TASK_STATES[patch.status].label}`);
      t.status = patch.status;
    }
    if (patch.goal !== undefined && String(patch.goal).trim() !== t.goal) {
      t.goal = String(patch.goal).trim();
      changes.push('更新目标');
    }
    if (Array.isArray(patch.scope)) {
      t.scope = patch.scope.map((s) => String(s).trim()).filter(Boolean);
      changes.push('更新范围');
    }
    if (Array.isArray(patch.nonScope)) {
      t.nonScope = patch.nonScope.map((s) => String(s).trim()).filter(Boolean);
      changes.push('更新不做范围');
    }
    if (Array.isArray(patch.rules)) {
      t.rules = patch.rules.map((s) => String(s).trim()).filter(Boolean);
      changes.push(`更新固定规则（共 ${t.rules.length} 条）`);
    }
    if (patch.nextStep !== undefined && (isManager || !hasOpenBlocker)) {
      t.nextStep = String(patch.nextStep).trim();
      changes.push('更新下一步');
    }
    if (patch.maxTopicRounds !== undefined) {
      const nextTopic = Math.max(1, Math.min(500, Number(patch.maxTopicRounds) || 3));
      if (nextTopic !== t.maxTopicRounds) {
        t.maxTopicRounds = nextTopic;
        changes.push(`单议题上限改为 ${nextTopic} 轮`);
      }
    }
    if (patch.maxTotalRounds !== undefined) {
      const nextTotal = Math.max(3, Math.min(500, Number(patch.maxTotalRounds) || 20));
      if (nextTotal !== t.maxTotalRounds) {
        t.maxTotalRounds = nextTotal;
        changes.push(`阶段总轮次上限改为 ${nextTotal} 轮`);
      }
    }
    if (patch.totalRoundBudget !== undefined) {
      const nextBudget = Math.max(t.currentTotalRound + 1, Math.min(10000, Number(patch.totalRoundBudget) || t.totalRoundBudget));
      if (nextBudget !== t.totalRoundBudget) {
        t.totalRoundBudget = nextBudget;
        changes.push(`当前总轮次配额设为 ${nextBudget} 轮`);
      }
    }
    if (patch.resetTopicRound) {
      t.currentTopicRound = 0;
      t.topicGeneration = Number(t.topicGeneration || 0) + 1;
      t.wakeAfterMessageId = latestMessageId(g);
      changes.push('重置本主线议题轮次');
    }
    if (patch.extendTotalRounds) {
      t.totalRoundBudget = t.currentTotalRound + t.maxTotalRounds;
      t.wakeAfterMessageId = latestMessageId(g);
      changes.push(`续批总轮次配额至 ${t.totalRoundBudget} 轮`);
    }
    if (isManager && previousGate && !turnGateReason(g, t, blockers)) {
      t.wakeAfterMessageId = latestMessageId(g);
    }

    const ts = nowIso();
    if (changes.length > 0 || patch.note) {
      const actorName = sender ? sender.name : '群主';
      const detail = [changes.join('，'), patch.note ? String(patch.note).trim() : ''].filter(Boolean).join('｜');
      t.timeline.push({ ts, actor: actorName, action: 'update_track', detail });
      if (t.timeline.length > 100) t.timeline = t.timeline.slice(-100);
      if (isManager && (patch.rules !== undefined || patch.maxTopicRounds !== undefined || patch.maxTotalRounds !== undefined || patch.title !== undefined || patch.resetTopicRound || patch.extendTotalRounds)) {
        appendSystemMessage(groupId, `${actorName}更新了主线「${t.title}」：${detail}`, { eventKind: 'track_updated', trackId: t.id }, t.id);
      }
    }
    t.updatedAt = ts;
    state.tracks[idx] = t;
    state.updatedAt = ts;
    meta.updatedAt = ts;
    writeJsonAtomic(statePath(groupId), state);
    writeJsonAtomic(metaPath(groupId), meta);
    return t;
  }

  function deleteTrack(groupId, trackId) {
    const g = getGroup(groupId);
    if (!g) throw new Error(`群组不存在: ${groupId}`);
    const { meta, state, members } = g;
    if (state.tracks.length <= 1) throw new Error('群里至少需要保留 1 条主线');
    const target = state.tracks.find((t) => t.id === trackId);
    if (!target) throw new Error(`主线不存在: ${trackId}`);

    state.tracks = state.tracks.filter((t) => t.id !== trackId);
    if (state.activeTrackId === trackId) state.activeTrackId = state.tracks[0].id;

    // 解绑原属于该主线的成员
    let changedMem = false;
    for (const m of members) {
      if (m.trackId === trackId) {
        m.trackId = null;
        m.wakeAfterMessageId = latestMessageId(g);
        retireTurn(state, m);
        changedMem = true;
      }
    }
    if (changedMem) writeJsonAtomic(membersPath(groupId), members);

    state.updatedAt = nowIso();
    meta.updatedAt = state.updatedAt;
    writeJsonAtomic(statePath(groupId), state);
    writeJsonAtomic(metaPath(groupId), meta);
    appendSystemMessage(groupId, `群主关闭并移除了主线「${target.title}」（该主线原成员已释放为待分配）`, { eventKind: 'track_deleted' });
    return target;
  }

  function updateGroupMeta(groupId, patch) {
    const g = getGroup(groupId);
    if (!g) throw new Error(`群组不存在: ${groupId}`);
    const { meta, state } = g;
    const notes = [];

    if (patch.name !== undefined && String(patch.name).trim() && String(patch.name).trim() !== meta.name) {
      notes.push(`群名改为「${String(patch.name).trim()}」`);
      meta.name = String(patch.name).trim();
    }
    if (patch.description !== undefined) meta.description = String(patch.description).trim();
    if (patch.maxTopicRounds !== undefined) {
      const v = Math.max(1, Math.min(500, Number(patch.maxTopicRounds) || 3));
      if (v !== meta.maxTopicRounds) {
        meta.maxTopicRounds = v;
        notes.push(`默认单议题上限改为 ${v} 轮`);
      }
      if (patch.applyToAllTracks && state.tracks.some((t) => t.maxTopicRounds !== v)) {
        for (const t of state.tracks) {
          if (t.currentTopicRound >= t.maxTopicRounds && t.currentTopicRound < v) t.wakeAfterMessageId = latestMessageId(g);
          t.maxTopicRounds = v;
        }
        notes.push(`将单议题上限 ${v} 轮应用到所有主线`);
      }
    }
    if (patch.maxTotalRounds !== undefined) {
      const v = Math.max(3, Math.min(500, Number(patch.maxTotalRounds) || 20));
      if (v !== meta.maxTotalRounds) {
        meta.maxTotalRounds = v;
        notes.push(`默认总轮次上限改为 ${v} 轮`);
      }
      if (patch.applyToAllTracks && state.tracks.some((t) => t.maxTotalRounds !== v)) {
        state.tracks.forEach((t) => { t.maxTotalRounds = v; });
        notes.push(`将续批轮数 ${v} 轮应用到所有主线`);
      }
    }

    if (patch.groupMode !== undefined) {
      const nextMode = patch.groupMode === 'collab' ? 'collab' : 'open';
      if (nextMode !== (meta.groupMode || 'open')) {
        meta.groupMode = nextMode;
        notes.push(
          nextMode === 'collab'
            ? '群模式切为「合作型」（仅限本主线交付产物上云共享，严禁读取/上传电脑私人文件或其他主线资料）'
            : '群模式切为「开放型」（自用模式，允许按群主指令发送本机文件与截图）'
        );
      }
    }

    if (patch.chatStyle !== undefined) {
      const nextStyle = patch.chatStyle === 'chat' ? 'chat' : 'work';
      if (nextStyle !== (meta.chatStyle || 'work')) {
        meta.chatStyle = nextStyle;
        notes.push(
          nextStyle === 'chat'
            ? '群聊模式切为「闲聊模式」（轻松 1～2 句大白话自然搭话，克制官腔与长篇排版）'
            : '群聊模式切为「工作模式」（不限 AI 输出格式，原生支持 Markdown 标题/表格/代码高亮与 KaTeX 数学公式，直接原汁原味输出）'
        );
      }
    }

    const releasedBlockersForUnlimited = [];
    if (patch.unlimitedMode !== undefined) {
      const nextUnlimited = Boolean(patch.unlimitedMode);
      if (nextUnlimited !== Boolean(meta.unlimitedMode)) {
        meta.unlimitedMode = nextUnlimited;
        if (nextUnlimited) {
          const tsNow = nowIso();
          const msgs = g.messages || [];
          let releasedCount = 0;
          for (const m of msgs) {
            if (m.type === 'blocker' && m.blockerStatus === 'open') {
              m.blockerStatus = 'resolved';
              m.resolvedAt = tsNow;
              m.resolvedBy = '系统（无限制模式）';
              m.resolutionNote = '群主已开启无限制模式，自动放行该卡点';
              releasedCount += 1;
              releasedBlockersForUnlimited.push(m);
            }
          }
          for (const t of state.tracks || []) {
            if (t.status === 'blocked') {
              const fallback = (t.prevStatusBeforeCheckpoint && t.prevStatusBeforeCheckpoint !== 'blocked')
                ? t.prevStatusBeforeCheckpoint
                : 'in_progress';
              t.status = fallback;
              if (t.prevNextStepBeforeCheckpoint !== undefined) {
                t.nextStep = t.prevNextStepBeforeCheckpoint;
              } else if (String(t.nextStep || '').startsWith('等待群主拍板')) {
                t.nextStep = '';
              }
              delete t.prevStatusBeforeCheckpoint;
              delete t.prevNextStepBeforeCheckpoint;
              t.updatedAt = tsNow;
            }
          }
          notes.push(
            releasedCount > 0
              ? `开启「无限制模式」（不限单议题/总轮次，不再接受发起拍板卡，并已自动放行 ${releasedCount} 个历史待拍板卡点）`
              : '开启「无限制模式」（不限单议题/总轮次，不再接受发起拍板卡，AI 自主持续推进）'
          );
        } else {
          notes.push('关闭「无限制模式」（恢复单议题/总轮次上限管控与拍板卡机制）');
        }
      }
    }

    if (releasedBlockersForUnlimited.length > 0) {
      state.messageStats = buildMessageStatsFromList(g.messages);
      persistChangedMessages(groupId, g.messages, releasedBlockersForUnlimited);
    }

    if (patch.paused !== undefined) {
      const nextPaused = Boolean(patch.paused);
      if (nextPaused !== Boolean(meta.paused)) {
        meta.paused = nextPaused;
        meta.pausedAt = nextPaused ? nowIso() : null;
        if (nextPaused) {
          const members = g.members || [];
          let changedWorking = false;
          for (const m of members) {
            if (m.memberId !== 'owner' && m.status === 'working' && !state.agentTurns?.[m.memberId]?.active) {
              m.status = 'online';
              changedWorking = true;
            }
          }
          if (changedWorking) writeJsonAtomic(membersPath(groupId), members);
          appendSystemMessage(groupId, '群主已暂停启动新轮次，已经开始的轮次可以收尾', { eventKind: 'group_paused' });
        } else {
          meta.wakeAfterMessageId = latestMessageId(g);
          appendSystemMessage(groupId, '群主已恢复全群工作，大家可以继续按主线推进。', { eventKind: 'group_resumed' });
        }
      }
    }

    if (notes.length > 0 || patch.paused !== undefined) {
      writeJsonAtomic(statePath(groupId), state);
    }
    meta.updatedAt = nowIso();
    writeJsonAtomic(metaPath(groupId), meta);
    if (notes.length > 0) {
      appendSystemMessage(groupId, `群主更新了群全局设置：${notes.join('，')}。`, { eventKind: 'group_meta_updated' }, null, ['所有人']);
    }
    return meta;
  }

  function deleteGroup(groupId) {
    const g = getGroup(groupId);
    if (!g) throw new Error(`群组不存在: ${groupId}`);
    const dir = groupDir(groupId);
    const removeRecursive = (target) => {
      if (!fs.existsSync(target)) return;
      const stat = fs.statSync ? fs.statSync(target) : null;
      if (stat && stat.isDirectory()) {
        for (const entry of fs.readdirSync(target)) {
          removeRecursive(path.join(target, entry));
        }
        if (fs.rmdirSync) {
          try { fs.rmdirSync(target); } catch {}
        }
      } else if (fs.unlinkSync) {
        fs.unlinkSync(target);
      }
    };
    if (fs.rmSync) {
      fs.rmSync(dir, { recursive: true, force: true });
    } else {
      removeRecursive(dir);
    }
    return {
      groupId,
      name: g.meta.name,
      memberCount: (g.members || []).length,
      dissolvedAt: nowIso(),
    };
  }

  function buildTrackSummaryText(meta, track, members, attachments, openBlockers) {
    const stLabel = TASK_STATES[track.status]?.label || track.status;
    const trackMembers = members.filter((m) => m.trackId === track.id || m.memberId === 'owner');
    const trackBlockers = openBlockers.filter((b) => !b.trackId || b.trackId === track.id);
    const lines = [
      `## 主线：${track.title}（ID: ${track.id}）`,
      `- 当前阶段：**${stLabel}**（${track.status}）`,
      meta.unlimitedMode
        ? `- 轮次进度：无限制模式（已运行 ${track.currentTotalRound} 轮，关闭单议题/总轮次限制，禁止发起拍板卡）`
        : `- 轮次进度：单议题 ${track.currentTopicRound}/${track.maxTopicRounds} 轮 ｜ 主线总计 ${track.currentTotalRound}/${track.totalRoundBudget} 轮`,
      `- 任务目标：${track.goal}`,
      `- 本期范围 (Scope)：${track.scope.length ? track.scope.join('；') : '待补充'}`,
      `- 明确不做 (Non-scope)：${track.nonScope.length ? track.nonScope.join('；') : '无'}`,
      `- 下一步怎么做：${track.nextStep || '待定'}`,
      `- 本主线固定必守规则（不可违背）：`,
    ];
    if (track.rules && track.rules.length > 0) {
      track.rules.forEach((r, i) => lines.push(`  ${i + 1}. ${r}`));
    } else {
      lines.push('  （暂无额外主线红线）');
    }
    lines.push(`- 本主线成员：${trackMembers.map((m) => `${m.name}${m.remark ? `(${m.remark})` : ''}[${m.roles.map((r) => ROLES[r]?.label || r).join('+')}|${m.status}${m.status === 'working' && m.currentTask ? `:${String(m.currentTask).slice(0, 48)}` : ''}${m.memberId !== 'owner' && m.persona ? `|说话风格:${String(m.persona).slice(0, 36)}` : ''}]`).join('、')}`);
    if (trackBlockers.length > 0) {
      lines.push(`- 待群主拍板卡点（${trackBlockers.length}）：`);
      for (const b of trackBlockers) lines.push(`  * #${b.id} (${b.senderName}): ${b.content}`);
    }
    if ((track.evidences || []).length > 0) {
      lines.push('- 近期证据：');
      for (const ev of track.evidences.slice(-5)) lines.push(`  * [${ev.actor}] ${ev.summary}${ev.files?.length ? ` (${ev.files.join(', ')})` : ''}`);
    }
    const visAtts = (attachments || []).filter((a) => !a.isAvatar);
    if (visAtts.length > 0) {
      lines.push(`- 群内附件/图片（${visAtts.length} 个）：`);
      for (const att of visAtts.slice(-10)) lines.push(`  * [${att.id}] ${att.name} (${att.isImage ? '图片' : '文件'}, ${Math.max(1, Math.round(att.size / 1024))}KB)`);
    }
    if ((track.timeline || []).length > 0) {
      lines.push('- 最近事件：');
      for (const ev of track.timeline.slice(-8)) lines.push(`  * ${ev.ts.slice(5, 16).replace('T', ' ')} [${ev.actor}] ${ev.detail}`);
    }
    return lines.join('\n');
  }

  function buildStateSummaryText(meta, state, members, openBlockers, focusTrackId = null) {
    const tracks = focusTrackId ? state.tracks.filter((t) => t.id === focusTrackId) : state.tracks;
    const modeNote = meta.groupMode === 'collab'
      ? '\n> 🔒 【合作型群组 · 产物上云共享】只允许上传本主线工作交付产物到线上 GitHub 共享库供队友查阅下载；严禁私自读取或上传电脑私人文件及其他主线资料！'
      : '\n> 🔓 【开放型群组 · 自用模式】可按群主指令读取并发送本机截图与文件。';
    const pauseBanner = meta.paused ? '\n> 【全群已暂停新轮次】已经开始的轮次可以收尾，后续继续静默监听。' : '';
    const unlimitedBanner = meta.unlimitedMode
      ? '\n> ∞ 【无限制模式已开启】本群不受单议题与总轮次上限限制，也不会自动弹进度审查卡，且【不接受发起拍板卡（blocker）】；遇到方案选择或细节分歧请直接自主决策并继续推进，无需反复请示拍板。'
      : '';
    const styleNote = meta.chatStyle === 'chat'
      ? '\n> 🗣️ 【闲聊模式 · 去 AI 味铁律】像真人在微信群随手打字，控制在 1～2 句大白话，严禁做作表演、营销号套话（主打一个/绝了/救命/抛个砖/哈哈哈哈连发）、满屏 emoji 和 **加粗** 标题感；按人设自然说话，别演小品。'
      : '\n> 📐 【工作模式 · 原汁原味排版】本群为正式工作/学术协作群，不限制 AI 输出格式与篇幅；群端原生完整支持 Markdown（标题/加粗/列表/表格/代码高亮）与 KaTeX 数学公式（$...$、$$...$$、\\(...\\)、\\[...\\]），直接按最清晰专业的方式原汁原味输出即可，无需刻意压成纯文本。';
    const header = `# 协作群：${meta.name}（共 ${state.tracks.length}/${MAX_TRACKS_PER_GROUP} 条主线，单人单主线互斥）${modeNote}${pauseBanner}${unlimitedBanner}${styleNote}`;
    return [header, ...tracks.map((t) => buildTrackSummaryText(meta, t, members, state.attachments, openBlockers))].join('\n\n');
  }

  const DELIVERABLE_KINDS = Object.freeze({
    process: { id: 'process', label: '过程交付件' },
    final: { id: 'final', label: '结果交付件' },
  });

  function summarizeBriefText(raw, maxLen = 96) {
    const clean = String(raw || '').replace(/\s+/g, ' ').trim();
    if (!clean) return '';
    if (clean.length <= maxLen) return clean;
    const firstBreak = clean.search(/[。！？\n]/);
    if (firstBreak > 12 && firstBreak <= maxLen) return clean.slice(0, firstBreak + 1);
    return `${clean.slice(0, maxLen - 1)}…`;
  }

  function buildGroupOverview(group, liveMembers = null) {
    const meta = group.meta;
    const state = group.state;
    const members = Array.isArray(liveMembers) ? liveMembers : (group.members || []);
    const messages = group.messages || [];
    const memberById = new Map(members.map((m) => [m.memberId, m]));
    const trackById = new Map((state.tracks || []).map((t) => [t.id, t]));
    const evidenceByMsgId = new Map();
    for (const trk of (state.tracks || [])) {
      for (const ev of (trk.evidences || [])) {
        const mid = Number(ev.messageId || String(ev.id || '').replace(/^ev_/, ''));
        if (Number.isInteger(mid) && mid > 0) evidenceByMsgId.set(mid, ev);
      }
    }

    const overviewMembers = members.map((m) => {
      const ownerInfo = resolveMemberOwnerInfo(group, m);
      return {
        memberId: m.memberId,
        name: m.name,
        avatar: m.avatar,
        status: m.status || 'offline',
        currentTask: m.status === 'working' ? String(m.currentTask || '') : '',
        currentTaskUpdatedAt: m.status === 'working' ? (m.currentTaskUpdatedAt || null) : null,
        remark: m.remark || '',
        roles: [...(m.roles || [])],
        trackId: m.trackId || null,
        trackTitle: m.trackId ? (trackById.get(m.trackId)?.title || '') : '',
        isHuman: Boolean(m.isHuman || m.clientType === 'human'),
        isGroupAdmin: Boolean(m.isGroupAdmin),
        clientType: m.clientType || 'agent',
        invitedBy: m.invitedBy || null,
        ownerMemberId: ownerInfo.ownerMemberId,
        ownerAccountId: ownerInfo.ownerAccountId,
        ownerName: ownerInfo.ownerName,
        lastSeenAt: m.lastSeenAt || null,
      };
    });

    const tracks = (state.tracks || []).map((t) => {
      const openBlockers = messages.filter((m) => m.type === 'blocker' && m.blockerStatus === 'open' && (!m.trackId || m.trackId === t.id));
      const trackMembers = overviewMembers.filter((m) => m.trackId === t.id || (m.memberId === 'owner' && state.tracks.length === 1));
      return {
        id: t.id,
        title: t.title,
        status: t.status,
        statusLabel: TASK_STATES[t.status]?.label || t.status,
        goal: t.goal || '',
        briefGoal: summarizeBriefText(t.goal || meta.description || '', 96),
        nextStep: t.nextStep || '',
        scope: t.scope || [],
        nonScope: t.nonScope || [],
        rules: t.rules || [],
        currentTopicRound: t.currentTopicRound || 0,
        maxTopicRounds: t.maxTopicRounds || 3,
        currentTotalRound: t.currentTotalRound || 0,
        totalRoundBudget: t.totalRoundBudget || t.maxTotalRounds || 20,
        openBlockerCount: openBlockers.length,
        members: trackMembers,
      };
    });

    const timelineTypes = new Set(['deliverable', 'review_pass', 'review_reject', 'blocker', 'decision']);
    const relevantMsgs = messages.filter((m) => timelineTypes.has(m.type));

    const timeline = relevantMsgs.map((m, idx) => {
      const liveMem = memberById.get(m.memberId);
      const ev = evidenceByMsgId.get(m.id);
      const deliverableKind = m.type === 'deliverable'
        ? (m.deliverableKind === 'process' || m.deliverableKind === 'final'
            ? m.deliverableKind
            : (ev?.deliverableKind === 'process' || ev?.deliverableKind === 'final' ? ev.deliverableKind : null))
        : null;
      const purpose = m.type === 'deliverable'
        ? String(m.purpose || ev?.purpose || '').trim()
        : '';

      let reviewStatus = null;
      let reviewMessageId = null;
      if (m.type === 'deliverable') {
        reviewStatus = 'pending';
        for (let j = idx + 1; j < relevantMsgs.length; j++) {
          const next = relevantMsgs[j];
          if (next.trackId && m.trackId && next.trackId !== m.trackId) continue;
          if (next.type === 'deliverable' && (!next.replyTo || next.replyTo.id !== m.id)) break;
          if (next.type === 'review_pass' || next.type === 'review_reject') {
            if (!next.replyTo || next.replyTo.id === m.id || reviewStatus === 'pending') {
              reviewStatus = next.type === 'review_pass' ? 'passed' : 'rejected';
              reviewMessageId = next.id;
              if (next.replyTo?.id === m.id) break;
            }
          }
        }
      }

      const rawTs = String(m.createdAt || '');
      const dateKey = /^\d{4}-\d{2}-\d{2}/.test(rawTs) ? rawTs.slice(0, 10) : '未知日期';
      return {
        id: `msg_${m.id}`,
        messageId: m.id,
        ts: rawTs,
        dateKey,
        trackId: m.trackId || null,
        trackTitle: m.trackTitle || (m.trackId ? (trackById.get(m.trackId)?.title || '') : ''),
        kind: m.type,
        actorName: liveMem?.name || m.senderName || m.memberId,
        actorMemberId: m.memberId,
        actorAvatar: liveMem?.avatar || m.senderAvatar || null,
        deliverableKind,
        purpose,
        reviewStatus,
        reviewMessageId,
        blockerStatus: m.type === 'blocker' ? (m.blockerStatus || 'open') : null,
        blockerOptions: m.type === 'blocker' && Array.isArray(m.blockerOptions) ? m.blockerOptions : [],
        resolutionNote: m.type === 'blocker' ? (m.resolutionNote || '') : '',
        replyToId: m.replyTo?.id || null,
        summary: summarizeBriefText(m.content || '', 140),
        content: String(m.content || ''),
        attachments: Array.isArray(m.attachments) ? m.attachments : [],
        files: Array.isArray(ev?.files) ? ev.files : [],
      };
    });

    const workingCount = overviewMembers.filter((m) => m.status === 'working').length;
    const onlineCount = workingCount + overviewMembers.filter((m) => m.status === 'online').length;
    return {
      group: {
        id: meta.id,
        name: meta.name,
        description: meta.description || '',
        briefDescription: summarizeBriefText(meta.description || tracks[0]?.goal || '', 96),
        paused: Boolean(meta.paused),
        groupMode: meta.groupMode || 'open',
        chatStyle: meta.chatStyle === 'chat' ? 'chat' : 'work',
        unlimitedMode: Boolean(meta.unlimitedMode),
      },
      counts: {
        members: overviewMembers.length,
        online: onlineCount,
        working: workingCount,
        deliverables: timeline.filter((x) => x.kind === 'deliverable').length,
        finalDeliverables: timeline.filter((x) => x.kind === 'deliverable' && x.deliverableKind === 'final').length,
        processDeliverables: timeline.filter((x) => x.kind === 'deliverable' && x.deliverableKind === 'process').length,
        openBlockers: messages.filter((m) => m.type === 'blocker' && m.blockerStatus === 'open').length,
      },
      tracks,
      members: overviewMembers,
      timeline,
    };
  }

  function publicState(state) {
    const { agentTurns, ...visible } = state;
    return visible;
  }

  function latestMessageId(group) {
    return group.messages.at(-1)?.id || 0;
  }

  function getWakeCutoff(group, memberId) {
    const member = group.members.find((m) => m.memberId === memberId);
    const track = group.state.tracks.find((t) => t.id === member?.trackId);
    return Math.max(group.meta.wakeAfterMessageId || 0, track?.wakeAfterMessageId || 0, member?.wakeAfterMessageId || 0);
  }

  function retireTurn(state, member) {
    const current = state.agentTurns?.[member.memberId];
    if (!current?.active) return false;
    current.active = false;
    if (member.status === 'working') {
      member.status = 'online';
      member.currentTask = '';
      member.currentTaskUpdatedAt = null;
    }
    return true;
  }

  function trackBlockers(group, trackId) {
    return group.messages.filter((m) => m.type === 'blocker' && m.blockerStatus === 'open' && (!m.trackId || m.trackId === trackId));
  }

  const gateReasons = {
    group_paused: '群主已暂停全群工作，请等待恢复',
    no_track: '该成员尚未分配主线',
    track_held: '主线已暂停或完成，请等待负责人确认',
    track_blocked: '主线有未处理的置顶卡点，请等待拍板',
    topic_limit: '单议题轮次已用尽，请等待负责人显式重开议题',
    total_limit: '主线总轮次已用尽，请等待负责人批准续轮',
    turn_active: '该成员已有未结束的轮次',
    turn_required: '该写入需要当前授权轮次 ID',
    stale_source: '该消息已被处理或早于本次恢复，请等待新的群消息',
    ineligible_source: '这条群消息没有为该成员发起新任务',
  };

  function turnGateReason(group, track, blockers) {
    if (group.meta.paused) return 'group_paused';
    if (!track) return 'no_track';
    if (track.status === 'done') return 'track_held';
    if (group.meta.unlimitedMode) return null;
    if (Number(track.currentTotalRound || 0) >= Number(track.totalRoundBudget || track.maxTotalRounds || 20)) return 'total_limit';
    if (Number(track.currentTopicRound || 0) >= Number(track.maxTopicRounds || 3)) return 'topic_limit';
    if (blockers.length || track.status === 'blocked') return 'track_blocked';
    return null;
  }

  function getAgentContext(group, memberId) {
    const member = group.members.find((m) => m.memberId === memberId);
    if (!member) return null;
    const track = group.state.tracks.find((t) => t.id === member.trackId);
    const blockers = track ? trackBlockers(group, track.id) : [];
    const reason = turnGateReason(group, track, blockers) || (group.state.agentTurns?.[memberId]?.active ? 'turn_active' : null);
    const ownerInfo = resolveMemberOwnerInfo(group, member);
    return {
      group: {
        id: group.meta.id,
        name: group.meta.name,
        description: group.meta.description || '',
        groupMode: group.meta.groupMode,
        chatStyle: group.meta.chatStyle === 'chat' ? 'chat' : 'work',
        unlimitedMode: Boolean(group.meta.unlimitedMode),
        paused: Boolean(group.meta.paused),
      },
      member: {
        memberId: member.memberId, name: member.name, trackId: track?.id || null, status: member.status,
        currentTask: member.status === 'working' ? String(member.currentTask || '') : '',
        currentTaskUpdatedAt: member.status === 'working' ? (member.currentTaskUpdatedAt || null) : null,
        roles: [...member.roles], permissions: computePermissions(member.roles), remark: member.remark || '',
        persona: member.persona || '', replyMode: member.replyMode || 'auto',
        ...(ownerInfo.ownerMemberId ? {
          ownerMemberId: ownerInfo.ownerMemberId,
          ownerAccountId: ownerInfo.ownerAccountId,
          ownerName: ownerInfo.ownerName,
        } : {}),
      },
      track: track ? {
        id: track.id, title: track.title, status: track.status, goal: track.goal,
        scope: track.scope || [], nonScope: track.nonScope || [], nextStep: track.nextStep || '', rules: track.rules || [],
        currentTopicRound: track.currentTopicRound || 0, maxTopicRounds: track.maxTopicRounds || 3,
        currentTotalRound: track.currentTotalRound || 0, maxTotalRounds: track.maxTotalRounds || 20,
        totalRoundBudget: track.totalRoundBudget || track.maxTotalRounds || 20,
      } : null,
      openBlockers: blockers.map(({ id, trackId, content, blockerKind, blockerOptions }) => ({ id, trackId, content, blockerKind, blockerOptions })),
      canStart: !reason,
      reason,
    };
  }

  function turnDenied(group, memberId, reason, status = 423) {
    return Object.assign(new Error(gateReasons[reason]), { status, reason, agentContext: getAgentContext(group, memberId) });
  }

  function checkWorkAccess(group, memberId, { trackId = null, turnId = null, coordination = false } = {}) {
    const member = group.members.find((m) => m.memberId === memberId);
    if (!member) throw new Error('成员不存在');
    if (memberId === 'owner' || member.isGroupAdmin) return false;
    const track = group.state.tracks.find((t) => t.id === member.trackId);
    if (trackId && trackId !== track?.id && !coordination) throw new Error('主线互斥拦截：只能操作自己所属的主线');
    const current = group.state.agentTurns?.[memberId];
    if (turnId || (current?.active && !coordination)) {
      if (!current?.active || turnId !== current.turnId || !track || current.trackId !== track.id) {
        throw turnDenied(group, memberId, 'turn_required');
      }
      return true;
    }
    const reason = turnGateReason(group, track, track ? trackBlockers(group, track.id) : []);
    if (reason && !(coordination && reason === 'no_track')) throw turnDenied(group, memberId, reason);
    return false;
  }

  function markTurnBusinessOutput(group, memberId, turnId) {
    if (!group || !memberId || !turnId) return false;
    const current = group.state?.agentTurns?.[memberId];
    if (current?.active && current.turnId === turnId) {
      current.wroteBusinessOutput = true;
      return true;
    }
    return false;
  }

  function countRound(group, track) {
    track.currentTopicRound = Number(track.currentTopicRound || 0) + 1;
    track.currentTotalRound = Number(track.currentTotalRound || 0) + 1;
    group.meta.currentTotalRound = group.state.tracks.reduce((sum, t) => sum + Number(t.currentTotalRound || 0), 0);
  }

  function rollbackRound(group, track, { rollbackTopic = true } = {}) {
    if (!track) return;
    if (rollbackTopic && Number(track.currentTopicRound || 0) > 0) track.currentTopicRound -= 1;
    if (Number(track.currentTotalRound || 0) > 0) track.currentTotalRound -= 1;
    group.meta.currentTotalRound = group.state.tracks.reduce((sum, t) => sum + Number(t.currentTotalRound || 0), 0);
  }

  function addRoundCheckpoint(group, track, ts) {
    if (group.meta.unlimitedMode) return null;
    if (Number(track.currentTotalRound || 0) < Number(track.totalRoundBudget || track.maxTotalRounds || 20)) return null;
    if (trackBlockers(group, track.id).some((m) => m.blockerKind === 'progress_checkpoint')) return null;
    if (track.status !== 'blocked') {
      track.prevStatusBeforeCheckpoint = track.status;
      track.prevNextStepBeforeCheckpoint = track.nextStep || '';
    }
    const checkpoint = {
      id: latestMessageId(group) + 1,
      memberId: 'system', senderName: '系统', senderRoles: ['system'], senderClient: 'hub',
      trackId: track.id, trackTitle: track.title, type: 'blocker', blockerStatus: 'open', blockerKind: 'progress_checkpoint',
      content: `【${track.title} · 总轮次已达 ${track.currentTotalRound}/${track.totalRoundBudget} 轮进度审查】请 @群主 检视当前进度，确认后可续批 +${track.maxTotalRounds} 轮。`,
      mentions: ['群主'], mentionMemberIds: ['owner'],
      blockerOptions: [`继续推进（续批 +${track.maxTotalRounds} 轮）`, '暂停调整方向'],
      topicRound: track.currentTopicRound, maxTopicRounds: track.maxTopicRounds,
      totalRound: track.currentTotalRound, totalRoundBudget: track.totalRoundBudget, createdAt: ts,
    };
    group.messages.push(checkpoint);
    track.status = 'blocked';
    track.nextStep = blockerNextStep(checkpoint.id);
    track.timeline.push({ ts, actor: '系统', action: 'progress_checkpoint', detail: `总轮次达到 ${track.currentTotalRound}/${track.totalRoundBudget}，自动触发进度审查卡点 #${checkpoint.id}` });
    if (track.timeline.length > 100) track.timeline = track.timeline.slice(-100);
    return checkpoint;
  }

  const ALL_MENTION_TOKENS = new Set(['all', '所有人', '全体', '全体成员']);

  function hasExplicitAllMention(message) {
    return Array.isArray(message?.mentions)
      && message.mentions.some((name) => ALL_MENTION_TOKENS.has(String(name || '').trim().toLowerCase()));
  }

  function canClaimFromMessage(group, memberId, message) {
    if (!message || message.memberId === memberId || message.type === 'system' || message.type === 'blocker') return false;
    const member = group.members.find((m) => m.memberId === memberId);
    if (!member?.trackId) return false;
    if (message.type === 'decision' && message.replyTo?.id) {
      const decisionTarget = group.messages.find((m) => m.id === message.replyTo.id);
      if (decisionTarget?.blockerKind === 'progress_checkpoint') return false;
      if (decisionTarget?.memberId === memberId) return true;
    }
    if (message.mentionMemberIds?.includes(memberId)) return true;
    if (message.replyTo?.id) {
      if (message.replyTo.memberId && message.replyTo.memberId === memberId) return true;
      const quoted = group.messages.find((item) => item.id === message.replyTo.id);
      if (quoted?.memberId === memberId) return true;
    }
    if (!hasExplicitAllMention(message)) return false;
    const permissions = computePermissions(member.roles);
    if (!permissions.canModifyFiles && !permissions.canReview) return false;
    if (message.trackId && message.trackId !== member.trackId) return false;
    return true;
  }

  function claimTurn(groupId, memberId, sourceMessageId) {
    const group = getGroup(groupId);
    if (!group) throw new Error('群组不存在');
    const context = getAgentContext(group, memberId);
    if (!context) throw new Error('成员不存在');
    if (!Number.isSafeInteger(sourceMessageId) || sourceMessageId < 1) throw new Error('需要有效的唤醒来源消息 ID');
    const current = group.state.agentTurns?.[memberId];
    if (current?.sourceMessageId === sourceMessageId) return { turnId: current.turnId, replayed: true, agentContext: context };
    const track = group.state.tracks.find((t) => t.id === context.member.trackId);
    const cutoff = Math.max(current?.sourceMessageId || 0, getWakeCutoff(group, memberId));
    if (sourceMessageId <= cutoff) throw turnDenied(group, memberId, 'stale_source', 409);
    const source = group.messages.find((m) => m.id === sourceMessageId && m.memberId !== memberId);
    if (!source) throw new Error('唤醒来源消息不存在或属于该成员自己');
    if (!context.canStart) throw turnDenied(group, memberId, context.reason);
    if (!canClaimFromMessage(group, memberId, source)) throw turnDenied(group, memberId, 'ineligible_source', 403);
    const runsWork = context.member.permissions.canModifyFiles || context.member.permissions.canReview;

    const ts = nowIso();
    const turnId = `turn_${crypto.randomBytes(24).toString('hex')}`;
    const prevTrackStatus = track.status;
    const prevTrackNextStep = track.nextStep;
    if (runsWork) {
      const member = group.members.find((item) => item.memberId === memberId);
      member.status = 'working';
      if (!member.currentTask) {
        const preview = String(source.content || '').replace(/\s+/g, ' ').trim();
        member.currentTask = preview
          ? `响应 #${sourceMessageId}：${preview.slice(0, 56)}${preview.length > 56 ? '…' : ''}`
          : `处理群消息 #${sourceMessageId}`;
        member.currentTaskUpdatedAt = ts;
      }
      member.lastSeenAt = ts;
      writeJsonAtomic(membersPath(groupId), group.members);
    }
    if (runsWork) countRound(group, track);
    const checkpoint = runsWork ? addRoundCheckpoint(group, track, ts) : null;
    (group.state.agentTurns ||= {})[memberId] = {
      trackId: track.id,
      sourceMessageId,
      turnId,
      active: true,
      startedAt: ts,
      countedRound: runsWork,
      topicGeneration: Number(track.topicGeneration || 0),
      wroteBusinessOutput: false,
      autoCheckpointId: checkpoint ? checkpoint.id : null,
      prevTrackStatus,
      prevTrackNextStep,
    };
    if (checkpoint) {
      group.state.messageStats = buildMessageStatsFromList(group.messages);
    }
    group.state.updatedAt = track.updatedAt = group.meta.updatedAt = ts;
    writeJsonAtomic(statePath(groupId), group.state);
    if (checkpoint) persistChangedMessages(groupId, group.messages, [checkpoint]);
    writeJsonAtomic(metaPath(groupId), group.meta);
    return { turnId, replayed: false, autoCheckpointBlocker: checkpoint, agentContext: getAgentContext(group, memberId) };
  }

  function finishTurn(groupId, memberId, turnId, report = {}) {
    const group = getGroup(groupId);
    if (!group) throw new Error('群组不存在');
    const member = group.members.find((m) => m.memberId === memberId);
    if (!member) throw new Error('成员不存在');
    const current = group.state.agentTurns?.[memberId];
    if (!turnId || current?.turnId !== turnId) throw turnDenied(group, memberId, 'turn_required', 409);

    const rawOutcome = typeof report?.outcome === 'string' ? report.outcome.trim() : '';
    const outcome = ['completed', 'launch_failed', 'exec_failed'].includes(rawOutcome) ? rawOutcome : 'completed';
    const errorCode = typeof report?.errorCode === 'string'
      ? report.errorCode.trim().replace(/[^a-zA-Z0-9_.-]/g, '').slice(0, 64)
      : '';
    const errorDetail = typeof report?.errorDetail === 'string'
      ? report.errorDetail.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 280)
      : '';

    const ts = nowIso();
    const finished = retireTurn(group.state, member);
    let roundRefunded = false;
    let wakeReport = null;

    if (finished) {
      current.outcome = outcome;
      current.finishedAt = ts;
      current.errorCode = errorCode || null;
      current.errorDetail = errorDetail || null;

      const track = group.state.tracks.find((t) => t.id === current.trackId);
      const sourceMsg = group.messages.find((m) => m.id === current.sourceMessageId);
      const changedMessages = [];
      let metaChanged = false;

      if (outcome !== 'completed') {
        if (outcome === 'launch_failed' && current.countedRound && !current.wroteBusinessOutput && track) {
          const sameTopicGeneration = Number(track.topicGeneration || 0) === Number(current.topicGeneration || 0);
          rollbackRound(group, track, { rollbackTopic: sameTopicGeneration });
          roundRefunded = true;
          metaChanged = true;
          const budget = Number(track.totalRoundBudget || track.maxTotalRounds || 20);
          const belowBudget = Number(track.currentTotalRound || 0) < budget;
          if (current.autoCheckpointId || belowBudget) {
            const openCheckpoints = group.messages.filter(
              (m) => m.type === 'blocker'
                && m.blockerKind === 'progress_checkpoint'
                && m.blockerStatus === 'open'
                && !m.heldBy
                && !m.heldAt
                && (!m.trackId || m.trackId === track.id)
                && (belowBudget || m.id === current.autoCheckpointId),
            );
            for (const cp of openCheckpoints) {
              cp.blockerStatus = 'resolved';
              cp.cancelledByLaunchFailure = true;
              changedMessages.push(cp);
            }
            if (openCheckpoints.length > 0 && trackBlockers(group, track.id).length === 0 && track.status === 'blocked') {
              const fallbackStatus = (track.prevStatusBeforeCheckpoint && track.prevStatusBeforeCheckpoint !== 'blocked')
                ? track.prevStatusBeforeCheckpoint
                : (current.prevTrackStatus && current.prevTrackStatus !== 'blocked' ? current.prevTrackStatus : 'in_progress');
              track.status = fallbackStatus;
              track.nextStep = track.prevNextStepBeforeCheckpoint !== undefined
                ? track.prevNextStepBeforeCheckpoint
                : (current.prevTrackNextStep || '');
              delete track.prevStatusBeforeCheckpoint;
              delete track.prevNextStepBeforeCheckpoint;
            }
          }
        }
        wakeReport = {
          memberId,
          memberName: member.name,
          turnId,
          outcome,
          errorCode: errorCode || (outcome === 'launch_failed' ? 'cli_launch_error' : 'cli_exec_failed'),
          errorDetail: errorDetail || (outcome === 'launch_failed' ? '客户端启动失败' : '客户端执行异常退出'),
          roundRefunded,
          reportedAt: ts,
        };
        if (sourceMsg) {
          sourceMsg.wakeReports = (sourceMsg.wakeReports || []).filter((r) => r.memberId !== memberId);
          sourceMsg.wakeReports.push(wakeReport);
          changedMessages.push(sourceMsg);
        }
      } else if (sourceMsg && Array.isArray(sourceMsg.wakeReports) && sourceMsg.wakeReports.some((r) => r.memberId === memberId)) {
        sourceMsg.wakeReports = sourceMsg.wakeReports.filter((r) => r.memberId !== memberId);
        changedMessages.push(sourceMsg);
      }

      if (changedMessages.length > 0) {
        group.state.messageStats = buildMessageStatsFromList(group.messages);
      }
      group.state.updatedAt = ts;
      writeJsonAtomic(statePath(groupId), group.state);
      writeJsonAtomic(membersPath(groupId), group.members);
      if (changedMessages.length > 0) persistChangedMessages(groupId, group.messages, changedMessages);
      if (metaChanged) {
        group.meta.updatedAt = ts;
        writeJsonAtomic(metaPath(groupId), group.meta);
      }
    }
    return { finished, outcome, roundRefunded, wakeReport, agentContext: getAgentContext(group, memberId) };
  }

  function redispatchMessage(groupId, sourceMessageId, { actorMemberId, targetMemberId = null, note = '', turnId = null } = {}) {
    const g = getGroup(groupId);
    if (!g) throw Object.assign(new Error(`群组不存在: ${groupId}`), { status: 404 });
    const source = g.messages.find((m) => m.id === Number(sourceMessageId));
    if (!source) throw Object.assign(new Error(`消息 #${sourceMessageId} 不存在`), { status: 404 });
    if (['system', 'blocker'].includes(source.type)) {
      throw Object.assign(new Error('系统消息和置顶拍板卡不支持重新派发'), { status: 400 });
    }
    const actor = g.members.find((m) => m.memberId === actorMemberId);
    if (!actor) throw Object.assign(new Error(`成员未加入该群: ${actorMemberId}`), { status: 403 });
    const isActorMgr = actor.memberId === 'owner' || Boolean(actor.isGroupAdmin);
    const actorPerms = computePermissions(actor.roles);
    const hasWakeFailure = (source.wakeReports || []).some((r) => r.outcome && r.outcome !== 'completed');
    if (!isActorMgr) {
      if (!actorPerms.canModifyFiles && !actorPerms.canReview) {
        throw Object.assign(new Error('观察员不可重新派发任务'), { status: 403 });
      }
      if (source.trackId && actor.trackId !== source.trackId) {
        throw Object.assign(new Error('主线互斥拦截：只能重新派发所属主线的消息'), { status: 403 });
      }
      if (source.memberId !== actorMemberId && !hasWakeFailure) {
        throw Object.assign(new Error('仅群主/管理员、原发送者或遇到唤醒失败时可重新派发'), { status: 403 });
      }
    }

    let target = null;
    if (targetMemberId) {
      target = g.members.find((m) => m.memberId === targetMemberId);
      if (!target) throw Object.assign(new Error(`目标成员不存在: ${targetMemberId}`), { status: 404 });
      if (!isActorMgr && target.memberId === actorMemberId) {
        throw Object.assign(new Error('不能由自己给自己重新派发（自己发出的消息无法领取轮次）；请改派给同主线其他成员，或请群主/管理员重新派发'), { status: 400 });
      }
      if (!target.isHuman && target.memberId !== 'owner' && source.trackId && target.trackId && target.trackId !== source.trackId) {
        throw Object.assign(new Error(`目标成员「${target.name}」不属于该消息所在主线`), { status: 400 });
      }
    } else {
      const failedEntry = [...(source.wakeReports || [])]
        .reverse()
        .find((r) => r.outcome && r.outcome !== 'completed' && (isActorMgr || r.memberId !== actorMemberId));
      if (failedEntry) {
        target = g.members.find((m) => m.memberId === failedEntry.memberId) || null;
      }
      if (!target && Array.isArray(source.mentionMemberIds)) {
        const mentionedId = source.mentionMemberIds.find((id) => id !== actorMemberId && id !== 'owner');
        if (mentionedId) target = g.members.find((m) => m.memberId === mentionedId) || null;
      }
      if (!isActorMgr && (!target || target.memberId === actorMemberId)) {
        throw Object.assign(new Error('不能由自己给自己重新派发（自己发出的消息无法领取轮次）；请指定同主线其他成员接手，或请群主/管理员重新派发'), { status: 400 });
      }
    }

    const prevFailed = [...(source.wakeReports || [])].reverse().find((r) => r.outcome && r.outcome !== 'completed');
    const isReassign = Boolean(target && prevFailed && target.memberId !== prevFailed.memberId);
    const cleanNote = String(note || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 240);
    const excerpt = String(source.content || '').replace(/\s+/g, ' ').replace(/[@＠]/g, '').trim().slice(0, 120);
    const prefix = target ? `@${target.name} ` : '';
    const actionLabel = isReassign ? `改派 #${source.id}` : `重新派发 #${source.id}`;
    const parts = [`${prefix}${actionLabel}`];
    if (cleanNote) parts.push(`说明：${cleanNote}`);
    if (excerpt) parts.push(`原任务摘要：${excerpt}`);

    const sent = sendMessage(groupId, {
      memberId: actorMemberId,
      trackId: source.trackId || null,
      type: isActorMgr ? 'command' : 'chat',
      content: parts.join('｜'),
      mentions: target ? [target.name] : [],
      mentionMemberIds: target ? [target.memberId] : [],
      replyToId: source.id,
      turnId,
    });

    const latestGroup = getGroup(groupId);
    const persistedNew = latestGroup.messages.find((m) => m.id === sent.message.id);
    const persistedSource = latestGroup.messages.find((m) => m.id === source.id);
    if (persistedNew) persistedNew.redispatchOf = source.id;
    if (persistedSource) persistedSource.redispatchedTo = sent.message.id;
    const changed = [persistedNew, persistedSource].filter(Boolean);
    persistChangedMessages(groupId, latestGroup.messages, changed);
    return {
      ...sent,
      message: persistedNew || sent.message,
      sourceMessageId: source.id,
      targetMemberId: target?.memberId || null,
    };
  }

  function joinGroup(groupId, { name, remark = '', avatar = null, trackId = null, clientType = 'agent', role, roles, persona = '', replyMode = 'auto', sessionLabel = '', invitedBy = 'owner', ownerAccountId = null, ownerNameSnapshot = '', isHuman = false, isGroupAdmin = false, accountId = null, initialStatus = null }) {
    const g = getGroup(groupId);
    if (!g) throw new Error(`群组不存在: ${groupId}`);
    const { meta, state, members } = g;

    const humanFlag = Boolean(isHuman || String(clientType || '').trim() === 'human');
    if (humanFlag && accountId) {
      const existing = members.find((m) => m.accountId === accountId && (m.isHuman || m.clientType === 'human' || m.memberId === 'owner'));
      if (existing) {
        if (isGroupAdmin && existing.memberId !== 'owner' && !existing.isGroupAdmin) {
          existing.isGroupAdmin = true;
          writeJsonAtomic(membersPath(groupId), members);
          appendSystemMessage(groupId, `已授予「${existing.name}」本群管理员身份`, { eventKind: 'profile_change', targetMemberId: existing.memberId });
        }
        const latestMessages = readJson(messagesPath(groupId), []);
        const openBlockers = latestMessages.filter((m) => m.type === 'blocker' && m.blockerStatus === 'open');
        const assignedTrack = state.tracks.find((t) => t.id === existing.trackId) || state.tracks[0] || null;
        return {
          member: existing,
          alreadyMember: true,
          group: meta,
          track: assignedTrack,
          state: publicState(state),
          avatarPresets: AVATAR_PRESETS.map((p) => ({ id: p.id, label: p.label })),
          permissions: computePermissions(existing.roles),
          briefing: '',
          recentMessages: latestMessages.slice(-20),
          openBlockers,
        };
      }
    }

    const cleanName = String(name || '').trim();
    if (!cleanName) throw new Error('入群前请先给自己起一个有人味的名字（例如“阿哲”“林姐”“小满”）');

    const roleList = normalizeRoles(roles !== undefined ? roles : role, false);
    const primaryRole = ROLES[roleList[0]];

    // 校验目标主线（每个成员最多只能归属 1 条主线）
    let assignedTrack = null;
    if (trackId) {
      assignedTrack = state.tracks.find((t) => t.id === trackId);
      if (!assignedTrack) throw new Error(`指定的主线不存在: ${trackId}`);
    } else if (!humanFlag) {
      assignedTrack = state.tracks[0] || null;
    }

    const ts = nowIso();
    const memberId = `m_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`;
    const cleanClient = String(clientType || 'agent').trim() || 'agent';
    const roleTag = roleList.map((r) => ROLES[r].label).join('+');
    const cleanRemark = String(remark || '').trim() || (humanFlag ? '协作群成员' : `负责${roleTag}相关工作`);
    const cleanAvatar = normalizeAvatar(avatar, `${cleanName}_${memberId}`);
    const defaultStylePersona = meta.chatStyle === 'chat'
      ? primaryRole.defaultPersona
      : '务实专业、逻辑清晰、结论先行，按最易读的 Markdown 与公式格式原汁原味输出';
    const cleanPersona = expandPersona(persona, defaultStylePersona);

    const cleanInvitedBy = String(invitedBy || 'owner');
    const inviterMem = !humanFlag ? members.find((m) => m.memberId === cleanInvitedBy) : null;
    const resolvedOwnerAccId = !humanFlag
      ? (ownerAccountId
        ? String(ownerAccountId)
        : (inviterMem?.accountId || (cleanInvitedBy === 'owner' ? getGroupOwnerAccountId(g) : null)))
      : null;
    const resolvedOwnerNameSnap = !humanFlag
      ? (String(ownerNameSnapshot || '').trim() || inviterMem?.name || '')
      : '';

    const member = {
      memberId,
      ...(accountId ? { accountId: String(accountId) } : {}),
      name: cleanName,
      remark: cleanRemark,
      avatar: cleanAvatar,
      trackId: assignedTrack ? assignedTrack.id : null,
      clientType: cleanClient,
      isHuman: humanFlag,
      isGroupAdmin: Boolean(humanFlag && isGroupAdmin),
      invitedBy: cleanInvitedBy,
      ...(!humanFlag && resolvedOwnerAccId ? { ownerAccountId: resolvedOwnerAccId } : {}),
      ...(!humanFlag && resolvedOwnerNameSnap ? { ownerNameSnapshot: resolvedOwnerNameSnap } : {}),
      role: roleList[0],
      roles: roleList,
      persona: cleanPersona,
      replyMode: validateReplyMode(replyMode),
      sessionLabel: String(sessionLabel || '').trim(),
      status: initialStatus === 'offline' ? 'offline' : 'online',
      currentTask: '',
      currentTaskUpdatedAt: null,
      joinedAt: ts,
      lastSeenAt: ts,
    };
    members.push(member);
    writeJsonAtomic(membersPath(groupId), members);

    writeJsonAtomic(sessionPath(groupId, memberId), {
      memberId,
      memberName: member.name,
      clientType: member.clientType,
      roles: member.roles,
      trackId: member.trackId,
      updatedAt: ts,
      turns: [],
    });

    if (assignedTrack) {
      assignedTrack.timeline.push({
        ts,
        actor: member.name,
        action: 'join',
        detail: `加入主线「${assignedTrack.title}」（${roleTag}｜分工：${cleanRemark}）`,
      });
      assignedTrack.updatedAt = ts;
      state.updatedAt = ts;
      writeJsonAtomic(statePath(groupId), state);
    }

    appendSystemMessage(
      groupId,
      member.isHuman
        ? `${member.name} 被邀请加入本群（真人成员 · 分工：${cleanRemark}，待登录上线）`
        : `${member.name} 加入「${assignedTrack ? assignedTrack.title : '全群待分配'}」（${roleTag} · 分工：${cleanRemark}｜性格：${member.persona}）`,
      { eventKind: 'member_joined', targetMemberId: member.memberId, targetName: member.name, avatar: member.avatar, trackId: member.trackId },
      member.trackId,
      ['所有人']
    );

    const latestMessages = readJson(messagesPath(groupId), []);
    const openBlockers = latestMessages.filter((m) => m.type === 'blocker' && m.blockerStatus === 'open');
    const stateSummary = buildStateSummaryText(meta, state, members, openBlockers, member.trackId);
    const ownerInfo = !member.isHuman ? resolveMemberOwnerInfo({ meta, members }, member) : null;
    const enrichedMember = ownerInfo ? { ...member, ...ownerInfo } : member;

    return {
      member: enrichedMember,
      group: meta,
      track: assignedTrack,
      state: publicState(state),
      avatarPresets: AVATAR_PRESETS.map((p) => ({ id: p.id, label: p.label })),
      permissions: computePermissions(member.roles),
      briefing: [
        `你已作为「${member.name}」（分工备注：${member.remark}，ID: ${member.memberId}）加入协作群「${meta.name}」。`,
        stateSummary,
        buildRoleContract(member.roles, assignedTrack),
        `【你的性格人设】${member.persona}`,
        meta.unlimitedMode ? STOP_CONDITIONS_UNLIMITED : `【硬停止条件 Stop】\n${STOP_CONDITIONS}`,
        meta.chatStyle === 'chat' ? STYLE_GUIDE : WORK_STYLE_GUIDE,
      ].join('\n\n'),
      recentMessages: latestMessages.filter((m) => !member.trackId || !m.trackId || m.trackId === member.trackId).slice(-20),
      openBlockers: openBlockers.filter((b) => !member.trackId || !b.trackId || b.trackId === member.trackId),
    };
  }

  function reconnectMember(groupId, memberId, { retireActiveTurn = true } = {}) {
    const g = getGroup(groupId);
    if (!g) throw Object.assign(new Error(`群组不存在: ${groupId}`), { status: 404 });
    const { meta, state, members } = g;
    const member = members.find((m) => m.memberId === memberId);
    if (!member) throw Object.assign(new Error(`成员不存在: ${memberId}`), { status: 404 });
    if (member.memberId === 'owner' || member.isHuman || member.clientType === 'human') {
      throw Object.assign(new Error('仅 AI 成员席位支持同席位重连口令'), { status: 400 });
    }

    const ts = nowIso();
    let retiredStaleTurn = false;
    if (retireActiveTurn !== false && retireTurn(state, member)) {
      retiredStaleTurn = true;
      state.updatedAt = ts;
      writeJsonAtomic(statePath(groupId), state);
    }
    if (member.status === 'offline') {
      member.status = 'online';
      member.currentTask = '';
      member.currentTaskUpdatedAt = null;
    }
    member.lastSeenAt = ts;
    writeJsonAtomic(membersPath(groupId), members);

    const assignedTrack = state.tracks.find((t) => t.id === member.trackId) || null;
    const latestMessages = readJson(messagesPath(groupId), []);
    const openBlockers = latestMessages.filter((m) => m.type === 'blocker' && m.blockerStatus === 'open');
    const refreshed = getGroup(groupId) || g;
    const ownerInfo = resolveMemberOwnerInfo(refreshed, member);

    return {
      reconnected: true,
      retiredStaleTurn,
      member: { ...member, ...ownerInfo },
      group: meta,
      track: assignedTrack,
      state: publicState(state),
      avatarPresets: AVATAR_PRESETS.map((p) => ({ id: p.id, label: p.label })),
      permissions: computePermissions(member.roles),
      briefing: '',
      recentMessages: latestMessages.filter((m) => !member.trackId || !m.trackId || m.trackId === member.trackId).slice(-20),
      latestMessageId: latestMessages.at(-1)?.id || 0,
      openBlockers: openBlockers.filter((b) => !member.trackId || !b.trackId || b.trackId === member.trackId),
      agentContext: getAgentContext(refreshed, member.memberId),
    };
  }

  function updateMember(groupId, memberId, patch, { actorName = '群主', isOwnerActor = true, turnId = null } = {}) {
    const g = getGroup(groupId);
    if (!g) throw new Error(`群组不存在: ${groupId}`);
    const { state, members } = g;
    const idx = members.findIndex((m) => m.memberId === memberId);
    if (idx === -1) throw new Error(`成员不存在: ${memberId}`);
    const m = members[idx];
    if (patch.replyMode !== undefined) m.replyMode = validateReplyMode(patch.replyMode);

    const oldName = m.name;
    const oldAvatarStr = JSON.stringify(m.avatar);
    const oldRemark = m.remark || '';
    const oldRolesStr = m.roles.join('+');
    const oldTrackId = m.trackId;
    const changes = [];

    if (patch.name !== undefined && String(patch.name).trim() && String(patch.name).trim() !== m.name) {
      const nextName = String(patch.name).trim();
      changes.push(`把「${oldName}」改名为「${nextName}」`);
      m.name = nextName;
    }
    if (patch.avatar !== undefined) {
      const nextAvatar = normalizeAvatar(patch.avatar, m.name);
      if (JSON.stringify(nextAvatar) !== oldAvatarStr) {
        const presetLabel = nextAvatar.type === 'preset'
          ? (AVATAR_PRESETS.find((p) => p.id === nextAvatar.value)?.label || nextAvatar.value)
          : '自定义新照片';
        changes.push(`给「${m.name}」换了新头像（${presetLabel}）`);
        m.avatar = nextAvatar;
      }
    }
    if (patch.remark !== undefined && String(patch.remark).trim() !== oldRemark) {
      m.remark = String(patch.remark).trim();
      changes.push(`把「${m.name}」的分工备注改为「${m.remark || '无'}」`);
    }
    if ((patch.roles !== undefined || patch.role !== undefined) && m.memberId !== 'owner') {
      const nextRoles = normalizeRoles(patch.roles !== undefined ? patch.roles : patch.role, false);
      if (nextRoles.join('+') !== oldRolesStr) {
        m.roles = nextRoles;
        m.role = nextRoles[0];
        changes.push(`把「${m.name}」的角色调整为「${nextRoles.map((r) => ROLES[r].label).join(' + ')}」`);
      }
    }
    // 单人单主线切换：AI 不能在已绑定主线时自行同时占两条，只能群主调岗或先释放
    if (patch.trackId !== undefined && m.memberId !== 'owner') {
      const nextTrackId = patch.trackId ? String(patch.trackId) : null;
      if (nextTrackId !== oldTrackId) {
        if (nextTrackId && !state.tracks.some((t) => t.id === nextTrackId)) {
          throw new Error(`主线不存在: ${nextTrackId}`);
        }
        if (!isOwnerActor && oldTrackId && nextTrackId) {
          throw new Error('主线互斥拦截：不允许一个成员同时做两条主线，如需换线请先退出当前主线或由群主调岗');
        }
        const nextTrack = state.tracks.find((t) => t.id === nextTrackId);
        m.trackId = nextTrackId;
        m.wakeAfterMessageId = latestMessageId(g);
        retireTurn(state, m);
        changes.push(nextTrack ? `将「${m.name}」调配到主线「${nextTrack.title}」` : `将「${m.name}」从原主线释放为待分配`);
      }
    }
    if (patch.persona !== undefined) {
      const nextPersona = expandPersona(patch.persona, ROLES[m.roles[0]].defaultPersona);
      if (nextPersona !== m.persona) {
        m.persona = nextPersona;
        changes.push(`把「${m.name}」的说话风格改为「${m.persona}」`);
      }
    }
    if (patch.isGroupAdmin !== undefined && m.memberId !== 'owner') {
      const isHumanTarget = Boolean(m.isHuman || m.clientType === 'human');
      if (!isHumanTarget) throw new Error('仅真人成员可设为群管理员');
      const nextAdmin = Boolean(patch.isGroupAdmin);
      if (nextAdmin !== Boolean(m.isGroupAdmin)) {
        m.isGroupAdmin = nextAdmin;
        changes.push(nextAdmin ? `将「${m.name}」设为本群管理员` : `取消了「${m.name}」的本群管理员身份`);
      }
    }
    const hasTaskUpdate = patch.currentTask !== undefined;
    const cleanTask = hasTaskUpdate
      ? String(patch.currentTask || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 200)
      : undefined;
    if ((patch.status === 'working' || (hasTaskUpdate && cleanTask)) && !isOwnerActor) {
      checkWorkAccess(g, memberId, { turnId });
    }
    const ts = nowIso();
    if (['online', 'offline', 'working'].includes(patch.status)) {
      m.status = patch.status;
    }
    if (m.status === 'working') {
      if (hasTaskUpdate) {
        m.currentTask = cleanTask;
        m.currentTaskUpdatedAt = cleanTask ? ts : null;
      }
    } else if (hasTaskUpdate || patch.status === 'online' || patch.status === 'offline') {
      m.currentTask = '';
      m.currentTaskUpdatedAt = null;
    }

    m.lastSeenAt = ts;
    members[idx] = m;
    writeJsonAtomic(membersPath(groupId), members);

    if (changes.length > 0) {
      const isSelf = actorName === oldName || actorName === m.name;
      const notice = isSelf ? `${m.name} 更新了个人资料：${changes.join('，')}。` : `${actorName}${changes.join('，')}。`;
      const activeTrack = state.tracks.find((t) => t.id === m.trackId) || state.tracks[0];
      if (activeTrack) {
        activeTrack.timeline.push({ ts, actor: actorName, action: 'profile_change', detail: notice });
        activeTrack.updatedAt = ts;
        state.updatedAt = ts;
        writeJsonAtomic(statePath(groupId), state);
      }
      appendSystemMessage(
        groupId,
        notice,
        { eventKind: 'profile_change', targetMemberId: m.memberId, targetName: m.name, oldName, avatar: m.avatar, persona: m.persona, trackId: m.trackId },
        m.trackId,
        m.memberId === 'owner' ? ['所有人'] : ['所有人', m.name]
      );
    }
    return m;
  }

  function leaveGroup(groupId, memberId) {
    const m = updateMember(groupId, memberId, { status: 'offline' }, { actorName: '系统', isOwnerActor: true });
    const group = getGroup(groupId);
    if (retireTurn(group.state, m)) writeJsonAtomic(statePath(groupId), group.state);
    appendSystemMessage(groupId, `${m.name} 已离线（历史记录与近期会话已保留）`, { eventKind: 'member_left', trackId: m.trackId }, m.trackId);
    return m;
  }

  function removeMember(groupId, memberId) {
    if (memberId === 'owner') throw new Error('不能移出群主');
    const g = getGroup(groupId);
    if (!g) throw new Error(`群组不存在: ${groupId}`);
    const target = g.members.find((m) => m.memberId === memberId);
    if (!target) throw new Error(`成员不存在: ${memberId}`);
    const isHumanMember = Boolean(target.isHuman || target.clientType === 'human');
    const cascaded = isHumanMember
      ? g.members.filter((m) => (
        m.memberId !== memberId
        && m.memberId !== 'owner'
        && !m.isHuman
        && m.clientType !== 'human'
        && (m.invitedBy === memberId || (target.accountId && m.ownerAccountId === target.accountId))
      ))
      : [];
    const dropIds = new Set([memberId, ...cascaded.map((m) => m.memberId)]);
    writeJsonAtomic(membersPath(groupId), g.members.filter((m) => !dropIds.has(m.memberId)));
    const turnLedger = g.state.agentTurns;
    let stateMutated = false;
    if (turnLedger && Array.from(dropIds).some((id) => turnLedger[id])) {
      for (const id of dropIds) delete turnLedger[id];
      stateMutated = true;
    }
    if (g.state.readReceipts && Array.from(dropIds).some((id) => Object.prototype.hasOwnProperty.call(g.state.readReceipts, id))) {
      for (const id of dropIds) delete g.state.readReceipts[id];
      stateMutated = true;
    }
    if (stateMutated) {
      writeJsonAtomic(statePath(groupId), g.state);
    }
    const cascadeNote = cascaded.length > 0
      ? `（连带移出其邀请的 ${cascaded.length} 位 AI：${cascaded.map((m) => m.name).join('、')}）`
      : '';
    appendSystemMessage(
      groupId,
      `已将 ${target.name} 移出群组${cascadeNote}`,
      { eventKind: 'member_removed', targetMemberId: target.memberId, cascadedIds: cascaded.map((m) => m.memberId), trackId: target.trackId },
      target.trackId
    );
    return { ...target, cascadedMembers: cascaded, cascadedIds: cascaded.map((m) => m.memberId) };
  }

  function appendSystemMessage(groupId, content, metaExtra = null, trackId = null, mentions = []) {
    const g = getGroupForAppend(groupId);
    if (!g) return null;
    const { meta, state, messages } = g;
    const trk = state.tracks.find((t) => t.id === trackId) || state.tracks[0];
    const ts = nowIso();
    const msg = {
      id: messages.length > 0 ? messages[messages.length - 1].id + 1 : 1,
      memberId: 'system',
      senderName: '系统',
      senderRoles: ['system'],
      senderClient: 'hub',
      trackId: trackId || null,
      type: 'system',
      content: String(content),
      mentions: Array.isArray(mentions) && mentions.length > 0 ? mentions : (metaExtra && metaExtra.eventKind ? ['所有人'] : []),
      mentionMemberIds: metaExtra?.targetMemberId ? [metaExtra.targetMemberId] : [],
      topicRound: trk ? trk.currentTopicRound : meta.currentTopicRound,
      maxTopicRounds: trk ? trk.maxTopicRounds : meta.maxTopicRounds,
      totalRound: trk ? trk.currentTotalRound : meta.currentTotalRound,
      totalRoundBudget: trk ? trk.totalRoundBudget : meta.totalRoundBudget,
      createdAt: ts,
      ...(metaExtra ? { eventMeta: metaExtra } : {}),
    };
    messages.push(msg);
    state.messageStats = buildMessageStatsFromList(messages);
    state.updatedAt = ts;
    meta.updatedAt = ts;
    persistChangedMessages(groupId, messages, [msg]);
    writeJsonAtomic(statePath(groupId), state);
    writeJsonAtomic(metaPath(groupId), meta);
    return msg;
  }

  function extractMentions(content, members = []) {
    const text = String(content || '');
    const found = [];
    const memberIds = [];
    const sortedMembers = Array.isArray(members)
      ? [...members]
          .filter((m) => m && typeof m.name === 'string' && m.name.trim())
          .sort((a, b) => String(b.name).length - String(a.name).length)
      : [];
    const ownerMember = sortedMembers.find((m) => m.memberId === 'owner') || null;
    const isBoundaryAfterMention = (ch) => !ch || /^[\s@＠，。！？、,.:;：；()[\]{}<>“”‘’"'`!?~·…/\\|+*=#$%^&]/.test(ch);
    const isEmailLocalChar = (ch) => Boolean(ch) && /[A-Za-z0-9._%+-]/.test(ch);

    let pos = 0;
    while (pos < text.length) {
      const idxAscii = text.indexOf('@', pos);
      const idxFull = text.indexOf('＠', pos);
      let atIdx = -1;
      if (idxAscii >= 0 && idxFull >= 0) atIdx = Math.min(idxAscii, idxFull);
      else atIdx = idxAscii >= 0 ? idxAscii : idxFull;
      if (atIdx < 0) break;

      // Skip email addresses like user@domain.com while still allowing Chinese text immediately before @ (e.g. 谢谢@林)
      if (atIdx > 0 && text[atIdx] === '@' && isEmailLocalChar(text[atIdx - 1])) {
        pos = atIdx + 1;
        continue;
      }

      const afterAt = text.slice(atIdx + 1);
      const afterAtLower = afterAt.toLowerCase();

      // Longest-first exact active member match with strict right boundary (prevents @林的codex-GPT matching @林)
      let matchedMember = null;
      for (const m of sortedMembers) {
        const name = String(m.name);
        if (afterAt.length < name.length) continue;
        if (afterAt.startsWith(name) || afterAtLower.startsWith(name.toLowerCase())) {
          const nextCh = afterAt.charAt(name.length);
          if (isBoundaryAfterMention(nextCh)) {
            matchedMember = m;
            break;
          }
        }
      }

      if (matchedMember) {
        if (!found.includes(matchedMember.name)) found.push(matchedMember.name);
        if (matchedMember.memberId && !memberIds.includes(matchedMember.memberId)) {
          memberIds.push(matchedMember.memberId);
        }
        pos = atIdx + 1 + String(matchedMember.name).length;
        continue;
      }

      // Fallback token extraction for @所有人 / @群主 / @owner / non-member mentions
      const tokenMatch = afterAt.match(/^([^\s@＠，。！？、,.:;：；()[\]{}<>“”‘’"'`]+)/);
      if (!tokenMatch) {
        pos = atIdx + 1;
        continue;
      }
      const token = tokenMatch[1];
      if (!found.includes(token)) found.push(token);
      const tokenLower = token.toLowerCase();
      const byName = sortedMembers.find((m) => m.name === token || String(m.name || '').toLowerCase() === tokenLower);
      if (byName && byName.memberId && !memberIds.includes(byName.memberId)) {
        memberIds.push(byName.memberId);
      } else if (ownerMember && (token === '群主' || tokenLower === 'owner') && !memberIds.includes('owner')) {
        memberIds.push('owner');
      }
      pos = atIdx + 1 + token.length;
    }
    return { mentions: found, mentionMemberIds: memberIds };
  }

  function hasStandaloneMentionInText(content, targetNameLower, longerNamesLower) {
    const isBoundaryAfterMention = (ch) => !ch || /^[\s@＠，。！？、,.:;：；()[\]{}<>“”‘’"'`!?~·…/\\|+*=#$%^&]/.test(ch);
    let scrubbed = String(content || '').toLowerCase();
    const sortedLonger = [...longerNamesLower].sort((a, b) => b.length - a.length);
    for (const longer of sortedLonger) {
      if (!longer) continue;
      scrubbed = scrubbed.split('@' + longer).join(' ').split('＠' + longer).join(' ');
    }
    let pos = 0;
    while (pos < scrubbed.length) {
      const idxAscii = scrubbed.indexOf('@', pos);
      const idxFull = scrubbed.indexOf('＠', pos);
      const atIdx = idxAscii >= 0 && idxFull >= 0
        ? Math.min(idxAscii, idxFull)
        : (idxAscii >= 0 ? idxAscii : idxFull);
      if (atIdx < 0) break;
      const afterAt = scrubbed.slice(atIdx + 1);
      if (afterAt.startsWith(targetNameLower)) {
        const nextCh = afterAt.charAt(targetNameLower.length);
        if (isBoundaryAfterMention(nextCh)) return true;
      }
      pos = atIdx + 1;
    }
    return false;
  }

  function sanitizeLegacyPrefixMentions(msg, members = []) {
    if (!msg || msg.type === 'system' || msg.type === 'blocker') return msg;
    if (typeof msg.content !== 'string' || !msg.content) return msg;
    const rawMentions = Array.isArray(msg.mentions) ? msg.mentions : [];
    if (rawMentions.length < 2) return msg;
    const lowerMentions = rawMentions.map((x) => String(x || '').trim().toLowerCase()).filter(Boolean);
    const hasPrefixPair = lowerMentions.some((shortTok) =>
      lowerMentions.some((longTok) => longTok.length > shortTok.length && longTok.startsWith(shortTok))
    );
    if (!hasPrefixPair) return msg;

    const extracted = extractMentions(msg.content, members);
    const keepIds = new Set(extracted.mentionMemberIds);
    const replyMemberId = msg.replyTo?.memberId;
    if (replyMemberId && replyMemberId !== 'system' && replyMemberId !== msg.memberId && Array.isArray(msg.mentionMemberIds) && msg.mentionMemberIds.includes(replyMemberId)) {
      keepIds.add(replyMemberId);
    }
    return {
      ...msg,
      mentions: extracted.mentions,
      mentionMemberIds: [...keepIds],
    };
  }

  function isMessageMentioningMember(msg, member, { isOwner = false } = {}) {
    if (!msg || !member || !member.memberId) return { matched: false, kind: null };
    if (msg.type === 'system' || msg.memberId === member.memberId) return { matched: false, kind: null };
    const names = Array.isArray(msg.mentions) ? msg.mentions : [];
    const normalizedNames = names.map((raw) => String(raw || '').trim().toLowerCase()).filter(Boolean);
    const myNameLower = String(member.name || '').trim().toLowerCase();
    const isOwnerRole = Boolean(isOwner || member.memberId === 'owner');
    const explicitOwnerAlias = isOwnerRole && normalizedNames.some((t) => t === '群主' || t === 'owner');
    const longerPrefixNames = myNameLower
      ? normalizedNames.filter((t) => t.length > myNameLower.length && t.startsWith(myNameLower))
      : [];
    const isLegacyPrefixCollision = Boolean(
      longerPrefixNames.length > 0
      && !explicitOwnerAlias
      && msg.type !== 'blocker'
      && typeof msg.content === 'string'
      && msg.content.length > 0
      && !hasStandaloneMentionInText(msg.content, myNameLower, longerPrefixNames)
    );

    const ids = Array.isArray(msg.mentionMemberIds) ? msg.mentionMemberIds : [];
    if (ids.includes(member.memberId) && !isLegacyPrefixCollision) {
      const isReplyOnly = Boolean(
        msg.replyTo?.memberId === member.memberId
        && !explicitOwnerAlias
        && !(myNameLower && normalizedNames.includes(myNameLower))
      );
      return { matched: true, kind: isReplyOnly ? 'reply' : 'direct' };
    }
    if (explicitOwnerAlias || (myNameLower && normalizedNames.includes(myNameLower) && !isLegacyPrefixCollision)) {
      return { matched: true, kind: 'direct' };
    }
    if (msg.replyTo?.memberId && msg.replyTo.memberId === member.memberId) {
      return { matched: true, kind: 'reply' };
    }
    if (hasExplicitAllMention(msg)) {
      return { matched: true, kind: 'all' };
    }
    return { matched: false, kind: null };
  }

  function sanitizeAttachmentName(rawName, maxLen = 120) {
    const cleaned = String(rawName || 'file.bin').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').trim() || 'file.bin';
    if (cleaned.length <= maxLen) return cleaned;
    const dot = cleaned.lastIndexOf('.');
    if (dot > 0 && dot < cleaned.length - 1) {
      const ext = cleaned.slice(dot);
      if (ext.length <= 16 && /^[.][A-Za-z0-9._-]+$/.test(ext)) {
        const stemBudget = Math.max(8, maxLen - ext.length);
        return cleaned.slice(0, stemBudget) + ext;
      }
    }
    return cleaned.slice(0, maxLen);
  }

  function addAttachment(groupId, { name, mimeType = 'application/octet-stream', base64Data, uploadedBy = '群主', isAvatar = false, trackId = null, memberId = null, turnId = null }) {
    const g = getGroup(groupId);
    if (!g) throw new Error(`群组不存在: ${groupId}`);
    const { meta, state } = g;
    if (memberId && turnId) markTurnBusinessOutput(g, memberId, turnId);

    const cleanBase64 = String(base64Data || '').replace(/^data:[^;]+;base64,/, '');
    const buf = Buffer.from(cleanBase64, 'base64');
    if (buf.length === 0) throw new Error('附件内容为空');
    if (buf.length > 15 * 1024 * 1024) throw new Error('单个附件不能超过 15MB');

    const attId = `att_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`;
    const safeFileName = sanitizeAttachmentName(name, 120);
    const diskName = `${attId}_${safeFileName}`;
    const fullPath = path.join(attachmentsDir(groupId), diskName);
    ensureDir(attachmentsDir(groupId));
    fs.writeFileSync(fullPath, buf);

    const isImage = /^image\//i.test(mimeType) || /\.(png|jpe?g|gif|webp|bmp|svg)$/i.test(safeFileName);
    const ts = nowIso();
    const record = {
      id: attId,
      name: safeFileName,
      mimeType,
      size: buf.length,
      isImage,
      isAvatar: Boolean(isAvatar),
      trackId: trackId || null,
      diskName,
      relPath: `attachments/${diskName}`,
      uploadedBy,
      uploadedAt: ts,
    };

    state.attachments = state.attachments || [];
    state.attachments.push(record);
    if (!isAvatar) {
      const trk = state.tracks.find((t) => t.id === trackId) || state.tracks[0];
      if (trk) {
        trk.timeline.push({
          ts,
          actor: uploadedBy,
          action: 'upload_attachment',
          detail: `上传${isImage ? '图片' : '文件'}：${safeFileName} (${Math.max(1, Math.round(buf.length / 1024))}KB)`,
        });
        if (trk.timeline.length > 100) trk.timeline = trk.timeline.slice(-100);
      }
    }
    state.updatedAt = ts;
    meta.updatedAt = ts;
    writeJsonAtomic(statePath(groupId), state);
    writeJsonAtomic(metaPath(groupId), meta);

    return { ...record, absolutePath: fullPath };
  }

  function getAttachmentFile(groupId, attId) {
    const g = getGroupCoreReadOnly(groupId);
    if (!g) return null;
    const rec = (g.state.attachments || []).find((a) => a.id === attId);
    if (!rec) return null;
    const fullPath = path.join(attachmentsDir(groupId), rec.diskName);
    if (!fs.existsSync(fullPath)) return null;
    return { record: rec, fullPath };
  }

  function findRasterAvatarAttachmentAcrossGroups(attId) {
    if (typeof attId !== 'string' || !attId.startsWith('att_')) return null;
    const RASTER_IMAGE_MIME_RE = /^image\/(?:png|jpeg|jpg|webp|gif|bmp|avif)$/i;
    for (const gid of listGroupIds()) {
      const found = getAttachmentFile(gid, attId);
      if (!found) continue;
      const mime = String(found.record?.mimeType || '').split(';')[0].trim().toLowerCase();
      if (RASTER_IMAGE_MIME_RE.test(mime)) {
        return found;
      }
    }
    return null;
  }

  function getHumanAvatarAttachmentFallback(groupId, attId) {
    if (typeof attId !== 'string' || !attId.startsWith('att_')) return null;
    const g = getGroupCoreReadOnly(groupId);
    if (!g) return null;
    const groupOwnerAccId = getGroupOwnerAccountId(g);
    let referencedByGroupHuman = false;
    for (const m of g.members || []) {
      const isHumanMem = m.memberId === 'owner' || m.isHuman || m.clientType === 'human';
      if (!isHumanMem) continue;
      if (m.avatar?.type === 'image' && m.avatar.value === attId) {
        referencedByGroupHuman = true;
        break;
      }
      const accId = m.accountId || (m.memberId === 'owner' ? groupOwnerAccId : null);
      const acc = accId ? getAccount(accId) : null;
      if (acc?.profile?.avatar?.type === 'image' && acc.profile.avatar.value === attId) {
        referencedByGroupHuman = true;
        break;
      }
    }
    if (!referencedByGroupHuman) {
      const fullGroup = getGroup(groupId);
      const humanIds = new Set((fullGroup?.members || [])
        .filter((m) => m.memberId === 'owner' || m.isHuman || m.clientType === 'human')
        .map((m) => m.memberId));
      referencedByGroupHuman = (fullGroup?.messages || []).some((msg) => (
        humanIds.has(msg.memberId) && msg.senderAvatar?.type === 'image' && msg.senderAvatar.value === attId
      ));
    }
    if (!referencedByGroupHuman) return null;
    return findRasterAvatarAttachmentAcrossGroups(attId);
  }

  function getAccountAvatarAttachment(accountId, attId) {
    if (!accountId || typeof attId !== 'string' || !attId.startsWith('att_')) return null;
    const acc = getAccount(accountId);
    if (!acc || acc.profile?.avatar?.type !== 'image' || acc.profile.avatar.value !== attId) {
      return null;
    }
    return findRasterAvatarAttachmentAcrossGroups(attId);
  }

  function blockerNextStep(messageId) {
    return `等待群主拍板置顶卡点 #${messageId}。`;
  }

  function sendMessage(
    groupId,
    {
      memberId,
      trackId = null,
      content,
      contentFormat,
      type = 'chat',
      mentions = null,
      mentionMemberIds = null,
      blockerOptions = null,
      attachmentIds = [],
      evidenceFiles = [],
      deliverableKind = null,
      purpose = '',
      nextStep = null,
      replyToId = null,
      replyTo = null,
      turnId = null,
      clientMessageId = null,
    }
  ) {
    const g = getGroupForAppend(groupId);
    if (!g) throw new Error(`群组不存在: ${groupId}`);
    const { meta, state, members, messages } = g;

    const sender = members.find((m) => m.memberId === memberId);
    if (!sender) throw new Error(`成员未加入该群: ${memberId}`);

    const rawClientMsgId = typeof clientMessageId === 'string' ? clientMessageId.trim() : '';
    const cleanClientMessageId = rawClientMsgId && /^[a-zA-Z0-9_.:-]{6,96}$/.test(rawClientMsgId)
      ? rawClientMsgId
      : null;
    if (cleanClientMessageId) {
      const existing = messages.slice(-200).find((m) => m.memberId === sender.memberId && m.clientMessageId === cleanClientMessageId);
      if (existing) {
        return {
          message: existing,
          deduplicated: true,
          warning: null,
          autoCheckpointBlocker: null,
          state: publicState(state),
        };
      }
    }

    const rawContent = String(content || '');
    const text = rawContent.trim();
    const attIds = Array.isArray(attachmentIds) ? attachmentIds.filter(Boolean) : [];
    if (!text && attIds.length === 0) throw new Error('消息内容和附件不能同时为空');

    const format = resolveContentFormat(sender, rawContent, contentFormat);
    const perms = computePermissions(sender.roles);
    const isGroupMgr = sender.memberId === 'owner' || Boolean(sender.isGroupAdmin);
    const allowedTypes = ['chat', 'command', 'deliverable', 'review_pass', 'review_reject', 'blocker', 'decision'];
    const msgType = allowedTypes.includes(type) ? type : 'chat';
    let cleanDeliverableKind = null;
    if (deliverableKind !== null && deliverableKind !== undefined && String(deliverableKind).trim() !== '') {
      const normalizedKind = String(deliverableKind).trim().toLowerCase();
      if (!Object.prototype.hasOwnProperty.call(DELIVERABLE_KINDS, normalizedKind)) {
        throw Object.assign(new Error('deliverableKind 无效，仅支持 process（过程交付件）或 final（结果交付件）'), { status: 400 });
      }
      if (msgType === 'deliverable') cleanDeliverableKind = normalizedKind;
    }
    const cleanPurpose = msgType === 'deliverable'
      ? String(purpose || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 240)
      : '';

    // 解析消息所属主线 + 单人单主线互斥（禁止跨主线做活/验收，但允许跨主线沟通提问 chat！）
    const targetTrack = trackId
      ? state.tracks.find((t) => t.id === trackId)
      : state.tracks.find((t) => t.id === sender.trackId) || state.tracks[0];
    if (!targetTrack) throw new Error(trackId ? `主线不存在: ${trackId}` : '群内没有可用主线');
    const targetTrackId = targetTrack.id;
    const isCrossTrack = Boolean(!isGroupMgr && sender.trackId && targetTrackId !== sender.trackId);
    const isWorkAction = ['deliverable', 'review_pass', 'review_reject'].includes(msgType);
    if (isCrossTrack && (isWorkAction || msgType === 'blocker' || nextStep)) {
      const ownTrack = state.tracks.find((t) => t.id === sender.trackId);
      const otherTrack = state.tracks.find((t) => t.id === trackId);
      throw new Error(
        `主线互斥拦截：「${sender.name}」当前归属主线「${ownTrack?.title || sender.trackId}」，不能跨主线执行「${msgType}」操作主线「${otherTrack?.title || trackId}」（如需跨团队沟通提问请用普通发言 chat）！`
      );
    }
    if (msgType === 'command' && !isGroupMgr && !perms.canPostCommand) throw new Error('权限拒绝：只有群主或管理员可以发送指令 (command)');
    if (msgType === 'decision' && !isGroupMgr && !perms.canResolveBlocker) throw new Error('权限拒绝：只有群主或管理员可以发布最终拍板 (decision)');
    if (msgType === 'deliverable' && !perms.canSubmitWork) throw new Error('权限拒绝：你的角色不含「干活」，不能提交修改交付物 (deliverable)');
    if ((msgType === 'review_pass' || msgType === 'review_reject') && !perms.canReview) {
      throw new Error(`权限拒绝：你的角色不含「检查」，不能执行验收 (${msgType})`);
    }
    if (msgType === 'blocker' && meta.unlimitedMode) {
      throw Object.assign(
        new Error('本群已开启无限制模式，不接受发起拍板卡（blocker）；请直接按最优方案自主决策推进，或用普通消息（chat）同步结论。'),
        { status: 403, code: 'unlimited_mode_no_blocker' }
      );
    }

    const priorBlockers = trackBlockers(g, targetTrackId);
    const lockedTrack = (!meta.unlimitedMode && (priorBlockers.length > 0 || targetTrack.status === 'blocked')) || targetTrack.status === 'done';
    const runsWork = perms.canModifyFiles || perms.canReview;
    if (msgType === 'blocker' && !isGroupMgr && !runsWork) {
      throw Object.assign(new Error('只读成员不能提起需要拍板的卡点'), { status: 403 });
    }
    const humanChat = (sender.isHuman || sender.clientType === 'human') && msgType === 'chat' && !nextStep && attIds.length === 0;
    const coordination = !isWorkAction && !nextStep && (isCrossTrack || !sender.trackId || !runsWork) && attIds.length === 0;
    const mayRaiseBlocker = msgType === 'blocker' && !isGroupMgr && !turnId;
    let viaTurn = false;
    if (mayRaiseBlocker) {
      if (!sender.trackId || sender.trackId !== targetTrackId) throw new Error('主线互斥拦截：只能为自己所属的主线提卡点');
      if (state.agentTurns?.[memberId]?.active) throw turnDenied(g, memberId, 'turn_required');
      const gate = turnGateReason(g, targetTrack, priorBlockers);
      if (gate && gate !== 'topic_limit') throw turnDenied(g, memberId, gate);
      if (priorBlockers.length > 0) {
        throw turnDenied(g, memberId, 'track_blocked');
      }
    } else if (!isGroupMgr && !humanChat) {
      viaTurn = checkWorkAccess(g, memberId, { trackId: targetTrackId, turnId, coordination });
    }
    if (viaTurn) {
      markTurnBusinessOutput(g, memberId, turnId);
    }
    const countsLegacyRound = !isGroupMgr && !humanChat && !viaTurn && runsWork && !coordination && msgType !== 'blocker';
    if (nextStep && !isGroupMgr && !runsWork) throw new Error('权限拒绝：观察员不能修改主线进度');
    const attachedRecords = (state.attachments || []).filter((a) => attIds.includes(a.id));
    if (attIds.some((id) => !attachedRecords.some((a) => a.id === id))) throw new Error('消息所引用的附件不存在');
    if (!isGroupMgr && (!runsWork || attachedRecords.some((a) => a.trackId && a.trackId !== sender.trackId)) && attachedRecords.length) {
      throw new Error('权限拒绝：只能发送自己所属主线的附件');
    }

    const ts = nowIso();
    sender.lastSeenAt = ts;
    if (sender.status !== 'working') sender.status = 'online';
    writeJsonAtomic(membersPath(groupId), members);

    let parsedMentions;
    let parsedMentionIds;
    if (Array.isArray(mentionMemberIds)) {
      parsedMentionIds = [...new Set(mentionMemberIds.filter((id) => typeof id === 'string' && members.some((m) => m.memberId === id)))];
      parsedMentions = Array.isArray(mentions)
        ? [...new Set(mentions.filter(Boolean))]
        : parsedMentionIds.map((id) => members.find((m) => m.memberId === id)?.name).filter(Boolean);
    } else {
      const extracted = extractMentions(text, members);
      parsedMentions = Array.isArray(mentions) && mentions.length > 0 ? mentions : extracted.mentions;
      parsedMentionIds = [...extracted.mentionMemberIds];
      for (const name of parsedMentions) {
        const matched = members.find((m) => m.name === name);
        if (matched && !parsedMentionIds.includes(matched.memberId)) parsedMentionIds.push(matched.memberId);
      }
    }

    let warning = null;
    let autoCheckpointBlocker = null;

    if (isGroupMgr && !meta.paused && targetTrack.status !== 'done' && priorBlockers.length === 0) {
      if (Number(targetTrack.currentTopicRound || 0) >= Number(targetTrack.maxTopicRounds || 3)) {
        // Skip any stale pre-reset messages while still allowing this new manager message to wake agents.
        targetTrack.wakeAfterMessageId = latestMessageId(g);
      }
      targetTrack.currentTopicRound = 0;
      targetTrack.topicGeneration = Number(targetTrack.topicGeneration || 0) + 1;
    } else if (countsLegacyRound) {
      countRound(g, targetTrack);
      if (!meta.unlimitedMode && targetTrack.currentTopicRound >= targetTrack.maxTopicRounds) {
        warning = `主线「${targetTrack.title}」单议题已达 ${targetTrack.currentTopicRound}/${targetTrack.maxTopicRounds} 轮上限！请立刻停火，整理 A/B 选项发送 type="blocker" 叫 @群主 拍板。`;
      }
    }

    let resolvedReplyTo = null;
    const rawReplyId = replyToId != null && replyToId !== '' ? replyToId : (replyTo && typeof replyTo === 'object' ? replyTo.id : replyTo);
    if (rawReplyId != null && rawReplyId !== '') {
      const orig = messages.find((m) => m.id === Number(rawReplyId));
      if (orig) {
        resolvedReplyTo = {
          id: orig.id,
          memberId: orig.memberId || null,
          senderName: orig.senderName,
          content: String(orig.content || '').replace(/\s+/g, ' ').trim().slice(0, 100),
        };
        if (!Array.isArray(mentionMemberIds) && orig.memberId && orig.memberId !== 'system' && orig.memberId !== sender.memberId) {
          const repliedMember = members.find((m) => m.memberId === orig.memberId);
          if (repliedMember) {
            if (!parsedMentionIds.includes(repliedMember.memberId)) {
              parsedMentionIds.push(repliedMember.memberId);
            }
            if (repliedMember.name && !parsedMentions.includes(repliedMember.name)) {
              parsedMentions.push(repliedMember.name);
            }
          }
        }
      }
    }

    const msg = {
      id: messages.length > 0 ? messages[messages.length - 1].id + 1 : 1,
      memberId: sender.memberId,
      senderName: sender.name,
      senderRemark: sender.remark || '',
      senderAvatar: sender.avatar,
      senderRoles: sender.roles,
      senderPersona: sender.persona,
      senderClient: sender.clientType,
      trackId: targetTrackId,
      trackTitle: targetTrack.title,
      crossTrack: isCrossTrack,
      senderTrackTitle: isCrossTrack ? (state.tracks.find((t) => t.id === sender.trackId)?.title || '') : '',
      type: msgType,
      ...(cleanDeliverableKind ? { deliverableKind: cleanDeliverableKind } : {}),
      ...(cleanPurpose ? { purpose: cleanPurpose } : {}),
      ...(cleanClientMessageId ? { clientMessageId: cleanClientMessageId } : {}),
      contentFormat: format,
      content: text ? rawContent : (attachedRecords.length > 0 ? `[发送了 ${attachedRecords.length} 个附件]` : ''),
      mentions: parsedMentions,
      mentionMemberIds: parsedMentionIds,
      replyTo: resolvedReplyTo,
      attachments: attachedRecords.map((a) => ({ id: a.id, name: a.name, isImage: a.isImage, size: a.size, mimeType: a.mimeType })),
      topicRound: targetTrack.currentTopicRound,
      maxTopicRounds: targetTrack.maxTopicRounds,
      totalRound: targetTrack.currentTotalRound,
      totalRoundBudget: targetTrack.totalRoundBudget,
      createdAt: ts,
    };

    if (msgType === 'blocker') {
      msg.blockerStatus = 'open';
      msg.blockerKind = 'member_blocker';
      if (!msg.mentions.includes('群主')) msg.mentions.unshift('群主');
      if (!msg.mentionMemberIds.includes('owner')) msg.mentionMemberIds.unshift('owner');
      if (Array.isArray(blockerOptions) && blockerOptions.length > 0) msg.blockerOptions = blockerOptions.map(String);
    }

    messages.push(msg);

    const evFiles = Array.isArray(evidenceFiles) ? evidenceFiles.map(String).filter(Boolean) : [];
    const prevStatus = targetTrack.status;
    const prevNextStep = targetTrack.nextStep;
    if (msgType === 'deliverable') {
      targetTrack.status = 'reviewing';
      targetTrack.evidences.push({
        id: `ev_${msg.id}`,
        messageId: msg.id,
        ts,
        actor: sender.name,
        actorMemberId: sender.memberId,
        deliverableKind: cleanDeliverableKind,
        purpose: cleanPurpose,
        summary: text.slice(0, 200),
        files: evFiles,
        attachmentIds: attIds,
      });
      const kindTag = cleanDeliverableKind ? DELIVERABLE_KINDS[cleanDeliverableKind].label : '交付物';
      targetTrack.timeline.push({
        ts,
        messageId: msg.id,
        actor: sender.name,
        action: 'deliverable',
        deliverableKind: cleanDeliverableKind,
        purpose: cleanPurpose,
        detail: `提交${kindTag}${cleanPurpose ? `（${cleanPurpose.slice(0, 60)}）` : ''}，进入「验收中」`,
      });
      targetTrack.nextStep = nextStep ? String(nextStep) : '等待检查员核查交付物、主线规则与证据后给结论。';
    } else if (msgType === 'review_reject') {
      targetTrack.status = 'in_progress';
      targetTrack.timeline.push({ ts, messageId: msg.id, actor: sender.name, action: 'review_reject', detail: `检查打回：${text.slice(0, 120)}` });
      targetTrack.nextStep = nextStep ? String(nextStep) : '干活成员按检查意见与主线规则修复后重提。';
    } else if (msgType === 'review_pass') {
      targetTrack.status = 'awaiting_owner_accept';
      targetTrack.evidences.push({ id: `ev_${msg.id}`, messageId: msg.id, ts, actor: sender.name, actorMemberId: sender.memberId, kind: 'review_pass', summary: `验收通过：${text.slice(0, 200)}`, files: evFiles, attachmentIds: attIds });
      targetTrack.timeline.push({ ts, messageId: msg.id, actor: sender.name, action: 'review_pass', detail: '检查验收通过，进入「待群主终验」' });
      targetTrack.nextStep = nextStep ? String(nextStep) : '等待群主最终确认收尾。';
    } else if (msgType === 'blocker') {
      targetTrack.status = 'blocked';
      targetTrack.nextStep = nextStep ? String(nextStep) : blockerNextStep(msg.id);
      targetTrack.timeline.push({ ts, messageId: msg.id, actor: sender.name, action: 'blocker', detail: `触发卡点 #${msg.id}：${text.slice(0, 120)}` });
    } else if (nextStep) {
      targetTrack.nextStep = String(nextStep);
    }
    if (lockedTrack && !isGroupMgr && msgType !== 'blocker') {
      targetTrack.status = prevStatus;
      targetTrack.nextStep = prevNextStep;
    }

    if (countsLegacyRound) {
      autoCheckpointBlocker = addRoundCheckpoint(g, targetTrack, ts);
      if (autoCheckpointBlocker) warning = `主线「${targetTrack.title}」已达到总轮次上限，等待群主批准续轮。`;
    }

    if (targetTrack.timeline.length > 100) targetTrack.timeline = targetTrack.timeline.slice(-100);
    targetTrack.updatedAt = ts;
    state.messageStats = buildMessageStatsFromList(messages);
    state.updatedAt = ts;
    meta.updatedAt = ts;
    persistChangedMessages(groupId, messages, autoCheckpointBlocker ? [msg, autoCheckpointBlocker] : [msg]);
    writeJsonAtomic(statePath(groupId), state);
    writeJsonAtomic(metaPath(groupId), meta);

    return {
      message: msg,
      autoCheckpointBlocker,
      trackId: targetTrackId,
      currentTopicRound: targetTrack.currentTopicRound,
      maxTopicRounds: targetTrack.maxTopicRounds,
      currentTotalRound: targetTrack.currentTotalRound,
      totalRoundBudget: targetTrack.totalRoundBudget,
      taskStatus: targetTrack.status,
      trackRules: targetTrack.rules,
      warning,
    };
  }

  function resolveBlocker(
    groupId,
    messageId,
    { action = 'resolve', decisionText = '', resolvedBy = 'owner', nextStatus = 'in_progress', extendTotalRounds = false, resetTopicRound = false } = {}
  ) {
    const g = getGroup(groupId);
    if (!g) throw new Error(`群组不存在: ${groupId}`);
    const { meta, state, messages } = g;

    const idx = messages.findIndex((m) => m.id === Number(messageId));
    if (idx === -1) throw new Error(`消息不存在: ${messageId}`);
    const target = messages[idx];
    if (target.type !== 'blocker') throw new Error('该消息不是卡点');
    const actorMem = g.members.find((m) => m.memberId === resolvedBy);
    if (!(actorMem?.memberId === 'owner' || actorMem?.isGroupAdmin)) throw new Error('权限拒绝：只有群主或管理员可拍板');
    if (target.blockerStatus !== 'open') {
      const err = new Error('该卡点已拍板解决，请勿重复提交');
      err.status = 409;
      throw err;
    }

    const trk = state.tracks.find((t) => t.id === target.trackId) || state.tracks[0];
    const ts = nowIso();
    if (!['resolve', 'hold', 'extend'].includes(action)) throw new Error('无效的卡点拍板动作');
    if (action === 'hold' || (target.blockerKind === 'progress_checkpoint' && action === 'resolve' && extendTotalRounds !== true)) {
      if (String(decisionText || '').trim()) target.resolutionNote = String(decisionText).trim();
      target.heldAt = ts;
      target.heldBy = resolvedBy;
      persistChangedMessages(groupId, messages, [target]);
      return { blocker: target, decisionMessage: null, meta, state: publicState(state), track: trk };
    }
    target.blockerStatus = 'resolved';
    target.resolvedBy = resolvedBy;
    target.resolvedAt = ts;
    if (decisionText && String(decisionText).trim()) target.resolutionNote = String(decisionText).trim();
    messages[idx] = target;

    const actorLabel = actorMem.name;

    if (trk) {
      const remainingOpen = messages.filter((m) => m.type === 'blocker' && m.blockerStatus === 'open' && (!m.trackId || m.trackId === trk.id));
      const topicCapReached = trk.currentTopicRound >= trk.maxTopicRounds;
      const recovery = target.blockerKind === 'member_blocker' && !remainingOpen.length && topicCapReached;
      if (resetTopicRound === true || recovery) {
        trk.currentTopicRound = 0;
        trk.topicGeneration = Number(trk.topicGeneration || 0) + 1;
      }
      if (action === 'extend' || extendTotalRounds === true) {
        trk.totalRoundBudget = trk.currentTotalRound + trk.maxTotalRounds;
      }
      if (remainingOpen.length === 0 && TASK_STATES[nextStatus]) {
        trk.status = nextStatus;
        trk.wakeAfterMessageId = latestMessageId(g);
      }
      if (trk.nextStep === blockerNextStep(target.id)) {
        trk.nextStep = remainingOpen.length > 0
          ? blockerNextStep(remainingOpen[0].id)
          : `按卡点 #${target.id} 的拍板结果处理。`;
      }
      trk.timeline.push({
        ts,
        actor: actorLabel,
        action: 'resolve_blocker',
        detail: `拍板解决卡点 #${target.id}${decisionText ? `：${String(decisionText).trim().slice(0, 100)}` : ''}`,
      });
      if (trk.timeline.length > 100) trk.timeline = trk.timeline.slice(-100);
      trk.updatedAt = ts;
    }

    state.messageStats = buildMessageStatsFromList(messages);
    state.updatedAt = ts;
    meta.updatedAt = ts;
    persistChangedMessages(groupId, messages, [target]);
    writeJsonAtomic(statePath(groupId), state);
    writeJsonAtomic(metaPath(groupId), meta);

    let decisionMsg = null;
    let finalMeta = meta;
    let finalState = state;
    let finalTrack = trk;
    if (decisionText && String(decisionText).trim()) {
      const requester = g.members.find((m) => m.memberId === target.memberId);
      const res = sendMessage(groupId, {
        memberId: actorMem.memberId,
        trackId: trk?.id || null,
        type: 'decision',
        content: `【拍板解决卡点 #${target.id}】${String(decisionText).trim()}`,
        mentions: requester ? [requester.name] : [],
        mentionMemberIds: requester ? [requester.memberId] : [],
        replyToId: target.id,
      });
      decisionMsg = res.message;
      const refreshed = getGroupCoreReadOnly(groupId);
      if (refreshed) {
        finalMeta = refreshed.meta;
        finalState = refreshed.state;
        finalTrack = refreshed.state.tracks.find((t) => t.id === (trk?.id || '')) || refreshed.state.tracks[0];
      }
    }

    return { blocker: target, decisionMessage: decisionMsg, meta: finalMeta, state: publicState(finalState), track: finalTrack };
  }

  function getMessages(groupId, { sinceId = 0, beforeId = 0, limit = 100, trackId = null, viewerMemberId = null } = {}) {
    const g = getGroup(groupId);
    if (!g) throw new Error(`群组不存在: ${groupId}`);
    const { meta, state, members, messages } = g;
    const scoped = trackId ? messages.filter((m) => !m.trackId || m.trackId === trackId) : messages;
    const safeLimit = Math.max(1, Math.min(500, Number(limit) || 100));
    let rawFiltered;
    let hasMoreMessages = false;
    if (beforeId > 0) {
      const older = scoped.filter((m) => m.id < Number(beforeId));
      hasMoreMessages = older.length > safeLimit;
      rawFiltered = older.slice(-safeLimit);
    } else if (sinceId > 0) {
      rawFiltered = scoped.filter((m) => m.id > Number(sinceId));
    } else {
      hasMoreMessages = scoped.length > safeLimit;
      rawFiltered = scoped.slice(-safeLimit);
    }
    const filtered = rawFiltered.map((m) => sanitizeLegacyPrefixMentions(m, members));
    const openBlockers = scoped.filter((m) => m.type === 'blocker' && m.blockerStatus === 'open');
    return {
      group: meta,
      state: publicState(state),
      members,
      stateSummary: buildStateSummaryText(meta, state, members, openBlockers, trackId),
      messages: filtered,
      hasMoreMessages,
      totalMessageCount: scoped.length,
      openBlockers,
      latestId: messages.length > 0 ? messages[messages.length - 1].id : 0,
      ...(viewerMemberId && { agentContext: getAgentContext(g, viewerMemberId) }),
    };
  }

  function syncSessionHistory(groupId, memberId, turns, { mode = 'replace', maxTurns = 80 } = {}) {
    const g = getGroup(groupId);
    if (!g) throw new Error(`群组不存在: ${groupId}`);
    const member = g.members.find((m) => m.memberId === memberId);
    if (!member) throw new Error(`成员不存在: ${memberId}`);

    const sp = sessionPath(groupId, memberId);
    const existing = readJson(sp, { memberId, updatedAt: nowIso(), turns: [] });
    const incoming = (Array.isArray(turns) ? turns : [])
      .filter((t) => t && typeof t.text === 'string' && t.text.trim())
      .map((t) => ({ role: t.role === 'user' ? 'user' : 'assistant', text: t.text.trim().slice(0, 4000), ts: t.ts || nowIso() }));

    const merged = mode === 'append' ? [...(existing.turns || []), ...incoming] : incoming;
    const trimmed = merged.slice(-maxTurns);
    const doc = {
      memberId,
      memberName: member.name,
      clientType: member.clientType,
      roles: member.roles,
      trackId: member.trackId,
      updatedAt: nowIso(),
      turns: trimmed,
    };
    writeJsonAtomic(sp, doc);
    member.lastSeenAt = doc.updatedAt;
    writeJsonAtomic(membersPath(groupId), g.members);
    return doc;
  }

  function getSessionHistory(groupId, memberId) {
    const g = getGroup(groupId);
    if (!g) throw new Error(`群组不存在: ${groupId}`);
    const member = g.members.find((m) => m.memberId === memberId);
    if (!member) throw new Error(`成员不存在: ${memberId}`);
    const doc = readJson(sessionPath(groupId, memberId), {
      memberId,
      memberName: member.name,
      clientType: member.clientType,
      roles: member.roles,
      trackId: member.trackId,
      updatedAt: member.lastSeenAt,
      turns: [],
    });
    return { member, history: doc };
  }

  function markRead(groupId, memberId, upToMessageId = null) {
    const metaAndMembers = getGroupMetaAndMembers(groupId);
    if (!metaAndMembers) throw new Error(`群组不存在: ${groupId}`);
    const memberIdx = metaAndMembers.members.findIndex((m) => m.memberId === memberId);
    if (memberIdx === -1) throw new Error(`成员不存在: ${memberId}`);

    const rawMessages = readJsonRO(messagesPath(groupId), []);
    const maxId = Array.isArray(rawMessages) && rawMessages.length > 0
      ? Number(rawMessages[rawMessages.length - 1].id || 0)
      : 0;
    const requested = upToMessageId != null && upToMessageId !== '' ? Math.trunc(Number(upToMessageId)) : maxId;
    const targetId = Number.isFinite(requested) ? Math.min(maxId, Math.max(0, requested)) : maxId;

    const state = ensureState(groupId, metaAndMembers.meta);
    if (!state.readReceipts || typeof state.readReceipts !== 'object') state.readReceipts = {};
    const prev = Number(state.readReceipts[memberId]?.lastReadId || 0);
    if (targetId <= prev) {
      return {
        changed: false,
        memberId,
        lastReadId: prev,
        lastReadAt: state.readReceipts[memberId]?.lastReadAt || null,
      };
    }

    const ts = nowIso();
    state.readReceipts[memberId] = { lastReadId: targetId, lastReadAt: ts };
    state.updatedAt = ts;
    writeJsonAtomic(statePath(groupId), state);

    // Avoid rewriting members.json on every single read receipt unless lastSeenAt is >60s stale
    const prevSeenMs = Date.parse(metaAndMembers.members[memberIdx].lastSeenAt || '') || 0;
    if (Date.now() - prevSeenMs > 60_000) {
      const mutableMembers = readJson(membersPath(groupId), []);
      const idx = mutableMembers.findIndex((m) => m.memberId === memberId);
      if (idx >= 0) {
        mutableMembers[idx].lastSeenAt = ts;
        writeJsonAtomic(membersPath(groupId), mutableMembers);
      }
    }
    return { changed: true, memberId, lastReadId: targetId, lastReadAt: ts };
  }

  // ===== 公开账号目录（不含任何密码哈希或会话令牌，可安全随私库备份） =====
  function readAccountsDoc() {
    const doc = readJson(ACCOUNTS_PATH, null);
    if (!doc || !Array.isArray(doc.accounts)) return { version: 1, accounts: [] };
    return { version: 1, accounts: doc.accounts };
  }

  function writeAccountsDoc(doc) {
    ensureDir(DATA_DIR);
    writeJsonAtomic(ACCOUNTS_PATH, { version: 1, accounts: doc.accounts || [] });
  }

  function listAccounts() {
    return readAccountsDoc().accounts;
  }

  function getAccount(accountId) {
    if (!accountId) return null;
    return listAccounts().find((a) => a.accountId === accountId) || null;
  }

  function findAccountByUsername(username) {
    const clean = String(username || '').trim().toLowerCase();
    if (!clean) return null;
    return listAccounts().find((a) => String(a.username || '').toLowerCase() === clean) || null;
  }

  function getOwnerAccount() {
    return listAccounts().find((a) => a.role === 'owner') || null;
  }

  function sanitizeAccountProfile(profile = {}, fallbackName = '成员', seed = 'member') {
    const name = String(profile.name || '').trim() || fallbackName;
    const remark = String(profile.remark || '').trim();
    const avatar = normalizeAvatar(profile.avatar || null, `${name}_${seed}`);
    return { name, avatar, remark };
  }

  function syncAccountProfileAcrossGroups(account) {
    if (!account) return;
    for (const gid of listGroupIds()) {
      const g = getGroupMetaAndMembers(gid);
      if (!g) continue;
      let changed = false;
      for (const m of g.members) {
        const matchOwner = m.memberId === 'owner' && isGroupOwnerAccount(g, account.accountId);
        const matchMember = m.accountId && m.accountId === account.accountId;
        if (!matchOwner && !matchMember) continue;
        if (matchOwner && !m.accountId) {
          m.accountId = account.accountId;
          changed = true;
        }
        if (account.profile.name && m.name !== account.profile.name) {
          m.name = account.profile.name;
          changed = true;
        }
        if (account.profile.avatar && JSON.stringify(m.avatar) !== JSON.stringify(account.profile.avatar)) {
          m.avatar = account.profile.avatar;
          changed = true;
        }
        if (account.profile.remark !== undefined && m.remark !== account.profile.remark) {
          m.remark = account.profile.remark;
          changed = true;
        }
      }
      if (changed) writeJsonAtomic(membersPath(gid), g.members);
    }
  }

  function createAccount({ accountId = null, username, role = 'member', profile = {} }) {
    const cleanUsername = String(username || '').trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9._-]{2,31}$/.test(cleanUsername)) {
      const err = new Error('账号需为 3~32 位小写字母、数字、点、下划线或短横线，且以字母或数字开头');
      err.status = 400;
      throw err;
    }
    const doc = readAccountsDoc();
    if (doc.accounts.some((a) => String(a.username || '').toLowerCase() === cleanUsername)) {
      const err = new Error(`账号「${cleanUsername}」已被占用`);
      err.status = 409;
      throw err;
    }
    const cleanRole = role === 'owner' ? 'owner' : 'member';
    if (cleanRole === 'owner' && doc.accounts.some((a) => a.role === 'owner')) {
      const err = new Error('群主账号已存在，请直接登录或修改资料');
      err.status = 409;
      throw err;
    }
    const ts = nowIso();
    const id = accountId || (cleanRole === 'owner' ? 'acc_owner' : `acc_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`);
    const rec = {
      accountId: id,
      username: cleanUsername,
      role: cleanRole,
      profile: sanitizeAccountProfile(profile, cleanRole === 'owner' ? '群主' : cleanUsername, id),
      createdAt: ts,
      updatedAt: ts,
    };
    doc.accounts.push(rec);
    writeAccountsDoc(doc);
    syncAccountProfileAcrossGroups(rec);
    return rec;
  }

  function updateAccountProfile(accountId, patch = {}) {
    const doc = readAccountsDoc();
    const idx = doc.accounts.findIndex((a) => a.accountId === accountId);
    if (idx === -1) {
      const err = new Error('账号不存在');
      err.status = 404;
      throw err;
    }
    const acc = doc.accounts[idx];
    if (patch.username !== undefined) {
      const nextUsername = String(patch.username || '').trim().toLowerCase();
      if (!/^[a-z0-9][a-z0-9._-]{2,31}$/.test(nextUsername)) {
        const err = new Error('账号需为 3~32 位小写字母、数字、点、下划线或短横线，且以字母或数字开头');
        err.status = 400;
        throw err;
      }
      if (nextUsername !== acc.username && doc.accounts.some((a) => a.accountId !== accountId && String(a.username || '').toLowerCase() === nextUsername)) {
        const err = new Error(`账号「${nextUsername}」已被占用`);
        err.status = 409;
        throw err;
      }
      acc.username = nextUsername;
    }
    const cur = acc.profile || { name: acc.username, avatar: { type: 'preset', value: 'moss-calm' }, remark: '' };
    acc.profile = {
      name: patch.name !== undefined && String(patch.name).trim() ? String(patch.name).trim() : cur.name,
      avatar: patch.avatar !== undefined ? normalizeAvatar(patch.avatar, `${cur.name}_${accountId}`) : cur.avatar,
      remark: patch.remark !== undefined ? String(patch.remark).trim() : (cur.remark || ''),
    };
    acc.updatedAt = nowIso();
    doc.accounts[idx] = acc;
    writeAccountsDoc(doc);
    syncAccountProfileAcrossGroups(acc);
    return acc;
  }

  function findAccountMembership(groupId, accountId) {
    if (!groupId || !accountId) return null;
    const g = getGroupMetaAndMembers(groupId);
    if (!g) return null;
    const ownerAccId = getGroupOwnerAccountId(g);
    if (ownerAccId === String(accountId)) {
      return g.members.find((m) => m.memberId === 'owner')
        || g.members.find((m) => m.accountId === accountId && (m.isHuman || m.clientType === 'human'))
        || null;
    }
    return g.members.find((m) => m.accountId === accountId && (m.isHuman || m.clientType === 'human')) || null;
  }

  function listGroupsForAccount(accountId) {
    const acc = getAccount(accountId);
    if (!acc) return [];
    ensureDir(GROUPS_DIR);
    const dirs = fs.readdirSync(GROUPS_DIR);
    const visible = [];
    const accStr = String(accountId);
    for (const d of dirs) {
      const lite = getGroupMetaAndMembers(d);
      if (!lite) continue;
      const ownerAccId = getGroupOwnerAccountId(lite);
      const isGrpOwner = ownerAccId === accStr;
      const mem = isGrpOwner
        ? (lite.members.find((m) => m.memberId === 'owner')
          || lite.members.find((m) => m.accountId === accountId && (m.isHuman || m.clientType === 'human'))
          || null)
        : (lite.members.find((m) => m.accountId === accountId && (m.isHuman || m.clientType === 'human')) || null);
      if (!mem) continue;
      const full = getGroupSummaryReadOnly(lite.meta.id);
      if (!full) continue;
      visible.push({
        ...buildGroupSummaryFromFull(full),
        myMemberId: mem.memberId,
        isGroupOwner: isGrpOwner,
        isGroupAdmin: Boolean(!isGrpOwner && mem.isGroupAdmin),
        isOwnerRole: isGrpOwner,
      });
    }
    visible.sort((a, b) => {
      if ((b.openBlockerCount > 0) !== (a.openBlockerCount > 0)) {
        return b.openBlockerCount > 0 ? 1 : -1;
      }
      return String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''));
    });
    return visible;
  }

  function bindMemberToAccount(groupId, memberId, accountId) {
    const g = getGroup(groupId);
    if (!g) throw new Error(`群组不存在: ${groupId}`);
    const acc = getAccount(accountId);
    if (!acc) throw new Error('账号不存在');
    const idx = g.members.findIndex((m) => m.memberId === memberId);
    if (idx === -1) throw new Error(`成员不存在: ${memberId}`);
    const m = g.members[idx];
    m.accountId = accountId;
    m.isHuman = true;
    m.clientType = 'human';
    if (acc.profile?.name) m.name = acc.profile.name;
    if (acc.profile?.avatar) m.avatar = acc.profile.avatar;
    if (acc.profile?.remark !== undefined) m.remark = acc.profile.remark;
    g.members[idx] = m;
    writeJsonAtomic(membersPath(groupId), g.members);
    return m;
  }

  return {
    DATA_DIR,
    MAX_TRACKS_PER_GROUP,
    BRIDGE_VERSION,
    sanitizeBridgeVersion,
    compareBridgeVersions,
    extractBridgeVersion,
    BridgeTelemetryRegistry,
    AVATAR_PRESETS,
    PERSONA_PRESETS,
    ROLES,
    TASK_STATES,
    DELIVERABLE_KINDS,
    STOP_CONDITIONS,
    STOP_CONDITIONS_UNLIMITED,
    STYLE_GUIDE,
    WORK_STYLE_GUIDE,
    normalizeRoles,
    computePermissions,
    isMessageMentioningMember,
    extractMentions,
    ensureDefaultGroup,
    listGroupIds,
    listGroups,
    getGroup,
    getGroupMetaAndMembers,
    getGroupCoreReadOnly,
    getGroupReadOnly,
    getGroupMessagesPage,
    getGroupOpenBlockers,
    getGroupRecentBlockersBefore,
    getGroupOwnerAccountId,
    isGroupOwnerAccount,
    resolveMemberOwnerInfo,
    enrichMembersWithOwnership,
    createGroup,
    createTrack,
    updateTrack,
    deleteTrack,
    updateGroupMeta,
    deleteGroup,
    buildStateSummaryText,
    buildGroupOverview,
    publicState,
    getAgentContext,
    getWakeCutoff,
    canClaimFromMessage,
    checkWorkAccess,
    claimTurn,
    finishTurn,
    redispatchMessage,
    joinGroup,
    reconnectMember,
    updateMember,
    leaveGroup,
    removeMember,
    addAttachment,
    getAttachmentFile,
    getHumanAvatarAttachmentFallback,
    getAccountAvatarAttachment,
    sendMessage,
    resolveBlocker,
    getMessages,
    markRead,
    syncSessionHistory,
    getSessionHistory,
    listAccounts,
    getAccount,
    findAccountByUsername,
    getOwnerAccount,
    createAccount,
    updateAccountProfile,
    findAccountMembership,
    listGroupsForAccount,
    bindMemberToAccount,
  };
}

module.exports = { ...createHub(), createHub };
