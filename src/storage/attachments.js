import { Buffer } from 'node:buffer';
import { createHash, randomUUID } from 'node:crypto';
import { asc, eq } from 'drizzle-orm';
import { roomAttachmentChunks, roomAttachments } from '../db/room-schema.js';

export const ATTACHMENT_CHUNK_BYTES = 256 * 1024;

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

// Older global instances can only return raw bytes. A new instance includes
// the original file digest, so verify it even for pre-upgrade manifests.
export function verifyLegacySource(payload, record) {
  if (payload == null) return null;
  const source = payload.bytes ?? payload;
  const bytes = Buffer.isBuffer(source) ? source : Buffer.from(source);
  if (record?.size && record.size !== bytes.byteLength) return null;
  const digest = sha256(bytes);
  if ((record?.digest && record.digest !== digest) || (payload.digest && payload.digest !== digest)) return null;
  return { bytes, digest };
}

function toExactArrayBuffer(buf) {
  const u8 = buf instanceof Uint8Array ? buf : Buffer.from(buf);
  return u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength);
}

/**
 * R2-first attachment storage adapter with 256 KiB chunked per-group Drizzle SQLite fallback.
 * - `r2`: binary payloads live in Cloudflare R2 (`groups/<groupId>/attachments/<storedName>`), metadata in SQLite.
 * - `sqlite`: binary payloads live in `room_attachment_chunks` (256 KiB slices, staying safely below
 *   Cloudflare Production DO SQLite's 2 MB per-row limit for files up to 15 MB).
 * - `legacy_hub`: lightweight manifest pointer for pre-v2 attachments still stored in `HubRoomDO`;
 *   fetched lazily one file at a time on demand (zero OOM / RPC explosion on large groups).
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

  async stageUpload({ storedName, attachmentId, name, mimeType, bytes, migration = false }) {
    const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
    const digest = sha256(buf);
    const size = buf.byteLength;
    if (this.r2Bucket) {
      // A restore or an on-demand fetch can race a slow copy. Never replace
      // another transfer's R2 object or clean up a key we don't own.
      const r2Key = this.r2KeyFor(migration ? 'migrated/' + randomUUID() : storedName);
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

  async promoteLegacy(record, source, transactionSync, isCurrent) {
    const staged = await this.stageUpload({ ...record, bytes: source.bytes, migration: true });
    let committed = false;
    try {
      if (staged.r2Key) {
        const obj = await this.r2Bucket.get(staged.r2Key);
        if (!obj || sha256(new Uint8Array(await obj.arrayBuffer())) !== source.digest) {
          throw new Error('Legacy R2 copy checksum mismatch');
        }
      }
      committed = transactionSync(() => {
        if (!isCurrent()) return false;
        const live = this.getRecordSync(record.storedName);
        if (live?.storageBackend !== 'legacy_hub' || live.attachmentId !== record.attachmentId
          || live.digest !== record.digest || live.size !== record.size) return false;
        this.saveRecordSync({ ...record, ...staged });
        if (!staged.r2Key) {
          const check = this.readSqliteBytesSync(record.storedName);
          if (!check || sha256(check) !== source.digest) throw new Error('Legacy SQLite copy checksum mismatch');
        }
        return true;
      });
      return committed;
    } finally {
      if (!committed && staged.r2Key) await this.cleanupStagedR2(staged.r2Key);
    }
  }

  /**
   * Synchronously records attachment metadata + chunked BLOB rows (<=256 KiB per row) via Drizzle ORM.
   */
  saveRecordSync({ storedName, attachmentId, name, mimeType, size, digest, storageBackend, r2Key, bytes }) {
    const now = new Date().toISOString();
    const backend = storageBackend || 'sqlite';
    const buf = backend === 'sqlite' && bytes != null
      ? (Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes))
      : null;

    const row = {
      storedName,
      attachmentId: String(attachmentId || storedName.split('_')[0] || storedName),
      name: String(name || storedName),
      mimeType: mimeType ? String(mimeType) : null,
      size: Number(size) || (buf ? buf.byteLength : 0),
      digest: digest || null,
      storageBackend: backend,
      r2Key: r2Key || null,
      bytes: null, // Binary payload always lives in R2, legacy_hub, or 256 KiB room_attachment_chunks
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
          bytes: null,
          createdAt: row.createdAt,
        },
      })
      .run();

    this.db.delete(roomAttachmentChunks).where(eq(roomAttachmentChunks.storedName, storedName)).run();
    if (backend === 'sqlite' && buf && buf.byteLength > 0) {
      for (let offset = 0, part = 0; offset < buf.byteLength; offset += ATTACHMENT_CHUNK_BYTES, part += 1) {
        const slice = buf.subarray(offset, offset + ATTACHMENT_CHUNK_BYTES);
        this.db
          .insert(roomAttachmentChunks)
          .values({
            storedName,
            part,
            bytes: toExactArrayBuffer(slice),
          })
          .run();
      }
    }
    return row;
  }

  getRecordSync(storedName) {
    return this.db
      .select()
      .from(roomAttachments)
      .where(eq(roomAttachments.storedName, storedName))
      .get() || null;
  }

  readSqliteBytesSync(storedName) {
    const row = this.getRecordSync(storedName);
    if (!row) return null;
    if (row.bytes != null) {
      return Buffer.isBuffer(row.bytes) ? row.bytes : Buffer.from(row.bytes);
    }
    const chunks = this.db
      .select({ bytes: roomAttachmentChunks.bytes })
      .from(roomAttachmentChunks)
      .where(eq(roomAttachmentChunks.storedName, storedName))
      .orderBy(asc(roomAttachmentChunks.part))
      .all();
    if (chunks.length === 0) {
      return row.storageBackend === 'sqlite' && row.size === 0 ? Buffer.alloc(0) : null;
    }
    return Buffer.concat(chunks.map((c) => (Buffer.isBuffer(c.bytes) ? c.bytes : Buffer.from(c.bytes))));
  }

  async readBytesByStoredName(storedName) {
    const row = this.getRecordSync(storedName);
    if (!row) return null;
    if (row.storageBackend === 'r2' && row.r2Key && this.r2Bucket) {
      const obj = await this.r2Bucket.get(row.r2Key);
      if (!obj) return null;
      const ab = await obj.arrayBuffer();
      return Buffer.from(ab);
    }
    if (row.storageBackend === 'legacy_hub') {
      return null; // Caller fetches lazily on demand from HubRoomDO
    }
    return this.readSqliteBytesSync(storedName);
  }

  async readBytesByAttachmentId(attachmentId) {
    const row = this.db
      .select()
      .from(roomAttachments)
      .where(eq(roomAttachments.attachmentId, attachmentId))
      .get();
    if (!row) return null;
    return this.readBytesByStoredName(row.storedName);
  }

  /**
   * Post-commit R2 offload for attachments written synchronously via `hub-core.js` (`addAttachment`).
   * Safely uploads to R2 if configured and then deletes SQLite chunks to keep DO storage lean.
   */
  async offloadStoredNameToR2(storedName) {
    if (!this.r2Bucket || !storedName) return false;
    const row = this.getRecordSync(storedName);
    if (!row || row.storageBackend === 'r2' || row.storageBackend === 'legacy_hub') return false;
    const buf = this.readSqliteBytesSync(storedName);
    if (buf == null) return false;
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
    this.db.delete(roomAttachmentChunks).where(eq(roomAttachmentChunks.storedName, storedName)).run();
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
    this.db.delete(roomAttachmentChunks).run();
    this.db.delete(roomAttachments).run();
  }
}
