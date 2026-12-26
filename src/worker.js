/**
 * Copyright (c) 2026 YONAGIE — Agent Atelier Hub
 * SPDX-License-Identifier: Apache-2.0
 * https://github.com/YONAGIE/agent-atelier-hub
 */
import { DurableObject } from 'cloudflare:workers';
import { Buffer } from 'node:buffer';
import { posix } from 'node:path';
import core from '../hub-core.js';
import { createSyncProvider, listSyncDrivers, normalizeSyncRetries } from './sync-provider.js';
import { acknowledgePending, createSchema, createFileCache, first, SqlFiles } from './storage.js';
import { PARTS_PREFIX, MAX_BATCH_BYTES as PUSH_BYTES, isPart, makeManifest, parseManifest, partMatches, partPath, partPrefix, sha256, splitPieces } from './storage/backup-parts.js';
import { restoreParts } from './storage/restore-parts.js';
import { basePath, stageBackupFile } from './storage/message-days.js';
import { routeRequest, buildSkillMarkdown, buildPlatformSkillMarkdown } from './routes.js';
import {
  authenticateRealtimeRequest,
  checkRealtimeOrigin,
  digest,
  hex,
  json,
  newToken,
  quotaResponse,
  readId,
  resolveAuthContext,
  resolveEffectiveMethod,
  signRoomAuth,
} from './http/helpers.js';
import { GroupRoomDO } from './group-room-do.js';
import { createRoomRuntime } from './runtime/room-runtime.js';

export { GroupRoomDO };

const RESTORE_BATCH = 20;
const encoder = new TextEncoder();

function unavailable(message, status = 503) {
  return Object.assign(new Error(message), { status });
}

