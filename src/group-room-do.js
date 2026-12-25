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
import {
  ensureRoomSchema,
  roomAttachmentChunks,
  roomAttachments,
  roomMembers,
  roomMessages,
  roomMeta,
  roomSchema,
  roomSessions,
} from './db/room-schema.js';
import { DrizzleRoomFs, createRoomRamCache } from './db/drizzle-room-fs.js';
import { RoomAttachmentStore } from './storage/attachments.js';
import { createRoomRuntime } from './runtime/room-runtime.js';
import { routeRequest } from './app.js';
import { digest, hex, verifyRoomAuth } from './http/helpers.js';

const AUTH_CACHE_TTL_MS = 60_000;
const AUTH_CACHE_MAX_ENTRIES = 256;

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
    this.db = drizzle(ctx.storage, { schema: roomSchema });
    this.authCache = new Map();
    this.accountsSnapshot = [];
    this.roomCache = createRoomRamCache();
    this.roomVersion = 0;
    this._dirtyMirror = false;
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
      return this.name;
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

  async #scheduleMirrorRetryAlarm(delayMs = 15_000) {
    if (typeof this.ctx?.storage?.setAlarm !== 'function') return;
    try {
      const when = Date.now() + delayMs;
      const cur = await this.ctx.storage.getAlarm?.();
      if (cur === null || cur === undefined || cur > when) {
        await this.ctx.storage.setAlarm(when);
      }
    } catch { /* ignore outside Workers alarm runtime */ }
  }

  async alarm() {
    if (!this._dirtyMirror) return;
    const gid = this.getGroupId();
    if (!gid) return;
    await this.#flushDirtyMirror(gid);
  }

  async #flushDirtyMirror(groupId) {
    const hubStub = this.#getHubStub();
    if (!hubStub || typeof hubStub.mirrorGroupDelta !== 'function') {
      this._dirtyMirror = false;
      return;
    }
    const metaJson = this.#getMetaRow('meta');
    const stateJson = this.#getMetaRow('state');
    if (!metaJson) {
      this._dirtyMirror = false;
      return;
    }
    const memberRows = this.db.select({ payload: roomMembers.payload }).from(roomMembers).all();
    const membersJson = JSON.stringify(memberRows.map((r) => JSON.parse(r.payload)), null, 2) + '\n';
    const msgRows = this.db.select({ payload: roomMessages.payload }).from(roomMessages).all();
    const fullMessagesJson = '[' + msgRows.map((r) => r.payload).join(',') + ']\n';
    try {
      await hubStub.mirrorGroupDelta(groupId, { metaJson, stateJson, membersJson, fullMessagesJson });
      this._dirtyMirror = false;
    } catch (err) {
      console.error(`[GroupRoomDO dirty-mirror retry failed] group=${groupId}`, err?.message || err);
      await this.#scheduleMirrorRetryAlarm(30_000);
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

    if (this.#getMetaRow('hydrated') === '1') {
      if (this.accountsSnapshot.length === 0) this.#loadAccountsFromMeta();
      this.roomCache.hydrated = true;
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
    const snapshot = await hubStub.exportGroupSnapshot(groupId);
    if (!snapshot) return false;
    if (Array.isArray(snapshot.accounts)) {
      this.accountsSnapshot = snapshot.accounts;
    }
    if (!snapshot.exists) return false;
    await this.#applyFullSnapshot(snapshot);
    return true;
  }

  async #applyFullSnapshot(snapshot) {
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
      stagedAttachments.push({
        storedName: manifest.storedName,
        attachmentId: manifest.attachmentId || manifest.storedName.split('_')[0] || manifest.storedName,
        name: manifest.name || manifest.storedName,
        mimeType: manifest.mimeType || null,
        size: Number(manifest.size) || 0,
        digest: manifest.digest || null,
        storageBackend: 'legacy_hub',
        r2Key: null,
        bytes: null,
      });
    }

    const now = new Date().toISOString();
    this.ctx.storage.transactionSync(() => {
      this.db.delete(roomMeta).run();
      this.db.delete(roomMembers).run();
      this.db.delete(roomMessages).run();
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

      for (const msg of snapshot.messages || []) {
        if (!msg || typeof msg !== 'object') continue;
        const msgId = Number(msg.id);
        if (!Number.isFinite(msgId)) continue;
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
          JSON.stringify(msg),
          String(msg.createdAt || now),
        );
      }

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

    this.roomCache.clear();
    this.roomCache.hydrated = true;
    if (snapshot.metaJson) this.roomCache.metaJson = snapshot.metaJson;
    if (snapshot.stateJson) this.roomCache.stateJson = snapshot.stateJson;
    const hydratedMembers = snapshot.membersJson ? JSON.parse(snapshot.membersJson) : (snapshot.members || []);
    this.roomCache.membersJson = JSON.stringify(hydratedMembers) + '\n';
    const hydratedMsgs = (snapshot.messages || []).filter((m) => m && typeof m === 'object' && Number.isFinite(Number(m.id)));
    if (hydratedMsgs.length <= 2000) {
      this.roomCache.setMessagesFromRows(hydratedMsgs.map((m) => JSON.stringify(m)));
    }
    this.roomVersion += 1;

    if (Array.isArray(snapshot.accounts)) {
      this.accountsSnapshot = snapshot.accounts;
    }
  }

  // ===== Control-Plane RPCs called by HubRoomDO =====

  async seedFromSnapshot(snapshot) {
    if (!snapshot || !snapshot.exists) return { ok: false };
    await this.#applyFullSnapshot(snapshot);
    return { ok: true };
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
            if (isTargetHuman) {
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
                payload: JSON.stringify(merged),
                updatedAt: now,
              })
              .onConflictDoUpdate({
                target: roomMembers.memberId,
                set: {
                  accountId: merged.accountId ? String(merged.accountId) : null,
                  name: String(merged.name || merged.memberId),
                  status: String(merged.status || 'online'),
                  trackId: merged.trackId ? String(merged.trackId) : null,
                  isHuman: merged.isHuman || merged.clientType === 'human' || merged.memberId === 'owner' ? 1 : 0,
                  isGroupAdmin: merged.isGroupAdmin ? 1 : 0,
                  payload: JSON.stringify(merged),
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
  async invalidateForRehydration() {
    this.authCache.clear();
    this.roomCache.clear();
    this.roomVersion += 1;
    this.ctx.storage.transactionSync(() => {
      this.db.delete(roomMeta).where(eq(roomMeta.key, 'hydrated')).run();
    });
    this.emitRoomEvent({ groupId: this.getGroupId(), kind: 'github_pulled' });
    return { ok: true };
  }

  async dissolveRoom() {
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
    if (state.memberId) {
      this.touchHumanPresence(gid, state.memberId);
    }
    try {
      connection.send(JSON.stringify({
        kind: 'connected',
        ok: true,
        transport: 'ws',
        scope: 'room',
        groupId: gid,
      }));
    } catch { /* ignore */ }
  }

  async onMessage(connection, message) {
    const state = connection.state || null;
    const gid = this.getGroupId();
    if (state?.memberId) {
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

  async onClose(connection) {
    const state = connection.state || null;
    const gid = this.getGroupId();
    if (state?.memberId && !this.hasActiveRoomConnection(gid, state.memberId, connection.id)) {
      this.clearHumanPresence(gid, state.memberId);
    }
  }

  async onError(connection) {
    const state = connection.state || null;
    const gid = this.getGroupId();
    if (state?.memberId && !this.hasActiveRoomConnection(gid, state.memberId, connection.id)) {
      this.clearHumanPresence(gid, state.memberId);
    }
  }

  emitRoomEvent(change) {
    if (!change) return;
    const payloadJson = JSON.stringify({ ...change, ts: new Date().toISOString() });
    super.broadcast(payloadJson);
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

  async run(operation, { changed } = {}) {
    await this.ensureHydrated();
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
        this.#scheduleBackground(this.#mirrorDeltaToGlobal(gid, delta), 'mirrorDelta');
      }
    } else if (this._dirtyMirror) {
      this.#scheduleBackground(this.#flushDirtyMirror(gid), 'flushDirtyMirror');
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
      delta.stateJson = this.roomCache.stateJson !== undefined ? this.roomCache.stateJson : this.#getMetaRow('state');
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
    if (!hubStub || typeof hubStub.mirrorGroupDelta !== 'function') return;
    try {
      await hubStub.mirrorGroupDelta(groupId, delta);
      if (this._dirtyMirror) {
        await this.#flushDirtyMirror(groupId);
      }
    } catch (err) {
      this._dirtyMirror = true;
      console.error(`[GroupRoomDO mirror failed] group=${groupId}`, err?.message || err);
      await this.#scheduleMirrorRetryAlarm(15_000);
    }
  }

  // ===== Attachments, Auth Delegation & Control-Plane Helpers =====

  async readAttachment(found) {
    const storedName = found?.record?.diskName || (found?.fullPath ? posix.basename(found.fullPath) : null);
    if (!storedName) return null;
    const localBytes = await this.attachments.readBytesByStoredName(storedName);
    if (localBytes != null) return localBytes;

    // Lazy on-demand fetch for pre-v2 `legacy_hub` attachments (one single file at a time, never OOMs!).
    const record = this.attachments.getRecordSync(storedName);
    if (record?.storageBackend === 'legacy_hub' || !record) {
      const hubStub = this.#getHubStub();
      if (hubStub && typeof hubStub.readLegacyAttachmentRpc === 'function') {
        const legacyBytes = await hubStub.readLegacyAttachmentRpc(this.getGroupId(), storedName);
        if (legacyBytes != null) {
          const buf = Buffer.isBuffer(legacyBytes) ? legacyBytes : Buffer.from(legacyBytes);
          // If R2 is enabled, lazily migrate this accessed attachment into R2 in the background!
          if (this.env?.ATTACHMENTS_R2 && record) {
            this.#scheduleBackground((async () => {
              const staged = await this.attachments.stageUpload({
                storedName,
                attachmentId: record.attachmentId,
                name: record.name,
                mimeType: record.mimeType,
                bytes: buf,
              });
              this.attachments.saveRecordSync({ ...record, ...staged });
            })());
          }
          return buf;
        }
      }
    }
    return null;
  }

  async readCrossGroupAvatarFallback(groupId, attachmentId) {
    const hubStub = this.#getHubStub();
    if (!hubStub || typeof hubStub.readCrossGroupAvatarFallbackRpc !== 'function') return null;
    return hubStub.readCrossGroupAvatarFallbackRpc(groupId, attachmentId);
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
    return this.roomRuntime.waiters.waitForMessages({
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
    return this.roomRuntime.presence.overlayMembers(groupId, members);
  }

  // ===== PartyServer HTTP Handler (dispatches through Hono) =====

  async onRequest(request) {
    return routeRequest(request, this.env, this);
  }
}
