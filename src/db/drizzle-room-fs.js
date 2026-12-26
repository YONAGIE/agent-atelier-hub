import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { and, asc, desc, eq, gt, inArray, isNull, lt, lte, sql } from 'drizzle-orm';
import {
  roomAttachmentChunks,
  roomAttachments,
  roomMembers,
  roomReadReceipts,
  roomMessages,
  roomMeta,
  roomSessions,
} from './room-schema.js';
import { ATTACHMENT_CHUNK_BYTES } from '../storage/attachments.js';

import { readMessageWindow } from './message-pages.js';

const GROUP_PREFIX_RE = /^data\/groups\/([^/]+)(?:\/(.*))?$/;
const MAX_CACHED_MESSAGES = 300;
const MAX_CACHE_BYTES = 4 * 1024 * 1024;
// Keep this predicate literal so SQLite can prove the partial index is
// applicable even though the requested type/status are bound parameters.
const ROOM_EVENT = sql`${roomMessages.type} <> 'chat'`;

/**
 * Bounded in-memory write-through cache held by a warm `GroupRoomDO` instance.
 *
 * - Warm rooms within `MAX_CACHED_MESSAGES` / `MAX_CACHE_BYTES` serve hot reads at 0 SQLite `rows_read`.
 * - Cold rooms (e.g. immediately after DO hibernation) NEVER trigger full-table scans for indexed
 *   queries (`afterId`, `limit`, `openBlockers`): they execute direct O(1)/O(k) SQLite queries.
 * - Keeps a bounded, contiguous newest suffix plus an independent open-blocker
 *   index. A partial suffix never serves an export or a missing point query.
 */
export function createRoomRamCache() {
  return {
    hydrated: false,
    metaJson: undefined,       // undefined = uncached, null = missing, string = JSON
    stateJson: undefined,      // undefined = uncached, null = missing, string = JSON
    stateView: undefined,
    receiptRows: undefined,
    membersJson: undefined,    // undefined = uncached, string = JSON array + '\n'
    messagesLoaded: false,
    latestId: undefined,
    openBlockersLoaded: false,
    messagesApproxBytes: 0,
    messages: [],              // parsed message objects ordered by id ASC (single copy!)
    msgIndexById: new Map(),   // msgId -> index in `messages`
    openBlockers: [],          // parsed open blocker objects ordered by id ASC
    sessions: new Map(),       // memberId -> JSON string | null
    attachmentNames: undefined,// undefined = uncached, Set<string> = storedNames
    clear() {
      this.hydrated = false;
      this.metaJson = undefined;
      this.stateJson = undefined;
      this.stateView = undefined;
      this.receiptRows = undefined;
      this.membersJson = undefined;
      this.clearMessages();
      this.sessions.clear();
      this.attachmentNames = undefined;
    },
    clearMessages() {
      this.messagesLoaded = false;
      this.latestId = undefined;
      this.openBlockersLoaded = false;
      this.messagesApproxBytes = 0;
      this.messages = [];
      this.msgIndexById.clear();
      this.openBlockers = [];
    },
    setMessagesFromRows(rows) {
      this.clearMessages();
      this.latestId = 0;
      this.messagesLoaded = true;
      this.openBlockersLoaded = true;
      for (const row of rows) {
        const payload = typeof row === 'string' ? row : row.payload;
        this.appendSnapshotMessage(JSON.parse(payload), payload.length);
      }
      this.reindex();
      return this.messagesLoaded;
    },
    // Cold hydration supplies ordered rows. Build the bounded suffix as the
    // pages arrive and reindex only once, after the last page.
    appendSnapshotMessage(obj, length) {
      this.latestId = Number(obj.id);
      this.messages.push(obj);
      this.messagesApproxBytes += length * 2;
      if (obj.type === 'blocker' && obj.blockerStatus === 'open') this.openBlockers.push(obj);
      this.trimTail();
    },
    trimTail() {
      while (this.messages.length > MAX_CACHED_MESSAGES || this.messagesApproxBytes > MAX_CACHE_BYTES) {
        const removed = this.messages.shift();
        this.messagesApproxBytes -= JSON.stringify(removed).length * 2;
        this.messagesLoaded = false;
        if (!this.messages.length) { this.messagesApproxBytes = 0; break; }
      }
    },
    reindex() {
      this.msgIndexById.clear();
      this.messages.forEach((m, index) => this.msgIndexById.set(Number(m.id), index));
    },
    rememberPage(messages) {
      if (messages.length <= this.messages.length) return;
      this.messages = messages.slice(-MAX_CACHED_MESSAGES);
      this.messagesApproxBytes = this.messages.reduce((sum, m) => sum + JSON.stringify(m).length * 2, 0);
      this.latestId = this.messages.at(-1).id;
      this.trimTail();
      this.reindex();
    },
    upsertMessages(msgs) {
      if (!Array.isArray(msgs) || !msgs.length) return;
      const changed = new Map(msgs.filter((m) => m && Number.isSafeInteger(Number(m.id)))
        .map((m) => [Number(m.id), structuredClone(m)]));
      if (this.openBlockersLoaded) {
        this.openBlockers = this.openBlockers.filter((m) => !changed.has(Number(m.id)));
        for (const m of changed.values()) {
          if (m.type === 'blocker' && m.blockerStatus === 'open') this.openBlockers.push(m);
        }
        this.openBlockers.sort((a, b) => a.id - b.id);
      }
      if (this.latestId === undefined) return;
      const floor = this.messagesLoaded ? 0 : (this.messages[0]?.id ?? (this.latestId + 1));
      for (const [id, m] of changed) {
        this.latestId = Math.max(this.latestId, id);
        if (id < floor) continue;
        const index = this.msgIndexById.get(id);
        this.messagesApproxBytes += JSON.stringify(m).length * 2;
        if (index === undefined) this.messages.push(m);
        else {
          this.messagesApproxBytes -= JSON.stringify(this.messages[index]).length * 2;
          this.messages[index] = m;
        }
      }
      this.messages.sort((a, b) => a.id - b.id);
      this.trimTail();
      this.reindex();
    },
  };
}