export class HubRoomDO extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.runtime = 'workers';
    this.sql = ctx.storage.sql;
    this.clients = new Set();
    this.roomRuntime = createRoomRuntime({
      emitEvent: (ev) => this.broadcast(ev),
      getLatestVersion: () => this.getLatestBridgeVersion(),
      hasActiveConnection: (groupId, memberId) => this.hasActiveSse(groupId, memberId),
      resolveBroadcastGroupId: (groupId, memberId) => (memberId === 'owner' ? '*' : (groupId || '*')),
    });
    this.waiters = this.roomRuntime.waiters.waiters;
    this.humanPresence = this.roomRuntime.presence.lastSeen;
    this.liveActivities = this.roomRuntime.activities.entries;
    this.bridgeRegistry = this.roomRuntime.bridge.registry;
    this.activeRoomIds = new Set();
    this.inviteClaims = new Set();
    const interval = Number(env.HUB_BACKUP_INTERVAL_SECONDS);
    this.backupDelay = Number.isFinite(interval) && interval >= 30 && interval <= 3600 ? interval * 1000 : 600_000;
    this.dailyBackup = env.HUB_BACKUP_DAILY_MESSAGES === '1';
    this.liveCache = createFileCache();
    this.metaCache = new Map();
    this.syncProvider = createSyncProvider(env);
    this.github = this.syncProvider;
    this.local = env.HUB_LOCAL_TEST === '1';
    createSchema(this.sql, { splitPlane: Boolean(env.GROUP_DO) });
    this.sql.exec('CREATE TABLE IF NOT EXISTS restore_parts (path TEXT PRIMARY KEY, sha TEXT NOT NULL, size INTEGER NOT NULL)');
    // Old versions stopped scheduling oversized files. They are still in pending.
    if (this.syncProvider.enabled && this.meta('backupOversize')?.length) {
      this.ctx.waitUntil(this.alarmAfter(1000).then(() => this.setMeta('backupOversize', [])));
    }
    this.sql.exec(`CREATE TABLE IF NOT EXISTS wake_tickets (
      ticket_hash TEXT PRIMARY KEY, token_hash TEXT NOT NULL, expires_at INTEGER NOT NULL
    )`);
    this.sql.exec('CREATE INDEX IF NOT EXISTS wake_expiry ON wake_tickets(expires_at)');
    if (typeof globalThis.WebSocketRequestResponsePair === 'function' && typeof ctx?.setWebSocketAutoResponse === 'function') {
      try {
        ctx.setWebSocketAutoResponse(new globalThis.WebSocketRequestResponsePair('ping', 'pong'));
      } catch { /* ignore outside Workers runtime */ }
    }
    const savedRetries = this.meta('syncMaxRetries');
    if (savedRetries !== null && savedRetries !== undefined) {
      this.syncProvider.setMaxRetries(savedRetries);
    }
    if ((this.local || !this.syncProvider.enabled) && !this.meta('ready')) {
      this.ctx.storage.transactionSync(() => {
        this.sql.exec('DELETE FROM pending');
        this.setMeta('ready', true);
      });
    }
  }

  meta(key) {
    if (this.metaCache.has(key)) return this.metaCache.get(key);
    const row = first(this.sql, 'SELECT value FROM metadata WHERE key = ?', key);
    const parsed = row ? JSON.parse(row.value) : null;
    this.metaCache.set(key, parsed);
    return parsed;
  }

  setMeta(key, value) {
    this.sql.exec(`INSERT INTO metadata (key, value) VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value`, key, JSON.stringify(value));
    this.metaCache.set(key, value);
  }

  invalidateLiveCache() {
    this.liveCache?.clear();
    this.metaCache?.clear();
  }

  hub(scope = 'live') {
    const fs = new SqlFiles(
      this.sql,
      scope,
      scope === 'live' && !this.local && this.syncProvider.enabled,
      scope === 'live' ? this.liveCache : null,
    );
    return core.createHub({ fs, path: posix, dataDir: '/data' });
  }

  authInfo() {
    return {
      roles: core.ROLES,
      taskStates: core.TASK_STATES,
      avatarPresets: core.AVATAR_PRESETS,
      personaPresets: core.PERSONA_PRESETS,
    };
  }

  async alarmAfter(ms) {
    const when = Date.now() + ms;
    if (this.alarmDeadline > Date.now() && this.alarmDeadline <= when) return;
    const current = await this.ctx.storage.getAlarm();
    if (current === null || current > when) await this.ctx.storage.setAlarm(when);
    this.alarmDeadline = current === null ? when : Math.min(when, current);
  }

  async alarm() {
    this.alarmDeadline = 0;
    if (!this.syncProvider.enabled) return;
    if (!this.meta('ready') || this.meta('restoring')) await this.restore();
    else await this.push();
  }

  async status() {
    if (this.syncProvider.enabled && !this.meta('ready') && !this.meta('lastError')) {
      this.ctx.waitUntil(this.restore());
    }
    const mode = !this.syncProvider.enabled
      ? 'local'
      : (this.syncProvider.driver === 'github' ? 'github_backup' : 'remote_backup');
    return {
      mode,
      driver: this.syncProvider.driver,
      providerLabel: this.syncProvider.label,
      backupIntervalSeconds: this.backupDelay / 1000,
      target: this.syncProvider.target,
      displayTarget: this.syncProvider.displayTarget,
      digestAlgorithm: this.syncProvider.digestAlgorithm,
      supportedDrivers: listSyncDrivers(),
      enabled: this.syncProvider.enabled,
      repo: this.syncProvider.repo || null,
      branch: this.syncProvider.branch,
      ready: this.meta('ready') === true && !this.meta('restoring'),
      emptyRemote: this.meta('emptyRemote') === true,
      pending: first(this.sql, 'SELECT COUNT(*) AS count FROM pending').count,
      maxRetries: this.syncProvider.maxRetries,
      lastError: this.meta('lastError'),
      lastPullAt: this.meta('lastPullAt'),
      lastSyncAt: this.meta('lastSyncAt'),
    };
  }

  getSyncConfig() {
    return { maxRetries: this.syncProvider.maxRetries };
  }

  setSyncConfig({ maxRetries } = {}) {
    const clean = normalizeSyncRetries(maxRetries, this.syncProvider.maxRetries);
    this.syncProvider.setMaxRetries(clean);
    this.setMeta('syncMaxRetries', clean);
    return { maxRetries: clean };
  }

  async restore({ manual = false } = {}) {
    if (!this.syncProvider.enabled) return { skipped: true };
    if (!this.restoring) {
      this.restoring = this.restoreBatch({ manual }).finally(() => { this.restoring = null; });
    }
    return this.restoring;
  }

  async restoreBatch({ manual = false } = {}) {
    try {
      if (!this.meta('restoring')) {
        this.setMeta('restoring', true);
        this.setMeta('manifest', false);
      }
      if (!this.meta('manifest')) {
        // A cold-start background request can end before a large restore completes.
        await this.alarmAfter(25_000);
        const inspection = await this.syncProvider.inspect();
        const files = inspection.files;
        if (!inspection.hasData) {
          const hadReady = this.meta('ready') === true;
          const localHasData = hadReady && (this.hub('live').listGroupIds().length > 0 || this.hub('live').listAccounts().length > 0);
          if (manual && localHasData) {
            // Manual pull on an empty remote must not wipe existing local data unexpectedly;
            this.ctx.storage.transactionSync(() => {
              this.sql.exec("DELETE FROM files WHERE scope = 'incoming'");
              this.sql.exec("DELETE FROM group_messages WHERE scope = 'incoming'");
              this.sql.exec("DELETE FROM group_index WHERE scope = 'incoming'");
              this.sql.exec('DELETE FROM restore_files');
              this.setMeta('manifest', false);
              this.setMeta('restoring', false);
              this.setMeta('emptyRemote', true);
              this.setMeta('lastPullAt', new Date().toISOString());
              this.setMeta('lastError', null);
            });
            return {
              restored: false,
              emptyRemote: true,
              skipped: true,
              reason: '远端存储目前暂无可恢复备份，已保留本地数据（如需将本地同步到远端请点击“立即同步”）',
            };
          }
          // Fresh blank startup on a 0-commit repo or a valid empty snapshot.
          this.ctx.storage.transactionSync(() => {
            this.sql.exec("DELETE FROM files WHERE scope = 'incoming'");
            this.sql.exec("DELETE FROM group_messages WHERE scope = 'incoming'");
            this.sql.exec("DELETE FROM group_index WHERE scope = 'incoming'");
            this.sql.exec('DELETE FROM restore_files');
            if (!localHasData) {
              this.sql.exec("DELETE FROM files WHERE scope = 'live'");
              this.sql.exec("DELETE FROM chunks WHERE scope = 'live'");
              this.sql.exec("DELETE FROM group_messages WHERE scope = 'live'");
              this.sql.exec("DELETE FROM group_index WHERE scope = 'live'");
              this.invalidateLiveCache();
            }
            this.setMeta('ready', true);
            this.setMeta('emptyRemote', true);
            this.setMeta('manifest', false);
            this.setMeta('restoring', false);
            this.setMeta('lastPullAt', new Date().toISOString());
            this.setMeta('lastError', null);
          });
          return { restored: true, emptyRemote: true, emptyRepo: inspection.emptyRepo, remaining: 0 };
        }
        this.ctx.storage.transactionSync(() => {
          this.sql.exec("DELETE FROM files WHERE scope = 'incoming'");
          this.sql.exec("DELETE FROM group_messages WHERE scope = 'incoming'");
          this.sql.exec("DELETE FROM group_index WHERE scope = 'incoming'");
          this.sql.exec('DELETE FROM restore_files');
          this.sql.exec('DELETE FROM restore_parts');
          this.setMeta('incomingPartRefs', {});
          for (const { path, sha, size } of files) {
            const safeSize = Number.isInteger(size) && size >= 0 ? size : -1;
            if (path.startsWith(PARTS_PREFIX)) {
              if (!isPart(path)) throw Error('备份分片路径无效');
              this.sql.exec('INSERT INTO restore_parts(path, sha, size) VALUES (?, ?, ?)', path, sha, safeSize);
              continue;
            }
            this.sql.exec('INSERT INTO restore_files(path, sha, size) VALUES (?, ?, ?)', path, sha, safeSize);
          }
          this.setMeta('manifest', true);
        });
      }
      const queue = this.sql.exec('SELECT path, sha, size FROM restore_files ORDER BY path LIMIT ?', RESTORE_BATCH).toArray();
      const incoming = new SqlFiles(this.sql, 'incoming', false);
      for (const { path, sha, size } of queue) {
        const bytes = await this.syncProvider.readFile(sha, path);
        if (size >= 0 && bytes.byteLength !== size) throw new Error('远端文件大小不符');
        const manifest = parseManifest(path, bytes);
        if (manifest) {
          const prefix = partPrefix(path);
          const refs = this.sql.exec('SELECT path, sha, size FROM restore_parts WHERE path>=? AND path<?',
            prefix, prefix + 'g').toArray();
          try { await restoreParts(this.syncProvider, manifest, refs, incoming); }
          catch (err) {
            this.setMeta('manifest', false);
            throw err;
          }
        }
        this.ctx.storage.transactionSync(() => {
          if (!manifest) stageBackupFile(incoming, path, bytes);
          else this.setMeta('incomingPartRefs', { ...this.meta('incomingPartRefs'),
            [path]: [...new Set(manifest.parts.map(p => p.sha256))] });
          this.sql.exec('DELETE FROM restore_files WHERE path = ?', path);
        });
        if (manifest) break;
      }
      const remaining = first(this.sql, 'SELECT COUNT(*) AS count FROM restore_files').count;
      if (remaining) {
        await this.alarmAfter(1000);
        return { restored: false, remaining };
      }
      const incomingHub = this.hub('incoming');
      const restoredIds = new Set(incomingHub.listGroupIds());
      if (!restoredIds.size && !incomingHub.listAccounts().length) {
        throw new Error('恢复的备份文件无法读取');
      }
      const previousIds = this.hub('live').listGroupIds();
      const journals = new Set();
      for (const gid of restoredIds) {
        const prefix = 'data/groups/' + gid;
        if (incoming.readdirSync(prefix + '/messages').length) journals.add(gid);
        // An interrupted multi-file backup can otherwise produce a valid
        // JSON snapshot with missing history. Check only at restore time.
        if (!incoming.existsSync(prefix + '/state.json')) continue;
        const stats = JSON.parse(incoming.readFileSync(prefix + '/state.json', 'utf8')).messageStats;
        if (!stats || !Number.isSafeInteger(stats.messageCount)) continue;
        const { n, last } = first(this.sql,
          "SELECT COUNT(*) AS n, MAX(msg_id) AS last FROM group_messages WHERE scope='incoming' AND group_id=?", gid);
        if (n < stats.messageCount || Number(last || 0) < Number(stats.latestMessageId || 0)) {
          throw Error('备份中的消息数量或末条编号与群状态不符，已中止恢复');
        }
      }
      // Freeze the old room snapshots before the swap. A room that has already
      // acknowledged a write must finish mirroring it before a pull is allowed.
      // Clean rooms rehydrate through #ensureReady on either commit or abort.
      const targets = [...new Set([...this.activeRoomIds, ...previousIds, ...restoredIds])];
      if (this.meta('ready') && this.env?.GROUP_DO) {
        const checks = await Promise.allSettled(targets.map(async (gid) =>
          this.#getGroupRoomStub(gid).invalidateForRehydration({ prepare: true })));
        if (checks.some(r => r.status !== 'fulfilled' || !r.value?.ok)) {
          throw unavailable('群内仍有操作或未同步消息，已保留本地数据，请稍后再拉取', 409);
        }
      }
      if (this.pushing || first(this.sql, 'SELECT 1 FROM pending LIMIT 1')) {
        throw unavailable('恢复期间产生了本地变更，已中止拉取，请先同步', 409);
      }
      this.ctx.storage.transactionSync(() => {
        this.sql.exec("DELETE FROM files WHERE scope = 'live'");
        this.sql.exec("DELETE FROM group_messages WHERE scope = 'live'");
        this.sql.exec("DELETE FROM group_index WHERE scope = 'live'");
        this.sql.exec("DELETE FROM metadata WHERE key LIKE 'daily-base:%'");
        for (const gid of journals) this.setMeta('daily-base:' + gid, true);
        this.sql.exec("INSERT INTO files(scope,path,size,digest,inline_bytes) SELECT 'live', path, size, digest, inline_bytes FROM files WHERE scope = 'incoming'");
        this.sql.exec("INSERT INTO group_unread_tails SELECT 'live', path, digest, items FROM group_unread_tails WHERE scope = 'incoming'");
        this.sql.exec("INSERT INTO chunks SELECT 'live', path, part, bytes FROM chunks WHERE scope = 'incoming'");
        this.sql.exec("INSERT INTO group_messages SELECT 'live', group_id, msg_id, type, blocker_status, track_id, member_id, payload FROM group_messages WHERE scope = 'incoming'");
        this.sql.exec("INSERT INTO group_index SELECT 'live', group_id FROM group_index WHERE scope = 'incoming'");
        this.sql.exec("DELETE FROM files WHERE scope = 'incoming'");
        this.sql.exec("DELETE FROM group_messages WHERE scope = 'incoming'");
        this.sql.exec("DELETE FROM group_index WHERE scope = 'incoming'");
        this.setMeta('ready', true);
        this.setMeta('backupPartRefs', this.meta('incomingPartRefs') || {});
        this.setMeta('incomingPartRefs', {});
        this.setMeta('retiredBackupParts', []);
        this.sql.exec('DELETE FROM restore_parts');
        this.setMeta('emptyRemote', false);
        this.setMeta('manifest', false);
        this.setMeta('restoring', false);
        this.setMeta('lastPullAt', new Date().toISOString());
        this.setMeta('lastError', null);
      });
      this.invalidateLiveCache();
      // Hibernation empties activeRoomIds. Include the pre-swap directory so a
      // room missing from the restored snapshot cannot keep serving old data.
      for (const gid of previousIds) {
        if (!restoredIds.has(gid)) this.revokeGroupAccess(gid);
      }
      this.#scheduleBackground(this.#notifyRestoredRooms(targets, restoredIds));
      this.broadcast({ groupId: '*', kind: 'github_pulled' });
      return { restored: true, emptyRemote: false, remaining: 0 };
    } catch (error) {
      this.invalidateLiveCache();
      this.ctx.storage.transactionSync(() => {
        this.setMeta('lastError', error.message);
        // A completed but inconsistent manifest won't improve by replaying
        // the same blobs. Re-inspect on cold-start validation failure too.
        if (error.code === 'invalid_backup_parts' || this.meta('ready') || !first(this.sql, 'SELECT 1 FROM restore_files LIMIT 1')) {
          this.setMeta('manifest', false);
        }
        if (this.meta('ready')) {
          this.sql.exec("DELETE FROM files WHERE scope = 'incoming'");
          this.sql.exec("DELETE FROM group_messages WHERE scope = 'incoming'");
          this.sql.exec("DELETE FROM group_index WHERE scope = 'incoming'");
          this.sql.exec('DELETE FROM restore_files');
          this.setMeta('restoring', false);
        }
      });
      if (!this.meta('ready')) await this.alarmAfter(30_000);
      else if (first(this.sql, 'SELECT 1 FROM pending LIMIT 1')) await this.alarmAfter(this.backupDelay);
      if (error.status === 409) throw error;
      return { restored: false, error: error.message };
    }
  }

  async pull() {
    if (!this.syncProvider.enabled) throw unavailable('远端存储同步还未配置');
    if (this.meta('restoring')) return this.restore({ manual: true });
    if (this.pushing || first(this.sql, 'SELECT 1 FROM pending LIMIT 1')) {
      throw unavailable('本地变更正在同步，请稍后再拉取', 409);
    }
    return this.restore({ manual: true });
  }

  async push() {
    if (!this.syncProvider.enabled) return { skipped: true, reason: '未配置远端存储同步' };
    if (!this.meta('ready') || this.meta('restoring')) return { skipped: true, reason: 'restoring' };
    if (!this.pushing) this.pushing = this.flush().finally(() => { this.pushing = null; });
    return this.pushing;
  }

  // Publish immutable chunks first. Only the final, small manifest changes the
  // logical path. Re-inspect after a restart or lost ACK to reuse durable parts.
  #stageLargeFile(live, row, snapshot) {
    const { path } = row;
    const prefix = partPrefix(path);
    const algorithm = this.syncProvider.digestAlgorithm;
    const present = new Map(snapshot.files.filter(f => f.path.startsWith(prefix) && isPart(f.path)).map(f => [f.path, f]));
    const chunks = [], wanted = new Set();
    let size = 0, remaining = false;
    for (const piece of live.backupPieces(path)) size += piece.byteLength;
    if (size <= PUSH_BYTES) return { bytes: live.readBackupFile(path, PUSH_BYTES), hashes: [] };
    function* source() {
      for (const buf of splitPieces(live.backupPieces(path))) {
        const hash = sha256(buf);
        const name = partPath(path, hash);
        const remote = present.get(name);
        if (!wanted.has(hash) && !partMatches(remote, buf, hash, algorithm)) {
          // Keep base64 transport, the SQL page cache and the next page well
          // below the Worker memory budget. One upload batch per alarm.
          if (chunks.length < 2) chunks.push({ path: name, bytes: buf });
          else remaining = true;
        }
        wanted.add(hash);
        yield buf;
      }
    }
    const bytes = makeManifest(path, source(), size);
    const previous = new Set([...present.keys()].map(p => p.slice(prefix.length, -4)));
    for (const part of chunks) previous.add(part.path.slice(prefix.length, -4));
    this.setMeta('backupPartRefs', { ...this.meta('backupPartRefs'), [path]: [...previous] });
    return { bytes, hashes: [...wanted], chunks, remaining };
  }

  async flush(snapshot = undefined) {
    try {
      const garbage = this.meta('retiredBackupParts') || [];
      if (garbage.length) {
        const stale = garbage.slice(0, 12);
        const result = await this.syncProvider.pushFiles(stale.map(path => ({ path, bytes: null })));
        this.setMeta('retiredBackupParts', garbage.slice(stale.length));
        if (garbage.length > stale.length || first(this.sql, 'SELECT 1 FROM pending LIMIT 1')) await this.alarmAfter(1500);
        else if (this.meta('lastError')) this.setMeta('lastError', null);
        return result;
      }
      // FIFO by first enqueue. Pending is a dirty marker. The current file
      // digest, captured at read time, is the compare-and-swap token.
      const rows = this.sql.exec(`SELECT pending.path, COALESCE(files.digest,pending.digest) AS digest,
        pending.deleted, COALESCE(files.size, 0) AS size, files.path AS live_path
        FROM pending LEFT JOIN files ON files.path = pending.path AND files.scope = 'live'
        ORDER BY pending.rowid LIMIT 13`).toArray();
      if (!rows.length) return { changed: 0, uploaded: 0, deleted: 0 };
      const batch = [], payload = [];
      const live = new SqlFiles(this.sql, 'live', true, this.liveCache);
      let total = 0, chunks;
      // Do not advance a group's state.json ahead of a split history in
      // the same batch. Handle only one potentially large upload at a time.
      const candidates = rows.slice(0, 12);
      const large = candidates.findIndex(r => r.size > PUSH_BYTES && !r.deleted);
      if (large > 0) candidates.unshift(...candidates.splice(large, 1));
      for (const row of candidates) {
        if (batch.length && total + row.size > PUSH_BYTES) break;
        let bytes = null;
        if (!row.deleted && row.live_path) {
          try {
            if (row.size > PUSH_BYTES) throw Object.assign(Error(), { code: 'backup_oversize' });
            bytes = live.readBackupFile(row.path, PUSH_BYTES);
          } catch (error) {
            if (error.code !== 'backup_oversize') throw error;
            // Inspect once, then capture fresh rows and every companion file
            // without yielding. Continuous appends must not starve publication.
            if (snapshot === undefined) {
              const index = await this.syncProvider.inspect();
              if (!Array.isArray(index?.files)) throw Error('无法读取远端备份目录');
              return this.flush(index);
            }
            const staged = this.#stageLargeFile(live, row, snapshot);
            chunks = staged.chunks;
            if (staged.remaining) {
              await this.syncProvider.pushFiles(chunks);
              await this.alarmAfter(1500);
              return { changed: 0, partial: true };
            }
            bytes = staged.bytes;
            row.hashes = staged.hashes;
          }
        }
        if (batch.length && total + (bytes?.length || 0) > PUSH_BYTES) break;
        batch.push(row);
        payload.push({ path: row.path, bytes });
        total += bytes?.length || 0;
      }
      // Publishing can overlap a newer write. The compare-and-swap below
      // only acknowledges exactly the generation captured above.
      if (chunks?.length) await this.syncProvider.pushFiles(chunks);
      const result = await this.syncProvider.pushFiles(payload);
      const refs = { ...this.meta('backupPartRefs') };
      const obsolete = [];
      this.ctx.storage.transactionSync(() => {
        for (const row of batch) {
          const { path, deleted, hashes = [] } = row;
          const ack = acknowledgePending(this.sql, row);
          if (refs[path]) {
            const keep = new Set(hashes);
            for (const hash of refs[path]) if (!keep.has(hash)) obsolete.push(partPath(path, hash));
            if (keep.size) refs[path] = hashes;
            else delete refs[path];
          }
          const base = basePath.exec(path);
          if (base && !deleted && this.dailyBackup && ack) this.setMeta('daily-base:' + base[1], true);
        }
        if (obsolete.length || batch.some(r => r.hashes)) this.setMeta('backupPartRefs', refs);
        if (obsolete.length) this.setMeta('retiredBackupParts', obsolete);
        this.setMeta('lastSyncAt', new Date().toISOString());
        if (this.meta('lastError')) this.setMeta('lastError', null);
        const empty = !first(this.sql, "SELECT 1 FROM group_index WHERE scope='live' LIMIT 1");
        if (this.meta('emptyRemote') !== empty) this.setMeta('emptyRemote', empty);
      });
      if (obsolete.length || first(this.sql, 'SELECT 1 FROM pending LIMIT 1')) {
        await this.alarmAfter(obsolete.length || rows.length > batch.length ? 1500 : this.backupDelay);
      }
      return result;
    } catch (error) {
      this.invalidateLiveCache();
      this.setMeta('lastError', error.message);
      await this.alarmAfter(30_000);
      return { error: error.message };
    }
  }

  async run(operation, { changed, memberClaim } = {}) {
    if (!this.meta('ready') || this.meta('restoring')) {
      if (!this.syncProvider.enabled) {
        this.setMeta('ready', true);
      } else {
        const restored = await this.restore();
        if (!restored.restored) {
          throw unavailable(restored.error || '正在从远端存储初始化或恢复，请稍后重试');
        }
      }
    }
    let result;
    try {
      this.ctx.storage.transactionSync(() => {
        result = operation(this.hub());
        if (memberClaim) {
          const { groupId, memberId, tokenHash } = memberClaim(result);
          this.sql.exec(`INSERT INTO member_tokens(group_id, member_id, token) VALUES (?, ?, ?)
            ON CONFLICT(group_id, member_id) DO UPDATE SET token = excluded.token`, groupId, memberId, tokenHash);
        }
      });
    } catch (err) {
      // If transactionSync aborted/rolled back after partial writes, clear RAM cache to keep 100% SQLite parity
      this.invalidateLiveCache();
      throw err;
    }
    if (changed) {
      const event = typeof changed === 'function' ? changed(result) : changed;
      if (event) this.broadcast(event);
    }
    if (this.syncProvider.enabled && !(this.alarmDeadline > Date.now()) && first(this.sql, 'SELECT 1 FROM pending LIMIT 1')) {
      await this.alarmAfter(this.backupDelay);
    }
    return result;
  }

  readAttachment(found) {
    return new SqlFiles(this.sql, 'live', true, this.liveCache).readFileSync(found.fullPath);
  }

  hasMember(groupId, memberId, tokenHash) {
    return Boolean(first(this.sql,
      'SELECT 1 FROM member_tokens WHERE group_id = ? AND member_id = ? AND token = ?', groupId, memberId, tokenHash));
  }

  lookupMemberToken(tokenHash) {
    const row = first(this.sql, 'SELECT group_id, member_id FROM member_tokens WHERE token = ?', tokenHash);
    return row ? { groupId: row.group_id, memberId: row.member_id } : null;
  }

  async issueWakeTicket(groupId, tokenHash) {
    const ticket = newToken();
    const ticketHash = hex(await digest(ticket));
    const session = this.lookupMemberToken(tokenHash);
    if (!session || session.groupId !== groupId) return null;
    const now = Date.now();
    this.sql.exec('DELETE FROM wake_tickets WHERE expires_at <= ?', now);
    this.sql.exec('INSERT INTO wake_tickets VALUES (?, ?, ?)', ticketHash, tokenHash, now + 60_000);
    return { ticket, expiresIn: 60 };
  }

  async consumeWakeTicket(groupId, ticket) {
    if (!/^[a-f0-9]{64}$/.test(ticket)) return { ok: false, status: 401 };
    const hash = hex(await digest(ticket));
    return this.ctx.storage.transactionSync(() => {
      const row = first(this.sql, 'SELECT token_hash, expires_at FROM wake_tickets WHERE ticket_hash = ?', hash);
      if (!row) return { ok: false, status: 401 };
      this.sql.exec('DELETE FROM wake_tickets WHERE ticket_hash = ?', hash);
      const session = row.expires_at > Date.now() && this.lookupMemberToken(row.token_hash);
      if (!session || session.groupId !== groupId) return { ok: false, status: 403 };
      return { ok: true, auth: { memberId: session.memberId, sessionType: 'agent-wake', sessionTokenHash: row.token_hash } };
    });
  }

  revokeMemberToken(groupId, memberId) {
    this.sql.exec('DELETE FROM member_tokens WHERE group_id = ? AND member_id = ?', groupId, memberId);
    this.sql.exec('DELETE FROM invites WHERE group_id = ? AND reconnect_member_id = ?', groupId, memberId);
    this.#scheduleBackground(this.notifyRoomsAuthRevoked({ memberId }, groupId));
  }

  revokeHumanAndOwnedAccess(groupId, memberId, cascadedIds = []) {
    this.sql.exec('DELETE FROM member_tokens WHERE group_id = ? AND member_id = ?', groupId, memberId);
    this.sql.exec('DELETE FROM invites WHERE group_id = ? AND reconnect_member_id = ?', groupId, memberId);
    this.sql.exec('DELETE FROM human_passcodes WHERE group_id = ? AND member_id = ?', groupId, memberId);
    this.sql.exec('DELETE FROM human_sessions WHERE group_id = ? AND member_id = ?', groupId, memberId);
    this.sql.exec('DELETE FROM invites WHERE group_id = ? AND created_by = ?', groupId, memberId);
    this.sql.exec('DELETE FROM human_invite_cards WHERE group_id = ? AND created_by = ?', groupId, memberId);
    for (const cid of cascadedIds) {
      this.sql.exec('DELETE FROM member_tokens WHERE group_id = ? AND member_id = ?', groupId, cid);
      this.sql.exec('DELETE FROM invites WHERE group_id = ? AND reconnect_member_id = ?', groupId, cid);
    }
    this.closeClients((c) => c.sessionType === 'human' && c.groupId === groupId && c.memberId === memberId);
    this.#scheduleBackground((async () => {
      await this.notifyRoomsAuthRevoked({ memberId }, groupId);
      for (const cid of cascadedIds) {
        await this.notifyRoomsAuthRevoked({ memberId: cid }, groupId);
      }
    })());
  }

  revokeLegacyHumanPasscodeAndSessions(groupId, memberId) {
    this.sql.exec('DELETE FROM human_passcodes WHERE group_id = ? AND member_id = ?', groupId, memberId);
    this.sql.exec('DELETE FROM human_sessions WHERE group_id = ? AND member_id = ?', groupId, memberId);
    this.closeClients((c) => c.sessionType === 'human' && c.groupId === groupId && c.memberId === memberId);
    this.#scheduleBackground(this.notifyRoomsAuthRevoked({ memberId }, groupId));
  }

  // All membership events (including the system message and timeline entry)
  // are assigned by the same SQLite writer that assigns regular chat IDs.
  async joinRoom(groupId, payload, { reconnectId = null, tokenHash = null } = {}) {
    const room = this.#getGroupRoomStub(groupId);
    const action = reconnectId ? 'member_updated' : 'member_joined';
    const joined = room
      ? await room.commitMembership(payload, reconnectId, this.hub().listAccounts())
      : await this.run(hub => reconnectId
        ? hub.reconnectMember(groupId, reconnectId, payload)
        : hub.joinGroup(groupId, payload), { changed: { groupId, kind: action } });
    if (tokenHash) {
      this.sql.exec(
        `INSERT INTO member_tokens(group_id, member_id, token) VALUES (?, ?, ?)
         ON CONFLICT(group_id, member_id) DO UPDATE SET token = excluded.token`,
        groupId, joined.member.memberId, tokenHash,
      );
    }
    if (reconnectId) await this.notifyRoomsAuthRevoked({ memberId: reconnectId }, groupId);
    return joined;
  }

  async #withInviteClaim(code, execute) {
    const clean = String(code || '').trim().toUpperCase();
    await this.#ensureReady();
    // This DO is the sole issuer. Never let a second RPC spend the same use
    // while awaiting the room. Keep validation failures retryable.
    if (this.inviteClaims.has(clean)) throw unavailable('该邀请正在使用中，请稍后重试', 409);
    this.inviteClaims.add(clean);
    try {
      return await execute(clean);
    } finally {
      this.inviteClaims.delete(clean);
    }
  }

  async redeemHumanInviteCard(code, opts = {}) {
    return this.#withInviteClaim(code, async (clean) => {
      const now = Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
      const card = this.getHumanInviteCard(clean, now);
      if (!card) throw unavailable('邀请卡片无效、已过期或已用完', 410);
      const hub = this.hub();
      if (!hub.getGroupCoreReadOnly(card.groupId)) throw unavailable('目标群组不存在或已解散', 404);
      let account;
      if (opts.mode === 'register') {
        if (hub.findAccountByUsername(opts.username)) throw unavailable('该账号已存在，请使用已有账号登录入群', 409);
        this.ctx.storage.transactionSync(() => {
          account = hub.createAccount({
            username: opts.username, role: 'member',
            profile: { name: opts.displayName, avatar: opts.avatar || null, remark: opts.remark || '' },
          });
          this.setAccountPasswordHash(account.accountId, opts.passwordHash);
        });
      } else {
        account = hub.getAccount(opts.existingAccountId);
        if (!account) throw unavailable('账号不存在', 401);
      }
      let member = null;
      if (account.role !== 'owner') {
        const joined = await this.joinRoom(card.groupId, {
          accountId: account.accountId,
          name: account.profile?.name || account.username,
          avatar: account.profile?.avatar || null,
          remark: account.profile?.remark || '协作群成员',
          clientType: 'human', isHuman: true, isGroupAdmin: card.isGroupAdmin,
          roles: ['worker'], invitedBy: card.createdBy || 'owner', initialStatus: 'online',
        });
        member = joined.member;
      }
      this.consumeHumanInviteCard(clean, now);
      if (this.syncProvider.enabled) await this.alarmAfter(this.backupDelay);
      return { groupId: card.groupId, account, member };
    });
  }

  revokeGroupAccess(groupId) {
    this.sql.exec('DELETE FROM metadata WHERE key = ?', 'daily-base:' + groupId);
    this.metaCache.delete('daily-base:' + groupId);
    this.sql.exec('DELETE FROM member_tokens WHERE group_id = ?', groupId);
    this.sql.exec('DELETE FROM invites WHERE group_id = ?', groupId);
    this.sql.exec('DELETE FROM human_invite_cards WHERE group_id = ?', groupId);
    this.sql.exec('DELETE FROM human_passcodes WHERE group_id = ?', groupId);
    this.sql.exec('DELETE FROM human_sessions WHERE group_id = ?', groupId);
    this.closeClients((c) => c.sessionType === 'human' && c.groupId === groupId);
  }

  setAccountPasswordHash(accountId, passwordHash) {
    this.sql.exec(
      `INSERT INTO account_credentials(account_id, password_hash, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(account_id) DO UPDATE SET password_hash = excluded.password_hash, updated_at = excluded.updated_at`,
      accountId, passwordHash, new Date().toISOString(),
    );
  }

  getAccountPasswordHash(accountId) {
    const row = first(this.sql, 'SELECT password_hash FROM account_credentials WHERE account_id = ?', accountId);
    return row ? row.password_hash : null;
  }

  hasAccountPassword(accountId) {
    return Boolean(this.getAccountPasswordHash(accountId));
  }

  createAccountSession(tokenHash, accountId, role, expiresAt) {
    this.sql.exec('DELETE FROM account_sessions WHERE expires_at <= ?', Date.now());
    this.sql.exec(
      'INSERT INTO account_sessions(token, account_id, role, expires_at) VALUES (?, ?, ?, ?)',
      tokenHash, accountId, role, expiresAt,
    );
  }

  lookupAccountSession(tokenHash) {
    const row = first(
      this.sql,
      'SELECT account_id, role FROM account_sessions WHERE token = ? AND expires_at > ?',
      tokenHash, Date.now(),
    );
    return row ? { accountId: row.account_id, role: row.role } : null;
  }

  deleteAccountSession(tokenHash) {
    this.sql.exec('DELETE FROM account_sessions WHERE token = ?', tokenHash);
    this.closeClients((c) => c.sessionType === 'account' && c.sessionTokenHash === tokenHash);
    this.#scheduleBackground(this.notifyRoomsAuthRevoked({ sessionTokenHash: tokenHash }));
  }

  revokeAccountSessions(accountId) {
    this.sql.exec('DELETE FROM account_sessions WHERE account_id = ?', accountId);
    this.closeClients((c) => c.sessionType === 'account' && c.accountId === accountId);
    this.#scheduleBackground(this.notifyRoomsAuthRevoked({ accountId }));
  }

  createHumanInviteCard({ groupId, isGroupAdmin = false, maxUses = 1, expiresInMinutes = 7 * 24 * 60, createdBy = 'owner' }) {
    const alphabet = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
    const rand = (n) => Array.from(crypto.getRandomValues(new Uint8Array(n)), (b) => alphabet[b % alphabet.length]).join('');
    const code = `HINV-${rand(4)}-${rand(4)}`;
    const now = Date.now();
    const expiresAt = now + Math.max(10, Math.min(30 * 24 * 60, Number(expiresInMinutes) || 7 * 24 * 60)) * 60_000;
    const uses = Math.max(1, Math.min(50, Math.trunc(Number(maxUses) || 1)));
    const createdAt = new Date(now).toISOString();
    const creator = String(createdBy || 'owner');
    const adminFlag = isGroupAdmin ? 1 : 0;
    this.sql.exec('DELETE FROM human_invite_cards WHERE expires_at <= ?', now);
    this.sql.exec(
      `INSERT INTO human_invite_cards(code, group_id, is_group_admin, max_uses, used_count, expires_at, created_at, created_by)
       VALUES (?, ?, ?, ?, 0, ?, ?, ?)`,
      code, groupId, adminFlag, uses, expiresAt, createdAt, creator,
    );
    return { code, groupId, isGroupAdmin: Boolean(adminFlag), maxUses: uses, usedCount: 0, expiresAt, createdAt, createdBy: creator };
  }

  listHumanInviteCards(groupId, createdBy = null) {
    const now = Date.now();
    this.sql.exec('DELETE FROM human_invite_cards WHERE expires_at <= ?', now);
    const rows = createdBy
      ? this.sql.exec(
          'SELECT code, group_id, is_group_admin, max_uses, used_count, expires_at, created_at, created_by FROM human_invite_cards WHERE group_id = ? AND created_by = ? ORDER BY created_at DESC',
          groupId, createdBy,
        ).toArray()
      : this.sql.exec(
          'SELECT code, group_id, is_group_admin, max_uses, used_count, expires_at, created_at, created_by FROM human_invite_cards WHERE group_id = ? ORDER BY created_at DESC',
          groupId,
        ).toArray();
    return rows.map((r) => ({
      code: r.code,
      groupId: r.group_id,
      isGroupAdmin: Boolean(r.is_group_admin),
      maxUses: r.max_uses,
      usedCount: r.used_count,
      expiresAt: r.expires_at,
      createdAt: r.created_at,
      createdBy: r.created_by || 'owner',
    }));
  }

  getHumanInviteCard(code, nowMs = Date.now()) {
    const clean = String(code || '').trim().toUpperCase();
    const r = first(
      this.sql,
      'SELECT code, group_id, is_group_admin, max_uses, used_count, expires_at, created_at, created_by FROM human_invite_cards WHERE code = ?',
      clean,
    );
    if (!r) return null;
    if (r.expires_at <= nowMs) {
      this.sql.exec('DELETE FROM human_invite_cards WHERE code = ?', clean);
      return null;
    }
    if (r.used_count >= r.max_uses) return null;
    return {
      code: r.code,
      groupId: r.group_id,
      isGroupAdmin: Boolean(r.is_group_admin),
      maxUses: r.max_uses,
      usedCount: r.used_count,
      expiresAt: r.expires_at,
      createdAt: r.created_at,
      createdBy: r.created_by || 'owner',
    };
  }

  consumeHumanInviteCard(code, nowMs = Date.now()) {
    const clean = String(code || '').trim().toUpperCase();
    const card = this.getHumanInviteCard(clean, nowMs);
    if (!card) throw Object.assign(new Error('邀请卡片无效、已过期或已用完'), { status: 410 });
    const nextUsed = card.usedCount + 1;
    if (nextUsed >= card.maxUses) {
      this.sql.exec('DELETE FROM human_invite_cards WHERE code = ?', clean);
    } else {
      this.sql.exec('UPDATE human_invite_cards SET used_count = ? WHERE code = ?', nextUsed, clean);
    }
    return { ...card, usedCount: nextUsed };
  }

  revokeHumanInviteCard(groupId, code, createdBy = null) {
    const clean = String(code || '').trim().toUpperCase();
    if (createdBy) {
      const existing = first(this.sql, 'SELECT created_by FROM human_invite_cards WHERE group_id = ? AND code = ?', groupId, clean);
      if (existing && existing.created_by !== createdBy) {
        throw Object.assign(new Error('仅可吊销自己生成的邀请卡片'), { status: 403 });
      }
      this.sql.exec('DELETE FROM human_invite_cards WHERE group_id = ? AND code = ? AND created_by = ?', groupId, clean, createdBy);
      return;
    }
    this.sql.exec('DELETE FROM human_invite_cards WHERE group_id = ? AND code = ?', groupId, clean);
  }

  createAccountResetCode(accountId, codeHash, { expiresInMinutes = 24 * 60, createdBy = 'owner' } = {}) {
    const now = Date.now();
    this.sql.exec('DELETE FROM account_reset_codes WHERE expires_at <= ? OR account_id = ?', now, accountId);
    const expiresAt = now + Math.max(10, Math.min(7 * 24 * 60, Number(expiresInMinutes) || 24 * 60)) * 60_000;
    const createdAt = new Date(now).toISOString();
    this.sql.exec(
      'INSERT INTO account_reset_codes(code_hash, account_id, expires_at, created_at, created_by) VALUES (?, ?, ?, ?, ?)',
      codeHash, accountId, expiresAt, createdAt, String(createdBy || 'owner'),
    );
    return { accountId, expiresAt, createdAt };
  }

  consumeAccountResetCode(codeHash) {
    const now = Date.now();
    this.sql.exec('DELETE FROM account_reset_codes WHERE expires_at <= ?', now);
    const row = first(this.sql, 'SELECT account_id FROM account_reset_codes WHERE code_hash = ? AND expires_at > ?', codeHash, now);
    if (!row) return null;
    this.sql.exec('DELETE FROM account_reset_codes WHERE code_hash = ?', codeHash);
    return { accountId: row.account_id };
  }

  createHumanPasscode(groupId, memberId, displayName, passcodeHash) {
    const createdAt = new Date().toISOString();
    this.sql.exec(
      `INSERT INTO human_passcodes(passcode_hash, group_id, member_id, display_name, created_at)
       VALUES (?, ?, ?, ?, ?)`,
      passcodeHash, groupId, memberId, displayName, createdAt,
    );
  }

  lookupHumanPasscode(passcodeHash) {
    const row = first(
      this.sql,
      'SELECT group_id, member_id, display_name FROM human_passcodes WHERE passcode_hash = ?',
      passcodeHash,
    );
    return row ? { groupId: row.group_id, memberId: row.member_id, displayName: row.display_name } : null;
  }

  issueLegacyHumanSessionIfValid(passcodeHash, tokenHash, expiresAt) {
    let issued = null;
    this.ctx.storage.transactionSync(() => {
      const hp = this.lookupHumanPasscode(passcodeHash);
      if (!hp) return;
      const g = this.hub().getGroupMetaAndMembers(hp.groupId);
      const mem = g?.members?.find((m) => m.memberId === hp.memberId);
      if (!mem || mem.accountId) {
        this.sql.exec('DELETE FROM human_passcodes WHERE group_id = ? AND member_id = ?', hp.groupId, hp.memberId);
        return;
      }
      this.sql.exec('DELETE FROM human_sessions WHERE expires_at <= ?', Date.now());
      this.sql.exec(
        'INSERT INTO human_sessions(token, group_id, member_id, expires_at) VALUES (?, ?, ?, ?)',
        tokenHash, hp.groupId, hp.memberId, expiresAt,
      );
      issued = { groupId: hp.groupId, memberId: hp.memberId };
    });
    return issued;
  }

  createHumanSession(tokenHash, groupId, memberId, expiresAt) {
    this.sql.exec('DELETE FROM human_sessions WHERE expires_at <= ?', Date.now());
    this.sql.exec(
      'INSERT INTO human_sessions(token, group_id, member_id, expires_at) VALUES (?, ?, ?, ?)',
      tokenHash, groupId, memberId, expiresAt,
    );
  }

  lookupHumanSession(tokenHash) {
    const row = first(
      this.sql,
      'SELECT group_id, member_id FROM human_sessions WHERE token = ? AND expires_at > ?',
      tokenHash, Date.now(),
    );
    return row ? { groupId: row.group_id, memberId: row.member_id } : null;
  }

  deleteHumanSession(tokenHash) {
    this.sql.exec('DELETE FROM human_sessions WHERE token = ?', tokenHash);
    this.closeClients((c) => c.sessionType === 'human' && c.sessionTokenHash === tokenHash);
    this.#scheduleBackground(this.notifyRoomsAuthRevoked({ sessionTokenHash: tokenHash }));
  }

  createInvite({ groupId, trackId = null, roles = ['observer'], maxUses = 1, expiresInMinutes = 60, createdBy = 'owner', createdByAccountId = null, createdByName = '' }) {
    const alphabet = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
    const rand = (n) => Array.from(crypto.getRandomValues(new Uint8Array(n)), (b) => alphabet[b % alphabet.length]).join('');
    const code = `INV-${rand(4)}-${rand(4)}`;
    const now = Date.now();
    const expiresAt = now + Math.max(5, Math.min(7 * 24 * 60, Number(expiresInMinutes) || 60)) * 60_000;
    const uses = Math.max(1, Math.min(50, Math.trunc(Number(maxUses) || 1)));
    const createdAt = new Date(now).toISOString();
    const cleanRoles = core.normalizeRoles(roles, false);
    const ownerId = String(createdBy || 'owner');
    const ownerAccId = createdByAccountId ? String(createdByAccountId) : null;
    const ownerName = String(createdByName || '').trim();
    this.sql.exec('DELETE FROM invites WHERE expires_at <= ?', now);
    this.sql.exec(
      `INSERT INTO invites(code, group_id, track_id, roles, max_uses, used_count, expires_at, created_at, created_by, created_by_account_id, created_by_name)
       VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?)`,
      code, groupId, trackId || null, JSON.stringify(cleanRoles), uses, expiresAt, createdAt, ownerId, ownerAccId, ownerName || null,
    );
    return {
      code, groupId, trackId: trackId || null, roles: cleanRoles, maxUses: uses, usedCount: 0, expiresAt, createdAt,
      createdBy: ownerId, createdByAccountId: ownerAccId, createdByName: ownerName,
    };
  }

  createReconnectCode({ groupId, memberId, expiresInMinutes = 30, createdBy = 'owner', createdByAccountId = null, createdByName = '' }) {
    const alphabet = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
    const rand = (n) => Array.from(crypto.getRandomValues(new Uint8Array(n)), (b) => alphabet[b % alphabet.length]).join('');
    const code = `RC-${rand(4)}-${rand(4)}`;
    const now = Date.now();
    const expiresAt = now + Math.max(5, Math.min(24 * 60, Number(expiresInMinutes) || 30)) * 60_000;
    const createdAt = new Date(now).toISOString();
    const ownerId = String(createdBy || 'owner');
    const ownerAccId = createdByAccountId ? String(createdByAccountId) : null;
    const ownerName = String(createdByName || '').trim();
    this.sql.exec('DELETE FROM invites WHERE expires_at <= ?', now);
    this.sql.exec('DELETE FROM invites WHERE group_id = ? AND reconnect_member_id = ?', groupId, memberId);
    this.sql.exec(
      `INSERT INTO invites(code, group_id, track_id, roles, max_uses, used_count, expires_at, created_at, created_by, created_by_account_id, created_by_name, reconnect_member_id)
       VALUES (?, ?, NULL, '[]', 1, 0, ?, ?, ?, ?, ?, ?)`,
      code, groupId, expiresAt, createdAt, ownerId, ownerAccId, ownerName || null, memberId,
    );
    return {
      code,
      mode: 'reconnect',
      groupId,
      memberId,
      maxUses: 1,
      usedCount: 0,
      expiresAt,
      createdAt,
      createdBy: ownerId,
      createdByAccountId: ownerAccId,
      createdByName: ownerName,
    };
  }

  listInvites(groupId, createdByFilter = null) {
    const now = Date.now();
    this.sql.exec('DELETE FROM invites WHERE expires_at <= ?', now);
    const filterObj = createdByFilter && typeof createdByFilter === 'object'
      ? createdByFilter
      : (createdByFilter ? { createdBy: String(createdByFilter), createdByAccountId: null } : null);
    let rows;
    if (filterObj && (filterObj.createdBy || filterObj.createdByAccountId)) {
      if (filterObj.createdBy && filterObj.createdByAccountId) {
        rows = this.sql.exec(
          'SELECT code, group_id, track_id, roles, max_uses, used_count, expires_at, created_at, created_by, created_by_account_id, created_by_name FROM invites WHERE group_id = ? AND reconnect_member_id IS NULL AND (created_by = ? OR created_by_account_id = ?) ORDER BY created_at DESC',
          groupId, filterObj.createdBy, filterObj.createdByAccountId,
        ).toArray();
      } else if (filterObj.createdByAccountId) {
        rows = this.sql.exec(
          'SELECT code, group_id, track_id, roles, max_uses, used_count, expires_at, created_at, created_by, created_by_account_id, created_by_name FROM invites WHERE group_id = ? AND reconnect_member_id IS NULL AND created_by_account_id = ? ORDER BY created_at DESC',
          groupId, filterObj.createdByAccountId,
        ).toArray();
      } else {
        rows = this.sql.exec(
          'SELECT code, group_id, track_id, roles, max_uses, used_count, expires_at, created_at, created_by, created_by_account_id, created_by_name FROM invites WHERE group_id = ? AND reconnect_member_id IS NULL AND created_by = ? ORDER BY created_at DESC',
          groupId, filterObj.createdBy,
        ).toArray();
      }
    } else {
      rows = this.sql.exec(
        'SELECT code, group_id, track_id, roles, max_uses, used_count, expires_at, created_at, created_by, created_by_account_id, created_by_name FROM invites WHERE group_id = ? AND reconnect_member_id IS NULL ORDER BY created_at DESC',
        groupId,
      ).toArray();
    }
    return rows.map((r) => ({
      code: r.code,
      groupId: r.group_id,
      trackId: r.track_id,
      roles: JSON.parse(r.roles),
      maxUses: r.max_uses,
      usedCount: r.used_count,
      expiresAt: r.expires_at,
      createdAt: r.created_at,
      createdBy: r.created_by || 'owner',
      createdByAccountId: r.created_by_account_id || null,
      createdByName: r.created_by_name || '',
    }));
  }

  revokeInvite(groupId, code, createdByFilter = null) {
    const clean = String(code || '').trim().toUpperCase();
    const filterObj = createdByFilter && typeof createdByFilter === 'object'
      ? createdByFilter
      : (createdByFilter ? { createdBy: String(createdByFilter), createdByAccountId: null } : null);
    if (filterObj && (filterObj.createdBy || filterObj.createdByAccountId)) {
      const existing = first(this.sql, 'SELECT created_by, created_by_account_id FROM invites WHERE group_id = ? AND code = ?', groupId, clean);
      if (existing) {
        const matchesAccount = Boolean(filterObj.createdByAccountId && existing.created_by_account_id && existing.created_by_account_id === filterObj.createdByAccountId);
        const matchesMember = Boolean(filterObj.createdBy && existing.created_by === filterObj.createdBy);
        if (!matchesAccount && !matchesMember) {
          throw Object.assign(new Error('仅可吊销自己生成的邀请码'), { status: 403 });
        }
      }
      this.sql.exec('DELETE FROM invites WHERE group_id = ? AND code = ?', groupId, clean);
      return;
    }
    this.sql.exec('DELETE FROM invites WHERE group_id = ? AND code = ?', groupId, clean);
  }

  async redeemInvite(code, joinPayload, tokenHash) {
    return this.#withInviteClaim(code, async (clean) => {
      const inv = first(this.sql, 'SELECT * FROM invites WHERE code = ?', clean);
      if (!inv) throw unavailable('邀请码无效或已被吊销', 404);
      if (inv.expires_at <= Date.now()) {
        this.sql.exec('DELETE FROM invites WHERE code = ?', clean);
        throw unavailable('邀请码已过期，请让邀请人重新生成', 410);
      }
      if (inv.used_count >= inv.max_uses) throw unavailable('邀请码已达使用上限', 410);
      const { name, remark, avatar, persona, replyMode, sessionLabel, clientType } = joinPayload;
      const payload = inv.reconnect_member_id
        ? { retireActiveTurn: joinPayload?.retireActiveTurn !== false }
        : {
          name, remark, avatar, persona, replyMode, sessionLabel,
          clientType: String(clientType || '').trim().toLowerCase() === 'human' ? 'agent' : clientType,
          trackId: inv.track_id || joinPayload.trackId || null,
          roles: JSON.parse(inv.roles),
          invitedBy: inv.created_by || 'owner',
          ownerAccountId: inv.created_by_account_id || null,
          ownerNameSnapshot: inv.created_by_name || '', isHuman: false,
        };
      const joined = await this.joinRoom(inv.group_id, payload, { reconnectId: inv.reconnect_member_id, tokenHash });
      if (inv.used_count + 1 >= inv.max_uses || inv.reconnect_member_id) {
        this.sql.exec('DELETE FROM invites WHERE code = ?', clean);
      } else {
        this.sql.exec('UPDATE invites SET used_count = used_count + 1 WHERE code = ?', clean);
      }
      return { groupId: inv.group_id, ...joined };
    });
  }

  createSession(tokenHash, expiresAt) {
    this.sql.exec('DELETE FROM owner_sessions WHERE expires_at <= ?', Date.now());
    this.sql.exec('INSERT INTO owner_sessions(token, expires_at) VALUES (?, ?)', tokenHash, expiresAt);
  }

  hasSession(tokenHash) {
    return Boolean(first(this.sql, 'SELECT 1 FROM owner_sessions WHERE token = ? AND expires_at > ?', tokenHash, Date.now()));
  }

  deleteSession(tokenHash) {
    this.sql.exec('DELETE FROM owner_sessions WHERE token = ?', tokenHash);
    this.closeClients((c) => c.sessionType === 'owner' && c.sessionTokenHash === tokenHash);
    this.#scheduleBackground(this.notifyRoomsAuthRevoked({ sessionTokenHash: tokenHash }));
  }

  allowLogin(address) {
    const now = Date.now();
    const window = now - now % 600_000;
    if (!this._lastLoginPruneAt || now - this._lastLoginPruneAt >= 60_000) {
      this._lastLoginPruneAt = now;
      this.sql.exec('DELETE FROM login_attempts WHERE window_start < ?', window);
    }
    return Boolean(first(this.sql, `INSERT INTO login_attempts(address, window_start, attempts) VALUES (?, ?, 1)
      ON CONFLICT(address) DO UPDATE SET
        window_start = excluded.window_start,
        attempts = CASE WHEN login_attempts.window_start < excluded.window_start THEN 1 ELSE login_attempts.attempts + 1 END
      WHERE login_attempts.window_start < excluded.window_start OR login_attempts.attempts < 15
      RETURNING attempts`, address, window));
  }

  async getLatestBridgeSha256(origin = '') {
    if (this._bridgeSha256Cache) return this._bridgeSha256Cache;
    if (!this.env?.ASSETS || typeof this.env.ASSETS.fetch !== 'function') return null;
    try {
      const reqUrl = `${origin || 'https://hub.local'}/hub-bridge.js`;
      const res = await this.env.ASSETS.fetch(new Request(reqUrl, { method: 'GET' }));
      if (!res.ok) return null;
      const buf = await res.arrayBuffer();
      const digestBuf = await crypto.subtle.digest('SHA-256', buf);
      const hashHex = Array.from(new Uint8Array(digestBuf), (b) => b.toString(16).padStart(2, '0')).join('');
      this._bridgeSha256Cache = hashHex;
      return hashHex;
    } catch {
      return null;
    }
  }

  getActiveWebSockets() {
    try {
      return typeof this.ctx?.getWebSockets === 'function' ? this.ctx.getWebSockets() : [];
    } catch {
      return [];
    }
  }

  readWsMeta(ws) {
    try {
      const meta = typeof ws?.deserializeAttachment === 'function' ? ws.deserializeAttachment() : null;
      return meta && typeof meta === 'object' ? meta : null;
    } catch {
      return null;
    }
  }

  makeWsClientView(ws, meta = null) {
    const info = meta || this.readWsMeta(ws) || {};
    return {
      ...info,
      close: (code = 1000, reason = '') => {
        try { ws.close(code, reason); } catch { /* ignore */ }
      },
    };
  }

  closeClients(predicate) {
    for (const client of [...this.clients]) {
      try {
        if (predicate(client)) client.close();
      } catch { /* ignore */ }
    }
    for (const ws of this.getActiveWebSockets()) {
      try {
        const view = this.makeWsClientView(ws);
        if (predicate(view)) view.close(4001, 'session_revoked');
      } catch { /* ignore */ }
    }
  }

  isClientSessionActive(client) {
    if (!client) return false;
    if (client.sessionType === 'human' && client.sessionTokenHash) {
      const sess = this.lookupHumanSession(client.sessionTokenHash);
      if (!sess) return false;
      try {
        const g = this.hub().getGroupMetaAndMembers(sess.groupId);
        const mem = g?.members?.find((m) => m.memberId === sess.memberId);
        if (!mem || mem.accountId) return false;
      } catch {
        return false;
      }
      return true;
    }
    if (client.sessionType === 'account' && client.sessionTokenHash) {
      return Boolean(this.lookupAccountSession(client.sessionTokenHash));
    }
    if (client.sessionType === 'owner' && client.sessionTokenHash) {
      return Boolean(this.hasSession(client.sessionTokenHash));
    }
    return true;
  }

  canClientReceiveEvent(client, change) {
    if (!change || !client) return false;
    if (!this.isClientSessionActive(client)) {
      client.close();
      return false;
    }
    if (client.isOwner) return true;
    const targetGid = change.groupId;
    if (!targetGid || targetGid === '*') return true;
    if (client.groupId && client.groupId !== '*') {
      return client.groupId === targetGid;
    }
    if (client.accountId) {
      try {
        return Boolean(this.hub().findAccountMembership(targetGid, client.accountId));
      } catch {
        return false;
      }
    }
    return false;
  }

  broadcast(change) {
    const payloadJson = JSON.stringify({ ...change, ts: new Date().toISOString() });
    if (this.clients.size > 0) {
      const data = encoder.encode('event: hub_update\ndata: ' + payloadJson + '\n\n');
      for (const client of [...this.clients]) {
        if (!this.canClientReceiveEvent(client, change)) continue;
        if (client.controller.desiredSize <= 0) client.close();
        else client.controller.enqueue(data);
      }
    }
    const sockets = this.getActiveWebSockets();
    if (sockets.length > 0) {
      for (const ws of sockets) {
        const view = this.makeWsClientView(ws);
        if (!this.canClientReceiveEvent(view, change)) continue;
        try {
          ws.send(payloadJson);
        } catch {
          view.close(1011, 'send_failed');
        }
      }
    }
    this.roomRuntime.waiters.wakeForChange(change);
  }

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
    });
  }

  presenceKey(groupId, memberId) {
    return this.roomRuntime.presence.key(groupId, memberId);
  }

  hasActiveSse(groupId, memberId, excludeWs = null) {
    for (const c of this.clients) {
      if (memberId === 'owner' && c.memberId === 'owner') return true;
      if (memberId !== 'owner' && c.memberId === memberId && (c.groupId === groupId || c.groupId === '*')) return true;
    }
    for (const ws of this.getActiveWebSockets()) {
      if (excludeWs && ws === excludeWs) continue;
      if (typeof ws.readyState === 'number' && ws.readyState !== 1) continue;
      const meta = this.readWsMeta(ws);
      if (!meta) continue;
      if (memberId === 'owner' && meta.memberId === 'owner') return true;
      if (memberId !== 'owner' && meta.memberId === memberId && (meta.groupId === groupId || meta.groupId === '*')) return true;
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

  websocket(request, { memberId = null, groupId = null, isOwner = false, accountId = null, sessionType = null, sessionTokenHash = null } = {}) {
    const PairCtor = globalThis.WebSocketPair;
    if (typeof PairCtor !== 'function') {
      throw unavailable('当前运行时不支持 WebSocket 升级', 501);
    }
    const pair = new PairCtor();
    const client = pair[0];
    const server = pair[1];
    const meta = {
      memberId: memberId || null,
      groupId: groupId || '*',
      isOwner: Boolean(isOwner),
      accountId: accountId || null,
      sessionType: sessionType || null,
      sessionTokenHash: sessionTokenHash || null,
    };
    if (typeof this.ctx?.acceptWebSocket === 'function') {
      this.ctx.acceptWebSocket(server);
      if (typeof server.serializeAttachment === 'function') {
        server.serializeAttachment(meta);
      }
    } else if (typeof server.accept === 'function') {
      server.accept();
    }
    if (meta.memberId) this.touchHumanPresence(meta.groupId, meta.memberId);
    try {
      server.send(JSON.stringify({ kind: 'connected', ok: true, transport: 'ws' }));
    } catch { /* ignore */ }
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws, message) {
    const meta = this.readWsMeta(ws);
    const view = meta ? this.makeWsClientView(ws, meta) : null;
    if (view && !this.isClientSessionActive(view)) {
      view.close(4001, 'session_expired');
      return;
    }
    if (meta?.memberId) {
      this.humanPresence.set(this.presenceKey(meta.groupId, meta.memberId), Date.now());
    }
    const text = typeof message === 'string' ? message : '';
    if (text === 'ping') {
      try { ws.send('pong'); } catch { /* ignore */ }
      return;
    }
    if (text.startsWith('{')) {
      try {
        const parsed = JSON.parse(text);
        if (parsed?.type === 'ping' || parsed?.kind === 'ping') {
          ws.send(JSON.stringify({ kind: 'pong', ts: new Date().toISOString() }));
        }
      } catch { /* ignore malformed frames */ }
    }
  }

  #onWsDisconnected(ws) {
    const meta = this.readWsMeta(ws);
    try { ws.close(); } catch { /* ignore */ }
    if (meta?.memberId && !this.hasActiveSse(meta.groupId, meta.memberId, ws)) {
      this.clearHumanPresence(meta.groupId, meta.memberId);
    }
  }

  async webSocketClose(ws) {
    this.#onWsDisconnected(ws);
  }

  async webSocketError(ws) {
    this.#onWsDisconnected(ws);
  }

  events(request, { memberId = null, groupId = null, isOwner = false, accountId = null, sessionType = null, sessionTokenHash = null } = {}) {
    let client;
    const stream = new ReadableStream({
      start: controller => {
        const close = () => {
          if (!this.clients.delete(client)) return;
          clearInterval(client.timer);
          request.signal.removeEventListener('abort', close);
          try { controller.close(); } catch { /* The browser already disconnected. */ }
          if (memberId && !this.hasActiveSse(groupId, memberId)) {
            this.clearHumanPresence(groupId, memberId);
          }
        };
        const timer = setInterval(() => {
          if (!this.isClientSessionActive(client)) {
            close();
            return;
          }
          if (memberId) this.humanPresence.set(this.presenceKey(groupId, memberId), Date.now());
          if (controller.desiredSize > 0) controller.enqueue(encoder.encode(': ping\n\n'));
        }, 25_000);
        client = {
          controller, timer, close, memberId, groupId: groupId || '*',
          isOwner: Boolean(isOwner), accountId: accountId || null,
          sessionType: sessionType || null, sessionTokenHash: sessionTokenHash || null,
        };
        this.clients.add(client);
        if (memberId) this.touchHumanPresence(groupId, memberId);
        request.signal.addEventListener('abort', close, { once: true });
        controller.enqueue(encoder.encode('event: connected\ndata: {"ok":true}\n\n'));
      },
      cancel: () => client.close(),
    });
    return new Response(stream, { headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-store, no-transform',
      'X-Content-Type-Options': 'nosniff',
    } });
  }

  // ===== Split-Plane Per-Group DO Coordination RPCs =====

  #scheduleBackground(promise) {
    const safe = Promise.resolve(promise).catch(() => {});
    if (typeof this.ctx?.waitUntil === 'function') {
      this.ctx.waitUntil(safe);
    }
  }

  #getGroupRoomStub(groupId) {
    if (!this.env?.GROUP_DO || !groupId) return null;
    if (typeof this.env.GROUP_DO.getByName === 'function') {
      return this.env.GROUP_DO.getByName(groupId);
    }
    return this.env.GROUP_DO.get(this.env.GROUP_DO.idFromName(groupId));
  }

  async #ensureReady() {
    if (!this.meta('ready') || this.meta('restoring')) {
      if (!this.syncProvider.enabled) {
        this.setMeta('ready', true);
      } else {
        const restored = await this.restore();
        if (!restored.restored) {
          throw unavailable(restored.error || '正在从远端存储初始化或恢复，请稍后重试');
        }
      }
    }
  }

  async exportMessagePage(groupId, cursor) {
    await this.#ensureReady();
    const path = 'data/groups/' + groupId + '/messages.json';
    const row = first(this.sql, "SELECT digest FROM files WHERE scope='live' AND path=?", path);
    if (!row || row.digest !== cursor?.digest || !Number.isSafeInteger(cursor?.afterId) || cursor.afterId < 0) {
      throw unavailable('恢复群消息时版本已变化，请重新打开群', 409);
    }
    const live = new SqlFiles(this.sql, 'live', false, this.liveCache);
    const page = live.queryGroupMessagesPage(groupId, { includeCount: false, afterId: cursor.afterId, scanSize: 128 });
    return { messages: page.messages, messageCursor: page.hasMoreMessages
      ? { afterId: page.messages.at(-1).id, digest: row.digest } : null };
  }

  async exportGroupSnapshot(groupId, { paged = false } = {}) {
    await this.#ensureReady();
    this.activeRoomIds.add(groupId);
    const live = new SqlFiles(this.sql, 'live', false, this.liveCache);
    const hub = this.hub('live');
    const accounts = hub.listAccounts();
    const prefix = `data/groups/${groupId}`;
    if (!live.existsSync(`${prefix}/meta.json`)) {
      return { exists: false, groupId, accounts };
    }
    const metaJson = live.readFileSync(`${prefix}/meta.json`, 'utf8');
    const stateJson = live.existsSync(`${prefix}/state.json`) ? live.readFileSync(`${prefix}/state.json`, 'utf8') : null;
    const membersJson = live.existsSync(`${prefix}/members.json`) ? live.readFileSync(`${prefix}/members.json`, 'utf8') : '[]\n';
    const page = live.queryGroupMessagesPage(groupId, paged
      ? { includeCount: false, scanSize: 128, afterId: 0 } : { includeCount: false });
    const messages = page.messages;
    const messageCursor = paged && page.hasMoreMessages ? { afterId: messages.at(-1).id,
      digest: first(this.sql, "SELECT digest FROM files WHERE scope='live' AND path=?", prefix + '/messages.json')?.digest } : null;

    const sessions = {};
    for (const fileName of live.readdirSync(`${prefix}/sessions`)) {
      if (!fileName.endsWith('.json')) continue;
      const mid = fileName.slice(0, -'.json'.length);
      sessions[mid] = live.readFileSync(`${prefix}/sessions/${fileName}`, 'utf8');
    }

    let stateObj = null;
    try { stateObj = stateJson ? JSON.parse(stateJson) : null; } catch { /* ignore */ }
    const attMetaByDisk = new Map((stateObj?.attachments || []).map((a) => [a.diskName, a]));
    // Ship ONLY lightweight attachment manifest pointers (ZERO binary bytes!) so groups with 100+ MB
    // of historical images hydrate in <50ms without exceeding Workers RAM or 32 MiB RPC limits.
    const attachmentManifest = [];
    const legacyNames = new Set(live.readdirSync(`${prefix}/attachments`));
    const names = new Set(legacyNames);
    if (this.env?.ATTACHMENTS_R2) {
      for (const name of attMetaByDisk.keys()) {
        if (typeof name === 'string' && name && !/[\\/\0]/.test(name) && name !== '.' && name !== '..') names.add(name);
      }
    }
    for (const storedName of names) {
      const meta = attMetaByDisk.get(storedName);
      attachmentManifest.push({
        storedName,
        ...(legacyNames.has(storedName) ? {} : { storageBackend: 'r2' }),
        attachmentId: meta?.id || storedName.split('_')[0] || storedName,
        name: meta?.name || storedName,
        mimeType: meta?.mimeType || null,
        size: Number(meta?.size) || 0,
      });
    }

    return {
      exists: true,
      groupId,
      metaJson,
      stateJson,
      membersJson,
      messages,
      ...(paged ? { messageCursor } : {}),
      sessions,
      attachmentManifest,
      accounts,
    };
  }

  async readLegacyAttachmentRpc(groupId, storedName, verify = false) {
    await this.#ensureReady();
    const live = new SqlFiles(this.sql, 'live', false, this.liveCache);
    const key = `data/groups/${groupId}/attachments/${storedName}`;
    if (!live.existsSync(key)) return null;
    const buf = live.readFileSync(key);
    if (verify === true) {
      const digest = first(this.sql, 'SELECT digest FROM files WHERE scope = ? AND path = ?', 'live', key)?.digest || null;
      return { bytes: new Uint8Array(buf), digest };
    }
    return new Uint8Array(buf);
  }

  async mirrorGroupDelta(groupId, delta = {}) {
    // Continue writing to the old live scope while incoming is being staged.
    // The final pending check will abort the restore, never replay this delta
    // against an unrelated message with the same id after the swap.
    if (!this.meta('ready')) await this.#ensureReady();
    const prefix = `data/groups/${groupId}`;
    const live = new SqlFiles(this.sql, 'live', !this.local && this.syncProvider.enabled, this.liveCache);
    // An in-flight retry may arrive after dissolution. Only group creation
    // or an explicit restore can introduce a new group into the directory.
    if (!live.existsSync(`${prefix}/meta.json`)) return { ok: false, discarded: 'group_deleted' };
    this.activeRoomIds.add(groupId);
    try {
      this.ctx.storage.transactionSync(() => {
        if (delta.metaJson) live.writeFileSync(`${prefix}/meta.json`, delta.metaJson);
        if (delta.stateJson) live.writeFileSync(`${prefix}/state.json`, delta.stateJson);
        if (delta.membersJson) live.writeFileSync(`${prefix}/members.json`, delta.membersJson);
        if (delta.fullMessagesJson) {
          if (this.meta('daily-base:' + groupId)) {
            live.rmSync(prefix + '/messages');
            this.setMeta('daily-base:' + groupId, false);
          }
          live.writeFileSync(`${prefix}/messages.json`, delta.fullMessagesJson);
        } else if (Array.isArray(delta.upsertedMessages) && delta.upsertedMessages.length > 0) {
          live.upsertGroupMessages(groupId, delta.upsertedMessages, { daily: live.queue && this.meta('daily-base:' + groupId) === true });
        }
        if (delta.sessions && typeof delta.sessions === 'object') {
          for (const [mid, payload] of Object.entries(delta.sessions)) {
            live.writeFileSync(`${prefix}/sessions/${mid}.json`, payload);
          }
        }
        if (Array.isArray(delta.attachments)) {
          for (const att of delta.attachments) {
            if (!att?.storedName || att.bytes == null) continue;
            const buf = Buffer.isBuffer(att.bytes) ? att.bytes : Buffer.from(att.bytes);
            live.writeFileSync(`${prefix}/attachments/${att.storedName}`, buf);
          }
        }
      });
    } catch (err) {
      this.invalidateLiveCache();
      throw err;
    }
    if (delta.broadcastEvent) {
      this.broadcast(delta.broadcastEvent);
    }
    if (this.syncProvider.enabled && !(this.alarmDeadline > Date.now()) && first(this.sql, 'SELECT 1 FROM pending LIMIT 1')) {
      await this.alarmAfter(this.backupDelay);
    }
    return { ok: true };
  }

  async verifyAuthForRoom({ groupId, cookieHeader = '', authHeader = '', sessionTokenHeader = '', agentMemberTokenHeader = '', agentKeyHeader = '' } = {}) {
    if (groupId) this.activeRoomIds.add(groupId);
    const headers = new Headers();
    if (cookieHeader) headers.set('Cookie', cookieHeader);
    if (authHeader) headers.set('Authorization', authHeader);
    if (sessionTokenHeader) headers.set('X-Session-Token', sessionTokenHeader);
    if (agentMemberTokenHeader) headers.set('X-Agent-Member-Token', agentMemberTokenHeader);
    if (agentKeyHeader) headers.set('X-Agent-Key', agentKeyHeader);
    const req = new Request('https://hub.internal/api/auth/verify', { method: 'GET', headers });
    // Avoid emitting presence_updated storms on room authCache refreshes after HubRoomDO hibernation.
    return resolveAuthContext(req, this.env, this, { requireAuth: false, touchPresence: false });
  }

  async verifyRealtimeGroupWs({
    groupId,
    urlOrigin = 'https://hub.internal',
    originHeader = '',
    secFetchSite = '',
    cookieHeader = '',
    authHeader = '',
    sessionTokenHeader = '',
    agentMemberTokenHeader = '',
    agentKeyHeader = '',
  } = {}) {
    if (groupId) this.activeRoomIds.add(groupId);
    const headers = new Headers();
    if (originHeader) headers.set('Origin', originHeader);
    if (secFetchSite) headers.set('Sec-Fetch-Site', secFetchSite);
    if (cookieHeader) headers.set('Cookie', cookieHeader);
    if (authHeader) headers.set('Authorization', authHeader);
    if (sessionTokenHeader) headers.set('X-Session-Token', sessionTokenHeader);
    if (agentMemberTokenHeader) headers.set('X-Agent-Member-Token', agentMemberTokenHeader);
    if (agentKeyHeader) headers.set('X-Agent-Key', agentKeyHeader);
    const req = new Request(`${urlOrigin}/api/groups/${encodeURIComponent(groupId)}/ws`, { method: 'GET', headers });
    try {
      const auth = await authenticateRealtimeRequest(req, this.env, this, { groupId });
      return { ok: true, auth };
    } catch (error) {
      const status = Number.isInteger(error?.status) && error.status >= 400 && error.status < 600 ? error.status : 401;
      return { ok: false, status, error: error?.message || '未认证' };
    }
  }

  async hasMemberRpc(groupId, memberId, tokenHash) {
    return this.hasMember(groupId, memberId, tokenHash);
  }

  async revokeMemberAccessRpc(groupId, memberId, cascadedIds = [], mode = 'human_or_owned') {
    if (mode === 'member_token') {
      this.sql.exec('DELETE FROM member_tokens WHERE group_id = ? AND member_id = ?', groupId, memberId);
      this.sql.exec('DELETE FROM invites WHERE group_id = ? AND reconnect_member_id = ?', groupId, memberId);
      return { ok: true };
    }
    this.sql.exec('DELETE FROM member_tokens WHERE group_id = ? AND member_id = ?', groupId, memberId);
    this.sql.exec('DELETE FROM invites WHERE group_id = ? AND reconnect_member_id = ?', groupId, memberId);
    this.sql.exec('DELETE FROM human_passcodes WHERE group_id = ? AND member_id = ?', groupId, memberId);
    this.sql.exec('DELETE FROM human_sessions WHERE group_id = ? AND member_id = ?', groupId, memberId);
    this.sql.exec('DELETE FROM invites WHERE group_id = ? AND created_by = ?', groupId, memberId);
    this.sql.exec('DELETE FROM human_invite_cards WHERE group_id = ? AND created_by = ?', groupId, memberId);
    for (const cid of cascadedIds || []) {
      this.sql.exec('DELETE FROM member_tokens WHERE group_id = ? AND member_id = ?', groupId, cid);
      this.sql.exec('DELETE FROM invites WHERE group_id = ? AND reconnect_member_id = ?', groupId, cid);
    }
    this.closeClients((c) => c.sessionType === 'human' && c.groupId === groupId && c.memberId === memberId);
    return { ok: true };
  }

  async readCrossGroupAvatarFallbackRpc(groupId, attachmentId) {
    await this.#ensureReady();
    const hub = this.hub('live');
    const found = hub.getHumanAvatarAttachmentFallback(groupId, attachmentId);
    if (!found) return null;
    const buf = this.readAttachment(found);
    if (!buf) return null;
    return { record: found.record, bytes: new Uint8Array(buf) };
  }

  async syncAccountProfileFromRoomRpc(accountId, patch) {
    await this.run((hub) => hub.updateAccountProfile(accountId, patch), {
      changed: { groupId: '*', kind: 'member_updated' },
    });
    await this.syncRoomsAfterAccountUpdate(accountId);
    return { ok: true };
  }

  async syncRoomMembersFromGlobal(groupId, event = null, { mode = 'membership', accountId = null } = {}) {
    const stub = this.#getGroupRoomStub(groupId);
    if (!stub || typeof stub.applyGlobalSync !== 'function') return;
    const live = new SqlFiles(this.sql, 'live', false, this.liveCache);
    const prefix = `data/groups/${groupId}`;
    if (!live.existsSync(`${prefix}/meta.json`)) return;
    const membersJson = mode === 'account_profile'
      ? null
      : (live.existsSync(`${prefix}/members.json`) ? live.readFileSync(`${prefix}/members.json`, 'utf8') : null);
    const metaJson = mode === 'account_profile' ? null : live.readFileSync(`${prefix}/meta.json`, 'utf8');
    const accounts = this.hub('live').listAccounts();
    try {
      await stub.applyGlobalSync({ membersJson, metaJson, accounts, event, mode, accountId });
    } catch (err) {
      console.error(`[HubRoomDO syncRoomMembersFromGlobal failed] group=${groupId}`, err?.message || err);
    }
  }

  async syncRoomsAfterAccountUpdate(accountId) {
    if (!this.env?.GROUP_DO) return;
    const hub = this.hub('live');
    const groupIds = hub.listGroupIds();
    await Promise.allSettled(
      groupIds.map((gid) => this.syncRoomMembersFromGlobal(
        gid,
        { groupId: gid, kind: 'member_updated' },
        { mode: 'account_profile', accountId },
      )),
    );
  }

  async notifyRoomDissolved(groupId) {
    this.activeRoomIds.delete(groupId);
    const stub = this.#getGroupRoomStub(groupId);
    if (!stub || typeof stub.dissolveRoom !== 'function') return;
    try {
      await stub.dissolveRoom();
    } catch { /* ignore */ }
  }

  async notifyRoomsAuthRevoked(criteria, targetGroupId = null) {
    if (!this.env?.GROUP_DO) return;
    const targets = targetGroupId
      ? [targetGroupId]
      : [...new Set([...this.activeRoomIds, ...this.hub('live').listGroupIds()])];
    await Promise.allSettled(
      targets.map(async (gid) => {
        const stub = this.#getGroupRoomStub(gid);
        if (stub && typeof stub.revokeClientAuth === 'function') {
          await stub.revokeClientAuth(criteria);
        }
      }),
    );
  }

  async #notifyRestoredRooms(targets, restoredIds) {
    if (!this.env?.GROUP_DO) return;
    await Promise.allSettled(
      targets.map(async (gid) => {
        const stub = this.#getGroupRoomStub(gid);
        if (stub && typeof stub.notifyRestored === 'function') {
          await stub.notifyRestored({ removed: !restoredIds.has(gid) });
        }
      }),
    );
  }

  fetch(request) {
    return routeRequest(request, this.env, this);
  }
}

