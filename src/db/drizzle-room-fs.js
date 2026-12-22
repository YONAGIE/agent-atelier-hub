import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { and, asc, desc, eq, gt, lt, lte, sql } from 'drizzle-orm';
import {
  roomAttachmentChunks,
  roomAttachments,
  roomMembers,
  roomMessages,
  roomMeta,
  roomSessions,
} from './room-schema.js';
import { ATTACHMENT_CHUNK_BYTES } from '../storage/attachments.js';

const GROUP_PREFIX_RE = /^data\/groups\/([^/]+)(?:\/(.*))?$/;

/**
 * Drizzle ORM-backed per-group repository that implements the minimal synchronous storage surface
 * required by `hub-core.js`, replacing the legacy monolithic `SqlFiles` chunked filesystem inside
 * each isolated `GroupRoomDO`.
 *
 * Every read/write directly queries native Drizzle relational tables:
 *   - `room_meta` (`meta`, `state`)
 *   - `room_members` (1 row per member)
 *   - `room_messages` (1 indexed row per message, O(1) upsert + indexed paging + blocker index)
 *   - `room_attachments` (metadata + R2 pointer or SQLite blob fallback)
 *   - `room_sessions` (1 row per member session history)
 */
export class DrizzleRoomFs {
  constructor({ db, groupId, accountsSnapshot = [], stagedR2ByName = null, onMutation = null }) {
    this.db = db;
    this.groupId = groupId;
    this.accountsSnapshot = Array.isArray(accountsSnapshot) ? accountsSnapshot : [];
    this.stagedR2ByName = stagedR2ByName || new Map();
    this.onMutation = onMutation;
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
    const row = this.db.select().from(roomMeta).where(eq(roomMeta.key, metaKey)).get();
    return row ? row.value : null;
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
  }

