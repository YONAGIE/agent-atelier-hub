import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { roomAttachments } from '../db/room-schema.js';

/**
 * R2-first attachment storage adapter with seamless per-group Drizzle SQLite fallback.
 * - When Cloudflare R2 binding (`env.ATTACHMENTS_R2`) is configured: streams binary payloads directly
 *   to/from R2 (`groups/<groupId>/attachments/<storedName>`) and stores only metadata in SQLite.
 * - When R2 is not yet enabled on the Cloudflare account: stores binary payloads inside each group's
 *   isolated `GroupRoomDO` SQLite `room_attachments` table (never bloating global DO storage).
 */
export class RoomAttachmentStore {
  constructor({ db, r2Bucket = null, groupId }) {
    this.db = db;
    this.r2Bucket = r2Bucket || null;
    this.groupId = groupId;
  }

  get backend() {
    return this.r2Bucket ? 'r2' : 'sqlite';
  }

  r2KeyFor(storedName) {
    return `groups/${this.groupId}/attachments/${storedName}`;
  }

  /**
   * Async upload to R2 (when configured) BEFORE entering synchronous SQLite transaction.
   * Returns an offload descriptor `{ storageBackend, r2Key, digest, size }` to persist in Drizzle.
   */
  async stageUpload({ storedName, attachmentId, name, mimeType, bytes }) {
    const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
    const digest = createHash('sha256').update(buf).digest('hex');
    const size = buf.byteLength;
    if (this.r2Bucket) {
      const r2Key = this.r2KeyFor(storedName);
      await this.r2Bucket.put(r2Key, buf, {
        httpMetadata: {
          contentType: mimeType || 'application/octet-stream',
        },
        customMetadata: {
          groupId: this.groupId,
          attachmentId: String(attachmentId || ''),
          name: String(name || storedName).slice(0, 200),
          digest,
        },
      });
      return {
        storageBackend: 'r2',
        r2Key,
        digest,
        size,
        bytes: null,
      };
    }
    return {
      storageBackend: 'sqlite',
      r2Key: null,
      digest,
      size,
      bytes: buf,
    };
  }

  /**
   * Synchronously records attachment metadata (and bytes if SQLite fallback) via Drizzle ORM.
   */
  saveRecordSync({ storedName, attachmentId, name, mimeType, size, digest, storageBackend, r2Key, bytes }) {
    const now = new Date().toISOString();
    const row = {
      storedName,
      attachmentId: String(attachmentId || storedName.split('_')[0] || storedName),
      name: String(name || storedName),
      mimeType: mimeType ? String(mimeType) : null,
      size: Number(size) || 0,
      digest: digest || null,
      storageBackend: storageBackend || 'sqlite',
      r2Key: r2Key || null,
      bytes: storageBackend === 'r2' ? null : (bytes ? Buffer.from(bytes) : Buffer.alloc(0)),
      createdAt: now,
    };
    this.db
      .insert(roomAttachments)
      .values(row)
      .onConflictDoUpdate({
        target: roomAttachments.storedName,
        set: {
          attachmentId: row.attachmentId,
          name: row.name,
          mimeType: row.mimeType,
          size: row.size,
          digest: row.digest,
          storageBackend: row.storageBackend,
          r2Key: row.r2Key,
          bytes: row.bytes,
          createdAt: row.createdAt,
        },
      })
      .run();
    return row;
  }

  /**
   * Async binary read: automatically routes R2-backed attachments to R2 and SQLite-backed ones to Drizzle.
   */
  async readBytesByStoredName(storedName) {
    const row = this.db
      .select()
      .from(roomAttachments)
      .where(eq(roomAttachments.storedName, storedName))
      .get();
    if (!row) return null;
    if (row.storageBackend === 'r2' && row.r2Key && this.r2Bucket) {
      const obj = await this.r2Bucket.get(row.r2Key);
      if (!obj) return null;
      const ab = await obj.arrayBuffer();
      return Buffer.from(ab);
    }
    if (row.bytes != null) {
      return Buffer.isBuffer(row.bytes) ? row.bytes : Buffer.from(row.bytes);
    }
    return null;
  }

  async readBytesByAttachmentId(attachmentId) {
    const row = this.db
      .select()
      .from(roomAttachments)
      .where(eq(roomAttachments.attachmentId, attachmentId))
      .get();
    if (!row) return null;
    if (row.storageBackend === 'r2' && row.r2Key && this.r2Bucket) {
      const obj = await this.r2Bucket.get(row.r2Key);
      if (!obj) return null;
      const ab = await obj.arrayBuffer();
      return Buffer.from(ab);
    }
    if (row.bytes != null) {
      return Buffer.isBuffer(row.bytes) ? row.bytes : Buffer.from(row.bytes);
    }
    return null;
  }

  /**
   * Post-commit R2 offload for attachments written synchronously via `hub-core.js` (`addAttachment`).
   * Safely uploads to R2 if configured and then nulls `room_attachments.bytes` in SQLite to keep DO lean.
   * If R2 is unavailable or errors transiently, the blob stays safely durable in SQLite fallback.
   */
  async offloadStoredNameToR2(storedName) {
    if (!this.r2Bucket || !storedName) return false;
    const row = this.db
      .select()
      .from(roomAttachments)
      .where(eq(roomAttachments.storedName, storedName))
      .get();
    if (!row || row.storageBackend === 'r2' || row.bytes == null) return false;
    const buf = Buffer.isBuffer(row.bytes) ? row.bytes : Buffer.from(row.bytes);
    const r2Key = this.r2KeyFor(storedName);
    await this.r2Bucket.put(r2Key, buf, {
      httpMetadata: {
        contentType: row.mimeType || 'application/octet-stream',
      },
      customMetadata: {
        groupId: this.groupId,
        attachmentId: String(row.attachmentId || ''),
        name: String(row.name || storedName).slice(0, 200),
        digest: String(row.digest || ''),
      },
    });
    this.db
      .update(roomAttachments)
      .set({
        storageBackend: 'r2',
        r2Key,
        bytes: null,
      })
      .where(eq(roomAttachments.storedName, storedName))
      .run();
    return true;
  }

  async cleanupStagedR2(r2Key) {
    if (!r2Key || !this.r2Bucket) return;
    try {
      await this.r2Bucket.delete(r2Key);
    } catch {
      /* ignore cleanup failure */
    }
  }

  async deleteAll() {
    const rows = this.db.select({ r2Key: roomAttachments.r2Key }).from(roomAttachments).all();
    const keys = rows.map((r) => r.r2Key).filter(Boolean);
    if (keys.length > 0 && this.r2Bucket) {
      try {
        await this.r2Bucket.delete(keys);
      } catch {
        /* ignore cleanup failure */
      }
    }
    this.db.delete(roomAttachments).run();
  }
}
