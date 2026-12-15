import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';

const CHUNK_BYTES = 256 * 1024;
const MAX_CACHE_FILE_BYTES = 4 * 1024 * 1024;
const DEFAULT_CACHE_MAX_BYTES = 24 * 1024 * 1024;

export function createFileCache({ maxBytes = DEFAULT_CACHE_MAX_BYTES } = {}) {
  const files = new Map();
  const dirs = new Map();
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
      const prefix = key + '/';
      for (const k of [...files.keys()]) {
        if (k === key || k.startsWith(prefix)) removeFileKey(k);
      }
      dirs.clear();
    },
    clearDirs() {
      dirs.clear();
    },
    clear() {
      files.clear();
      dirs.clear();
      totalBytes = 0;
    },
  };
}

export function createSchema(sql) {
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
  `);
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

export class SqlFiles {
  constructor(sql, scope, queue = true, cache = null) {
    this.sql = sql;
    this.scope = scope;
    this.queue = queue;
    this.cache = cache || null;
  }

  path(name) {
    const key = name.replace(/^\//, '');
    if (!key.startsWith('data/') || key.split('/').some(part => !part || part === '.' || part === '..' || /[\\\0]/u.test(part))) {
      throw new Error('无效的存储路径');
    }
    return key;
  }

  mkdirSync() {}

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
    const rows = this.sql.exec('SELECT path FROM files WHERE scope = ? AND path >= ? AND path < ?',
      this.scope, prefix, prefix.slice(0, -1) + '0');
    const children = new Set();
    for (const { path } of rows) children.add(path.slice(prefix.length).split('/')[0]);
    const list = [...children].sort();
    this.cache?.dirs.set(prefix, list);
    return [...list];
  }

  #readEntry(key) {
    const cached = this.cache?.getFile(key);
    if (cached !== undefined) {
      if (!cached.exists) return null;
      if (cached.buf) return cached;
    }
    const record = first(this.sql, 'SELECT size, digest FROM files WHERE scope = ? AND path = ?', this.scope, key);
    if (!record) {
      this.cache?.setFile(key, { exists: false, size: 0 });
      return null;
    }
    const data = Buffer.alloc(record.size);
    let offset = 0;
    const rows = this.sql.exec('SELECT bytes FROM chunks WHERE scope = ? AND path = ? ORDER BY part', this.scope, key);
    for (const { bytes } of rows) {
      const chunk = new Uint8Array(bytes);
      data.set(chunk, offset);
      offset += chunk.length;
    }
    const entry = { exists: true, buf: data, digest: record.digest, size: data.length };
    if (this.cache && data.length <= MAX_CACHE_FILE_BYTES) {
      this.cache.setFile(key, entry);
    }
    return entry;
  }

  readFileSync(name, encoding) {
    const key = this.path(name);
    const entry = this.#readEntry(key);
    if (!entry) throw new Error('存储文件不存在');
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
    } catch {
      return fallback;
    }
  }

  writeFileSync(name, input) {
    const key = this.path(name);
    const isStr = typeof input === 'string';
    const bytes = isStr ? Buffer.from(input, 'utf8') : input;
    const digest = createHash('sha256').update(bytes).digest('hex');
    const cached = this.cache?.getFile(key);
    if (cached?.exists && cached.digest === digest) return;
    const existing = cached !== undefined
      ? (cached.exists ? { digest: cached.digest } : null)
      : first(this.sql, 'SELECT digest FROM files WHERE scope = ? AND path = ?', this.scope, key);
    if (existing?.digest === digest) return;
    this.sql.exec(`INSERT INTO files (scope, path, size, digest) VALUES (?, ?, ?, ?)
      ON CONFLICT(scope, path) DO UPDATE SET size = excluded.size, digest = excluded.digest`,
    this.scope, key, bytes.length, digest);
    this.sql.exec('DELETE FROM chunks WHERE scope = ? AND path = ?', this.scope, key);
    for (let offset = 0; offset < bytes.length; offset += CHUNK_BYTES) {
      const chunk = bytes.subarray(offset, offset + CHUNK_BYTES);
      this.sql.exec('INSERT INTO chunks(scope, path, part, bytes) VALUES (?, ?, ?, ?)',
        this.scope, key, offset / CHUNK_BYTES, chunk.buffer.slice(chunk.byteOffset, chunk.byteOffset + chunk.byteLength));
    }
    if (this.queue) {
      this.sql.exec(`INSERT INTO pending (path, digest, queued_at, deleted) VALUES (?, ?, ?, 0)
        ON CONFLICT(path) DO UPDATE SET digest = excluded.digest, queued_at = excluded.queued_at, deleted = 0`,
      key, digest, Date.now());
    }
    if (this.cache) {
      if (!existing) this.cache.clearDirs();
      if (bytes.length <= MAX_CACHE_FILE_BYTES) {
        this.cache.setFile(key, {
          exists: true,
          buf: Buffer.from(bytes),
          utf8: isStr ? input : undefined,
          digest,
          size: bytes.length,
        });
      } else {
        this.cache.deleteFile(key);
      }
    }
  }

  writeJsonAtomic(name, data) {
    const compact = typeof name === 'string' && name.endsWith('/messages.json');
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
    if (this.queue) {
      const now = Date.now();
      for (const { path } of removedRows) {
        this.sql.exec(`INSERT INTO pending (path, digest, queued_at, deleted) VALUES (?, '__deleted__', ?, 1)
          ON CONFLICT(path) DO UPDATE SET digest = '__deleted__', queued_at = excluded.queued_at, deleted = 1`,
        path, now);
      }
    }
    if (this.cache) {
      this.cache.deletePrefix(key);
    }
  }
}
