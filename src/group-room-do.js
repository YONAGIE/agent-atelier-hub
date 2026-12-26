/**
 * Copyright (c) 2026 YONAGIE — Agent Atelier Hub
 * SPDX-License-Identifier: Apache-2.0
 * https://github.com/YONAGIE/agent-atelier-hub
 */
import { Server } from 'partyserver';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { eq } from 'drizzle-orm';
import { Buffer } from 'node:buffer';
import { posix } from 'node:path';
import core from '../hub-core.js';
import mentions from './core/mentions.cjs';
import {
  ensureRoomSchema,
  roomAttachmentChunks,
  roomAttachments,
  roomMembers,
  roomMessages,
  roomMeta,
  roomReadReceipts,
  roomSchema,
  roomSessions,
} from './db/room-schema.js';
import { DrizzleRoomFs, createRoomRamCache } from './db/drizzle-room-fs.js';
import { RoomAttachmentStore, verifyLegacySource } from './storage/attachments.js';
import { createRoomRuntime, WAKE_KINDS } from './runtime/room-runtime.js';
import { routeRequest } from './app.js';
import { digest, hex, verifyRoomAuth } from './http/helpers.js';

const AUTH_CACHE_TTL_MS = 60_000;
const AUTH_CACHE_MAX_ENTRIES = 256;
const LEGACY_BATCH_FILES = 8;
const LEGACY_BATCH_BYTES = 4 * 1024 * 1024;
const LEGACY_DELAY_MS = 30_000;
const LEGACY_MAX_PASSES = 5;

/**
 * Isolated per-group Durable Object built on Cloudflare PartyServer (`Server`) + Drizzle ORM (`drizzle-orm/durable-sqlite`).
 *
 * Each group runs inside its own dedicated SQLite database and Hibernatable WebSocket room (`env.GROUP_DO.getByName(groupId)`):
 * - Zero cross-group SQLite lock contention, zero shared blob serialization.
 * - Lazy zero-downtime migration: on first request for any existing group, transparently hydrates from `HubRoomDO.exportGroupSnapshot(groupId)`.
 * - Async write-through delta mirror (`ctx.waitUntil`) keeps global sidebar `GET /api/groups`, cross-group `/api/ws` alerts, and optional GitHub private backup 100% consistent.
 * - R2-first attachment offloading (`env.ATTACHMENTS_R2`) with automatic per-room Drizzle SQLite fallback.
 */
export class GroupRoomDO extends Server {
  static options = { hibernate: true };

  constructor(ctx, env) {
    super(ctx, env);
    this.runtime = 'workers';
    this.rawSql = ctx.storage.sql;
    ensureRoomSchema(this.rawSql);
    // The partial index becomes empty once the last pointer is copied.
    this.rawSql.exec(`CREATE INDEX IF NOT EXISTS idx_room_legacy_pending
      ON room_attachments(stored_name) WHERE storage_backend = 'legacy_hub'`);
    this._legacyEpoch = 0;
    this.db = drizzle(ctx.storage, { schema: roomSchema });
    this.authCache = new Map();
    this.accountsSnapshot = [];
    this.roomCache = createRoomRamCache();
    this.roomVersion = 0;
    this._dirtyMirror = Boolean(this.#getMetaRow('mirror_dirty'));
    this._mirrorChain = Promise.resolve();
    this._pendingMirrors = 0;
    this._activeOps = 0;
    this.avatarLookups = new Map();
    this._fallbackGroupId = ctx.id?.name || '';
    this._hydratingPromise = null;
    this.roomRuntime = createRoomRuntime({
      emitEvent: (ev) => this.emitRoomEvent(ev),
      getLatestVersion: () => this.getLatestBridgeVersion(),
      hasActiveConnection: (groupId, memberId) => this.hasActiveRoomConnection(groupId, memberId),
      resolveBroadcastGroupId: () => this.getGroupId(),
    });
    this.waiters = this.roomRuntime.waiters.waiters;
    this.humanPresence = this.roomRuntime.presence.lastSeen;
    this.liveActivities = this.roomRuntime.activities.entries;
    this.bridgeRegistry = this.roomRuntime.bridge.registry;
    this.attachments = new RoomAttachmentStore({
      db: this.db,
      r2Bucket: env?.ATTACHMENTS_R2 || null,
      groupId: this._fallbackGroupId,
    });
    if (typeof globalThis.WebSocketRequestResponsePair === 'function' && typeof ctx?.setWebSocketAutoResponse === 'function') {
      try {
        ctx.setWebSocketAutoResponse(new globalThis.WebSocketRequestResponsePair('ping', 'pong'));
      } catch { /* ignore outside Workers runtime */ }
    }
  }

  getGroupId() {
    if (this.ctx?.id?.name) return this.ctx.id.name;
    try {
      return this.name || this._fallbackGroupId || '';
    } catch {
      return this._fallbackGroupId || '';
    }
  }

  #scheduleBackground(promise, label = 'background') {
    const safe = Promise.resolve(promise).catch((err) => {
      console.error(`[GroupRoomDO ${label}]`, err?.message || err);
    });
    if (typeof this.ctx?.waitUntil === 'function') {
      this.ctx.waitUntil(safe);
    }
  }

