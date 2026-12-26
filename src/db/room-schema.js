import { sql } from 'drizzle-orm';
import { sqliteTable, text, integer, blob, index } from 'drizzle-orm/sqlite-core';

/**
 * Native relational Drizzle ORM schema for each isolated per-group Durable Object (`GroupRoomDO`).
 * Every group runs in its own SQLite database — zero cross-group lock contention or blob serialization.
 */
export const roomMeta = sqliteTable('room_meta', {
  key: text('key').primaryKey(),
  value: text('value').notNull(),
  updatedAt: text('updated_at').notNull(),
});

// Kept separate from the larger state payload. Existing receipts in legacy state
// remain readable until the next explicit state replacement.
export const roomReadReceipts = sqliteTable('room_read_receipts', {
  memberId: text('member_id').primaryKey(),
  lastReadId: integer('last_read_id').notNull(),
  lastReadAt: text('last_read_at').notNull(),
});

export const roomMembers = sqliteTable(
  'room_members',
  {
    memberId: text('member_id').primaryKey(),
    accountId: text('account_id'),
    name: text('name').notNull(),
    status: text('status').notNull().default('online'),
    trackId: text('track_id'),
    isHuman: integer('is_human').notNull().default(0),
    isGroupAdmin: integer('is_group_admin').notNull().default(0),
    payload: text('payload').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (t) => [index('idx_room_members_account').on(t.accountId)],
);

export const roomMessages = sqliteTable(
  'room_messages',
  {
    msgId: integer('msg_id').primaryKey(),
    type: text('type').notNull().default('chat'),
    blockerStatus: text('blocker_status'),
    trackId: text('track_id'),
    memberId: text('member_id'),
    clientMessageId: text('client_message_id'),
    payload: text('payload').notNull(),
    createdAt: text('created_at').notNull(),
  },
  (t) => [
    index('idx_room_messages_events').on(t.type, t.blockerStatus).where(sql`type <> 'chat'`),
    index('idx_room_messages_client_key').on(t.clientMessageId).where(sql`client_message_id IS NOT NULL`),
    index('idx_room_messages_track').on(t.trackId, t.msgId),
  ],
);

export const roomAttachments = sqliteTable(
  'room_attachments',
  {
    storedName: text('stored_name').primaryKey(),
    attachmentId: text('attachment_id').notNull(),
    name: text('name').notNull(),
    mimeType: text('mime_type'),
    size: integer('size').notNull().default(0),
    digest: text('digest'),
    storageBackend: text('storage_backend').notNull().default('sqlite'),
    r2Key: text('r2_key'),
    bytes: blob('bytes', { mode: 'buffer' }),
    createdAt: text('created_at').notNull(),
  },
  (t) => [index('idx_room_attachments_id').on(t.attachmentId)],
);

/**
 * 256 KiB BLOB chunks for SQLite-backed attachments so files up to 15 MB
 * stay strictly below Cloudflare Production Durable Object SQLite's 2 MB per-row limit.
 */
export const roomAttachmentChunks = sqliteTable('room_attachment_chunks', {
  storedName: text('stored_name').notNull(),
  part: integer('part').notNull(),
  bytes: blob('bytes', { mode: 'buffer' }).notNull(),
});

export const roomSessions = sqliteTable('room_sessions', {
  memberId: text('member_id').primaryKey(),
  payload: text('payload').notNull(),
  updatedAt: text('updated_at').notNull(),
});

export const roomSchema = {
  roomMeta,
  roomReadReceipts,
  roomMembers,
  roomMessages,
  roomAttachments,
  roomAttachmentChunks,
  roomSessions,
};

/**
 * Idempotently initializes all Drizzle-managed tables and indexes inside a GroupRoomDO SQLite instance.
 */
export function ensureRoomSchema(sql) {
  sql.exec(`
    CREATE TABLE IF NOT EXISTS room_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS room_read_receipts (
      member_id TEXT PRIMARY KEY,
      last_read_id INTEGER NOT NULL,
      last_read_at TEXT NOT NULL
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS room_members (
      member_id TEXT PRIMARY KEY,
      account_id TEXT,
      name TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'online',
      track_id TEXT,
      is_human INTEGER NOT NULL DEFAULT 0,
      is_group_admin INTEGER NOT NULL DEFAULT 0,
      payload TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_room_members_account ON room_members(account_id);
    CREATE TABLE IF NOT EXISTS room_messages (
      msg_id INTEGER PRIMARY KEY,
      type TEXT NOT NULL DEFAULT 'chat',
      blocker_status TEXT,
      track_id TEXT,
      member_id TEXT,
      client_message_id TEXT,
      payload TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    -- Install replacements before retiring old full indexes. Existing databases
    -- can resume migration at any DDL boundary without losing indexed access.
    CREATE INDEX IF NOT EXISTS idx_room_messages_events ON room_messages(type, blocker_status) WHERE type <> 'chat';
    CREATE INDEX IF NOT EXISTS idx_room_messages_client_key ON room_messages(client_message_id) WHERE client_message_id IS NOT NULL;
    DROP INDEX IF EXISTS idx_room_messages_blockers;
    DROP INDEX IF EXISTS idx_room_messages_client_id;
    CREATE INDEX IF NOT EXISTS idx_room_messages_track ON room_messages(track_id, msg_id);
    CREATE TABLE IF NOT EXISTS room_attachments (
      stored_name TEXT PRIMARY KEY,
      attachment_id TEXT NOT NULL,
      name TEXT NOT NULL,
      mime_type TEXT,
      size INTEGER NOT NULL DEFAULT 0,
      digest TEXT,
      storage_backend TEXT NOT NULL DEFAULT 'sqlite',
      r2_key TEXT,
      bytes BLOB,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_room_attachments_id ON room_attachments(attachment_id);
    CREATE TABLE IF NOT EXISTS room_attachment_chunks (
      stored_name TEXT NOT NULL,
      part INTEGER NOT NULL,
      bytes BLOB NOT NULL,
      PRIMARY KEY (stored_name, part)
    );
    CREATE TABLE IF NOT EXISTS room_sessions (
      member_id TEXT PRIMARY KEY,
      payload TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
}