/**
 * Drizzle ORM-backed per-group repository that implements the minimal synchronous storage surface
 * required by `hub-core.js`, replacing the legacy monolithic `SqlFiles` chunked filesystem inside
 * each isolated `GroupRoomDO`.
 *
 * Every read/write directly queries native Drizzle relational tables (with optional write-through
 * RAM cache for 0-row hot reads):
 *   - `room_meta` (`meta`, `state`)
 *   - `room_members` (1 row per member)
 *   - `room_messages` (1 indexed row per message, O(1) upsert + indexed paging + blocker index)
 *   - `room_attachments` (metadata + R2 pointer or SQLite blob fallback)
 *   - `room_sessions` (1 row per member session history)
 */
export class DrizzleRoomFs {
  constructor({ db, groupId, accountsSnapshot = [], stagedR2ByName = null, onMutation = null, cache = null }) {
    this.db = db;
    this.groupId = groupId;
    this.projectMessageActivity = true;
    this.accountsSnapshot = Array.isArray(accountsSnapshot) ? accountsSnapshot : [];
    this.stagedR2ByName = stagedR2ByName || new Map();
    this.onMutation = onMutation;
    this.cache = cache || null;
    this.cacheTouched = false;
    this.changedPaths = new Set();
    this.upsertedMessages = [];
    this.fullMessagesRewritten = false;
    this.writtenAttachments = new Set();
  }

  #normalize(name) {
    const key = String(name || '').replace(/^\//, '');
    if (!key.startsWith('data/') || key.split('/').some((p) => !p || p === '.' || p === '..' || /[\\\0]/u.test(p))) {
      throw new Error('无效的存储路径');
    }
    return key;
  }