  #readMembersArray() {
    const rows = this.db.select({ payload: roomMembers.payload }).from(roomMembers).all();
    return rows.map((r) => JSON.parse(r.payload));
  }

  #writeMembersArray(members) {
    const now = new Date().toISOString();
    const list = Array.isArray(members) ? members : [];
    this.db.delete(roomMembers).run();
    for (const m of list) {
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

  mkdirSync() {}

  existsSync(name) {
    const r = this.#parseRoute(name);
    if (r.kind === 'accounts') return this.accountsSnapshot.length > 0;
    if (r.kind === 'groups_dir') return true;
    if (r.kind === 'group_dir') return this.#getMetaRow('meta') !== null;
    if (r.kind === 'meta') return this.#getMetaRow('meta') !== null;
    if (r.kind === 'state') return this.#getMetaRow('state') !== null;
    if (r.kind === 'members') return this.#getMetaRow('meta') !== null;
    if (r.kind === 'messages') return this.#getMetaRow('meta') !== null;
    if (r.kind === 'sessions_dir' || r.kind === 'attachments_dir') return this.#getMetaRow('meta') !== null;
    if (r.kind === 'session') {
      return Boolean(
        this.db.select({ id: roomSessions.memberId }).from(roomSessions).where(eq(roomSessions.memberId, r.memberId)).get(),
      );
    }
    if (r.kind === 'attachment') {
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
      str = this.#getMetaRow('state');
    } else if (r.kind === 'members') {
      if (this.#getMetaRow('meta') === null) throw new Error('存储文件不存在');
      str = JSON.stringify(this.#readMembersArray()) + '\n';
    } else if (r.kind === 'messages') {
      if (this.#getMetaRow('meta') === null) throw new Error('存储文件不存在');
      const rows = this.db
        .select({ payload: roomMessages.payload })
        .from(roomMessages)
        .orderBy(asc(roomMessages.msgId))
        .all();
      str = '[' + rows.map((x) => x.payload).join(',') + ']\n';
    } else if (r.kind === 'session') {
      const row = this.db
        .select({ payload: roomSessions.payload })
        .from(roomSessions)
        .where(eq(roomSessions.memberId, r.memberId))
        .get();
      str = row ? row.payload : null;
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
      const raw = this.readFileSync(name, 'utf8');
      if (!raw || !raw.trim()) return fallback;
      return JSON.parse(raw);
    } catch {
      return fallback;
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
      this.#putMetaRow('state', text);
      this.#markChanged(r.key);
      return;
    }
    if (r.kind === 'members') {
      const parsed = JSON.parse(text);
      this.#writeMembersArray(parsed);
      this.#markChanged(r.key);
      return;
    }
    if (r.kind === 'messages') {
      const parsed = JSON.parse(text);
      if (!Array.isArray(parsed)) return;
      this.db.delete(roomMessages).run();
      for (const msg of parsed) {
        if (!msg || typeof msg !== 'object') continue;
        const msgId = Number(msg.id);
        if (!Number.isFinite(msgId)) continue;
        this.db
          .insert(roomMessages)
          .values({
            msgId,
            type: String(msg.type || 'chat'),
            blockerStatus: msg.blockerStatus ? String(msg.blockerStatus) : null,
            trackId: msg.trackId ? String(msg.trackId) : null,
            memberId: msg.memberId ? String(msg.memberId) : null,
            clientMessageId: msg.clientMessageId ? String(msg.clientMessageId) : null,
            payload: JSON.stringify(msg),
            createdAt: String(msg.createdAt || new Date().toISOString()),
          })
          .run();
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
      this.writtenAttachments.add(r.storedName);
      this.#markChanged(r.key);
      return;
    }
  }

  writeJsonAtomic(name, data) {
    const compact = typeof name === 'string' && name.endsWith('/messages.json');
    this.writeFileSync(name, (compact ? JSON.stringify(data) : JSON.stringify(data, null, 2)) + '\n');
  }

  rmSync(name) {
    const r = this.#parseRoute(name);
    if (r.kind === 'group_dir') {
      this.db.delete(roomMeta).run();
      this.db.delete(roomMembers).run();
      this.db.delete(roomMessages).run();
      this.db.delete(roomAttachmentChunks).run();
      this.db.delete(roomAttachments).run();
      this.db.delete(roomSessions).run();
      this.#markChanged(r.key);
    } else if (r.kind === 'session') {
      this.db.delete(roomSessions).where(eq(roomSessions.memberId, r.memberId)).run();
      this.#markChanged(r.key);
    } else if (r.kind === 'attachment') {
      this.db.delete(roomAttachmentChunks).where(eq(roomAttachmentChunks.storedName, r.storedName)).run();
      this.db.delete(roomAttachments).where(eq(roomAttachments.storedName, r.storedName)).run();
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
    this.upsertedMessages.push(...msgs);
    this.#markChanged(`data/groups/${groupId}/messages.json`);
  }

  queryGroupMessagesPage(groupId, { limit = 0, afterId = 0, beforeId = 0 } = {}) {
    if (groupId !== this.groupId) {
      return { messages: [], hasMoreMessages: false, totalMessageCount: 0, latestMessageId: 0, oldestMessageId: null };
    }
    const stats = this.db
      .select({
        count: sql`COUNT(*)`,
        latest: sql`COALESCE(MAX(${roomMessages.msgId}), 0)`,
      })
      .from(roomMessages)
      .get();
    const totalMessageCount = Number(stats?.count || 0);
    const latestMessageId = Number(stats?.latest || 0);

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
      messages = rows.slice(0, lim).reverse().map((r) => JSON.parse(r.payload));
    } else {
      const rows = this.db
        .select({ payload: roomMessages.payload })
        .from(roomMessages)
        .orderBy(asc(roomMessages.msgId))
        .all();
      messages = rows.map((r) => JSON.parse(r.payload));
    }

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
    const rows = this.db
      .select({ payload: roomMessages.payload })
      .from(roomMessages)
      .where(and(eq(roomMessages.type, 'blocker'), eq(roomMessages.blockerStatus, 'open')))
      .orderBy(asc(roomMessages.msgId))
      .all();
    return rows.map((r) => JSON.parse(r.payload));
  }

  queryGroupRecentBlockersBefore(groupId, afterId, windowSize = 120) {
    if (groupId !== this.groupId) return [];
    const stats = this.db
      .select({ latest: sql`COALESCE(MAX(${roomMessages.msgId}), 0)` })
      .from(roomMessages)
      .get();
    const floorId = Math.max(0, Number(stats?.latest || 0) - windowSize);
    const rows = this.db
      .select({ payload: roomMessages.payload })
      .from(roomMessages)
      .where(
        and(
          eq(roomMessages.type, 'blocker'),
          lte(roomMessages.msgId, Number(afterId)),
          gt(roomMessages.msgId, floorId),
        ),
      )
      .orderBy(asc(roomMessages.msgId))
      .all();
    return rows.map((r) => JSON.parse(r.payload));
  }
}
