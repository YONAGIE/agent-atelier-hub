import { Buffer } from 'node:buffer';
import { readMessageWindow } from './db/message-pages.js';
import { queueMessageDays } from './storage/message-days.js';
import { createHash } from 'node:crypto';

const CHUNK_BYTES = 256 * 1024;
const MAX_CACHE_FILE_BYTES = 4 * 1024 * 1024;
const DEFAULT_CACHE_MAX_BYTES = 24 * 1024 * 1024;
const GROUP_MESSAGES_PATH_RE = /^data\/groups\/([^/]+)\/messages\.json$/;
const GROUP_META_PATH_RE = /^data\/groups\/([^/]+)\/meta\.json$/;
// Deploy the reader first with this disabled. Either setting reads both
// formats, including snapshots restored by another version of this Worker.
export const INLINE_WRITES = true;
const INLINE_LIMIT = 512 * 1024;

export function createFileCache({ maxBytes = DEFAULT_CACHE_MAX_BYTES } = {}) {
  const files = new Map();
  const dirs = new Map();
  const migratedGroups = new Set();
  const groupSummaries = new Map();
  const unreadByViewer = new Map();
  let totalBytes = 0;

  function removeFileKey(key) {
    const prev = files.get(key);
    if (!prev) return;
    totalBytes = Math.max(0, totalBytes - (prev.size || 0));
    files.delete(key);
  }

  function evictIfNeeded() {
    while (totalBytes > maxBytes && files.size > 0) {
      const oldestKey = files.keys().next().value;
      if (oldestKey === undefined) break;
      removeFileKey(oldestKey);
    }
  }

  return {
    files,
    dirs,
    migratedGroups,
    groupSummaries,
    unreadByViewer,
    invalidateUnread(groupId, earliestEdit = 0) {
      for (const [key, entry] of unreadByViewer) {
        if (key.startsWith(groupId + '/') && earliestEdit <= entry.latestId) unreadByViewer.delete(key);
      }
    },
    getTotalBytes: () => totalBytes,
    getFile(key) {
      const entry = files.get(key);
      if (!entry) return undefined;
      // Touch LRU order
      files.delete(key);
      files.set(key, entry);
      return entry;
    },
    setFile(key, entry) {
      removeFileKey(key);
      const size = entry.size || 0;
      if (size > MAX_CACHE_FILE_BYTES) return;
      files.set(key, entry);
      totalBytes += size;
      evictIfNeeded();
    },
    deleteFile: removeFileKey,
    deletePrefix(key) {
      unreadByViewer.clear();
      const prefix = key + '/';
      for (const k of [...files.keys()]) {
        if (k === key || k.startsWith(prefix)) removeFileKey(k);
      }
      if (key === 'data' || key === 'data/groups') {
        migratedGroups.clear();
        groupSummaries.clear();
      } else if (key.startsWith('data/groups/')) {
        const gid = key.slice('data/groups/'.length).split('/')[0];
        if (gid) {
          migratedGroups.delete(gid);
          groupSummaries.delete(gid);
        }
      }
      dirs.clear();
    },
    clearDirs() {
      dirs.clear();
    },
    clear() {
      unreadByViewer.clear();
      files.clear();
      dirs.clear();
      migratedGroups.clear();
      groupSummaries.clear();
      totalBytes = 0;
    },
  };
}