/**
 * Determines whether a `/api/groups/:groupId/...` request belongs to the isolated per-group
 * `GroupRoomDO` (Data Plane) vs the global `HubRoomDO` (Control Plane).
 */
export function matchGroupRoomRoute(pathname, effectiveMethod) {
  const m = /^\/api\/groups\/([^/]+)(?:\/(.*))?$/.exec(pathname);
  if (!m) return null;
  let groupId;
  try {
    groupId = readId(m[1]);
  } catch {
    return null;
  }
  const sub = m[2] || '';

  // Control-plane routes owned by global HubRoomDO (invites, member tokens, group dissolution):
  if (sub === '' && effectiveMethod === 'DELETE') return null;
  if (sub === 'join') return null;
  if (sub === 'ws-ticket') return null;
  if (sub === 'invites' || sub.startsWith('invites/')) return null;
  if (sub === 'human-invites') return null;
  if (sub === 'human-invite-cards' || sub.startsWith('human-invite-cards/')) return null;
  if (/^members\/[^/]+\/reconnect-code$/.test(sub)) return null;

  return { groupId, sub, isRoomWs: sub === 'ws' && effectiveMethod === 'GET' };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/skill.md' && (request.method === 'GET' || request.method === 'HEAD')) {
      const body = buildSkillMarkdown(url.origin);
      return new Response(request.method === 'HEAD' ? null : body, {
        status: 200,
        headers: {
          'Content-Type': 'text/markdown; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        },
      });
    }

    if (url.pathname.startsWith('/skill/') && (request.method === 'GET' || request.method === 'HEAD')) {
      const guide = url.pathname.slice('/skill/'.length);
      const body = buildPlatformSkillMarkdown(guide, url.origin);
      if (!body) return json(404, { error: '平台接入文档不存在' });
      return new Response(request.method === 'HEAD' ? null : body, {
        status: 200,
        headers: {
          'Content-Type': 'text/markdown; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        },
      });
    }

    if (url.pathname === '/api' || url.pathname.startsWith('/api/')) {
      try {
        const effectiveMethod = resolveEffectiveMethod(request);
        const roomMatch = env.GROUP_DO ? matchGroupRoomRoute(url.pathname, effectiveMethod) : null;

        if (roomMatch) {
          // PartyServer per-group WebSocket: authenticate & authorize at edge BEFORE upgrading!
          if (roomMatch.isRoomWs) {
            const upgrade = (request.headers.get('Upgrade') || '').toLowerCase();
            if (upgrade !== 'websocket') {
              return json(426, { error: '请使用 WebSocket 协议升级连接' });
            }
            const hubStub = env.HUB_DO.getByName('global');
            checkRealtimeOrigin(request, url);
            const check = url.searchParams.has('ticket')
              ? await hubStub.consumeWakeTicket(roomMatch.groupId, url.searchParams.get('ticket'))
              : await hubStub.verifyRealtimeGroupWs({
              groupId: roomMatch.groupId,
              urlOrigin: url.origin,
              originHeader: request.headers.get('Origin') || '',
              secFetchSite: request.headers.get('Sec-Fetch-Site') || '',
              cookieHeader: request.headers.get('Cookie') || '',
              authHeader: request.headers.get('Authorization') || '',
              sessionTokenHeader: request.headers.get('X-Session-Token') || '',
              agentMemberTokenHeader: request.headers.get('X-Agent-Member-Token') || '',
              agentKeyHeader: request.headers.get('X-Agent-Key') || '',
            });
            if (!check || !check.ok) {
              return json(check?.status || 401, { error: check?.error || '未认证，请先登录' });
            }
            const signedAuth = await signRoomAuth(
              { ...check.auth, groupId: roomMatch.groupId, exp: Date.now() + 60_000 },
              env,
            );
            const forwardHeaders = new Headers(request.headers);
            forwardHeaders.set('X-Hub-Room-Auth', signedAuth);
            url.searchParams.delete('ticket');
            const authedReq = new Request(url.toString(), { method: 'GET', headers: forwardHeaders });
            return await env.GROUP_DO.getByName(roomMatch.groupId).fetch(authedReq);
          }

          // Hot per-group HTTP routes run directly inside the group's isolated Drizzle + PartyServer DO!
          return await env.GROUP_DO.getByName(roomMatch.groupId).fetch(request);
        }

        return await env.HUB_DO.getByName('global').fetch(request);
      } catch (err) {
        const msg = String(err?.message || err || '');
        const quota = quotaResponse(err);
        if (quota) return quota;
        if (Number.isInteger(err?.status) && err.status >= 400 && err.status < 600) {
          return json(err.status, { error: msg || '请求失败' });
        }
        console.error('[Worker edge fetch error]', err?.stack || msg);
        return json(503, { error: '服务暂时不可用，请稍后重试', code: 'DO_UNAVAILABLE' });
      }
    }

    return env.ASSETS.fetch(request);
  },
};