  #parseRoute(name) {
    const key = this.#normalize(name);
    if (key === 'data/accounts.json') return { kind: 'accounts', key };
    if (key === 'data/groups') return { kind: 'groups_dir', key };
    const m = GROUP_PREFIX_RE.exec(key);
    if (!m) return { kind: 'unknown', key };
    const gid = m[1];
    const sub = m[2] || '';
    if (gid !== this.groupId) return { kind: 'foreign_group', key, gid, sub };
    if (!sub) return { kind: 'group_dir', key };
    if (sub === 'meta.json') return { kind: 'meta', key };
    if (sub === 'state.json') return { kind: 'state', key };
    if (sub === 'members.json') return { kind: 'members', key };
    if (sub === 'messages.json') return { kind: 'messages', key };
    if (sub === 'sessions') return { kind: 'sessions_dir', key };
    if (sub.startsWith('sessions/') && sub.endsWith('.json')) {
      return { kind: 'session', key, memberId: sub.slice('sessions/'.length, -'.json'.length) };
    }
    if (sub === 'attachments') return { kind: 'attachments_dir', key };
    if (sub.startsWith('attachments/')) {
      return { kind: 'attachment', key, storedName: sub.slice('attachments/'.length) };
    }
    return { kind: 'unknown', key };
  }

  #markChanged(key) {
    this.changedPaths.add(key);
    if (this.onMutation) this.onMutation(key);
  }

  #getMetaRow(metaKey) {
    if (this.cache) {
      if (metaKey === 'meta' && this.cache.metaJson !== undefined) return this.cache.metaJson;
      if (metaKey === 'state' && this.cache.stateJson !== undefined) return this.cache.stateJson;
    }
    const row = this.db.select().from(roomMeta).where(eq(roomMeta.key, metaKey)).get();
    const val = row ? row.value : null;
    if (this.cache) {
      if (metaKey === 'meta') this.cache.metaJson = val;
      else if (metaKey === 'state') this.cache.stateJson = val;
    }
    return val;
  }

  #putMetaRow(metaKey, jsonText) {
    const now = new Date().toISOString();
    this.db
      .insert(roomMeta)
      .values({ key: metaKey, value: jsonText, updatedAt: now })
      .onConflictDoUpdate({
        target: roomMeta.key,
        set: { value: jsonText, updatedAt: now },
      })
      .run();
    if (this.cache) {
      this.cacheTouched = true;
      if (metaKey === 'meta') this.cache.metaJson = jsonText;
      else if (metaKey === 'state') this.cache.stateJson = jsonText;
    }
  }

  // Preserve the portable state.json shape while reading tiny per-member
  // receipt writes as an overlay on the existing (possibly legacy) snapshot.
  #readState() {
    if (this.cache?.stateView !== undefined) return this.cache.stateView;
    let raw = this.cache?.stateJson;
    let rows = [];
    if (raw === undefined) {
      const row = this.db.select({
        value: roomMeta.value,
        receipts: sql`(SELECT json_group_array(json_array(member_id, last_read_id, last_read_at)) FROM room_read_receipts)`,
      }).from(roomMeta).where(eq(roomMeta.key, 'state')).get();
      if (!row) return null;
      raw = row.value;
      rows = JSON.parse(row.receipts || '[]');
    }
    if (!raw) return null;
    const state = JSON.parse(raw);
    const overlay = new Map();
    for (const [memberId, lastReadId, lastReadAt] of rows) {
      const receipt = { lastReadId, lastReadAt };
      overlay.set(memberId, receipt);
      (state.readReceipts ||= {})[memberId] = receipt;
      if (!state.updatedAt || lastReadAt > state.updatedAt) state.updatedAt = lastReadAt;
    }
    if (this.cache) {
      this.cache.stateView = state;
      this.cache.receiptRows = overlay;
      this.cache.stateJson = rows.length ? undefined : raw;
    }
    return state;
  }

  #writeState(state) {
    // A full replacement (restore, member removal) wins over old overrides.
    // Ordinary turn updates retain unchanged receipt rows, with no rewrites.
    const overlay = this.cache?.receiptRows;
    const base = { ...state };
    if (state.readReceipts) base.readReceipts = { ...state.readReceipts };
    if (overlay) {
      for (const [memberId, previous] of overlay) {
        const current = base.readReceipts?.[memberId];
        if (current?.lastReadId === previous.lastReadId && current.lastReadAt === previous.lastReadAt) {
          delete base.readReceipts[memberId];
        } else {
          this.db.delete(roomReadReceipts).where(eq(roomReadReceipts.memberId, memberId)).run();
          overlay.delete(memberId);
        }
      }
    } else {
      this.db.delete(roomReadReceipts).run();
    }
    this.#putMetaRow('state', JSON.stringify(base) + '\n');
    if (this.cache) {
      this.cache.receiptRows = overlay || new Map();
      this.cache.stateView = structuredClone(state);
      if (overlay?.size) this.cache.stateJson = undefined;
    }
  }

  writeReadReceipt(groupId, memberId, { lastReadId, lastReadAt }) {
    if (groupId !== this.groupId) throw new Error('Wrong group');
    const state = this.#readState();
    if (!state) throw new Error('Missing group state');
    this.db.insert(roomReadReceipts).values({ memberId, lastReadId, lastReadAt })
      .onConflictDoUpdate({ target: roomReadReceipts.memberId, set: { lastReadId, lastReadAt } }).run();
    if (this.cache) {
      this.cacheTouched = true;
      const receipt = { lastReadId, lastReadAt };
      this.cache.receiptRows.set(memberId, receipt);
      this.cache.stateView = { ...state, updatedAt: lastReadAt,
        readReceipts: { ...state.readReceipts, [memberId]: receipt } };
      this.cache.stateJson = undefined;
    }
    this.#markChanged('data/groups/' + groupId + '/state.json');
  }

  #readMembersJson() {
    if (this.cache && this.cache.membersJson !== undefined) {
      return this.cache.membersJson;
    }
    const rows = this.db.select({ payload: roomMembers.payload }).from(roomMembers).all();
    const text = '[' + rows.map((r) => r.payload).join(',') + ']\n';
    if (this.cache) this.cache.membersJson = text;
    return text;
  }

  #writeMembersArray(members) {
    const now = new Date().toISOString();
    const list = Array.isArray(members) ? members : [];
    const previous = new Map(JSON.parse(this.#readMembersJson()).map((m) => [String(m.memberId), m]));
    let changed = false;
    for (const m of list) {
      if (!m || !m.memberId) continue;
      const id = String(m.memberId);
      const payload = JSON.stringify(m);
      const old = previous.get(id);
      const unchanged = old && JSON.stringify(old) === payload;
      previous.delete(id);
      if (unchanged) continue;
      changed = true;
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
          payload,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: roomMembers.memberId,
          set: {
            // Updating an indexed column can rewrite the index even when
            // only status, currentTask or lastSeenAt changed.
            ...(old?.accountId === m.accountId ? {} : { accountId: m.accountId ? String(m.accountId) : null }),
            name: String(m.name || m.memberId),
            status: String(m.status || 'online'),
            trackId: m.trackId ? String(m.trackId) : null,
            isHuman: m.isHuman || m.clientType === 'human' || m.memberId === 'owner' ? 1 : 0,
            isGroupAdmin: m.isGroupAdmin ? 1 : 0,
            payload,
            updatedAt: now,
          },
        })
        .run();
    }
    for (const id of previous.keys()) {
      this.db.delete(roomMembers).where(eq(roomMembers.memberId, id)).run();
      changed = true;
    }
    if (changed && this.cache) {
      this.cacheTouched = true;
      this.cache.membersJson = JSON.stringify(list) + '\n';
    }
    return changed;
  }

  #ensureAttachmentNamesCached() {
    if (!this.cache) return null;
    if (this.cache.attachmentNames !== undefined) return this.cache.attachmentNames;
    const rows = this.db
      .select({ storedName: roomAttachments.storedName })
      .from(roomAttachments)
      .all();
    this.cache.attachmentNames = new Set(rows.map((r) => r.storedName));
    return this.cache.attachmentNames;
  }

  mkdirSync() {}

  existsSync(name) {
    const r = this.#parseRoute(name);
    if (r.kind === 'accounts') return this.accountsSnapshot.length > 0;
    if (r.kind === 'groups_dir') return true;
    if (r.kind === 'group_dir') return this.#getMetaRow('meta') !== null;
    if (r.kind === 'meta') return this.#getMetaRow('meta') !== null;
    if (r.kind === 'state') return this.#readState() !== null;
    if (r.kind === 'members') return this.#getMetaRow('meta') !== null;
    if (r.kind === 'messages') return this.#getMetaRow('meta') !== null;
    if (r.kind === 'sessions_dir' || r.kind === 'attachments_dir') return this.#getMetaRow('meta') !== null;
    if (r.kind === 'session') {
      if (this.cache && this.cache.sessions.has(r.memberId)) {
        return this.cache.sessions.get(r.memberId) !== null;
      }
      const row = this.db
        .select({ payload: roomSessions.payload })
        .from(roomSessions)
        .where(eq(roomSessions.memberId, r.memberId))
        .get();
      if (this.cache) this.cache.sessions.set(r.memberId, row ? row.payload : null);
      return Boolean(row);
    }
    if (r.kind === 'attachment') {
      if (this.cache?.attachmentNames !== undefined) {
        return this.cache.attachmentNames.has(r.storedName);
      }
      return Boolean(
        this.db
          .select({ s: roomAttachments.storedName })
          .from(roomAttachments)
          .where(eq(roomAttachments.storedName, r.storedName))
          .get(),
      );
    }
    return false;
  }

  readdirSync(name) {
    const r = this.#parseRoute(name);
    if (r.kind === 'groups_dir') {
      return this.#getMetaRow('meta') !== null ? [this.groupId] : [];
    }
    if (r.kind === 'sessions_dir') {
      return this.db
        .select({ memberId: roomSessions.memberId })
        .from(roomSessions)
        .all()
        .map((x) => `${x.memberId}.json`)
        .sort();
    }
    if (r.kind === 'attachments_dir') {
      const names = this.#ensureAttachmentNamesCached();
      if (names) return [...names].sort();
      return this.db
        .select({ storedName: roomAttachments.storedName })
        .from(roomAttachments)
        .all()
        .map((x) => x.storedName)
        .sort();
    }
    return [];
  }

  readFileSync(name, encoding) {
    const r = this.#parseRoute(name);
    let str = null;
    let buf = null;
    if (r.kind === 'accounts') {
      str = JSON.stringify({ version: 1, accounts: this.accountsSnapshot }) + '\n';
    } else if (r.kind === 'meta') {
      str = this.#getMetaRow('meta');
    } else if (r.kind === 'state') {
      const state = this.#readState();
      if (state) {
        str = this.cache?.stateJson ?? JSON.stringify(state) + '\n';
        if (this.cache) this.cache.stateJson = str;
      }
    } else if (r.kind === 'members') {
      if (this.#getMetaRow('meta') === null) throw new Error('存储文件不存在');
      str = this.#readMembersJson();
    } else if (r.kind === 'messages') {
      if (this.#getMetaRow('meta') === null) throw new Error('存储文件不存在');
      if (this.cache?.messagesLoaded) {
        str = JSON.stringify(this.cache.messages) + '\n';
      } else {
        const rows = this.db
          .select({ payload: roomMessages.payload })
          .from(roomMessages)
          .orderBy(asc(roomMessages.msgId))
          .all();
        if (this.cache) {
          this.cache.setMessagesFromRows(rows);
        }
        str = '[' + rows.map((x) => x.payload).join(',') + ']\n';
      }
    } else if (r.kind === 'session') {
      if (this.cache && this.cache.sessions.has(r.memberId)) {
        str = this.cache.sessions.get(r.memberId);
      } else {
        const row = this.db
          .select({ payload: roomSessions.payload })
          .from(roomSessions)
          .where(eq(roomSessions.memberId, r.memberId))
          .get();
        str = row ? row.payload : null;
        if (this.cache) this.cache.sessions.set(r.memberId, str);
      }
    } else if (r.kind === 'attachment') {
      const row = this.db
        .select({ bytes: roomAttachments.bytes, size: roomAttachments.size, storageBackend: roomAttachments.storageBackend })
        .from(roomAttachments)
        .where(eq(roomAttachments.storedName, r.storedName))
        .get();
      if (!row) throw new Error('存储文件不存在');
      if (row.bytes != null) {
        buf = Buffer.isBuffer(row.bytes) ? row.bytes : Buffer.from(row.bytes);
      } else {
        const chunks = this.db
          .select({ bytes: roomAttachmentChunks.bytes })
          .from(roomAttachmentChunks)
          .where(eq(roomAttachmentChunks.storedName, r.storedName))
          .orderBy(asc(roomAttachmentChunks.part))
          .all();
        if (chunks.length > 0) {
          buf = Buffer.concat(chunks.map((c) => (Buffer.isBuffer(c.bytes) ? c.bytes : Buffer.from(c.bytes))));
        } else if (row.storageBackend === 'sqlite' && row.size === 0) {
          buf = Buffer.alloc(0);
        } else {
          throw new Error('存储文件不存在');
        }
      }
    }

    if (buf === null && str === null) throw new Error('存储文件不存在');
    if (buf === null) buf = Buffer.from(str, 'utf8');
    if (encoding === 'utf8' || encoding === 'utf-8') {
      return str !== null ? str : buf.toString('utf8');
    }
    return encoding ? buf.toString(encoding) : buf;
  }

  readJsonReadOnly(name, fallback) {
    try {
      const r = this.#parseRoute(name);
      if (r.kind === 'state') return this.#readState() ?? fallback;
      if (r.kind === 'messages') {
        if (this.#getMetaRow('meta') === null) return fallback;
        if (this.cache?.messagesLoaded) {
          return this.cache.messages.slice();
        }
        const rows = this.db
          .select({ payload: roomMessages.payload })
          .from(roomMessages)
          .orderBy(asc(roomMessages.msgId))
          .all();
        if (this.cache && this.cache.setMessagesFromRows(rows)) {
          return this.cache.messages.slice();
        }
        return rows.map((x) => JSON.parse(x.payload));
      }
      const raw = this.readFileSync(name, 'utf8');
      if (!raw || !raw.trim()) return fallback;
      return JSON.parse(raw);
    } catch (error) {
      // Never convert an operational database error into an empty room.
      if (error?.message === '存储文件不存在' || error instanceof SyntaxError) return fallback;
      throw error;
    }
  }

  writeFileSync(name, input) {
    const r = this.#parseRoute(name);
    const isStr = typeof input === 'string';
    const text = isStr ? input : Buffer.from(input).toString('utf8');

    if (r.kind === 'accounts') {
      // Accounts are owned by global HubRoomDO; keep snapshot updated in memory only.
      try {
        const parsed = JSON.parse(text);
        const list = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.accounts) ? parsed.accounts : null);
        if (list) this.accountsSnapshot = list;
      } catch { /* ignore */ }
      return;
    }
    if (r.kind === 'meta') {
      this.#putMetaRow('meta', text);
      this.#markChanged(r.key);
      return;
    }
    if (r.kind === 'state') {
      this.#writeState(JSON.parse(text));
      this.#markChanged(r.key);
      return;
    }
    if (r.kind === 'members') {
      const parsed = JSON.parse(text);
      if (this.#writeMembersArray(parsed)) this.#markChanged(r.key);
      return;
    }
    if (r.kind === 'messages') {
      const parsed = JSON.parse(text);
      if (!Array.isArray(parsed)) return;
      this.db.delete(roomMessages).run();
      const cachedRows = [];
      for (const msg of parsed) {
        if (!msg || typeof msg !== 'object') continue;
        const msgId = Number(msg.id);
        if (!Number.isFinite(msgId)) continue;
        const payload = JSON.stringify(msg);
        this.db
          .insert(roomMessages)
          .values({
            msgId,
            type: String(msg.type || 'chat'),
            blockerStatus: msg.blockerStatus ? String(msg.blockerStatus) : null,
            trackId: msg.trackId ? String(msg.trackId) : null,
            memberId: msg.memberId ? String(msg.memberId) : null,
            clientMessageId: msg.clientMessageId ? String(msg.clientMessageId) : null,
            payload,
            createdAt: String(msg.createdAt || new Date().toISOString()),
          })
          .run();
        cachedRows.push(payload);
      }
      if (this.cache) {
        this.cacheTouched = true;
        this.cache.setMessagesFromRows(cachedRows);
      }
      this.fullMessagesRewritten = true;
      this.#markChanged(r.key);
      return;
    }
    if (r.kind === 'session') {
      const now = new Date().toISOString();
      this.db
        .insert(roomSessions)
        .values({ memberId: r.memberId, payload: text, updatedAt: now })
        .onConflictDoUpdate({
          target: roomSessions.memberId,
          set: { payload: text, updatedAt: now },
        })
        .run();
      if (this.cache) this.cache.sessions.set(r.memberId, text);
      this.#markChanged(r.key);
      return;
    }
    if (r.kind === 'attachment') {
      const staged = this.stagedR2ByName.get(r.storedName) || null;
      const buf = isStr ? Buffer.from(input, 'utf8') : Buffer.from(input);
      const digest = staged?.digest || createHash('sha256').update(buf).digest('hex');
      const now = new Date().toISOString();
      const attId = staged?.attachmentId || r.storedName.split('_')[0] || r.storedName;
      const backend = staged?.storageBackend || 'sqlite';
      const record = {
        storedName: r.storedName,
        attachmentId: String(attId),
        name: staged?.name || r.storedName,
        mimeType: staged?.mimeType || null,
        size: staged?.size ?? buf.byteLength,
        digest,
        storageBackend: backend,
        r2Key: staged?.r2Key || null,
        bytes: null, // Stored in 256 KiB room_attachment_chunks to respect DO SQLite 2 MB row limit
        createdAt: now,
      };
      this.db
        .insert(roomAttachments)
        .values(record)
        .onConflictDoUpdate({
          target: roomAttachments.storedName,
          set: {
            attachmentId: record.attachmentId,
            name: record.name,
            mimeType: record.mimeType,
            size: record.size,
            digest: record.digest,
            storageBackend: record.storageBackend,
            r2Key: record.r2Key,
            bytes: null,
            createdAt: record.createdAt,
          },
        })
        .run();
      this.db.delete(roomAttachmentChunks).where(eq(roomAttachmentChunks.storedName, r.storedName)).run();
      if (backend === 'sqlite' && buf.byteLength > 0) {
        for (let offset = 0, part = 0; offset < buf.byteLength; offset += ATTACHMENT_CHUNK_BYTES, part += 1) {
          const slice = buf.subarray(offset, offset + ATTACHMENT_CHUNK_BYTES);
          const ab = slice.buffer.slice(slice.byteOffset, slice.byteOffset + slice.byteLength);
          this.db
            .insert(roomAttachmentChunks)
            .values({
              storedName: r.storedName,
              part,
              bytes: ab,
            })
            .run();
        }
      }
      if (this.cache && this.cache.attachmentNames !== undefined) {
        this.cache.attachmentNames.add(r.storedName);
      }
      this.writtenAttachments.add(r.storedName);
      this.#markChanged(r.key);
      return;
    }
  }

  writeJsonAtomic(name, data) {
    const r = this.#parseRoute(name);
    if (r.kind === 'state') {
      this.#writeState(data);
      this.#markChanged(r.key);
      return;
    }
    if (r.kind === 'members') {
      if (this.#writeMembersArray(data)) this.#markChanged(r.key);
      return;
    }
    const compact = r.kind === 'messages';
    this.writeFileSync(name, (compact ? JSON.stringify(data) : JSON.stringify(data, null, 2)) + '\n');
  }

  rmSync(name) {
    const r = this.#parseRoute(name);
    if (r.kind === 'group_dir') {
      this.db.delete(roomMeta).run();
      this.db.delete(roomReadReceipts).run();
      this.db.delete(roomMembers).run();
      this.db.delete(roomMessages).run();
      this.db.delete(roomAttachmentChunks).run();
      this.db.delete(roomAttachments).run();
      this.db.delete(roomSessions).run();
      if (this.cache) this.cache.clear();
      this.#markChanged(r.key);
    } else if (r.kind === 'session') {
      this.db.delete(roomSessions).where(eq(roomSessions.memberId, r.memberId)).run();
      if (this.cache) this.cache.sessions.set(r.memberId, null);
      this.#markChanged(r.key);
    } else if (r.kind === 'attachment') {
      this.db.delete(roomAttachmentChunks).where(eq(roomAttachmentChunks.storedName, r.storedName)).run();
      this.db.delete(roomAttachments).where(eq(roomAttachments.storedName, r.storedName)).run();
      if (this.cache && this.cache.attachmentNames !== undefined) {
        this.cache.attachmentNames.delete(r.storedName);
      }
      this.#markChanged(r.key);
    }
  }

  // ===== Indexed O(1) Message Operations (consumed directly by hub-core.js!) =====

  upsertGroupMessages(groupId, msgs) {
    if (groupId !== this.groupId || !Array.isArray(msgs) || msgs.length === 0) return;
    for (const msg of msgs) {
      if (!msg || typeof msg !== 'object') continue;
      const msgId = Number(msg.id);
      if (!Number.isFinite(msgId)) continue;
      const payload = JSON.stringify(msg);
      const row = {
        msgId,
        type: String(msg.type || 'chat'),
        blockerStatus: msg.blockerStatus ? String(msg.blockerStatus) : null,
        trackId: msg.trackId ? String(msg.trackId) : null,
        memberId: msg.memberId ? String(msg.memberId) : null,
        clientMessageId: msg.clientMessageId ? String(msg.clientMessageId) : null,
        payload,
        createdAt: String(msg.createdAt || new Date().toISOString()),
      };
      this.db
        .insert(roomMessages)
        .values(row)
        .onConflictDoUpdate({
          target: roomMessages.msgId,
          set: {
            type: row.type,
            blockerStatus: row.blockerStatus,
            trackId: row.trackId,
            memberId: row.memberId,
            clientMessageId: row.clientMessageId,
            payload: row.payload,
          },
        })
        .run();
    }
    if (this.cache) {
      this.cacheTouched = true;
      this.cache.upsertMessages(msgs);
    }
    this.upsertedMessages.push(...msgs);
    this.#markChanged(`data/groups/${groupId}/messages.json`);
  }

  queryGroupMessagesPage(groupId, { limit = 0, afterId = 0, beforeId = 0, includeCount = true, trackId = null, tailOnly = false, scanSize = 0 } = {}) {
    if (groupId !== this.groupId) {
      return { messages: [], hasMoreMessages: false, totalMessageCount: 0, latestMessageId: 0, oldestMessageId: null };
    }
    const cachedScan = scanSize && afterId > 0 && this.cache?.messages?.length
      && afterId >= this.cache.messages[0].id - 1 && !includeCount && !beforeId;
    if (trackId || tailOnly || (scanSize && !cachedScan)) {
      const scope = (track) => track === null ? isNull(roomMessages.trackId)
        : track ? eq(roomMessages.trackId, track) : undefined;
      return readMessageWindow({ limit, afterId, beforeId, includeCount, trackId, tailOnly, scanSize }, {
        latest: () => this.getGroupLatestMessageId(groupId),
        count: (track) => Number(this.db.select({ n: sql`COUNT(*)` }).from(roomMessages).where(scope(track)).get()?.n || 0),
        query: ({ after, before, track, ascending, take }) => {
          const q = this.db.select({ payload: roomMessages.payload }).from(roomMessages)
            .where(and(scope(track), after ? gt(roomMessages.msgId, after) : undefined,
              before ? lt(roomMessages.msgId, before) : undefined))
            .orderBy(ascending ? asc(roomMessages.msgId) : desc(roomMessages.msgId));
          return take ? q.limit(take).all() : q.all();
        },
      });
    }
    const tail = this.cache?.messages;
    if (!includeCount && afterId > 0) {
      // Check the rightmost PK first. A resumed listener at the current
      // cursor needs neither a second empty range query nor a guessed ID.
      const latestMessageId = this.getGroupLatestMessageId(groupId);
      if (afterId >= latestMessageId) {
        return { messages: [], hasMoreMessages: false, totalMessageCount: 0, latestMessageId, oldestMessageId: null };
      }
    }
    const covered = !includeCount && tail?.length && !beforeId && (
      afterId > 0 ? afterId >= tail[0].id - 1 : limit > 0 && limit < tail.length
    );
    if (this.cache?.messagesLoaded || covered) {
      const all = this.cache.messages;
      const totalMessageCount = this.cache.messagesLoaded ? all.length : 0;
      const latestMessageId = this.cache.latestId;
      let messages = [];
      let hasMoreMessages = false;
      if (afterId > 0) {
        const afterNum = Number(afterId);
        if (afterNum < latestMessageId) {
          messages = all.filter((m) => Number(m.id) > afterNum);
          if (scanSize > 0 && messages.length > scanSize) {
            messages = messages.slice(0, scanSize);
            hasMoreMessages = true;
          }
        }
      } else if (beforeId > 0) {
        const lim = Math.max(1, Math.min(500, Number(limit) || 60));
        const beforeNum = Number(beforeId);
        const older = all.filter((m) => Number(m.id) < beforeNum);
        hasMoreMessages = older.length > lim;
        messages = older.slice(-lim);
      } else if (limit > 0) {
        const lim = Math.max(1, Math.min(500, Number(limit)));
        hasMoreMessages = all.length > lim;
        messages = all.slice(-lim);
      } else {
        messages = all.slice();
      }
      return {
        messages,
        hasMoreMessages,
        totalMessageCount,
        latestMessageId,
        oldestMessageId: messages.length > 0 ? messages[0].id : null,
      };
    }

    let totalMessageCount = 0;
    let latestMessageId = 0;
    if (includeCount) {
      const stats = this.db
        .select({
          count: sql`COUNT(*)`,
          latest: sql`COALESCE(MAX(${roomMessages.msgId}), 0)`,
        })
        .from(roomMessages)
        .get();
      totalMessageCount = Number(stats?.count || 0);
      latestMessageId = Number(stats?.latest || 0);
    } else if (afterId <= 0) {
      latestMessageId = this.getGroupLatestMessageId(groupId);
    }

    let messages = [];
    let hasMoreMessages = false;

    if (afterId > 0) {
      const rows = this.db
        .select({ payload: roomMessages.payload })
        .from(roomMessages)
        .where(gt(roomMessages.msgId, Number(afterId)))
        .orderBy(asc(roomMessages.msgId))
        .all();
      messages = rows.map((r) => JSON.parse(r.payload));
      if (!includeCount) {
        latestMessageId = messages.length > 0 ? Number(messages[messages.length - 1].id) : this.getGroupLatestMessageId(groupId);
      }
    } else if (beforeId > 0) {
      const lim = Math.max(1, Math.min(500, Number(limit) || 60));
      const rows = this.db
        .select({ payload: roomMessages.payload })
        .from(roomMessages)
        .where(lt(roomMessages.msgId, Number(beforeId)))
        .orderBy(desc(roomMessages.msgId))
        .limit(lim + 1)
        .all();
      hasMoreMessages = rows.length > lim;
      messages = rows.slice(0, lim).reverse().map((r) => JSON.parse(r.payload));
    } else if (limit > 0) {
      const lim = Math.max(1, Math.min(500, Number(limit)));
      const rows = this.db
        .select({ payload: roomMessages.payload })
        .from(roomMessages)
        .orderBy(desc(roomMessages.msgId))
        .limit(lim + 1)
        .all();
      hasMoreMessages = rows.length > lim;
      // Keep the extra row fetched for hasMoreMessages. Without the sentinel
      // the exact same latest page is queried on every refresh after a cold wake.
      const newest = rows.reverse().map((r) => JSON.parse(r.payload));
      if (this.cache) {
        this.cache.rememberPage(newest);
        if (!hasMoreMessages && this.cache.messages.length === newest.length) {
          this.cache.messagesLoaded = true;
          this.cache.latestId = latestMessageId;
        }
      }
      messages = hasMoreMessages ? newest.slice(1) : newest;
    } else {
      const rows = this.db
        .select({ payload: roomMessages.payload })
        .from(roomMessages)
        .orderBy(asc(roomMessages.msgId))
        .all();
      messages = rows.map((r) => JSON.parse(r.payload));
      if (!includeCount) {
        totalMessageCount = messages.length;
        latestMessageId = messages.length > 0 ? Number(messages[messages.length - 1].id || 0) : 0;
      }
    }

    if (this.cache && beforeId <= 0 && (afterId > 0 || !limit) && messages.length) this.cache.rememberPage(messages);
    return {
      messages,
      hasMoreMessages,
      totalMessageCount,
      latestMessageId,
      oldestMessageId: messages.length > 0 ? messages[0].id : null,
    };
  }

  queryGroupOpenBlockers(groupId) {
    if (groupId !== this.groupId) return [];
    // Cold reads use the non-chat index.
    if (this.cache?.openBlockersLoaded) {
      return this.cache.openBlockers.slice();
    }
    const rows = this.db
      .select({ payload: roomMessages.payload })
      .from(roomMessages)
      .where(and(ROOM_EVENT, eq(roomMessages.type, 'blocker'), eq(roomMessages.blockerStatus, 'open')))
      .orderBy(asc(roomMessages.msgId))
      .all();
    const blockers = rows.map((r) => JSON.parse(r.payload));
    if (this.cache) {
      this.cache.openBlockers = blockers;
      this.cache.openBlockersLoaded = true;
    }
    return blockers.slice();
  }

  /**
   * Indexed timeline-only query for `buildGroupOverview`: reads ONLY deliverable/review/blocker/decision
   * rows via `idx_room_messages_events` instead of full-scanning thousands of chat messages.
   */
  queryGroupTimelineMessages(groupId) {
    if (groupId !== this.groupId) return [];
    const TYPES = ['deliverable', 'review_pass', 'review_reject', 'blocker', 'decision'];
    if (this.cache?.messagesLoaded) {
      const set = new Set(TYPES);
      return this.cache.messages.filter((m) => m && set.has(m.type));
    }
    const rows = this.db
      .select({ payload: roomMessages.payload })
      .from(roomMessages)
      .where(and(ROOM_EVENT, inArray(roomMessages.type, TYPES)))
      .orderBy(asc(roomMessages.msgId))
      .all();
    return rows.map((r) => JSON.parse(r.payload));
  }

  queryGroupRecentBlockersBefore(groupId, afterId, windowSize = 120) {
    if (groupId !== this.groupId) return [];
    const floorId = Math.max(0, this.getGroupLatestMessageId(groupId) - windowSize);
    if (afterId <= floorId) return [];
    if (this.cache?.messagesLoaded || this.cache?.messages[0]?.id <= floorId + 1) {
      return this.cache.messages.filter(
        (m) => m.type === 'blocker' && m.id <= afterId && m.id > floorId,
      );
    }
    const rows = this.db
      .select({ payload: roomMessages.payload })
      .from(roomMessages)
      .where(
        and(
          ROOM_EVENT,
          eq(roomMessages.type, 'blocker'),
          // Constrain the middle column of (type, blocker_status, rowid).
          // Otherwise SQLite visits every historical blocker on each poll.
          inArray(roomMessages.blockerStatus, ['open', 'resolved']),
          lte(roomMessages.msgId, Number(afterId)),
          gt(roomMessages.msgId, floorId),
        ),
      )
      .orderBy(asc(roomMessages.msgId))
      .all();
    return rows.map((r) => JSON.parse(r.payload));
  }

  /**
   * Indexed lookup via `idx_room_messages_client_key` for idempotent `sendMessage` dedup.
   */
  findMessageByClientMessageId(groupId, memberId, clientMessageId) {
    if (groupId !== this.groupId || !clientMessageId) return null;
    if (this.cache?.messagesLoaded) {
      for (let i = this.cache.messages.length - 1; i >= 0; i--) {
        const m = this.cache.messages[i];
        if (m && m.memberId === memberId && m.clientMessageId === clientMessageId) return m;
      }
      return null;
    }
    const row = this.db
      .select({ payload: roomMessages.payload })
      .from(roomMessages)
      .where(and(eq(roomMessages.clientMessageId, String(clientMessageId)), eq(roomMessages.memberId, String(memberId))))
      .get();
    return row ? JSON.parse(row.payload) : null;
  }

  /**
   * Primary-key O(1) single-message lookup (1 row read on cold DO, 0 on warm RAM cache).
   */
  getGroupMessageById(groupId, msgId) {
    if (groupId !== this.groupId) return null;
    const idNum = Number(msgId);
    if (!Number.isSafeInteger(idNum) || idNum <= 0) return null;
    const index = this.cache?.msgIndexById.get(idNum);
    if (index !== undefined) return this.cache.messages[index];
    if (this.cache?.messagesLoaded) return null;
    const row = this.db
      .select({ payload: roomMessages.payload })
      .from(roomMessages)
      .where(eq(roomMessages.msgId, idNum))
      .get();
    return row ? JSON.parse(row.payload) : null;
  }

  /**
   * Rightmost B-tree leaf O(1) latest message ID lookup (1 row read on cold DO, 0 on warm RAM cache).
   */
  getGroupLatestMessageId(groupId) {
    if (groupId !== this.groupId) return 0;
    if (this.cache?.latestId !== undefined) return this.cache.latestId;
    const row = this.db
      .select({ latest: roomMessages.msgId })
      .from(roomMessages)
      .orderBy(desc(roomMessages.msgId))
      .limit(1)
      .get();
    const latest = Number(row?.latest || 0);
    if (this.cache) this.cache.latestId = latest;
    return latest;
  }

  /**
   * Indexed O(1) lookup via `idx_room_members_account` for human member lookup by accountId.
   */
  findMemberByAccountId(groupId, accountId) {
    if (groupId !== this.groupId || !accountId) return null;
    const row = this.db
      .select({ payload: roomMembers.payload })
      .from(roomMembers)
      .where(eq(roomMembers.accountId, String(accountId)))
      .get();
    return row ? JSON.parse(row.payload) : null;
  }
}