  async #scheduleRoomAlarm(delayMs) {
    if (typeof this.ctx?.storage?.setAlarm !== 'function') return;
    try {
      const when = Date.now() + delayMs;
      const cur = await this.ctx.storage.getAlarm?.();
      if (cur === null || cur === undefined || cur > when) {
        await this.ctx.storage.setAlarm(when);
      }
    } catch { /* ignore outside Workers alarm runtime */ }
  }

  // Serialize outbound writes in commit order. Persist only failed paths/IDs,
  // never a second copy of the message log or binary payloads.
  #enqueueMirror(job) {
    this._pendingMirrors++;
    const queued = this._mirrorChain.then(job, job).finally(() => { this._pendingMirrors--; });
    this._mirrorChain = queued.catch(() => {});
    return queued;
  }

  async alarm() {
    // Alarms can wake a hibernated instance before its first HTTP request.
    const gid = this.getGroupId() || JSON.parse(this.#getMetaRow('meta') || '{}').id;
    if (!gid) return;
    this._fallbackGroupId = gid;
    this.attachments.groupId = gid;
    if (this._dirtyMirror) await this.#enqueueMirror(() => this.#flushDirtyMirror(gid));
    await this.#migrateLegacyBatch();
  }

  #legacyPending(after = '', limit = 1) {
    return this.rawSql.exec(`SELECT stored_name, size FROM room_attachments
      WHERE storage_backend = 'legacy_hub' AND stored_name > ? ORDER BY stored_name LIMIT ?`,
    after, limit).toArray();
  }

  async #resumeLegacy() {
    const progress = JSON.parse(this.#getMetaRow('legacy_progress') || '{}');
    if (progress.pass >= LEGACY_MAX_PASSES) return;
    await this.#scheduleRoomAlarm(Math.max(0, (progress.due || Date.now() + LEGACY_DELAY_MS) - Date.now()));
  }

  async #migrateLegacyBatch() {
    if (this.#getMetaRow('hydrated') !== '1') return;
    const epoch = this._legacyEpoch;
    const { after = '', pass = 0, due = 0 } = JSON.parse(this.#getMetaRow('legacy_progress') || '{}');
    if (pass >= LEGACY_MAX_PASSES) return;
    if (due > Date.now()) return this.#scheduleRoomAlarm(due - Date.now());
    const queue = this.#legacyPending(after, LEGACY_BATCH_FILES);
    let cursor = after;
    let bytes = 0;
    for (const item of queue) {
      if (cursor !== after && bytes + item.size > LEGACY_BATCH_BYTES) break;
      cursor = item.stored_name;
      const record = this.attachments.getRecordSync(cursor);
      if (record?.storageBackend !== 'legacy_hub') continue;
      try {
        const source = await this.#legacySource(cursor, record);
        if (epoch !== this._legacyEpoch) return;
        if (source) {
          bytes += source.bytes.byteLength;
          await this.#promoteLegacy(record, source, epoch);
        }
      } catch {
        // Keep the pointer. Other files can progress before this one is retried.
      }
      if (epoch !== this._legacyEpoch) return;
      if (bytes >= LEGACY_BATCH_BYTES) break;
    }
    const more = cursor !== after && this.#legacyPending(cursor).length > 0;
    if (!more && !this.#legacyPending().length) {
      if (after || pass) this.db.delete(roomMeta).where(eq(roomMeta.key, 'legacy_progress')).run();
      return;
    }
    const nextPass = more ? pass : pass + 1;
    const delay = LEGACY_DELAY_MS * (more ? 1 : 2 ** nextPass);
    this.#setMetaRow('legacy_progress', JSON.stringify({
      after: more ? cursor : '', pass: nextPass, due: Date.now() + delay,
    }));
    if (nextPass >= LEGACY_MAX_PASSES) {
      console.warn('[GroupRoomDO] Remaining legacy attachments will be retried on demand');
      return;
    }
    await this.#scheduleRoomAlarm(delay);
  }

  #rememberFailedDelta(delta) {
    const dirty = JSON.parse(this.#getMetaRow('mirror_dirty') || '{}');
    const merge = (key, values) => { dirty[key] = [...new Set([...(dirty[key] || []), ...values])]; };
    merge('sessions', Object.keys(delta.sessions || {}));
    merge('attachments', (delta.attachments || []).map(a => a.storedName));
    merge('messageIds', (delta.upsertedMessages || []).map(m => m.id));
    if (delta.fullMessagesJson || dirty.messageIds.length > 1024) {
      dirty.full = true;
      dirty.messageIds = [];
    }
    this.#setMetaRow('mirror_dirty', JSON.stringify(dirty));
    this._dirtyMirror = true;
  }

  async #flushDirtyMirror(groupId) {
    if (!this._dirtyMirror || !groupId) return;
    try {
      const stub = this.#getHubStub();
      if (!stub) throw Error('Missing global binding');
      const dirty = JSON.parse(this.#getMetaRow('mirror_dirty') || '{}');
      const fs = new DrizzleRoomFs({ db: this.db, groupId, cache: this.roomCache });
      const prefix = 'data/groups/' + groupId + '/';
      const delta = {
        metaJson: fs.readFileSync(prefix + 'meta.json', 'utf8'),
        stateJson: fs.readFileSync(prefix + 'state.json', 'utf8'),
        membersJson: fs.readFileSync(prefix + 'members.json', 'utf8'),
      };
      if (dirty.full) {
        delta.fullMessagesJson = fs.readFileSync(prefix + 'messages.json', 'utf8');
      } else {
        delta.upsertedMessages = (dirty.messageIds || []).map(id => {
          const row = this.db.select({ payload: roomMessages.payload }).from(roomMessages).where(eq(roomMessages.msgId, id)).get();
          return row ? JSON.parse(row.payload) : null;
        }).filter(Boolean);
      }
      // Keep each binary/session RPC below the transport size limit even if
      // several uploads failed while the hub was unavailable.
      for (const storedName of dirty.attachments || []) {
        const bytes = this.attachments.readSqliteBytesSync(storedName);
        if (!bytes) throw Error('Missing pending attachment');
        await stub.mirrorGroupDelta(groupId, { attachments: [{ storedName, bytes: new Uint8Array(bytes) }] });
      }
      for (const mid of dirty.sessions || []) {
        const payload = fs.readFileSync(prefix + 'sessions/' + mid + '.json', 'utf8');
        await stub.mirrorGroupDelta(groupId, { sessions: { [mid]: payload } });
      }
      await stub.mirrorGroupDelta(groupId, delta);
      this.db.delete(roomMeta).where(eq(roomMeta.key, 'mirror_dirty')).run();
      this._dirtyMirror = false;
    } catch (err) {
      console.error('[GroupRoomDO mirror retry failed]', err?.message || err);
      await this.#scheduleRoomAlarm(30_000);
    }
  }

  #getHubStub() {
    if (!this.env?.HUB_DO) return null;
    if (typeof this.env.HUB_DO.getByName === 'function') {
      return this.env.HUB_DO.getByName('global');
    }
    return this.env.HUB_DO.get(this.env.HUB_DO.idFromName('global'));
  }

  #getMetaRow(key) {
    const row = this.db.select().from(roomMeta).where(eq(roomMeta.key, key)).get();
    return row ? row.value : null;
  }

  #setMetaRow(key, value) {
    const now = new Date().toISOString();
    this.db
      .insert(roomMeta)
      .values({ key, value: String(value), updatedAt: now })
      .onConflictDoUpdate({
        target: roomMeta.key,
        set: { value: String(value), updatedAt: now },
      })
      .run();
  }

  #loadAccountsFromMeta() {
    const raw = this.#getMetaRow('accounts_snapshot');
    if (!raw) return;
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) this.accountsSnapshot = parsed;
    } catch { /* ignore */ }
  }

  async onStart() {
    const gid = this.getGroupId();
    this._fallbackGroupId = gid;
    this.attachments.groupId = gid;
    this.#loadAccountsFromMeta();
  }

  // ===== Zero-Downtime Lazy Migration from HubRoomDO =====

  async ensureHydrated() {
    const gid = this.getGroupId();
    if (!gid) return false;
    this._fallbackGroupId = gid;
    this.attachments.groupId = gid;

    if (this.roomCache.hydrated) {
      return true;
    }

    const [state] = this.rawSql.exec(`SELECT value, EXISTS(
      SELECT 1 FROM room_attachments WHERE storage_backend = 'legacy_hub' AND stored_name > ''
    ) AS legacy FROM room_meta WHERE key = 'hydrated'`).toArray();
    if (state?.value === '1') {
      if (this.accountsSnapshot.length === 0) this.#loadAccountsFromMeta();
      this.roomCache.hydrated = true;
      if (state.legacy) await this.#resumeLegacy();
      return true;
    }

    if (!this._hydratingPromise) {
      this._hydratingPromise = this.#hydrateFromGlobal(gid).finally(() => {
        this._hydratingPromise = null;
      });
    }
    return this._hydratingPromise;
  }

  async #hydrateFromGlobal(groupId) {
    const hubStub = this.#getHubStub();
    if (!hubStub || typeof hubStub.exportGroupSnapshot !== 'function') {
      return false;
    }
    const epoch = this._legacyEpoch;
    let snapshot = await hubStub.exportGroupSnapshot(groupId, { paged: true });
    if (epoch !== this._legacyEpoch) return false;
    if (!snapshot) return false;
    if (Array.isArray(snapshot.accounts)) {
      this.accountsSnapshot = snapshot.accounts;
    }
    if (!snapshot.exists) return false;
    if (!snapshot.messageCursor) return this.#applyFullSnapshot(snapshot, epoch);

    // This room has no 'hydrated' marker. All readers await the same promise,
    // so its inactive message table doubles as staging space. On interruption
    // the next attempt starts over. Never buffer a whole room or write it twice.
    const cache = createRoomRamCache();
    cache.setMessagesFromRows([]);
    let page = snapshot;
    snapshot = { ...snapshot, messages: null }; // Retain metadata only across RPCs.
    let afterId = 0;
    const now = new Date().toISOString();
    for (;;) {
      const cursor = page?.messageCursor;
      if (!Array.isArray(page?.messages) || !page.messages.length || cursor === undefined) {
        throw new Error('群消息快照分页不完整，请重试');
      }
      let lastId = afterId;
      for (const message of page.messages) {
        const id = Number(message?.id);
        if (!Number.isSafeInteger(id) || id <= lastId) throw new Error('群消息快照顺序异常，请重试');
        lastId = id;
      }
      if (cursor !== null && (cursor.afterId !== lastId || cursor.digest !== snapshot.messageCursor.digest)) {
        throw new Error('群消息快照游标不匹配，请重试');
      }
      this.ctx.storage.transactionSync(() => {
        if (!afterId) this.db.delete(roomMessages).run();
        this.#insertSnapshotMessages(page.messages, now, cache);
      });
      if (!cursor) break;
      afterId = lastId;
      page = null;
      page = await hubStub.exportMessagePage(groupId, cursor);
      if (epoch !== this._legacyEpoch) return false;
    }
    cache.reindex();
    return this.#applyFullSnapshot(snapshot, epoch, cache);
  }

  #insertSnapshotMessages(messages, now, cache) {
    for (const msg of messages || []) {
      if (!msg || typeof msg !== 'object') continue;
      const msgId = Number(msg.id);
      if (!Number.isFinite(msgId)) continue;
      const payload = JSON.stringify(msg);
      this.rawSql.exec(
        `INSERT INTO room_messages (msg_id, type, blocker_status, track_id, member_id, client_message_id, payload, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(msg_id) DO UPDATE SET
           type = excluded.type, blocker_status = excluded.blocker_status, track_id = excluded.track_id,
           member_id = excluded.member_id, client_message_id = excluded.client_message_id, payload = excluded.payload`,
        msgId,
        String(msg.type || 'chat'),
        msg.blockerStatus ? String(msg.blockerStatus) : null,
        msg.trackId ? String(msg.trackId) : null,
        msg.memberId ? String(msg.memberId) : null,
        msg.clientMessageId ? String(msg.clientMessageId) : null,
        payload,
        String(msg.createdAt || now),
      );
      cache?.appendSnapshotMessage(msg, payload.length);
    }
  }

  async #applyFullSnapshot(snapshot, epoch = this._legacyEpoch, stagedCache = null) {
    const gid = snapshot.groupId || this.getGroupId();
    this.attachments.groupId = gid;

    // Optional inline attachments (e.g. small test fixtures) are staged before transactionSync;
    // production lazy migrations ship lightweight `attachmentManifest` pointers (`storageBackend: 'legacy_hub'`)
    // so groups with 100+ MB of historical images hydrate in <50ms with zero OOM or 32 MiB RPC failures!
    const stagedAttachments = [];
    for (const att of snapshot.attachments || []) {
      if (att.bytes == null && !att.bytesBase64) {
        stagedAttachments.push({
          storedName: att.storedName,
          attachmentId: att.attachmentId || att.storedName.split('_')[0] || att.storedName,
          name: att.name || att.storedName,
          mimeType: att.mimeType || null,
          size: Number(att.size) || 0,
          digest: att.digest || null,
          storageBackend: 'legacy_hub',
          r2Key: null,
          bytes: null,
        });
        continue;
      }
      const buf = Buffer.isBuffer(att.bytes)
        ? att.bytes
        : (att.bytes instanceof Uint8Array ? Buffer.from(att.bytes) : Buffer.from(att.bytesBase64 || '', 'base64'));
      const staged = await this.attachments.stageUpload({
        storedName: att.storedName,
        attachmentId: att.attachmentId || att.storedName.split('_')[0] || att.storedName,
        name: att.name || att.storedName,
        mimeType: att.mimeType || null,
        bytes: buf,
      });
      stagedAttachments.push({ ...att, ...staged });
    }
    for (const manifest of snapshot.attachmentManifest || []) {
      if (!manifest?.storedName) continue;
      const fromBucket = manifest.storageBackend === 'r2' && this.env?.ATTACHMENTS_R2;
      stagedAttachments.push({
        storedName: manifest.storedName,
        attachmentId: manifest.attachmentId || manifest.storedName.split('_')[0] || manifest.storedName,
        name: manifest.name || manifest.storedName,
        mimeType: manifest.mimeType || null,
        size: Number(manifest.size) || 0,
        digest: manifest.digest || null,
        storageBackend: fromBucket ? 'r2' : 'legacy_hub',
        r2Key: fromBucket ? this.attachments.r2KeyFor(manifest.storedName) : null,
        bytes: null,
      });
    }

    if (epoch !== this._legacyEpoch) return false;
    const now = new Date().toISOString();
    this.ctx.storage.transactionSync(() => {
      this.db.delete(roomMeta).run();
      this.db.delete(roomReadReceipts).run();
      this.db.delete(roomMembers).run();
      if (!stagedCache) this.db.delete(roomMessages).run();
      this.db.delete(roomAttachmentChunks).run();
      this.db.delete(roomAttachments).run();
      this.db.delete(roomSessions).run();

      if (snapshot.metaJson) this.#setMetaRow('meta', snapshot.metaJson);
      if (snapshot.stateJson) this.#setMetaRow('state', snapshot.stateJson);
      if (Array.isArray(snapshot.accounts)) {
        this.#setMetaRow('accounts_snapshot', JSON.stringify(snapshot.accounts));
      }

      const members = snapshot.membersJson ? JSON.parse(snapshot.membersJson) : (snapshot.members || []);
      for (const m of members) {
        if (!m || !m.memberId) continue;
        this.rawSql.exec(
          `INSERT INTO room_members (member_id, account_id, name, status, track_id, is_human, is_group_admin, payload, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(member_id) DO UPDATE SET
             account_id = excluded.account_id, name = excluded.name, status = excluded.status,
             track_id = excluded.track_id, is_human = excluded.is_human, is_group_admin = excluded.is_group_admin,
             payload = excluded.payload, updated_at = excluded.updated_at`,
          String(m.memberId),
          m.accountId ? String(m.accountId) : null,
          String(m.name || m.memberId),
          String(m.status || 'online'),
          m.trackId ? String(m.trackId) : null,
          m.isHuman || m.clientType === 'human' || m.memberId === 'owner' ? 1 : 0,
          m.isGroupAdmin ? 1 : 0,
          JSON.stringify(m),
          now,
        );
      }

      if (!stagedCache) this.#insertSnapshotMessages(snapshot.messages, now);

      for (const [memberId, payload] of Object.entries(snapshot.sessions || {})) {
        this.rawSql.exec(
          `INSERT INTO room_sessions (member_id, payload, updated_at) VALUES (?, ?, ?)
           ON CONFLICT(member_id) DO UPDATE SET payload = excluded.payload, updated_at = excluded.updated_at`,
          memberId,
          String(payload),
          now,
        );
      }

      for (const att of stagedAttachments) {
        this.attachments.saveRecordSync(att);
      }

      this.#setMetaRow('hydrated', '1');
    });

    if (stagedCache) this.roomCache = stagedCache;
    else this.roomCache.clear();
    this.roomCache.hydrated = true;
    this._legacyEpoch++;
    this.avatarLookups.clear();
    this._dirtyMirror = false;
    if (snapshot.metaJson) this.roomCache.metaJson = snapshot.metaJson;
    if (snapshot.stateJson) this.roomCache.stateJson = snapshot.stateJson;
    const hydratedMembers = snapshot.membersJson ? JSON.parse(snapshot.membersJson) : (snapshot.members || []);
    this.roomCache.membersJson = JSON.stringify(hydratedMembers) + '\n';
    if (!stagedCache && snapshot.messages?.length <= 2000) {
      const valid = snapshot.messages.filter((m) => m && typeof m === 'object' && Number.isFinite(Number(m.id)));
      this.roomCache.setMessagesFromRows(valid.map((m) => JSON.stringify(m)));
    }
    this.roomVersion += 1;

    if (Array.isArray(snapshot.accounts)) {
      this.accountsSnapshot = snapshot.accounts;
    }
    if (stagedAttachments.some(a => a.storageBackend === 'legacy_hub')) await this.#resumeLegacy();
    return true;
  }

  // ===== Control-Plane RPCs called by HubRoomDO =====

  async seedFromSnapshot(snapshot) {
    if (!snapshot || !snapshot.exists) return { ok: false };
    await this.#applyFullSnapshot(snapshot);
    return { ok: true };
  }

  async commitMembership(payload, reconnectId, accounts) {
    const groupId = this.getGroupId();
    if (!await this.ensureHydrated()) throw new Error('群组不存在或已解散');
    if (Array.isArray(accounts)) {
      this.accountsSnapshot = accounts;
      this.#setMetaRow('accounts_snapshot', JSON.stringify(accounts));
    }
    const joined = await this.run(hub => reconnectId
      ? hub.reconnectMember(groupId, reconnectId, payload)
      : hub.joinGroup(groupId, payload), {
      changed: { groupId, kind: reconnectId ? 'member_updated' : 'member_joined' },
    });
    await this._mirrorChain;
    return joined;
  }

  /**
   * Field-level control-plane merge (eliminates destructive DELETE+replace split-brain):
   * - `mode === 'account_profile'`: updates ONLY matching human account profile fields (`name`/`avatar`/`remark`)
   *   and `accountsSnapshot`, never clobbering AI members or room-local edits.
   * - `mode === 'membership'` (default): merges incoming membership with existing room-local runtime fields
   *   (`status`, `currentTask`, `currentTaskUpdatedAt`, `lastSeenAt`, and room-local AI edits), adding newly
   *   joined members and removing only members explicitly removed by global control plane.
   */
  async applyGlobalSync({ membersJson = null, metaJson = null, accounts = null, event = null, mode = 'membership', accountId = null } = {}) {
    const isHydrated = this.roomCache.hydrated || this.#getMetaRow('hydrated') === '1';
    if (Array.isArray(accounts)) {
      this.accountsSnapshot = accounts;
    }
    if (!isHydrated) {
      return { ok: true, skipped: 'not_hydrated' };
    }
    this.roomCache.hydrated = true;
    const now = new Date().toISOString();
    let normalizedMembersJson = null;
    this.ctx.storage.transactionSync(() => {
      if (Array.isArray(accounts)) {
        this.#setMetaRow('accounts_snapshot', JSON.stringify(accounts));
      }
      if (metaJson && mode !== 'account_profile') {
        this.#setMetaRow('meta', metaJson);
      }

      const existingRows = this.db.select({ memberId: roomMembers.memberId, payload: roomMembers.payload }).from(roomMembers).all();
      const existingById = new Map();
      for (const r of existingRows) {
        try {
          existingById.set(r.memberId, JSON.parse(r.payload));
        } catch { /* ignore malformed row */ }
      }

      if (mode === 'account_profile' && accountId && Array.isArray(accounts)) {
        const targetAcc = accounts.find((a) => a && a.accountId === accountId);
        if (targetAcc) {
          const updatedList = [];
          for (const [mid, existing] of existingById.entries()) {
            const isTargetHuman = (existing.isHuman || existing.clientType === 'human' || mid === 'owner')
              && (existing.accountId === accountId || (mid === 'owner' && targetAcc.role === 'owner'));
            const next = isTargetHuman
              ? {
                  ...existing,
                  name: targetAcc.profile?.name || existing.name,
                  avatar: targetAcc.profile?.avatar || existing.avatar,
                  remark: targetAcc.profile?.remark !== undefined ? targetAcc.profile.remark : existing.remark,
                }
              : existing;
            updatedList.push(next);
            if (isTargetHuman && JSON.stringify(existing) !== JSON.stringify(next)) {
              this.db
                .update(roomMembers)
                .set({
                  name: String(next.name || mid),
                  payload: JSON.stringify(next),
                  updatedAt: now,
                })
                .where(eq(roomMembers.memberId, mid))
                .run();
            }
          }
          normalizedMembersJson = JSON.stringify(updatedList) + '\n';
        }
      } else if (membersJson) {
        const incoming = JSON.parse(membersJson);
        if (Array.isArray(incoming)) {
          const mergedList = [];
          const seenIds = new Set();
          for (const inc of incoming) {
            if (!inc || !inc.memberId) continue;
            seenIds.add(inc.memberId);
            const existing = existingById.get(inc.memberId);
            let merged = inc;
            if (existing) {
              const isHuman = Boolean(existing.isHuman || existing.clientType === 'human' || existing.memberId === 'owner');
              if (isHuman) {
                merged = {
                  ...existing,
                  ...inc,
                  status: existing.status || inc.status,
                  lastSeenAt: existing.lastSeenAt || inc.lastSeenAt,
                };
              } else {
                merged = {
                  ...inc,
                  roles: existing.roles || inc.roles,
                  trackId: existing.trackId !== undefined ? existing.trackId : inc.trackId,
                  persona: existing.persona !== undefined ? existing.persona : inc.persona,
                  replyMode: existing.replyMode !== undefined ? existing.replyMode : inc.replyMode,
                  remark: existing.remark !== undefined ? existing.remark : inc.remark,
                  status: event?.kind === 'member_updated' ? inc.status : (existing.status || inc.status),
                  currentTask: existing.currentTask || '',
                  currentTaskUpdatedAt: existing.currentTaskUpdatedAt || null,
                };
              }
            }
            mergedList.push(merged);
            const payload = JSON.stringify(merged);
            if (existing && JSON.stringify(existing) === payload) continue;
            this.db
              .insert(roomMembers)
              .values({
                memberId: String(merged.memberId),
                accountId: merged.accountId ? String(merged.accountId) : null,
                name: String(merged.name || merged.memberId),
                status: String(merged.status || 'online'),
                trackId: merged.trackId ? String(merged.trackId) : null,
                isHuman: merged.isHuman || merged.clientType === 'human' || merged.memberId === 'owner' ? 1 : 0,
                isGroupAdmin: merged.isGroupAdmin ? 1 : 0,
                payload,
                updatedAt: now,
              })
              .onConflictDoUpdate({
                target: roomMembers.memberId,
                set: {
                  ...(existing?.accountId === merged.accountId ? {} : { accountId: merged.accountId ? String(merged.accountId) : null }),
                  name: String(merged.name || merged.memberId),
                  status: String(merged.status || 'online'),
                  trackId: merged.trackId ? String(merged.trackId) : null,
                  isHuman: merged.isHuman || merged.clientType === 'human' || merged.memberId === 'owner' ? 1 : 0,
                  isGroupAdmin: merged.isGroupAdmin ? 1 : 0,
                  payload,
                  updatedAt: now,
                },
              })
              .run();
          }
          for (const [mid, existing] of existingById.entries()) {
            if (seenIds.has(mid)) continue;
            if (event?.kind === 'member_removed') {
              this.db.delete(roomMembers).where(eq(roomMembers.memberId, mid)).run();
            } else {
              mergedList.push(existing);
            }
          }
          normalizedMembersJson = JSON.stringify(mergedList) + '\n';
        }
      }
    });
    if (metaJson && mode !== 'account_profile') this.roomCache.metaJson = metaJson;
    if (normalizedMembersJson !== null) this.roomCache.membersJson = normalizedMembersJson;
    this.roomVersion += 1;
    if (event) this.emitRoomEvent(event);
    return { ok: true };
  }

  /**
   * Forces lazy re-hydration on next request (e.g. after full GitHub `POST /api/sync/pull` restore).
   */
  async invalidateForRehydration({ removed = false, prepare = false } = {}) {
    // Do not wait for a mirror which can itself be waiting on the global restore.
    // Once invalidated, new operations must fetch a snapshot via the global barrier.
    if (this._dirtyMirror || this._pendingMirrors || (prepare && this._activeOps)) {
      return { ok: false, reason: 'room_busy' };
    }
    this._legacyEpoch++;
    this.authCache.clear();
    this.roomCache.clear();
    this.roomVersion += 1;
    this.ctx.storage.transactionSync(() => {
      this.db.delete(roomMeta).where(eq(roomMeta.key, 'hydrated')).run();
    });
    if (prepare) return { ok: true };
    return this.notifyRestored({ removed });
  }

  async notifyRestored({ removed = false } = {}) {
    this.emitRoomEvent({ groupId: this.getGroupId(), kind: removed ? 'group_dissolved' : 'github_pulled' });
    if (removed) {
      for (const conn of this.getConnections()) {
        try { conn.close(4004, 'group_dissolved'); } catch { /* closing */ }
      }
    }
    return { ok: true };
  }

  async dissolveRoom() {
    await this._mirrorChain;
    this._legacyEpoch++;
    this._dirtyMirror = false;
    const gid = this.getGroupId();
    this.roomCache.clear();
    this.roomVersion += 1;
    this.emitRoomEvent({ groupId: gid, kind: 'group_dissolved' });
    for (const conn of this.getConnections()) {
      try { conn.close(4004, 'group_dissolved'); } catch { /* ignore */ }
    }
    this.authCache.clear();
    this.liveActivities.clear();
    this.humanPresence.clear();
    this.bridgeRegistry.clearGroup(gid);
    await this.attachments.deleteAll();
    this.ctx.storage.transactionSync(() => {
      this.db.delete(roomMeta).run();
      this.db.delete(roomReadReceipts).run();
      this.db.delete(roomMembers).run();
      this.db.delete(roomMessages).run();
      this.db.delete(roomSessions).run();
    });
    return { ok: true };
  }

  async revokeClientAuth({ sessionTokenHash = null, memberId = null, accountId = null, all = false } = {}) {
    if (all) {
      this.authCache.clear();
    } else {
      for (const [key, entry] of this.authCache.entries()) {
        const hit = (sessionTokenHash && entry.sessionTokenHash === sessionTokenHash)
          || (accountId && entry.accountId === accountId)
          || (memberId && entry.memberId === memberId);
        if (hit) this.authCache.delete(key);
      }
    }
    for (const conn of this.getConnections()) {
      const state = conn.state || {};
      const match = all
        || (sessionTokenHash && state.sessionTokenHash === sessionTokenHash)
        || (accountId && state.accountId === accountId)
        || (memberId && state.memberId === memberId);
      if (match) {
        try { conn.close(4001, 'session_revoked'); } catch { /* ignore */ }
      }
    }
    return { ok: true };
  }

  // ===== PartyServer Hibernatable WebSocket Lifecycle =====

  async onConnect(connection, { request }) {
    const gid = this.getGroupId();
    const verified = await verifyRoomAuth(request.headers.get('X-Hub-Room-Auth') || '', this.env);
    if (!verified || verified.groupId !== gid) {
      try { connection.close(4001, 'unauthorized'); } catch { /* ignore */ }
      return;
    }
    const state = {
      memberId: verified.memberId || null,
      groupId: gid,
      isOwner: Boolean(verified.isOwner),
      accountId: verified.accountId || null,
      sessionType: verified.sessionType || null,
      sessionTokenHash: verified.sessionTokenHash || null,
    };
    connection.setState(state);
    try {
      connection.send(JSON.stringify({
        kind: 'connected',
        ok: true,
        transport: 'ws',
        scope: 'room',
        groupId: gid,
      }));
    } catch { /* ignore */ }
    if (state.memberId && state.sessionType !== 'agent-wake') {
      this.roomRuntime.presence.touch(gid, state.memberId, !this.hasActiveRoomConnection(gid, state.memberId, connection.id));
    }
  }

  async onMessage(connection, message) {
    const state = connection.state || null;
    const gid = this.getGroupId();
    if (state?.memberId && state.sessionType !== 'agent-wake') {
      this.humanPresence.set(this.presenceKey(gid, state.memberId), Date.now());
    }
    const text = typeof message === 'string' ? message : '';
    if (text === 'ping') {
      try { connection.send('pong'); } catch { /* ignore */ }
      return;
    }
    if (text.startsWith('{')) {
      try {
        const parsed = JSON.parse(text);
        if (parsed?.type === 'ping' || parsed?.kind === 'ping') {
          connection.send(JSON.stringify({ kind: 'pong', ts: new Date().toISOString() }));
        }
      } catch { /* ignore malformed frames */ }
    }
  }

  async onClose(connection, code) {
    // A peer can close without a status. 1005 is a sentinel, not a legal
    // response code, so PartyServer cannot simply echo it back.
    if (code === 1005) {
      try { connection.close(1000); } catch { /* already closed */ }
    }
    const state = connection.state || null;
    if (state?.sessionType === 'agent-wake') return;
    const gid = this.getGroupId();
    if (state?.memberId && !this.hasActiveRoomConnection(gid, state.memberId, connection.id)) {
      this.clearHumanPresence(gid, state.memberId);
    }
  }

  async onError(connection) {
    const state = connection.state || null;
    if (state?.sessionType === 'agent-wake') return;
    const gid = this.getGroupId();
    if (state?.memberId && !this.hasActiveRoomConnection(gid, state.memberId, connection.id)) {
      this.clearHumanPresence(gid, state.memberId);
    }
  }

  emitRoomEvent(change) {
    if (!change) return;
    const payloadJson = JSON.stringify({ ...change, ts: new Date().toISOString() });
    if (['member_joined', 'member_updated', 'member_removed', 'member_left', 'github_pulled', 'group_dissolved', 'attachment_uploaded'].includes(change.kind)) {
      this.avatarLookups.clear();
    }
    for (const conn of this.getConnections()) {
      const state = conn.state;
      if (!state?.memberId) continue;
      try {
        if (state.sessionType === 'agent-wake') {
          // Never put chat, activity previews, or other members' details on this channel.
          if ((!WAKE_KINDS.has(change.kind) && change.kind !== 'github_pulled')
            || change.kind === 'turn_finished' || change.kind === 'state_updated') continue;
          if (change.kind === 'bridge_push' && change.memberIds && !change.memberIds.includes(state.memberId)) continue;
          // Plain chat cannot start a turn. Keep the conservative wake-up
          // for truncated events, legacy replies and all non-chat changes.
          const msg = change.message;
          if (change.kind === 'message' && msg?.type === 'chat' && !change.extraMessage && !change.messageTruncated
            && !mentions.hasExplicitAllMention(msg)
            && !msg.mentionMemberIds?.includes(state.memberId)
            && !(msg.replyTo?.id && (!msg.replyTo.memberId || msg.replyTo.memberId === state.memberId))) continue;
          conn.send('{"kind":"wake"}');
        } else {
          conn.send(payloadJson);
        }
      } catch { /* a closing connection must not interrupt other subscribers */ }
    }
    this.roomRuntime.waiters.wakeForChange(change);
  }

  // ===== Cached Auth Resolution (60s RAM TTL, immediate revocation via HubRoomDO RPC) =====

  async resolveRequestAuth(request) {
    const gid = this.getGroupId();
    const cookieHeader = request.headers.get('Cookie') || '';
    const authHeader = request.headers.get('Authorization') || '';
    const sessionTokenHeader = request.headers.get('X-Session-Token') || '';
    const agentMemberTokenHeader = request.headers.get('X-Agent-Member-Token') || '';
    const agentKeyHeader = request.headers.get('X-Agent-Key') || '';

    const rawKey = `${cookieHeader}|${authHeader}|${sessionTokenHeader}|${agentMemberTokenHeader}|${agentKeyHeader}`;
    const cacheKey = hex(await digest(rawKey));
    const now = Date.now();
    const cached = this.authCache.get(cacheKey);
    if (cached && cached.expiresAt > now) {
      return cached.auth;
    }
    if (cached) this.authCache.delete(cacheKey);

    const hubStub = this.#getHubStub();
    if (!hubStub || typeof hubStub.verifyAuthForRoom !== 'function') {
      return {
        legacyOwnerTokenHash: null,
        legacyOwner: false,
        rawAccountSession: null,
        accountObj: null,
        owner: false,
        memberAccount: null,
        humanSession: null,
        isHumanAuthed: false,
        hasAgentKey: false,
        scopedSession: null,
        sessionType: null,
        sessionTokenHash: null,
      };
    }

    const auth = await hubStub.verifyAuthForRoom({
      groupId: gid,
      cookieHeader,
      authHeader,
      sessionTokenHeader,
      agentMemberTokenHeader,
      agentKeyHeader,
    });

    if (auth && (auth.owner || auth.isHumanAuthed || auth.hasAgentKey || auth.scopedSession)) {
      if (this.authCache.size >= AUTH_CACHE_MAX_ENTRIES) {
        const oldestKey = this.authCache.keys().next().value;
        if (oldestKey) this.authCache.delete(oldestKey);
      }
      this.authCache.set(cacheKey, {
        auth,
        expiresAt: now + AUTH_CACHE_TTL_MS,
        sessionTokenHash: auth.sessionTokenHash || null,
        accountId: auth.accountObj?.accountId || null,
        memberId: auth.scopedSession?.memberId || auth.humanSession?.memberId || (auth.owner ? 'owner' : null),
      });
    }
    return auth;
  }

  // ===== Drizzle-Backed Transactional `run()` + R2 Offload + Async Global Delta Mirror =====

  async run(operation, options = {}) {
    this._activeOps++;
    try { return await this.#runOperation(operation, options); }
    finally { this._activeOps--; }
  }

  async #runOperation(operation, { changed } = {}) {
    if (!await this.ensureHydrated()) throw Object.assign(new Error('群组不存在或已解散'), { status: 404 });
    const gid = this.getGroupId();
    const roomFs = new DrizzleRoomFs({
      db: this.db,
      groupId: gid,
      accountsSnapshot: this.accountsSnapshot,
      cache: this.roomCache,
    });
    const hub = core.createHub({ fs: roomFs, path: posix, dataDir: '/data' });

    let result;
    try {
      this.ctx.storage.transactionSync(() => {
        result = operation(hub);
      });
    } catch (err) {
      // If transactionSync aborted/rolled back after partial mutations, clear RAM cache to guarantee SQLite truth.
      if (roomFs.changedPaths.size > 0 || roomFs.cacheTouched) {
        this.roomCache.clear();
      }
      throw err;
    }
    this.accountsSnapshot = roomFs.accountsSnapshot;
    if (roomFs.changedPaths.size > 0) {
      this.roomVersion += 1;
    }

    // Offload newly written attachments to R2 when configured; only mirror raw bytes to HubRoomDO
    // when R2 is not bound or offload failed (avoids copying up to 15 MB over DO RPC unnecessarily).
    const mirrorAttachments = [];
    if (roomFs.writtenAttachments.size > 0) {
      for (const storedName of roomFs.writtenAttachments) {
        let offloadedToR2 = false;
        if (this.env?.ATTACHMENTS_R2) {
          try {
            offloadedToR2 = Boolean(await this.attachments.offloadStoredNameToR2(storedName));
          } catch {
            offloadedToR2 = false;
          }
        }
        if (!offloadedToR2) {
          const buf = this.attachments.readSqliteBytesSync(storedName);
          if (buf != null) {
            mirrorAttachments.push({ storedName, bytes: new Uint8Array(buf) });
          }
        }
      }
    }

    const event = changed ? (typeof changed === 'function' ? changed(result) : changed) : null;
    if (event) {
      this.emitRoomEvent(event);
    }

    if (roomFs.changedPaths.size > 0 || event) {
      const delta = this.#buildGlobalMirrorDelta(gid, roomFs, mirrorAttachments, event);
      if (delta) {
        const job = this.#enqueueMirror(() => this.#mirrorDeltaToGlobal(gid, delta));
        this.#scheduleBackground(job, 'mirrorDelta');
      }
    }
    return result;
  }

  #buildGlobalMirrorDelta(groupId, roomFs, mirrorAttachments, event) {
    const delta = {};
    const prefix = `data/groups/${groupId}/`;
    if (roomFs.changedPaths.has(`${prefix}meta.json`)) {
      delta.metaJson = this.roomCache.metaJson !== undefined ? this.roomCache.metaJson : this.#getMetaRow('meta');
    }
    if (roomFs.changedPaths.has(`${prefix}state.json`)) {
      delta.stateJson = roomFs.readFileSync(prefix + 'state.json', 'utf8');
    }
    if (roomFs.changedPaths.has(`${prefix}members.json`)) {
      if (typeof this.roomCache.membersJson === 'string') {
        delta.membersJson = this.roomCache.membersJson;
      } else {
        const rows = this.db.select({ payload: roomMembers.payload }).from(roomMembers).all();
        delta.membersJson = JSON.stringify(rows.map((r) => JSON.parse(r.payload)), null, 2) + '\n';
      }
    }
    if (roomFs.fullMessagesRewritten) {
      if (this.roomCache.messagesLoaded) {
        delta.fullMessagesJson = JSON.stringify(this.roomCache.messages) + '\n';
      } else {
        const rows = this.db.select({ payload: roomMessages.payload }).from(roomMessages).all();
        delta.fullMessagesJson = '[' + rows.map((r) => r.payload).join(',') + ']\n';
      }
    } else if (roomFs.upsertedMessages.length > 0) {
      delta.upsertedMessages = roomFs.upsertedMessages;
    }
    const sessions = {};
    for (const key of roomFs.changedPaths) {
      if (key.startsWith(`${prefix}sessions/`) && key.endsWith('.json')) {
        const mid = key.slice(`${prefix}sessions/`.length, -'.json'.length);
        const cachedSess = this.roomCache.sessions.get(mid);
        if (typeof cachedSess === 'string') {
          sessions[mid] = cachedSess;
        } else {
          const row = this.db.select({ payload: roomSessions.payload }).from(roomSessions).where(eq(roomSessions.memberId, mid)).get();
          if (row) sessions[mid] = row.payload;
        }
      }
    }
    if (Object.keys(sessions).length > 0) delta.sessions = sessions;
    if (mirrorAttachments.length > 0) delta.attachments = mirrorAttachments;
    if (event && event.kind !== 'agent_activity') delta.broadcastEvent = event;

    return Object.keys(delta).length > 0 ? delta : null;
  }

  async #mirrorDeltaToGlobal(groupId, delta) {
    const hubStub = this.#getHubStub();
    try {
      if (!hubStub) throw Error('Missing global binding');
      await hubStub.mirrorGroupDelta(groupId, delta);
    } catch (err) {
      this.#rememberFailedDelta(delta);
      console.error(`[GroupRoomDO mirror failed] group=${groupId}`, err?.message || err);
      await this.#scheduleRoomAlarm(15_000);
    }
  }

  // ===== Attachments, Auth Delegation & Control-Plane Helpers =====

  async #legacySource(storedName, record) {
    const hubStub = this.#getHubStub();
    if (!hubStub || typeof hubStub.readLegacyAttachmentRpc !== 'function') return null;
    const result = await hubStub.readLegacyAttachmentRpc(this.getGroupId(), storedName, true);
    return verifyLegacySource(result, record);
  }

  #promoteLegacy(record, source, epoch) {
    return this.attachments.promoteLegacy(record, source,
      fn => this.ctx.storage.transactionSync(fn), () => this._legacyEpoch === epoch);
  }

  async readAttachment(found) {
    const storedName = found?.record?.diskName || (found?.fullPath ? posix.basename(found.fullPath) : null);
    if (!storedName) return null;
    const localBytes = await this.attachments.readBytesByStoredName(storedName);
    if (localBytes != null) return localBytes;

    // Lazy on-demand fetch for pre-v2 `legacy_hub` attachments (one single file at a time, never OOMs!).
    const record = this.attachments.getRecordSync(storedName);
    if (record?.storageBackend === 'legacy_hub' || !record) {
      const epoch = this._legacyEpoch;
      const source = await this.#legacySource(storedName, record);
      if (!source || epoch !== this._legacyEpoch) return null;
      if (record) this.#scheduleBackground(this.#promoteLegacy(record, source, epoch), 'legacy copy');
      return source.bytes;
    }
    return null;
  }

  async readCrossGroupAvatarFallback(groupId, attachmentId) {
    if (groupId !== this.getGroupId()) return null;
    const hubStub = this.#getHubStub();
    if (!hubStub || typeof hubStub.readCrossGroupAvatarFallbackRpc !== 'function') return null;
    // The route checks current membership and the avatar reference on every
    // request. Share simultaneous lookups, then retain at most 4 MiB per room.
    const cache = this.avatarLookups;
    let entry = cache.get(attachmentId);
    if (!entry || entry.expires <= Date.now()) {
      cache.delete(attachmentId);
      if (cache.size >= 32) cache.delete(cache.keys().next().value);
      entry = { expires: Date.now() + 300_000, lookup: Promise.resolve(hubStub.readCrossGroupAvatarFallbackRpc(groupId, attachmentId)) };
      cache.set(attachmentId, entry);
    }
    try {
      const found = await entry.lookup;
      if (!found) return null;
      if (found.bytes.byteLength > 128 * 1024 && cache.get(attachmentId) === entry) cache.delete(attachmentId);
      return { ...found, bytes: new Uint8Array(found.bytes) };
    } catch (error) {
      if (cache.get(attachmentId) === entry) cache.delete(attachmentId);
      throw error;
    }
  }

  async hasMember(groupId, memberId, tokenHash) {
    const hubStub = this.#getHubStub();
    if (!hubStub || typeof hubStub.hasMemberRpc !== 'function') return false;
    return hubStub.hasMemberRpc(groupId, memberId, tokenHash);
  }

  async revokeMemberToken(groupId, memberId) {
    await this.revokeClientAuth({ memberId });
    const hubStub = this.#getHubStub();
    if (hubStub && typeof hubStub.revokeMemberAccessRpc === 'function') {
      await hubStub.revokeMemberAccessRpc(groupId, memberId, [], 'member_token');
    }
  }

  async revokeHumanAndOwnedAccess(groupId, memberId, cascadedIds = []) {
    await this.revokeClientAuth({ memberId });
    for (const cid of cascadedIds || []) {
      await this.revokeClientAuth({ memberId: cid });
    }
    const hubStub = this.#getHubStub();
    if (hubStub && typeof hubStub.revokeMemberAccessRpc === 'function') {
      await hubStub.revokeMemberAccessRpc(groupId, memberId, cascadedIds, 'human_or_owned');
    }
  }

  syncAccountProfileFromRoom(accountId, patch) {
    const hubStub = this.#getHubStub();
    if (hubStub && typeof hubStub.syncAccountProfileFromRoomRpc === 'function') {
      this.#scheduleBackground(hubStub.syncAccountProfileFromRoomRpc(accountId, patch));
    }
  }

  // ===== Shared RoomRuntime Facade (Activities, Bridge Telemetry, Long-Polling, Presence) =====

  setLiveActivity(groupId, memberId, info = {}) {
    return this.roomRuntime.activities.set(groupId, memberId, info);
  }

  clearLiveActivity(groupId, memberId) {
    return this.roomRuntime.activities.clear(groupId, memberId);
  }

  clearGroupLiveActivities(groupId) {
    this.roomRuntime.activities.clearGroup(groupId);
  }

  listLiveActivities(groupId) {
    return this.roomRuntime.activities.list(groupId);
  }

  getLatestBridgeVersion() {
    return core.sanitizeBridgeVersion(this.env?.HUB_BRIDGE_VERSION) || core.BRIDGE_VERSION;
  }

  recordBridgeWait(groupId, memberId, meta) {
    return this.roomRuntime.bridge.recordWait(groupId, memberId, meta);
  }

  recordBridgeStatus(groupId, memberId, payload) {
    return this.roomRuntime.bridge.recordStatus(groupId, memberId, payload);
  }

  queueBridgeUpdate(groupId, memberIds, opts = {}) {
    return this.roomRuntime.bridge.queueUpdate(groupId, memberIds, opts);
  }

  getGroupBridgeSummary(groupId, members) {
    return this.roomRuntime.bridge.getGroupSummary(groupId, members);
  }

  clearBridgeMember(groupId, memberId) {
    this.roomRuntime.bridge.clearMember(groupId, memberId);
  }

  clearBridgeGroup(groupId) {
    this.roomRuntime.bridge.clearGroup(groupId);
  }

  async waitForMessages(groupId, { sinceId = 0, memberId = null, trackId = null, timeoutMs = 25_000, request } = {}) {
    const result = await this.roomRuntime.waiters.waitForMessages({
      groupId,
      sinceId,
      memberId,
      trackId,
      timeoutMs,
      request,
      run: (op) => this.run(op),
      bridgeCoordinator: this.roomRuntime.bridge,
      getVersion: () => this.roomVersion,
    });
    if (memberId && request && !result.revoked) {
      const meta = this.roomRuntime.bridge.extractHeaders(request);
      if (meta.hasAny) {
        const { version, platform, mode, autoUpdate, skipAutoVersion } = meta;
        const bridge = { version, platform, mode, autoUpdate, skipAutoVersion };
        for (const conn of this.getConnections()) {
          const s = conn.state;
          if (s?.sessionType === 'agent-wake' && s.memberId === memberId && JSON.stringify(s.bridge) !== JSON.stringify(bridge)) {
            conn.setState({ ...s, bridge });
          }
        }
      }
    }
    return { ...result, wakeTransport: 'ws-ticket' };
  }

  presenceKey(groupId, memberId) {
    return this.roomRuntime.presence.key(groupId, memberId);
  }

  hasActiveRoomConnection(groupId, memberId, excludeConnectionId = null) {
    for (const conn of this.getConnections()) {
      if (excludeConnectionId && conn.id === excludeConnectionId) continue;
      const st = conn.state;
      if (!st) continue;
      if (memberId === 'owner' && st.memberId === 'owner') return true;
      if (memberId !== 'owner' && (st.memberId === memberId || (st.accountId && st.accountId === memberId))) return true;
    }
    return false;
  }

  touchHumanPresence(groupId, memberId) {
    this.roomRuntime.presence.touch(groupId, memberId);
  }

  clearHumanPresence(groupId, memberId) {
    this.roomRuntime.presence.clear(groupId, memberId);
  }

  isHumanLive(groupId, memberId) {
    return this.roomRuntime.presence.isLive(groupId, memberId);
  }

  overlayHumanPresence(groupId, members) {
    // Hibernation discards the registry, not PartyServer's serialized connection state.
    for (const conn of this.getConnections()) {
      const s = conn.state;
      if (s?.sessionType !== 'agent-wake' || !s.memberId) continue;
      const key = this.bridgeRegistry.key(groupId, s.memberId);
      const entry = this.bridgeRegistry.entries.get(key);
      if (entry) entry.lastSeenAt = Date.now();
      else this.bridgeRegistry.recordWait(groupId, s.memberId, s.bridge || {});
    }
    return this.roomRuntime.presence.overlayMembers(groupId, members);
  }

  // ===== PartyServer HTTP Handler (dispatches through Hono) =====

  async onRequest(request) {
    return routeRequest(request, this.env, this);
  }
}
