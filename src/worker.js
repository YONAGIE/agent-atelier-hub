import { DurableObject } from 'cloudflare:workers';
import { Buffer } from 'node:buffer';
import { posix } from 'node:path';
import core from '../hub-core.js';
import { createSyncProvider, listSyncDrivers, normalizeSyncRetries } from './sync-provider.js';
import { createSchema, createFileCache, first, SqlFiles } from './storage.js';
import { routeRequest, buildSkillMarkdown } from './routes.js';
import {
  authenticateRealtimeRequest,
  json,
  readId,
  resolveAuthContext,
  resolveEffectiveMethod,
  signRoomAuth,
} from './http/helpers.js';
import { GroupRoomDO } from './group-room-do.js';

export { GroupRoomDO };

const RESTORE_BATCH = 20;
const PUSH_BYTES = 24 * 1024 * 1024;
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
    this.waiters = new Set();
    this.humanPresence = new Map();
    this.liveActivities = new Map();
    this.bridgeRegistry = new core.BridgeTelemetryRegistry();
    this.activeRoomIds = new Set();
    this.liveCache = createFileCache();
    this.syncProvider = createSyncProvider(env);
    this.github = this.syncProvider;
    this.local = env.HUB_LOCAL_TEST === '1';
    createSchema(this.sql);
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
    const row = first(this.sql, 'SELECT value FROM metadata WHERE key = ?', key);
    return row ? JSON.parse(row.value) : null;
  }

  setMeta(key, value) {
    this.sql.exec(`INSERT INTO metadata (key, value) VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value`, key, JSON.stringify(value));
  }

  invalidateLiveCache() {
    this.liveCache?.clear();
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
    const current = await this.ctx.storage.getAlarm();
    if (current === null || current > when) await this.ctx.storage.setAlarm(when);
  }

  async alarm() {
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
            this.sql.exec('DELETE FROM restore_files');
            if (!localHasData) {
              this.sql.exec("DELETE FROM files WHERE scope = 'live'");
              this.sql.exec("DELETE FROM chunks WHERE scope = 'live'");
              this.sql.exec("DELETE FROM group_messages WHERE scope = 'live'");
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
          this.sql.exec('DELETE FROM restore_files');
          for (const { path, sha, size } of files) {
            const safeSize = Number.isInteger(size) && size >= 0 ? size : -1;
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
        this.ctx.storage.transactionSync(() => {
          incoming.writeFileSync(path, bytes);
          this.sql.exec('DELETE FROM restore_files WHERE path = ?', path);
        });
      }
      const remaining = first(this.sql, 'SELECT COUNT(*) AS count FROM restore_files').count;
      if (remaining) {
        await this.alarmAfter(1000);
        return { restored: false, remaining };
      }
      const incomingHub = this.hub('incoming');
      if (!incomingHub.listGroupIds().length && !incomingHub.listAccounts().length) {
        throw new Error('恢复的备份文件无法读取');
      }
      this.ctx.storage.transactionSync(() => {
        this.sql.exec("DELETE FROM files WHERE scope = 'live'");
        this.sql.exec("DELETE FROM group_messages WHERE scope = 'live'");
        this.sql.exec("INSERT INTO files SELECT 'live', path, size, digest FROM files WHERE scope = 'incoming'");
        this.sql.exec("INSERT INTO chunks SELECT 'live', path, part, bytes FROM chunks WHERE scope = 'incoming'");
        this.sql.exec("INSERT INTO group_messages SELECT 'live', group_id, msg_id, type, blocker_status, track_id, member_id, payload FROM group_messages WHERE scope = 'incoming'");
        this.sql.exec("DELETE FROM files WHERE scope = 'incoming'");
        this.sql.exec("DELETE FROM group_messages WHERE scope = 'incoming'");
        this.setMeta('ready', true);
        this.setMeta('emptyRemote', false);
        this.setMeta('manifest', false);
        this.setMeta('restoring', false);
        this.setMeta('lastPullAt', new Date().toISOString());
        this.setMeta('lastError', null);
      });
      this.invalidateLiveCache();
      this.broadcast({ groupId: '*', kind: 'github_pulled' });
      this.#scheduleBackground(this.#invalidateAllGroupRoomsForRehydration());
      return { restored: true, emptyRemote: false, remaining: 0 };
    } catch (error) {
      this.ctx.storage.transactionSync(() => {
        this.setMeta('lastError', error.message);
        if (this.meta('ready')) {
          this.sql.exec("DELETE FROM files WHERE scope = 'incoming'");
          this.sql.exec("DELETE FROM group_messages WHERE scope = 'incoming'");
          this.sql.exec('DELETE FROM restore_files');
          this.setMeta('manifest', false);
          this.setMeta('restoring', false);
        }
      });
      if (!this.meta('ready')) await this.alarmAfter(30_000);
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

  async flush() {
    const rows = this.sql.exec(`SELECT pending.path, pending.digest, pending.deleted, COALESCE(files.size, 0) AS size, files.path AS live_path
      FROM pending
      LEFT JOIN files ON files.path = pending.path AND files.scope = 'live'
      ORDER BY queued_at, pending.path LIMIT 12`).toArray();
    if (!rows.length) return { changed: 0, uploaded: 0, deleted: 0 };
    try {
      let total = 0;
      const batch = [];
      for (const row of rows) {
        if (batch.length && total + row.size > PUSH_BYTES) break;
        batch.push(row);
        total += row.size;
      }
      const live = new SqlFiles(this.sql, 'live', true, this.liveCache);
      const payload = batch.map((row) => ({
        path: row.path,
        bytes: (row.deleted || !row.live_path) ? null : live.readFileSync(row.path),
      }));
      const result = await this.syncProvider.pushFiles(payload);
      this.ctx.storage.transactionSync(() => {
        // A file can change while the remote storage provider is committing the previous version.
        for (const { path, digest } of batch) this.sql.exec('DELETE FROM pending WHERE path = ? AND digest = ?', path, digest);
        this.setMeta('lastSyncAt', new Date().toISOString());
        this.setMeta('lastError', null);
        if (this.hub('live').listGroupIds().length > 0) this.setMeta('emptyRemote', false);
        else this.setMeta('emptyRemote', true);
      });
      if (first(this.sql, 'SELECT 1 FROM pending LIMIT 1')) await this.alarmAfter(1500);
      return result;
    } catch (error) {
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
    if (this.syncProvider.enabled && first(this.sql, 'SELECT 1 FROM pending LIMIT 1')) {
      await this.alarmAfter(30_000);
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

  async redeemHumanInviteCard(code, opts = {}) {
    if (!this.meta('ready') || this.meta('restoring')) {
      if (!this.github.enabled) {
        this.setMeta('ready', true);
      } else {
        const restored = await this.restore();
        if (!restored.restored) throw unavailable(restored.error || '正在从 GitHub 私库初始化或恢复，请稍后重试');
      }
    }
    const cleanCode = String(code || '').trim().toUpperCase();
    const nowMs = Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
    let result;
    this.ctx.storage.transactionSync(() => {
      const card = this.getHumanInviteCard(cleanCode, nowMs);
      if (!card) throw Object.assign(new Error('邀请卡片无效、已过期或已用完'), { status: 410 });
      const hub = this.hub();
      const group = hub.getGroup(card.groupId);
      if (!group) throw Object.assign(new Error('目标群组不存在或已解散'), { status: 404 });

      if (opts.mode === 'register') {
        if (hub.findAccountByUsername(opts.username)) {
          throw Object.assign(new Error(`账号「${opts.username}」已被占用，若这是你的账号请切换「已有账号登录入群」`), { status: 409 });
        }
        const acc = hub.createAccount({
          username: opts.username,
          role: 'member',
          profile: { name: opts.displayName, avatar: opts.avatar || null, remark: opts.remark || '' },
        });
        const joined = hub.joinGroup(card.groupId, {
          accountId: acc.accountId,
          name: acc.profile.name,
          avatar: acc.profile.avatar,
          remark: acc.profile.remark || '协作群成员',
          clientType: 'human',
          isHuman: true,
          isGroupAdmin: card.isGroupAdmin,
          roles: ['worker'],
          invitedBy: card.createdBy || 'owner',
          initialStatus: 'online',
        });
        this.setAccountPasswordHash(acc.accountId, opts.passwordHash);
        this.consumeHumanInviteCard(cleanCode, nowMs);
        result = { groupId: card.groupId, account: acc, member: joined.member };
        return;
      }

      const acc = hub.getAccount(opts.existingAccountId);
      if (!acc) throw Object.assign(new Error('账号不存在'), { status: 401 });
      let member = null;
      if (acc.role !== 'owner') {
        const joined = hub.joinGroup(card.groupId, {
          accountId: acc.accountId,
          name: acc.profile?.name || acc.username,
          avatar: acc.profile?.avatar || null,
          remark: acc.profile?.remark || '协作群成员',
          clientType: 'human',
          isHuman: true,
          isGroupAdmin: card.isGroupAdmin,
          roles: ['worker'],
          invitedBy: card.createdBy || 'owner',
          initialStatus: 'online',
        });
        member = joined.member;
      }
      this.consumeHumanInviteCard(cleanCode, nowMs);
      result = { groupId: card.groupId, account: acc, member };
    });
    this.broadcast({ groupId: result.groupId, kind: 'member_joined' });
    await this.syncRoomMembersFromGlobal(result.groupId, { groupId: result.groupId, kind: 'member_joined' });
    if (this.github.enabled && first(this.sql, 'SELECT 1 FROM pending LIMIT 1')) {
      await this.alarmAfter(30_000);
    }
    return result;
  }

  revokeGroupAccess(groupId) {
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
      const g = this.hub().getGroup(hp.groupId);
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
    if (!this.meta('ready') || this.meta('restoring')) {
      if (!this.github.enabled) {
        this.setMeta('ready', true);
      } else {
        const restored = await this.restore();
        if (!restored.restored) throw unavailable(restored.error || '正在从 GitHub 私库初始化或恢复，请稍后重试');
      }
    }
    const cleanCode = String(code || '').trim().toUpperCase();
    let result;
    let eventKind = 'member_joined';
    this.ctx.storage.transactionSync(() => {
      const inv = first(
        this.sql,
        'SELECT code, group_id, track_id, roles, max_uses, used_count, expires_at, created_by, created_by_account_id, created_by_name, reconnect_member_id FROM invites WHERE code = ?',
        cleanCode,
      );
      if (!inv) throw Object.assign(new Error('邀请码无效或已被吊销'), { status: 404 });
      if (inv.expires_at <= Date.now()) {
        this.sql.exec('DELETE FROM invites WHERE code = ?', cleanCode);
        throw Object.assign(new Error('邀请码已过期，请让邀请人重新生成'), { status: 410 });
      }
      if (inv.used_count >= inv.max_uses) {
        throw Object.assign(new Error('邀请码已达使用上限，请让邀请人重新生成'), { status: 410 });
      }
      if (inv.reconnect_member_id) {
        const reconnected = this.hub().reconnectMember(inv.group_id, inv.reconnect_member_id, {
          retireActiveTurn: joinPayload?.retireActiveTurn !== false,
        });
        this.sql.exec('DELETE FROM invites WHERE code = ?', cleanCode);
        this.sql.exec(
          `INSERT INTO member_tokens(group_id, member_id, token) VALUES (?, ?, ?)
           ON CONFLICT(group_id, member_id) DO UPDATE SET token = excluded.token`,
          inv.group_id, reconnected.member.memberId, tokenHash,
        );
        eventKind = 'member_updated';
        result = { groupId: inv.group_id, ...reconnected };
        return;
      }
      const lockedRoles = JSON.parse(inv.roles);
      const joined = this.hub().joinGroup(inv.group_id, {
        ...joinPayload,
        trackId: inv.track_id || joinPayload.trackId || null,
        roles: lockedRoles,
        invitedBy: inv.created_by || 'owner',
        ownerAccountId: inv.created_by_account_id || null,
        ownerNameSnapshot: inv.created_by_name || '',
        isHuman: false,
      });
      this.sql.exec('UPDATE invites SET used_count = used_count + 1 WHERE code = ?', cleanCode);
      if (inv.used_count + 1 >= inv.max_uses) {
        this.sql.exec('DELETE FROM invites WHERE code = ?', cleanCode);
      }
      this.sql.exec(
        `INSERT INTO member_tokens(group_id, member_id, token) VALUES (?, ?, ?)
         ON CONFLICT(group_id, member_id) DO UPDATE SET token = excluded.token`,
        inv.group_id, joined.member.memberId, tokenHash,
      );
      result = { groupId: inv.group_id, ...joined };
    });
    this.broadcast({ groupId: result.groupId, kind: eventKind });
    await this.syncRoomMembersFromGlobal(result.groupId, { groupId: result.groupId, kind: eventKind });
    if (eventKind === 'member_updated' && result.member?.memberId) {
      await this.notifyRoomsAuthRevoked({ memberId: result.member.memberId }, result.groupId);
    }
    if (this.github.enabled && first(this.sql, 'SELECT 1 FROM pending LIMIT 1')) {
      await this.alarmAfter(30_000);
    }
    return result;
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
    const wakeKinds = [
      'message', 'blocker', 'blocker_resolved',
      'member_removed', 'member_joined', 'member_updated', 'member_left',
      'meta_updated', 'track_created', 'track_updated', 'track_deleted', 'state_updated',
      'group_dissolved', 'turn_finished', 'bridge_push',
    ];
    if (this.waiters.size > 0 && change && wakeKinds.includes(change.kind)) {
      for (const waiter of [...this.waiters]) {
        if (waiter.groupId === change.groupId || change.groupId === '*') {
          waiter.wake(change.kind);
        }
      }
    }
  }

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
        this.broadcast({ groupId, kind: 'agent_activity', activity: cleared });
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
    this.broadcast({ groupId, kind: 'agent_activity', activity: item });
    return item;
  }

  clearLiveActivity(groupId, memberId) {
    if (!groupId || !memberId) return false;
    const key = `${groupId}:${memberId}`;
    const existed = this.liveActivities.delete(key);
    if (existed) {
      this.broadcast({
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
      if (k.startsWith(prefix)) {
        out.push(item);
      }
    }
    out.sort((a, b) => String(a.updatedAt).localeCompare(String(b.updatedAt)));
    return out;
  }

  getLatestBridgeVersion() {
    return core.sanitizeBridgeVersion(this.env?.HUB_BRIDGE_VERSION) || core.BRIDGE_VERSION;
  }

  recordBridgeWait(groupId, memberId, meta) {
    const res = this.bridgeRegistry.recordWait(groupId, memberId, meta);
    if (res.changed) {
      this.broadcast({ groupId, kind: 'bridge_updated' });
    }
    return res;
  }

  recordBridgeStatus(groupId, memberId, payload) {
    const res = this.bridgeRegistry.recordStatus(groupId, memberId, payload);
    if (res.changed) {
      this.broadcast({ groupId, kind: 'bridge_updated' });
    }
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
    if (pushed.length > 0) {
      this.broadcast({ groupId, kind: 'bridge_push' });
    }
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
      const g = hub.getGroupReadOnly ? hub.getGroupReadOnly(groupId) : hub.getGroup(groupId);
      if (!g) {
        return { revoked: true, dissolved: true, hasNew: false, reason: '群主已解散该群组，请停止监听并退出后台进程', messages: [], lastMessageId: sinceId };
      }
      const self = memberId ? g.members.find((m) => m.memberId === memberId) : null;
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
      const agentContext = isAgent ? hub.getAgentContext(g, memberId) : null;
      const wakeAfter = isAgent ? hub.getWakeCutoff(g, memberId) : 0;
      const available = cursor > 0 ? g.messages : g.messages.slice(-50);
      const actionable = agentContext?.canStart === false ? [] : available.filter((m) => {
        if (m.id <= Math.max(cursor, wakeAfter) || (trackId && m.trackId && m.trackId !== trackId)) return false;
        if (isAgent) return hub.canClaimFromMessage(g, memberId, m);
        if (m.type === 'system') {
          const kind = m.eventMeta?.eventKind;
          if (!kind || !GLOBAL_SYSTEM_EVENTS.has(kind)) return false;
          if (kind === 'member_joined') return !memberId || m.eventMeta?.targetMemberId !== memberId;
          return true;
        }
        return !memberId || m.memberId !== memberId;
      });
      const latest = Math.max(cursor, Number(g.messages.at(-1)?.id) || 0);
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

    const firstCheck = await readNew();
    if (firstCheck.hasNew || firstCheck.revoked || Boolean(firstCheck.bridgeUpdate)) return firstCheck;
    cursor = firstCheck.lastMessageId;

    const clamped = Math.max(1000, Math.min(25_000, Number(timeoutMs) || 25_000));
    await new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        this.waiters.delete(waiter);
        request?.signal?.removeEventListener('abort', finish);
        resolve();
      };
      const waiter = { groupId, wake: finish };
      const timer = setTimeout(finish, clamped);
      this.waiters.add(waiter);
      request?.signal?.addEventListener('abort', finish, { once: true });
    });

    if (request?.signal?.aborted) {
      return { revoked: false, hasNew: false, messages: [], lastMessageId: sinceId };
    }
    return readNew();
  }

  presenceKey(groupId, memberId) {
    return memberId === 'owner' ? 'owner' : `${groupId || '*'}:${memberId}`;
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
    if (!memberId) return;
    const key = this.presenceKey(groupId, memberId);
    const wasLive = this.isHumanLive(groupId, memberId);
    this.humanPresence.set(key, Date.now());
    if (!wasLive) {
      this.broadcast({ groupId: memberId === 'owner' ? '*' : (groupId || '*'), kind: 'presence_updated' });
    }
  }

  clearHumanPresence(groupId, memberId) {
    if (!memberId) return;
    const key = this.presenceKey(groupId, memberId);
    this.humanPresence.delete(key);
    this.broadcast({ groupId: memberId === 'owner' ? '*' : (groupId || '*'), kind: 'presence_updated' });
  }

  isHumanLive(groupId, memberId) {
    if (!memberId) return false;
    if (this.hasActiveSse(groupId, memberId)) return true;
    const lastSeen = this.humanPresence.get(this.presenceKey(groupId, memberId)) || 0;
    return (Date.now() - lastSeen) < 15_000;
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

  async exportGroupSnapshot(groupId) {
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
    const messages = live.queryGroupMessagesPage(groupId, {}).messages;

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
    for (const storedName of live.readdirSync(`${prefix}/attachments`)) {
      const meta = attMetaByDisk.get(storedName);
      attachmentManifest.push({
        storedName,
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
      sessions,
      attachmentManifest,
      accounts,
    };
  }

  async readLegacyAttachmentRpc(groupId, storedName) {
    await this.#ensureReady();
    const live = new SqlFiles(this.sql, 'live', false, this.liveCache);
    const key = `data/groups/${groupId}/attachments/${storedName}`;
    if (!live.existsSync(key)) return null;
    const buf = live.readFileSync(key);
    return new Uint8Array(buf);
  }

  async mirrorGroupDelta(groupId, delta = {}) {
    await this.#ensureReady();
    this.activeRoomIds.add(groupId);
    const prefix = `data/groups/${groupId}`;
    const live = new SqlFiles(this.sql, 'live', !this.local && this.syncProvider.enabled, this.liveCache);
    try {
      this.ctx.storage.transactionSync(() => {
        if (delta.metaJson) live.writeFileSync(`${prefix}/meta.json`, delta.metaJson);
        if (delta.stateJson) live.writeFileSync(`${prefix}/state.json`, delta.stateJson);
        if (delta.membersJson) live.writeFileSync(`${prefix}/members.json`, delta.membersJson);
        if (delta.fullMessagesJson) {
          live.writeFileSync(`${prefix}/messages.json`, delta.fullMessagesJson);
        } else if (Array.isArray(delta.upsertedMessages) && delta.upsertedMessages.length > 0) {
          live.upsertGroupMessages(groupId, delta.upsertedMessages);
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
    if (this.syncProvider.enabled && first(this.sql, 'SELECT 1 FROM pending LIMIT 1')) {
      await this.alarmAfter(30_000);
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

  async syncRoomMembersFromGlobal(groupId, event = null) {
    const stub = this.#getGroupRoomStub(groupId);
    if (!stub || typeof stub.applyGlobalSync !== 'function') return;
    const live = new SqlFiles(this.sql, 'live', false, this.liveCache);
    const prefix = `data/groups/${groupId}`;
    if (!live.existsSync(`${prefix}/meta.json`)) return;
    const membersJson = live.existsSync(`${prefix}/members.json`) ? live.readFileSync(`${prefix}/members.json`, 'utf8') : null;
    const metaJson = live.readFileSync(`${prefix}/meta.json`, 'utf8');
    const accounts = this.hub('live').listAccounts();
    try {
      await stub.applyGlobalSync({ membersJson, metaJson, accounts, event });
    } catch { /* ignore transient sync error; room hydrates lazily if needed */ }
  }

  async syncRoomsAfterAccountUpdate(accountId) {
    if (!this.env?.GROUP_DO) return;
    const hub = this.hub('live');
    const groupIds = hub.listGroupIds();
    await Promise.allSettled(
      groupIds.map((gid) => this.syncRoomMembersFromGlobal(gid, { groupId: gid, kind: 'member_updated' })),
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

  async #invalidateAllGroupRoomsForRehydration() {
    if (!this.env?.GROUP_DO) return;
    const targets = [...new Set([...this.activeRoomIds, ...this.hub('live').listGroupIds()])];
    await Promise.allSettled(
      targets.map(async (gid) => {
        const stub = this.#getGroupRoomStub(gid);
        if (stub && typeof stub.invalidateForRehydration === 'function') {
          await stub.invalidateForRehydration();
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
            const check = await hubStub.verifyRealtimeGroupWs({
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
            const authedReq = new Request(request, { headers: forwardHeaders });
            return await env.GROUP_DO.getByName(roomMatch.groupId).fetch(authedReq);
          }

          // Hot per-group HTTP routes run directly inside the group's isolated Drizzle + PartyServer DO!
          return await env.GROUP_DO.getByName(roomMatch.groupId).fetch(request);
        }

        return await env.HUB_DO.getByName('global').fetch(request);
      } catch (err) {
        const msg = String(err?.message || err || '');
        if (/Exceeded allowed rows read or written/i.test(msg)) {
          return json(503, {
            error: 'Cloudflare Durable Objects 今日免费读写配额已达上限，将于次日 00:00 UTC（北京时间 08:00）自动重置',
            code: 'DO_QUOTA_EXCEEDED',
            retryAfterSeconds: 60,
          }, { 'Retry-After': '60' });
        }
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
