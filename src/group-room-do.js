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
import { routeRequest } from './app.js';
import { digest, hex, verifyRoomAuth } from './http/helpers.js';

const AUTH_CACHE_TTL_MS = 60_000;
const AUTH_CACHE_MAX_ENTRIES = 256;

const WAKE_KINDS = new Set([
  'message', 'blocker', 'blocker_resolved',
  'member_removed', 'member_joined', 'member_updated', 'member_left',
  'meta_updated', 'track_created', 'track_updated', 'track_deleted', 'state_updated',
  'group_dissolved', 'turn_finished', 'bridge_push',
]);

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
    this.waiters = new Set();
    this.humanPresence = new Map();
    this.liveActivities = new Map();
    this.bridgeRegistry = new core.BridgeTelemetryRegistry();
    this.authCache = new Map();
    this.accountsSnapshot = [];
    this.roomCache = createRoomRamCache();
    this.roomVersion = 0;
    this._fallbackGroupId = ctx.id?.name || '';
    this._hydratingPromise = null;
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

  #scheduleBackground(promise) {
    const safe = Promise.resolve(promise).catch(() => {});
    if (typeof this.ctx?.waitUntil === 'function') {
      this.ctx.waitUntil(safe);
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
   * Merges authoritative control-plane updates (member joins, reconnects, account profile edits)
   * without touching `room_messages`, `room_sessions`, or `room_attachments`.
   */
  async applyGlobalSync({ membersJson = null, metaJson = null, accounts = null, event = null } = {}) {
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
      if (metaJson) {
        this.#setMetaRow('meta', metaJson);
      }
      if (membersJson) {
        const members = JSON.parse(membersJson);
        if (Array.isArray(members)) {
          normalizedMembersJson = JSON.stringify(members) + '\n';
          this.db.delete(roomMembers).run();
          for (const m of members) {
            if (!m || !m.memberId) continue;
            this.db
              .insert(roomMembers)
              .values({
                memberId: String(m.memberId),
                accountId: m.accountId ? String(m.accountId) : null,
                name: String(m.name || m.memberId),
                status: String(m.status || 'online'),
                trackId: m.trackId ? String(m.trackId) : null,
                isHuman: m.isHuman || m.clientType === 'human' || m.memberId === 'owner' ? 1 : 0,
                isGroupAdmin: m.isGroupAdmin ? 1 : 0,
                payload: JSON.stringify(m),
                updatedAt: now,
              })
              .onConflictDoUpdate({
                target: roomMembers.memberId,
                set: {
                  accountId: m.accountId ? String(m.accountId) : null,
                  name: String(m.name || m.memberId),
                  status: String(m.status || 'online'),
                  trackId: m.trackId ? String(m.trackId) : null,
                  isHuman: m.isHuman || m.clientType === 'human' || m.memberId === 'owner' ? 1 : 0,
                  isGroupAdmin: m.isGroupAdmin ? 1 : 0,
                  payload: JSON.stringify(m),
                  updatedAt: now,
                },
              })
              .run();
          }
        }
      }
    });
    if (metaJson) this.roomCache.metaJson = metaJson;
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
    if (this.waiters.size > 0 && WAKE_KINDS.has(change.kind)) {
      for (const waiter of [...this.waiters]) {
        if (waiter.groupId === change.groupId || change.groupId === '*') {
          waiter.wake(change.kind);
        }
      }
    }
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
        this.#scheduleBackground(this.#mirrorDeltaToGlobal(gid, delta));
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
    await hubStub.mirrorGroupDelta(groupId, delta);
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

  // ===== Live Streaming Activities (Zero SQLite Writes, Room-Scoped PartyServer Push) =====

  setLiveActivity(groupId, memberId, info = {}) {
    if (!groupId || !memberId) return null;
    const now = Date.now();
    const phaseRaw = String(info.phase || 'thinking').trim().toLowerCase();
    const phase = ['thinking', 'tool', 'streaming', 'idle'].includes(phaseRaw) ? phaseRaw : 'thinking';
    const key = `${groupId}:${memberId}`;
    if (phase === 'idle') {
      const existed = this.liveActivities.delete(key);
      const cleared = {
        groupId,
        memberId,
        phase: 'idle',
        active: false,
        updatedAt: new Date(now).toISOString(),
      };
      if (existed || info.forceBroadcast) {
        this.emitRoomEvent({ groupId, kind: 'agent_activity', activity: cleared });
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
    this.liveActivities.set(key, item);
    this.emitRoomEvent({ groupId, kind: 'agent_activity', activity: item });
    return item;
  }

  clearLiveActivity(groupId, memberId) {
    if (!groupId || !memberId) return false;
    const key = `${groupId}:${memberId}`;
    const existed = this.liveActivities.delete(key);
    if (existed) {
      this.emitRoomEvent({
        groupId,
        kind: 'agent_activity',
        activity: {
          groupId,
          memberId,
          phase: 'idle',
          active: false,
          updatedAt: new Date().toISOString(),
        },
      });
    }
    return existed;
  }

  clearGroupLiveActivities(groupId) {
    if (!groupId) return;
    const prefix = `${groupId}:`;
    for (const k of [...this.liveActivities.keys()]) {
      if (k.startsWith(prefix)) this.liveActivities.delete(k);
    }
  }

  listLiveActivities(groupId) {
    if (!groupId || this.liveActivities.size === 0) return [];
    const now = Date.now();
    const prefix = `${groupId}:`;
    const out = [];
    for (const [k, item] of this.liveActivities.entries()) {
      if (item.expiresAt <= now) {
        this.liveActivities.delete(k);
        continue;
      }
      if (k.startsWith(prefix)) out.push(item);
    }
    out.sort((a, b) => String(a.updatedAt).localeCompare(String(b.updatedAt)));
    return out;
  }

  // ===== Per-Room Bridge Telemetry & Isolated Long-Polling =====

  getLatestBridgeVersion() {
    return core.sanitizeBridgeVersion(this.env?.HUB_BRIDGE_VERSION) || core.BRIDGE_VERSION;
  }

  recordBridgeWait(groupId, memberId, meta) {
    const res = this.bridgeRegistry.recordWait(groupId, memberId, meta);
    if (res.changed) this.emitRoomEvent({ groupId, kind: 'bridge_updated' });
    return res;
  }

  recordBridgeStatus(groupId, memberId, payload) {
    const res = this.bridgeRegistry.recordStatus(groupId, memberId, payload);
    if (res.changed) this.emitRoomEvent({ groupId, kind: 'bridge_updated' });
    return res;
  }

  queueBridgeUpdate(groupId, memberIds, { force = true, requestedBy = 'owner', requestedByName = '' } = {}) {
    const latestVersion = this.getLatestBridgeVersion();
    const pushed = [];
    for (const memberId of memberIds || []) {
      const queued = this.bridgeRegistry.queueManualPush(groupId, memberId, {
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
    if (pushed.length > 0) this.emitRoomEvent({ groupId, kind: 'bridge_push' });
    return { latestVersion, pushed };
  }

  getGroupBridgeSummary(groupId, members) {
    return this.bridgeRegistry.buildGroupBridgeSummary(groupId, members, {
      latestVersion: this.getLatestBridgeVersion(),
    });
  }

  clearBridgeMember(groupId, memberId) {
    this.bridgeRegistry.clearMember(groupId, memberId);
  }

  clearBridgeGroup(groupId) {
    this.bridgeRegistry.clearGroup(groupId);
  }

  async waitForMessages(groupId, { sinceId = 0, memberId = null, trackId = null, timeoutMs = 25_000, request } = {}) {
    let cursor = Math.max(0, Number(sinceId) || 0);
    const bridgeHeaders = request ? this.bridgeRegistry.extractHeaders(request) : { hasAny: false };
    const GLOBAL_SYSTEM_EVENTS = new Set([
      'profile_change', 'member_joined', 'member_removed', 'member_left',
      'group_meta_updated', 'group_paused', 'group_resumed',
      'track_created', 'track_updated', 'track_deleted',
    ]);
    let recordedBridgeWait = false;
    const readNew = async () => this.run((hub) => {
      // Cold-wake O(1) indexed path: NEVER pull full room_messages on idle /wait after hibernation!
      const coreGroup = hub.getGroupCoreReadOnly ? hub.getGroupCoreReadOnly(groupId) : hub.getGroup(groupId);
      if (!coreGroup) {
        return { revoked: true, dissolved: true, hasNew: false, reason: '群主已解散该群组，请停止监听并退出后台进程', messages: [], lastMessageId: sinceId };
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
          this.recordBridgeWait(groupId, memberId, bridgeHeaders);
        }
        bridgeDirective = this.bridgeRegistry.getDirective(groupId, memberId, {
          latestVersion: this.getLatestBridgeVersion(),
        });
      }
      const openBlockers = hub.getGroupOpenBlockers ? hub.getGroupOpenBlockers(groupId) : [];
      const wakeAfter = isAgent ? hub.getWakeCutoff(coreGroup, memberId) : 0;
      const effectiveAfter = Math.max(cursor, wakeAfter);
      const page = hub.getGroupMessagesPage
        ? hub.getGroupMessagesPage(
            groupId,
            effectiveAfter > 0
              ? { afterId: effectiveAfter, includeCount: false }
              : { limit: 50, includeCount: false },
          )
        : { messages: coreGroup.messages || [], latestMessageId: Number(coreGroup.messages?.at(-1)?.id || 0) };
      const gForCtx = { ...coreGroup, messages: openBlockers };
      const agentContext = isAgent ? hub.getAgentContext(gForCtx, memberId) : null;
      const available = page.messages || [];
      // Only load full messages on the rare case a new decision/legacy-reply needs its parent blockerKind lookup.
      const needsParentLookup = isAgent && agentContext?.canStart !== false && available.some(
        (m) => m.type === 'decision' || (m.replyTo?.id && !m.replyTo?.memberId),
      );
      const gForClaim = needsParentLookup
        ? (hub.getGroupReadOnly ? hub.getGroupReadOnly(groupId) : gForCtx)
        : gForCtx;
      const actionable = agentContext?.canStart === false ? [] : available.filter((m) => {
        if (m.id <= effectiveAfter || (trackId && m.trackId && m.trackId !== trackId)) return false;
        if (isAgent) return hub.canClaimFromMessage(gForClaim, memberId, m);
        if (m.type === 'system') {
          const kind = m.eventMeta?.eventKind;
          if (!kind || !GLOBAL_SYSTEM_EVENTS.has(kind)) return false;
          if (kind === 'member_joined') return !memberId || m.eventMeta?.targetMemberId !== memberId;
          return true;
        }
        return !memberId || m.memberId !== memberId;
      });
      const statsLatest = Number(coreGroup.state?.messageStats?.latestMessageId || 0);
      const latest = Math.max(cursor, statsLatest, Number(page.latestMessageId) || 0, Number(available.at(-1)?.id) || 0);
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

    const startVersion = this.roomVersion;
    const firstCheck = await readNew();
    if (firstCheck.hasNew || firstCheck.revoked || Boolean(firstCheck.bridgeUpdate)) return firstCheck;
    cursor = firstCheck.lastMessageId;

    const clamped = Math.max(1000, Math.min(25_000, Number(timeoutMs) || 25_000));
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
      this.waiters.add(waiter);
      request?.signal?.addEventListener('abort', onAbort, { once: true });
    });

    if (request?.signal?.aborted) {
      return { revoked: false, hasNew: false, messages: [], lastMessageId: sinceId };
    }
    if (!wokenByEvent && this.roomVersion === startVersion) {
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

  // ===== Room-Level Human Presence =====

  presenceKey(groupId, memberId) {
    return memberId === 'owner' ? 'owner' : `${groupId || '*'}:${memberId}`;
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
    if (!memberId) return;
    const key = this.presenceKey(groupId, memberId);
    const wasLive = this.isHumanLive(groupId, memberId);
    this.humanPresence.set(key, Date.now());
    if (!wasLive) {
      this.emitRoomEvent({ groupId: this.getGroupId(), kind: 'presence_updated' });
    }
  }

  clearHumanPresence(groupId, memberId) {
    if (!memberId) return;
    const key = this.presenceKey(groupId, memberId);
    this.humanPresence.delete(key);
    this.emitRoomEvent({ groupId: this.getGroupId(), kind: 'presence_updated' });
  }

  isHumanLive(groupId, memberId) {
    if (!memberId) return false;
    if (this.hasActiveRoomConnection(groupId, memberId)) return true;
    const lastSeen = this.humanPresence.get(this.presenceKey(groupId, memberId)) || 0;
    return (Date.now() - lastSeen) < 20_000;
  }

  overlayHumanPresence(groupId, members) {
    const latestVersion = this.getLatestBridgeVersion();
    return (members || []).map((m) => {
      if (m.memberId === 'owner' || m.isHuman || m.clientType === 'human') {
        const live = this.isHumanLive(groupId, m.memberId)
          || (m.accountId ? this.isHumanLive('*', m.accountId) : false);
        return { ...m, status: live ? 'online' : 'offline' };
      }
      return {
        ...m,
        bridge: this.bridgeRegistry.getMemberBridgeView(groupId, m, { latestVersion }),
      };
    });
  }

  // ===== PartyServer HTTP Handler (dispatches through Hono) =====

  async onRequest(request) {
    return routeRequest(request, this.env, this);
  }
}