export function createSchema(sql, { splitPlane = false } = {}) {
  sql.exec(`
    CREATE TABLE IF NOT EXISTS files (
      scope TEXT NOT NULL, path TEXT NOT NULL, size INTEGER NOT NULL, digest TEXT NOT NULL,
      PRIMARY KEY (scope, path)
    );
    CREATE TABLE IF NOT EXISTS chunks (
      scope TEXT NOT NULL, path TEXT NOT NULL, part INTEGER NOT NULL, bytes BLOB NOT NULL,
      PRIMARY KEY (scope, path, part),
      FOREIGN KEY (scope, path) REFERENCES files(scope, path) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS pending (
      path TEXT PRIMARY KEY, digest TEXT NOT NULL, queued_at INTEGER NOT NULL,
      deleted INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS restore_files (path TEXT PRIMARY KEY, sha TEXT NOT NULL, size INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS owner_sessions (token TEXT PRIMARY KEY, expires_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS member_tokens (
      group_id TEXT NOT NULL, member_id TEXT NOT NULL, token TEXT NOT NULL,
      PRIMARY KEY (group_id, member_id)
    );
    CREATE TABLE IF NOT EXISTS login_attempts (
      address TEXT PRIMARY KEY, window_start INTEGER NOT NULL, attempts INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS invites (
      code TEXT PRIMARY KEY,
      group_id TEXT NOT NULL,
      track_id TEXT,
      roles TEXT NOT NULL,
      max_uses INTEGER NOT NULL,
      used_count INTEGER NOT NULL DEFAULT 0,
      expires_at INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      created_by TEXT NOT NULL DEFAULT 'owner',
      created_by_account_id TEXT,
      created_by_name TEXT,
      reconnect_member_id TEXT
    );
    CREATE TABLE IF NOT EXISTS human_passcodes (
      passcode_hash TEXT PRIMARY KEY,
      group_id TEXT NOT NULL,
      member_id TEXT NOT NULL,
      display_name TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS human_sessions (
      token TEXT PRIMARY KEY,
      group_id TEXT NOT NULL,
      member_id TEXT NOT NULL,
      expires_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS account_credentials (
      account_id TEXT PRIMARY KEY,
      password_hash TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS account_sessions (
      token TEXT PRIMARY KEY,
      account_id TEXT NOT NULL,
      role TEXT NOT NULL,
      expires_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS human_invite_cards (
      code TEXT PRIMARY KEY,
      group_id TEXT NOT NULL,
      is_group_admin INTEGER NOT NULL DEFAULT 0,
      max_uses INTEGER NOT NULL DEFAULT 1,
      used_count INTEGER NOT NULL DEFAULT 0,
      expires_at INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      created_by TEXT NOT NULL DEFAULT 'owner'
    );
    CREATE TABLE IF NOT EXISTS account_reset_codes (
      code_hash TEXT PRIMARY KEY,
      account_id TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      created_by TEXT NOT NULL DEFAULT 'owner'
    );
    CREATE TABLE IF NOT EXISTS group_messages (
      scope TEXT NOT NULL,
      group_id TEXT NOT NULL,
      msg_id INTEGER NOT NULL,
      type TEXT NOT NULL DEFAULT 'chat',
      blocker_status TEXT,
      track_id TEXT,
      member_id TEXT,
      payload TEXT NOT NULL,
      PRIMARY KEY (scope, group_id, msg_id)
    );
    CREATE INDEX IF NOT EXISTS idx_group_messages_blocker_only
      ON group_messages(scope, group_id, blocker_status, msg_id) WHERE type = 'blocker';
    DROP INDEX IF EXISTS idx_group_messages_blockers;
    -- Derived, never exported. Cache completed ranges only. Keep invalidation
    -- in the same SQLite transaction as edits, deletes and snapshot swaps.
    CREATE TABLE IF NOT EXISTS backup_message_pages (
      group_id TEXT NOT NULL, bucket INTEGER NOT NULL, payload BLOB NOT NULL,
      PRIMARY KEY(group_id, bucket)
    );
    CREATE TRIGGER IF NOT EXISTS invalidate_backup_insert AFTER INSERT ON group_messages
    WHEN NEW.scope = 'live' BEGIN
      DELETE FROM backup_message_pages WHERE group_id = NEW.group_id AND bucket = NEW.msg_id / 128;
    END;
    CREATE TRIGGER IF NOT EXISTS invalidate_backup_edit AFTER UPDATE OF payload ON group_messages
    WHEN NEW.scope = 'live' BEGIN
      DELETE FROM backup_message_pages WHERE group_id = NEW.group_id AND bucket = NEW.msg_id / 128;
    END;
    CREATE TRIGGER IF NOT EXISTS invalidate_backup_delete AFTER DELETE ON group_messages
    WHEN OLD.scope = 'live' BEGIN
      DELETE FROM backup_message_pages WHERE group_id = OLD.group_id AND bucket = OLD.msg_id / 128;
    END;
    CREATE TABLE IF NOT EXISTS group_unread_tails (
      scope TEXT NOT NULL, path TEXT NOT NULL, digest TEXT NOT NULL, items TEXT NOT NULL,
      PRIMARY KEY(scope, path),
      FOREIGN KEY(scope, path) REFERENCES files(scope, path) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_member_tokens_token
      ON member_tokens(token);
    CREATE TABLE IF NOT EXISTS group_index (
      scope TEXT NOT NULL,
      group_id TEXT NOT NULL,
      PRIMARY KEY (scope, group_id)
    );
  `);
  // All track-filtered history and membership reads go to the per-group
  // room when that binding exists. Keep the index for single-DO deployments.
  sql.exec(splitPlane ? 'DROP INDEX IF EXISTS idx_group_messages_track'
    : 'CREATE INDEX IF NOT EXISTS idx_group_messages_track ON group_messages(scope, group_id, track_id, msg_id)');
  try {
    sql.exec('ALTER TABLE files ADD COLUMN inline_bytes BLOB');
  } catch (error) {
    if (!/duplicate column/i.test(error.message)) throw error;
  }
  try {
    sql.exec("ALTER TABLE invites ADD COLUMN created_by TEXT NOT NULL DEFAULT 'owner'");
  } catch { /* column already exists */ }
  try {
    sql.exec('ALTER TABLE pending ADD COLUMN deleted INTEGER NOT NULL DEFAULT 0');
  } catch { /* column already exists */ }
  try {
    sql.exec('ALTER TABLE invites ADD COLUMN reconnect_member_id TEXT');
  } catch { /* column already exists */ }
  try {
    sql.exec('ALTER TABLE invites ADD COLUMN created_by_account_id TEXT');
  } catch { /* column already exists */ }
  try {
    sql.exec('ALTER TABLE invites ADD COLUMN created_by_name TEXT');
  } catch { /* column already exists */ }
}

export function first(sql, query, ...params) {
  return sql.exec(query, ...params).toArray()[0];
}

// A dirty path only needs one durable queue entry. Read the *current*
// version from files in the flush query, then compare it again in the
// same statement that retires the entry. Pending tombstones have no file.
export function acknowledgePending(sql, { path, digest, deleted }) {
  return Boolean(first(sql, `DELETE FROM pending
    WHERE path = ? AND deleted = ? AND
      COALESCE((SELECT f.digest FROM files f WHERE f.scope = 'live' AND f.path = pending.path), pending.digest) = ?
    RETURNING path`, path, deleted ? 1 : 0, digest));
}

export class SqlFiles {
  constructor(sql, scope, queue = true, cache = null) {
    this.sql = sql;
    this.scope = scope;
    this.queue = queue;
    this.cache = cache || null;
    this.inlineWrites = INLINE_WRITES;
  }

  path(name) {
    const key = name.replace(/^\//, '');
    if (!key.startsWith('data/') || key.split('/').some(part => !part || part === '.' || part === '..' || /[\\\0]/u.test(part))) {
      throw new Error('无效的存储路径');
    }
    return key;
  }

  mkdirSync() {}

  #markPending(path, digest, deleted = false) {
    if (!this.queue) return;
    this.sql.exec(`INSERT INTO pending(path, digest, queued_at, deleted) VALUES(?, ?, ?, ?)
      ON CONFLICT(path) DO UPDATE SET digest=excluded.digest, queued_at=excluded.queued_at, deleted=excluded.deleted
      WHERE pending.deleted <> excluded.deleted`, path, digest, Date.now(), deleted ? 1 : 0);
  }

  existsSync(name) {
    const key = this.path(name);
    const cached = this.cache?.getFile(key);
    if (cached !== undefined) return cached.exists;
    const exists = Boolean(first(this.sql, 'SELECT 1 FROM files WHERE scope = ? AND path = ?', this.scope, key));
    if (!exists && this.cache) {
      this.cache.setFile(key, { exists: false, size: 0 });
    }
    return exists;
  }

  readdirSync(name) {
    const prefix = this.path(name) + '/';
    const cachedDir = this.cache?.dirs.get(prefix);
    if (cachedDir) return [...cachedDir];
    if (prefix === 'data/groups/') {
      const idxRows = this.sql.exec('SELECT group_id FROM group_index WHERE scope = ? ORDER BY group_id', this.scope).toArray();
      if (idxRows.length > 0) {
        const list = idxRows.map((r) => r.group_id);
        this.cache?.dirs.set(prefix, list);
        return [...list];
      }
      // First-time lazy backfill of group_index from files (runs once per DO lifecycle for pre-existing deployments)
      const rows = this.sql.exec('SELECT path FROM files WHERE scope = ? AND path >= ? AND path < ?',
        this.scope, prefix, prefix.slice(0, -1) + '0').toArray();
      const children = new Set();
      for (const { path } of rows) children.add(path.slice(prefix.length).split('/')[0]);
      const list = [...children].sort();
      for (const gid of list) {
        this.sql.exec('INSERT OR IGNORE INTO group_index(scope, group_id) VALUES (?, ?)', this.scope, gid);
      }
      this.cache?.dirs.set(prefix, list);
      return [...list];
    }
    const rows = this.sql.exec('SELECT path FROM files WHERE scope = ? AND path >= ? AND path < ?',
      this.scope, prefix, prefix.slice(0, -1) + '0');
    const children = new Set();
    for (const { path } of rows) children.add(path.slice(prefix.length).split('/')[0]);
    const list = [...children].sort();
    this.cache?.dirs.set(prefix, list);
    return [...list];
  }

  #extractMessagesGroupId(key) {
    const m = GROUP_MESSAGES_PATH_RE.exec(key);
    return m ? m[1] : null;
  }

  #ensureMessagesMigrated(groupId) {
    if (this.cache?.migratedGroups?.has(groupId)) return;
    const key = `data/groups/${groupId}/messages.json`;
    // A cold native group needs one indexed miss. A partially imported group
    // still has chunks, even if newer native messages have already arrived.
    const rows = this.sql.exec('SELECT part, bytes FROM chunks WHERE scope = ? AND path = ? ORDER BY part', this.scope, key).toArray();
    if (rows.length) {
      const record = first(this.sql, 'SELECT size, digest FROM files WHERE scope = ? AND path = ?', this.scope, key);
      const chunks = rows.map(({ part, bytes }, index) => {
        if (part !== index) throw Error('旧版消息分块不完整，已保留原始数据');
        return bytes instanceof ArrayBuffer ? Buffer.from(bytes) : bytes;
      });
      const data = Buffer.concat(chunks);
      // gm: markers store an estimate including later native writes.
      if (!record || (!record.digest.startsWith('gm:') && data.length !== record.size)) {
        throw Error('旧版消息长度不符，已保留原始数据');
      }
      let parsed;
      try { parsed = JSON.parse(data.toString('utf8')); }
      catch { throw Error('旧版消息无法解析，已保留原始数据'); }
      if (!Array.isArray(parsed)) throw Error('旧版消息格式错误，已保留原始数据');
      const messages = new Map();
      for (const msg of parsed) {
        const id = Number(msg?.id);
        if (!Number.isFinite(id)) throw Error('旧版消息编号无效，已保留原始数据');
        messages.set(id, msg); // Keep the last legacy value per ID as before.
      }
      for (const [id, msg] of messages) {
        this.sql.exec(
          `INSERT INTO group_messages (scope, group_id, msg_id, type, blocker_status, track_id, member_id, payload)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(scope, group_id, msg_id) DO NOTHING`,
          this.scope, groupId, id, String(msg.type || 'chat'),
          msg.blockerStatus ? String(msg.blockerStatus) : null,
          msg.trackId ? String(msg.trackId) : null,
          msg.memberId ? String(msg.memberId) : null,
          JSON.stringify(msg),
        );
      }
      // A failed import must be retryable until every row is durable.
      this.sql.exec('DELETE FROM group_unread_tails WHERE scope = ? AND path = ?', this.scope, key);
      this.sql.exec('DELETE FROM chunks WHERE scope = ? AND path = ?', this.scope, key);
      this.cache?.deleteFile(key);
      this.cache?.groupSummaries?.delete(groupId);
      this.cache?.invalidateUnread?.(groupId);
    }
    this.cache?.migratedGroups?.add(groupId);
  }

  // Assemble a byte-identical messages.json from serialized pages. A small
  // edit should neither parse the entire chat nor read every historical row.
  readBackupFile(path, maxBytes) {
    const chunks = [];
    let size = 0;
    for (const piece of this.backupPieces(path)) {
      size += piece.byteLength;
      if (size > maxBytes) throw Object.assign(Error('备份需要分片'), { code: 'backup_oversize' });
      chunks.push(piece);
    }
    return chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, size);
  }

  *backupPieces(path) {
    const gid = this.#extractMessagesGroupId(path);
    if (!gid || this.scope !== 'live') {
      const row = first(this.sql, 'SELECT size, inline_bytes FROM files WHERE scope = ? AND path = ?', this.scope, path);
      if (!row) throw Error('备份源文件不存在');
      if (row.inline_bytes != null) { yield Buffer.from(row.inline_bytes); return; }
      let count = 0, next = 0;
      for (const { part, bytes } of this.sql.exec('SELECT part,bytes FROM chunks WHERE scope=? AND path=? ORDER BY part', this.scope, path)) {
        if (part !== next++) throw Error('备份源文件分块缺失');
        count += bytes.byteLength;
        yield Buffer.from(bytes);
      }
      if (count !== row.size) throw Error('备份源文件长度不符');
      return;
    }
    this.#ensureMessagesMigrated(gid);
    const head = first(this.sql, "SELECT msg_id FROM group_messages WHERE scope='live' AND group_id=? ORDER BY msg_id DESC LIMIT 1", gid);
    const last = Math.floor((head?.msg_id || 0) / 128);
    yield Buffer.from('[');
    let started = false;
    // Seek by actual IDs, never iterate a numeric gap in imported history.
    let next = first(this.sql, "SELECT msg_id FROM group_messages WHERE scope='live' AND group_id=? ORDER BY msg_id LIMIT 1", gid);
    while (next) {
      const bucket = Math.trunc(next.msg_id / 128);
      const upper = bucket < 0 ? bucket * 128 : (bucket + 1) * 128 - 1;
      if (!Number.isSafeInteger(upper) || upper < next.msg_id) throw Error('消息编号超出备份范围');
      const cached = bucket < last && first(this.sql, 'SELECT payload FROM backup_message_pages WHERE group_id=? AND bucket=?', gid, bucket);
      if (started) yield Buffer.from(',');
      started = true;
      if (cached) {
        yield Buffer.from(cached.payload);
      } else {
        const fragments = [];
        for (const row of this.sql.exec("SELECT payload FROM group_messages WHERE scope='live' AND group_id=? AND msg_id BETWEEN ? AND ? ORDER BY msg_id", gid, next.msg_id, upper)) {
          const bytes = Buffer.from(row.payload);
          if (fragments.length) fragments.push(Buffer.from(','));
          fragments.push(bytes);
        }
        const page = Buffer.concat(fragments);
        yield page;
        if (bucket < last && page.length <= 1024 * 1024) {
          this.sql.exec('INSERT INTO backup_message_pages(group_id,bucket,payload) VALUES(?,?,?)', gid, bucket, page);
        }
      }
      if (bucket >= last) break;
      next = first(this.sql, "SELECT msg_id FROM group_messages WHERE scope='live' AND group_id=? AND msg_id>? ORDER BY msg_id LIMIT 1", gid, upper);
    }
    yield Buffer.from(']\n');
  }

  #readNativeMessages(groupId) {
    this.#ensureMessagesMigrated(groupId);
    const key = `data/groups/${groupId}/messages.json`;
    const cached = this.cache?.getFile(key);
    if (cached?.exists && cached.hasJson && Array.isArray(cached.json)) {
      return cached;
    }
    const rows = this.sql.exec(
      'SELECT payload FROM group_messages WHERE scope = ? AND group_id = ? ORDER BY msg_id ASC',
      this.scope,
      groupId,
    ).toArray();
    if (rows.length === 0) {
      const existsRow = first(this.sql, 'SELECT digest FROM files WHERE scope = ? AND path = ?', this.scope, key);
      if (!existsRow) {
        this.cache?.setFile(key, { exists: false, size: 0 });
        return null;
      }
      const entry = { exists: true, json: [], hasJson: true, utf8: '[]\n', buf: Buffer.from('[]\n', 'utf8'), digest: existsRow.digest, size: 3 };
      this.cache?.setFile(key, entry);
      return entry;
    }
    const rawPayloads = rows.map((r) => r.payload);
    const utf8 = '[' + rawPayloads.join(',') + ']\n';
    const parsed = rawPayloads.map((p) => JSON.parse(p));
    const fileRow = first(this.sql, 'SELECT digest FROM files WHERE scope = ? AND path = ?', this.scope, key);
    const size = Buffer.byteLength(utf8, 'utf8');
    const entry = {
      exists: true,
      json: parsed,
      hasJson: true,
      utf8,
      buf: Buffer.from(utf8, 'utf8'),
      digest: fileRow?.digest || `gm:${parsed[parsed.length - 1]?.id || 0}:${parsed.length}`,
      size,
    };
    if (this.cache && size <= MAX_CACHE_FILE_BYTES) {
      this.cache.setFile(key, entry);
    }
    return entry;
  }

  // A bounded projection per group, shared across viewers and DO restarts.
  // It is derived, never exported and never used as a chat history.
  #unreadTailJson(messages) {
    const items = messages.map(({ id, memberId, senderName, type, mentions, mentionMemberIds,
      replyTo, createdAt, content }) => ({
      id, memberId, senderName, type, mentions, mentionMemberIds, createdAt,
      replyTo: replyTo?.memberId ? { memberId: replyTo.memberId } : undefined,
      // Legacy overlapping nicknames require the full mention text.
      content: mentions?.length ? content : String(content || '').replace(/\s+/g, ' ').trim().slice(0, 80),
    }));
    const json = JSON.stringify(items);
    return Buffer.byteLength(json) > 128 * 1024 ? null : json;
  }

  #saveUnreadTail(key, digest, messages) {
    const json = this.#unreadTailJson(messages);
    if (json === null) {
      this.sql.exec('DELETE FROM group_unread_tails WHERE scope = ? AND path = ?', this.scope, key);
      return;
    }
    this.sql.exec(`INSERT INTO group_unread_tails(scope,path,digest,items) VALUES(?,?,?,?)
      ON CONFLICT(scope,path) DO UPDATE SET digest=excluded.digest,items=excluded.items`,
      this.scope, key, digest, json);
  }

  getUnreadTail(groupId, afterId) {
    this.#ensureMessagesMigrated(groupId);
    const key = 'data/groups/' + groupId + '/messages.json';
    const row = first(this.sql, `SELECT f.digest, COALESCE(CAST(f.inline_bytes AS TEXT), t.items) AS items FROM files f
      LEFT JOIN group_unread_tails t ON f.scope=t.scope AND f.path=t.path AND f.digest=t.digest
      WHERE f.scope=? AND f.path=?`, this.scope, key);
    if (row?.items) return JSON.parse(row.items).filter(m => m.id > afterId);
    const { messages } = this.queryGroupMessagesPage(groupId, { afterId, limit: 100, tailOnly: true, includeCount: false });
    // Pre-upgrade groups: backfill only from a complete tail. Never persist a
    // partial viewer-specific slice that could hide another person's mentions.
    if (row && (messages.length === 100 || !afterId)) this.#saveUnreadTail(key, row.digest, messages);
    return messages;
  }

  upsertGroupMessages(groupId, msgs, { daily = false } = {}) {
    if (!groupId || !Array.isArray(msgs) || msgs.length === 0) return;
    this.#ensureMessagesMigrated(groupId);
    const key = `data/groups/${groupId}/messages.json`;
    const hadFile = this.existsSync(key);
    let maxMsgId = 0;
    let deltaBytes = 0;
    const written = [];
    for (const msg of msgs) {
      if (!msg || typeof msg !== 'object') continue;
      const msgId = Number(msg.id);
      if (!Number.isFinite(msgId)) continue;
      const payload = JSON.stringify(msg);
      deltaBytes += Buffer.byteLength(payload, 'utf8') + 1;
      if (msgId > maxMsgId) maxMsgId = msgId;
      this.sql.exec(
        `INSERT INTO group_messages (scope, group_id, msg_id, type, blocker_status, track_id, member_id, payload)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(scope, group_id, msg_id) DO UPDATE SET
           type = excluded.type,
           blocker_status = excluded.blocker_status,
           track_id = excluded.track_id,
           member_id = excluded.member_id,
           payload = excluded.payload`,
        this.scope,
        groupId,
        msgId,
        String(msg.type || 'chat'),
        msg.blockerStatus ? String(msg.blockerStatus) : null,
        msg.trackId ? String(msg.trackId) : null,
        msg.memberId ? String(msg.memberId) : null,
        payload,
      );
      written.push({ msgId, copy: JSON.parse(payload) });
    }
    if (written.length === 0) return;

    const markerDigest = `gm:${maxMsgId}:${crypto.randomUUID()}`;
    const prevFile = first(this.sql, `SELECT f.size, COALESCE(CAST(f.inline_bytes AS TEXT), t.items) AS items FROM files f
      LEFT JOIN group_unread_tails t ON f.scope=t.scope AND f.path=t.path AND f.digest=t.digest
      WHERE f.scope=? AND f.path=?`, this.scope, key);
    const approxSize = Math.max(2, Number(prevFile?.size || 0) + deltaBytes);
    // Native message bodies live in group_messages. Reuse the marker's
    // otherwise empty inline slot for the bounded unread projection.
    let inlineTail = null;
    if (prevFile?.items) {
      const tail = new Map(JSON.parse(prevFile.items).map(m => [Number(m.id), m]));
      for (const { msgId, copy } of written) tail.set(msgId, copy);
      const recent = [...tail.values()].sort((a,b) => a.id - b.id).slice(-100);
      if (this.inlineWrites) {
        const json = this.#unreadTailJson(recent);
        if (json) inlineTail = new TextEncoder().encode(json).buffer;
      } else {
        this.#saveUnreadTail(key, markerDigest, recent);
      }
    }
    this.sql.exec(
      `INSERT INTO files (scope, path, size, digest, inline_bytes) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(scope, path) DO UPDATE SET size = excluded.size, digest = excluded.digest,
         inline_bytes = excluded.inline_bytes`,
      this.scope, key, approxSize, markerDigest, inlineTail,
    );
    if (this.queue && daily) {
      queueMessageDays(this, groupId, written.map(entry => entry.copy));
    } else if (this.queue) {
      this.#markPending(key, markerDigest);
    }
    if (this.cache) {
      this.cache.groupSummaries?.delete(groupId);
      this.cache.invalidateUnread?.(groupId, written.reduce((min, entry) => Math.min(min, entry.msgId), Infinity));
      if (!hadFile) this.cache.clearDirs();
      const cached = this.cache.getFile(key);
      if (cached?.exists && cached.hasJson && Array.isArray(cached.json)) {
        const list = cached.json;
        for (const { msgId, copy } of written) {
          const last = list.length > 0 ? list[list.length - 1] : null;
          if (!last || msgId > last.id) {
            list.push(copy);
          } else {
            const idx = list.findIndex((m) => m.id === msgId);
            if (idx >= 0) list[idx] = copy;
            else {
              list.push(copy);
              list.sort((a, b) => a.id - b.id);
            }
          }
        }
        cached.buf = undefined;
        cached.utf8 = undefined;
        cached.digest = markerDigest;
        this.cache.setFile(key, { ...cached, size: approxSize });
      } else {
        this.cache.deleteFile(key);
      }
    }
  }

  queryGroupMessagesPage(groupId, { limit = 0, afterId = 0, beforeId = 0, includeCount = true, trackId = null, tailOnly = false, scanSize = 0 } = {}) {
    this.#ensureMessagesMigrated(groupId);
    if (trackId || tailOnly || scanSize) {
      const scopeFor = (track) => {
        const clause = track === null ? ' AND track_id IS NULL' : track ? ' AND track_id = ?' : '';
        const bindings = [this.scope, groupId];
        if (track) bindings.push(track);
        return { clause: ' WHERE scope = ? AND group_id = ?' + clause, bindings };
      };
      return readMessageWindow({ limit, afterId, beforeId, includeCount, trackId, tailOnly, scanSize }, {
        latest: () => this.getGroupLatestMessageId(groupId),
        count: (track) => {
          const { clause, bindings } = scopeFor(track);
          return Number(first(this.sql, 'SELECT COUNT(*) AS n FROM group_messages' + clause, ...bindings)?.n || 0);
        },
        query: ({ after, before, track, ascending, take }) => {
          const { clause, bindings } = scopeFor(track);
          let statement = 'SELECT payload FROM group_messages' + clause;
          if (after) { statement += ' AND msg_id > ?'; bindings.push(after); }
          if (before) { statement += ' AND msg_id < ?'; bindings.push(before); }
          statement += ascending ? ' ORDER BY msg_id ASC' : ' ORDER BY msg_id DESC';
          if (take) { statement += ' LIMIT ?'; bindings.push(take); }
          return this.sql.exec(statement, ...bindings).toArray();
        },
      });
    }
    const key = `data/groups/${groupId}/messages.json`;
    const cached = this.cache?.getFile(key);
    if (cached?.exists && cached.hasJson && Array.isArray(cached.json)) {
      const all = cached.json;
      const totalMessageCount = all.length;
      const latestMessageId = totalMessageCount > 0 ? Number(all[totalMessageCount - 1].id || 0) : 0;
      let messages = [];
      let hasMoreMessages = false;
      if (afterId > 0) {
        const afterNum = Number(afterId);
        if (afterNum < latestMessageId) messages = all.filter((m) => Number(m.id) > afterNum);
      } else if (beforeId > 0) {
        const lim = Math.max(1, Math.min(500, Number(limit) || 60));
        const older = all.filter((m) => Number(m.id) < Number(beforeId));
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
    if (!includeCount && afterId <= 0 && beforeId <= 0 && limit === 1) {
      const sum = this.cache?.groupSummaries?.get(groupId);
      if (sum && sum.latestChecked) {
        return {
          messages: sum.latestMsg ? [sum.latestMsg] : [],
          hasMoreMessages: sum.latestMessageId > 1,
          totalMessageCount: 0,
          latestMessageId: sum.latestMessageId,
          oldestMessageId: sum.latestMsg ? sum.latestMsg.id : null,
        };
      }
    }
    let totalMessageCount = 0;
    let latestMessageId = 0;
    if (includeCount) {
      const totalRow = first(
        this.sql,
        'SELECT COUNT(*) AS count, COALESCE(MAX(msg_id), 0) AS latest FROM group_messages WHERE scope = ? AND group_id = ?',
        this.scope,
        groupId,
      );
      totalMessageCount = Number(totalRow?.count || 0);
      latestMessageId = Number(totalRow?.latest || 0);
    } else if (afterId <= 0) {
      const maxRow = first(
        this.sql,
        'SELECT COALESCE(MAX(msg_id), 0) AS latest FROM group_messages WHERE scope = ? AND group_id = ?',
        this.scope,
        groupId,
      );
      latestMessageId = Number(maxRow?.latest || 0);
    }
    let messages = [];
    let hasMoreMessages = false;

    if (afterId > 0) {
      const rows = this.sql.exec(
        'SELECT payload FROM group_messages WHERE scope = ? AND group_id = ? AND msg_id > ? ORDER BY msg_id ASC',
        this.scope,
        groupId,
        Number(afterId),
      ).toArray();
      messages = rows.map((r) => JSON.parse(r.payload));
      if (!includeCount) {
        latestMessageId = messages.length > 0 ? Number(messages[messages.length - 1].id || afterId) : Number(afterId);
      }
    } else if (beforeId > 0) {
      const lim = Math.max(1, Math.min(500, Number(limit) || 60));
      const rows = this.sql.exec(
        'SELECT payload FROM group_messages WHERE scope = ? AND group_id = ? AND msg_id < ? ORDER BY msg_id DESC LIMIT ?',
        this.scope,
        groupId,
        Number(beforeId),
        lim + 1,
      ).toArray();
      hasMoreMessages = rows.length > lim;
      messages = rows.slice(0, lim).reverse().map((r) => JSON.parse(r.payload));
    } else if (limit > 0) {
      const lim = Math.max(1, Math.min(500, Number(limit)));
      const rows = this.sql.exec(
        'SELECT payload FROM group_messages WHERE scope = ? AND group_id = ? ORDER BY msg_id DESC LIMIT ?',
        this.scope,
        groupId,
        lim + 1,
      ).toArray();
      hasMoreMessages = rows.length > lim;
      messages = rows.slice(0, lim).reverse().map((r) => JSON.parse(r.payload));
    } else {
      const rows = this.sql.exec(
        'SELECT payload FROM group_messages WHERE scope = ? AND group_id = ? ORDER BY msg_id ASC',
        this.scope,
        groupId,
      ).toArray();
      messages = rows.map((r) => JSON.parse(r.payload));
      if (!includeCount) {
        totalMessageCount = messages.length;
        latestMessageId = messages.length > 0 ? Number(messages[messages.length - 1].id || 0) : 0;
      }
    }
    if (!includeCount && afterId <= 0 && beforeId <= 0 && limit === 1 && this.cache?.groupSummaries) {
      const prev = this.cache.groupSummaries.get(groupId) || {};
      this.cache.groupSummaries.set(groupId, {
        ...prev,
        latestChecked: true,
        latestMsg: messages.length > 0 ? messages[messages.length - 1] : null,
        latestMessageId,
      });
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
    this.#ensureMessagesMigrated(groupId);
    const key = `data/groups/${groupId}/messages.json`;
    const cached = this.cache?.getFile(key);
    if (cached?.exists && cached.hasJson && Array.isArray(cached.json)) {
      return cached.json.filter((m) => m && m.type === 'blocker' && m.blockerStatus === 'open');
    }
    const cachedSum = this.cache?.groupSummaries?.get(groupId);
    if (cachedSum?.openBlockers) {
      return cachedSum.openBlockers.slice();
    }
    const rows = this.sql.exec(
      "SELECT payload FROM group_messages WHERE scope = ? AND group_id = ? AND type = 'blocker' AND blocker_status = 'open' ORDER BY msg_id ASC",
      this.scope,
      groupId,
    ).toArray();
    const blockers = rows.map((r) => JSON.parse(r.payload));
    if (this.cache?.groupSummaries) {
      const prev = this.cache.groupSummaries.get(groupId) || {};
      this.cache.groupSummaries.set(groupId, { ...prev, openBlockers: blockers });
    }
    return blockers.slice();
  }

  queryGroupTimelineMessages(groupId) {
    this.#ensureMessagesMigrated(groupId);
    const TYPES = new Set(['deliverable', 'review_pass', 'review_reject', 'blocker', 'decision']);
    const key = `data/groups/${groupId}/messages.json`;
    const cached = this.cache?.getFile(key);
    if (cached?.exists && cached.hasJson && Array.isArray(cached.json)) {
      return cached.json.filter((m) => m && TYPES.has(m.type));
    }
    const rows = this.sql.exec(
      "SELECT payload FROM group_messages WHERE scope = ? AND group_id = ? AND type IN ('deliverable','review_pass','review_reject','blocker','decision') ORDER BY msg_id ASC",
      this.scope,
      groupId,
    ).toArray();
    return rows.map((r) => JSON.parse(r.payload));
  }

  getGroupMessageById(groupId, msgId) {
    this.#ensureMessagesMigrated(groupId);
    const idNum = Number(msgId);
    if (!Number.isSafeInteger(idNum) || idNum <= 0) return null;
    const key = `data/groups/${groupId}/messages.json`;
    const cached = this.cache?.getFile(key);
    if (cached?.exists && cached.hasJson && Array.isArray(cached.json)) {
      return cached.json.find((m) => Number(m?.id) === idNum) || null;
    }
    const row = first(
      this.sql,
      'SELECT payload FROM group_messages WHERE scope = ? AND group_id = ? AND msg_id = ?',
      this.scope,
      groupId,
      idNum,
    );
    return row ? JSON.parse(row.payload) : null;
  }

  getGroupLatestMessageId(groupId) {
    this.#ensureMessagesMigrated(groupId);
    const key = `data/groups/${groupId}/messages.json`;
    const cached = this.cache?.getFile(key);
    if (cached?.exists && cached.hasJson && Array.isArray(cached.json)) {
      const list = cached.json;
      return list.length > 0 ? Number(list[list.length - 1]?.id || 0) : 0;
    }
    const row = first(
      this.sql,
      'SELECT COALESCE(MAX(msg_id), 0) AS latest FROM group_messages WHERE scope = ? AND group_id = ?',
      this.scope,
      groupId,
    );
    return Number(row?.latest || 0);
  }

  queryGroupRecentBlockersBefore(groupId, afterId, windowSize = 120) {
    this.#ensureMessagesMigrated(groupId);
    const key = `data/groups/${groupId}/messages.json`;
    const cached = this.cache?.getFile(key);
    if (cached?.exists && cached.hasJson && Array.isArray(cached.json)) {
      const all = cached.json;
      const latest = all.length > 0 ? Number(all[all.length - 1].id || 0) : 0;
      const floorId = Math.max(0, latest - windowSize);
      const afterNum = Number(afterId);
      return all.filter((m) => m && m.type === 'blocker' && Number(m.id) <= afterNum && Number(m.id) > floorId);
    }
    const minIdRow = first(
      this.sql,
      'SELECT COALESCE(MAX(msg_id), 0) AS latest FROM group_messages WHERE scope = ? AND group_id = ?',
      this.scope,
      groupId,
    );
    const floorId = Math.max(0, Number(minIdRow?.latest || 0) - windowSize);
    const rows = this.sql.exec(
      "SELECT payload FROM group_messages WHERE scope = ? AND group_id = ? AND type = 'blocker' AND msg_id <= ? AND msg_id > ? ORDER BY msg_id ASC",
      this.scope,
      groupId,
      Number(afterId),
      floorId,
    ).toArray();
    return rows.map((r) => JSON.parse(r.payload));
  }

  #readEntry(key) {
    const msgGroupId = this.#extractMessagesGroupId(key);
    if (msgGroupId) {
      return this.#readNativeMessages(msgGroupId);
    }
    const cached = this.cache?.getFile(key);
    if (cached !== undefined) {
      if (!cached.exists) return null;
      if (cached.buf) return cached;
    }
    const record = first(this.sql, 'SELECT size, digest, inline_bytes FROM files WHERE scope = ? AND path = ?', this.scope, key);
    if (!record) {
      this.cache?.setFile(key, { exists: false, size: 0 });
      return null;
    }
    const inline = record.inline_bytes != null;
    const data = inline ? Buffer.from(record.inline_bytes) : Buffer.alloc(record.size);
    let length = inline ? data.length : 0;
    if (!inline) {
      const rows = this.sql.exec('SELECT bytes FROM chunks WHERE scope = ? AND path = ? ORDER BY part', this.scope, key);
      for (const { bytes } of rows) {
        const chunk = new Uint8Array(bytes);
        data.set(chunk, length);
        length += chunk.length;
      }
    }
    if (length !== record.size) throw Error('存储文件长度不符，已中止读取');
    const entry = { exists: true, buf: data, digest: record.digest, size: data.length, inline };
    if (this.cache && data.length <= MAX_CACHE_FILE_BYTES) {
      this.cache.setFile(key, entry);
    }
    return entry;
  }

  readFileSync(name, encoding) {
    const key = this.path(name);
    const entry = this.#readEntry(key);
    if (!entry) throw new Error('存储文件不存在');
    if (entry.buf === undefined && entry.hasJson) {
      entry.utf8 = JSON.stringify(entry.json) + '\n';
      entry.buf = Buffer.from(entry.utf8, 'utf8');
      entry.size = entry.buf.length;
    }
    if (encoding === 'utf8' || encoding === 'utf-8') {
      if (entry.utf8 === undefined) entry.utf8 = entry.buf.toString('utf8');
      return entry.utf8;
    }
    return encoding ? entry.buf.toString(encoding) : entry.buf;
  }

  readJsonReadOnly(name, fallback) {
    try {
      const key = this.path(name);
      const entry = this.#readEntry(key);
      if (!entry) return fallback;
      if (entry.hasJson) return entry.json;
      if (entry.utf8 === undefined) entry.utf8 = entry.buf.toString('utf8');
      if (!entry.utf8.trim()) return fallback;
      const parsed = JSON.parse(entry.utf8);
      entry.json = parsed;
      entry.hasJson = true;
      return parsed;
    } catch (error) {
      if (error instanceof SyntaxError) return fallback;
      throw error;
    }
  }

  writeFileSync(name, input) {
    const key = this.path(name);
    const isStr = typeof input === 'string';
    const bytes = isStr ? Buffer.from(input, 'utf8') : input;
    const msgGroupId = this.#extractMessagesGroupId(key);
    if (msgGroupId) {
      const str = isStr ? input : Buffer.from(bytes).toString('utf8');
      let parsed = null;
      try {
        const candidate = JSON.parse(str);
        if (Array.isArray(candidate)) parsed = candidate;
      } catch {
        // Fall through to blob storage if invalid JSON
      }
      if (parsed !== null) {
        const digest = createHash('sha256').update(bytes).digest('hex');
        const cached = this.cache?.getFile(key);
        if (cached?.exists && cached.digest === digest) return;
        const hadFile = this.existsSync(key);
        this.sql.exec('DELETE FROM group_messages WHERE scope = ? AND group_id = ?', this.scope, msgGroupId);
        this.sql.exec('DELETE FROM chunks WHERE scope = ? AND path = ?', this.scope, key);
        for (const msg of parsed) {
          if (!msg || typeof msg !== 'object') continue;
          const msgId = Number(msg.id);
          if (!Number.isFinite(msgId)) continue;
          this.sql.exec(
            `INSERT INTO group_messages (scope, group_id, msg_id, type, blocker_status, track_id, member_id, payload)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(scope, group_id, msg_id) DO UPDATE SET
               type = excluded.type,
               blocker_status = excluded.blocker_status,
               track_id = excluded.track_id,
               member_id = excluded.member_id,
               payload = excluded.payload`,
            this.scope,
            msgGroupId,
            msgId,
            String(msg.type || 'chat'),
            msg.blockerStatus ? String(msg.blockerStatus) : null,
            msg.trackId ? String(msg.trackId) : null,
            msg.memberId ? String(msg.memberId) : null,
            JSON.stringify(msg),
          );
        }
        this.sql.exec(
          `INSERT INTO files (scope, path, size, digest) VALUES (?, ?, ?, ?)
           ON CONFLICT(scope, path) DO UPDATE SET size = excluded.size, digest = excluded.digest, inline_bytes = NULL`,
          this.scope,
          key,
          bytes.length,
          digest,
        );
        const tail = new Map();
        for (const msg of parsed) {
          if (msg && typeof msg === 'object' && Number.isFinite(Number(msg.id))) tail.set(Number(msg.id), msg);
        }
        this.#saveUnreadTail(key, digest, [...tail.values()].sort((a,b) => a.id - b.id).slice(-100));
        this.#markPending(key, digest);
        this.cache?.migratedGroups?.add(msgGroupId);
        this.cache?.groupSummaries?.delete(msgGroupId);
        this.cache?.invalidateUnread?.(msgGroupId);
        if (this.cache) {
          if (!hadFile) this.cache.clearDirs();
          if (bytes.length <= MAX_CACHE_FILE_BYTES) {
            this.cache.setFile(key, {
              exists: true,
              json: parsed,
              hasJson: true,
              buf: Buffer.from(bytes),
              utf8: str,
              digest,
              size: bytes.length,
            });
          } else {
            this.cache.deleteFile(key);
          }
        }
        return;
      }
    }

    const digest = createHash('sha256').update(bytes).digest('hex');
    const cached = this.cache?.getFile(key);
    if (cached?.exists && cached.digest === digest) return;
    const existing = cached !== undefined
      ? (cached.exists ? cached : null)
      : first(this.sql, 'SELECT digest, size, inline_bytes IS NOT NULL AS inline FROM files WHERE scope = ? AND path = ?', this.scope, key);
    if (existing?.digest === digest) return;
    const inline = this.inlineWrites && key.endsWith('.json') && !key.includes('/attachments/') && bytes.length <= INLINE_LIMIT;
    this.sql.exec(`INSERT INTO files (scope, path, size, digest, inline_bytes) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(scope, path) DO UPDATE SET size = excluded.size, digest = excluded.digest,
        inline_bytes = excluded.inline_bytes`,
    this.scope, key, bytes.length, digest, inline ? bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) : null);
    const metaMatch = GROUP_META_PATH_RE.exec(key);
    if (metaMatch) {
      this.sql.exec('INSERT OR IGNORE INTO group_index(scope, group_id) VALUES (?, ?)', this.scope, metaMatch[1]);
    }
    const parts = inline ? 0 : Math.ceil(bytes.length / CHUNK_BYTES);
    if (existing && !existing.inline && Math.ceil(existing.size / CHUNK_BYTES) > parts) {
      this.sql.exec('DELETE FROM chunks WHERE scope = ? AND path = ? AND part >= ?', this.scope, key, parts);
    }
    for (let offset = 0; !inline && offset < bytes.length; offset += CHUNK_BYTES) {
      const chunk = bytes.subarray(offset, offset + CHUNK_BYTES);
      this.sql.exec(`INSERT INTO chunks(scope, path, part, bytes) VALUES (?, ?, ?, ?)
        ON CONFLICT(scope, path, part) DO UPDATE SET bytes=excluded.bytes WHERE chunks.bytes <> excluded.bytes`,
        this.scope, key, offset / CHUNK_BYTES, chunk.buffer.slice(chunk.byteOffset, chunk.byteOffset + chunk.byteLength));
    }
    this.#markPending(key, digest);
    if (this.cache) {
      if (!existing) this.cache.clearDirs();
      if (bytes.length <= MAX_CACHE_FILE_BYTES) {
        this.cache.setFile(key, {
          exists: true,
          buf: Buffer.from(bytes),
          utf8: isStr ? input : undefined,
          digest,
          inline,
          size: bytes.length,
        });
      } else {
        this.cache.deleteFile(key);
      }
    }
  }

  writeJsonAtomic(name, data) {
    const compact = typeof name === 'string' && /\/(messages|state)\.json$/.test(name);
    this.writeFileSync(name, (compact ? JSON.stringify(data) : JSON.stringify(data, null, 2)) + '\n');
  }

  rmSync(name) {
    const key = this.path(name);
    const prefix = key + '/';
    const hi = key + '0';
    const removedRows = this.queue
      ? this.sql.exec('SELECT path FROM files WHERE scope = ? AND (path = ? OR (path >= ? AND path < ?))',
        this.scope, key, prefix, hi).toArray()
      : [];
    this.sql.exec('DELETE FROM chunks WHERE scope = ? AND (path = ? OR (path >= ? AND path < ?))', this.scope, key, prefix, hi);
    this.sql.exec('DELETE FROM files WHERE scope = ? AND (path = ? OR (path >= ? AND path < ?))', this.scope, key, prefix, hi);
    if (key === 'data' || key === 'data/groups') {
      this.sql.exec('DELETE FROM group_messages WHERE scope = ?', this.scope);
      this.sql.exec('DELETE FROM group_index WHERE scope = ?', this.scope);
    } else if (key.startsWith('data/groups/')) {
      const rest = key.slice('data/groups/'.length);
      const parts = rest.split('/');
      if (parts.length === 1 || (parts.length === 2 && parts[1] === 'messages.json')) {
        this.sql.exec('DELETE FROM group_messages WHERE scope = ? AND group_id = ?', this.scope, parts[0]);
      }
      if (parts.length === 1 || (parts.length === 2 && parts[1] === 'meta.json')) {
        this.sql.exec('DELETE FROM group_index WHERE scope = ? AND group_id = ?', this.scope, parts[0]);
      }
    }
    if (this.queue) {
      for (const { path } of removedRows) {
        this.#markPending(path, '__deleted__', true);
      }
    }
    if (this.cache) {
      this.cache.deletePrefix(key);
    }
  }
}
