import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { GitHubSync, isDataFile, normalizeSyncRetries } from './github-sync.js';
import { RemoteHubManager } from './remote-hubs.js';

const require = createRequire(import.meta.url);
const core = require('../hub-core.js');

const encoder = new TextEncoder();
const PUSH_BATCH = 12;
const PUSH_BYTES = 24 * 1024 * 1024;

function unavailable(message, status = 503) {
  return Object.assign(new Error(message), { status });
}

function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${randomBytes(3).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, filePath);
}

function collectDataFiles(dataDir) {
  const map = new Map();
  const accountsFile = path.join(dataDir, 'accounts.json');
  if (fs.existsSync(accountsFile) && fs.statSync(accountsFile).isFile()) {
    const bytes = fs.readFileSync(accountsFile);
    map.set('data/accounts.json', { full: accountsFile, bytes, digest: sha256Hex(bytes) });
  }
  const groupsRoot = path.join(dataDir, 'groups');
  if (!fs.existsSync(groupsRoot)) return map;
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && !entry.name.endsWith('.tmp')) {
        const rel = 'data/' + path.relative(dataDir, full).replace(/\\/g, '/');
        if (!isDataFile(rel)) continue;
        const bytes = fs.readFileSync(full);
        map.set(rel, { full, bytes, digest: sha256Hex(bytes) });
      }
    }
  };
  walk(groupsRoot);
  return map;
}

const SWAP_TX_FILENAME = '.hub-swap-tx.json';
const BOOTSTRAP_TX_FILENAME = '.hub-bootstrap-tx.json';
const SYNC_STATE_FILENAME = '.hub-sync-state.json';
const BACKUP_DIR_PREFIX = '.groups-backup-';
const ACCOUNTS_BACKUP_PREFIX = '.accounts-backup-';

function isInsideDataDir(dataDir, targetPath) {
  if (!targetPath) return false;
  const resolved = path.resolve(targetPath);
  const rel = path.relative(path.resolve(dataDir), resolved);
  return Boolean(rel && !rel.startsWith('..') && !path.isAbsolute(rel));
}

function moveOrCopyDir(src, dest) {
  try {
    fs.renameSync(src, dest);
  } catch (err) {
    if (err && err.code === 'EXDEV') {
      fs.cpSync(src, dest, { recursive: true });
      fs.rmSync(src, { recursive: true, force: true });
    } else {
      throw err;
    }
  }
}

function readJsonSafe(filePath) {
  try {
    if (fs.existsSync(filePath)) {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      if (parsed && typeof parsed === 'object') return parsed;
    }
  } catch {
    // ignore corrupt/partial file
  }
  return null;
}

function isBaselineAlreadyAtOrBeyond(currentState, tx) {
  if (!currentState || !tx) return false;
  if (tx.txId && currentState.restoreTxId === tx.txId) return true;
  const curSeq = Number(currentState.stateSeq || 0);
  const nextSeq = Number(tx.nextSyncState?.stateSeq || 0);
  if (curSeq > 0 && nextSeq > 0 && curSeq >= nextSeq) return true;
  return false;
}

/**
 * Recovers from any hard crash or post-commit cleanup failure during a transactional restore.
 * MUST run BEFORE loading `.hub-sync-state.json` and BEFORE computing `#refreshPendingFromDisk()`.
 *
 * Single Commit Point semantics:
 *  - Commit point = durable atomic write of `.hub-sync-state.json` with monotonic `stateSeq` & `restoreTxId`.
 *  - Before commit point (`swapping`): roll back `backupDir -> groups/` so disk matches old sync baseline.
 *  - At/after commit point (`applying_state`):
 *      - If disk `.hub-sync-state.json` already has `restoreTxId === tx.txId` or `stateSeq >= tx.nextSyncState.stateSeq`,
 *        NEVER overwrite the newer baseline; simply clean residual backup & tx file.
 *      - Otherwise replay `tx.nextSyncState` atomically to `.hub-sync-state.json`, then clean backup & tx file.
 *  - After commit (`committed`): NEVER touch live `groups/` or `.hub-sync-state.json`; only clean residual backup & tx file.
 */
export function recoverInterruptedSwap(dataDir) {
  const root = path.resolve(dataDir);
  if (!fs.existsSync(root)) return { recovered: false };
  const liveGroupsDir = path.join(root, 'groups');
  const liveAccountsFile = path.join(root, 'accounts.json');
  const txPath = path.join(root, SWAP_TX_FILENAME);
  const syncStatePath = path.join(root, SYNC_STATE_FILENAME);

  if (fs.existsSync(txPath)) {
    const tx = readJsonSafe(txPath);
    const currentState = readJsonSafe(syncStatePath);
    const backupDir = tx && isInsideDataDir(root, tx.backupDir) ? path.resolve(tx.backupDir) : null;
    const replacementDir = tx && isInsideDataDir(root, tx.replacementDir) ? path.resolve(tx.replacementDir) : null;
    const accountsBackupFile = tx && isInsideDataDir(root, tx.accountsBackupFile) ? path.resolve(tx.accountsBackupFile) : null;
    const replacementAccountsFile = tx && isInsideDataDir(root, tx.replacementAccountsFile) ? path.resolve(tx.replacementAccountsFile) : null;

    const cleanupBackupFiles = () => {
      if (backupDir && fs.existsSync(backupDir)) fs.rmSync(backupDir, { recursive: true, force: true });
      if (accountsBackupFile && fs.existsSync(accountsBackupFile)) fs.rmSync(accountsBackupFile, { force: true });
    };
    const cleanupReplacementFiles = () => {
      if (replacementDir && fs.existsSync(replacementDir)) fs.rmSync(replacementDir, { recursive: true, force: true });
      if (replacementAccountsFile && fs.existsSync(replacementAccountsFile)) fs.rmSync(replacementAccountsFile, { force: true });
    };

    if (tx?.state === 'committed') {
      cleanupBackupFiles();
      fs.rmSync(txPath, { force: true });
      return { recovered: true, action: 'cleaned_committed_backup' };
    }

    if (tx?.state === 'applying_state') {
      if (isBaselineAlreadyAtOrBeyond(currentState, tx)) {
        cleanupBackupFiles();
        cleanupReplacementFiles();
        fs.rmSync(txPath, { force: true });
        return { recovered: true, action: 'kept_committed_or_newer_baseline' };
      }
      if (tx.nextSyncState && typeof tx.nextSyncState === 'object') {
        writeJsonAtomic(syncStatePath, tx.nextSyncState);
        writeJsonAtomic(txPath, { state: 'committed', txId: tx.txId || null, backupDir, accountsBackupFile, committedAt: new Date().toISOString() });
        cleanupBackupFiles();
        cleanupReplacementFiles();
        fs.rmSync(txPath, { force: true });
        return { recovered: true, action: 'replayed_sync_state' };
      }
      if (backupDir && fs.existsSync(backupDir)) {
        if (fs.existsSync(liveGroupsDir)) fs.rmSync(liveGroupsDir, { recursive: true, force: true });
        moveOrCopyDir(backupDir, liveGroupsDir);
      } else if (tx.hadLiveGroups === false && fs.existsSync(liveGroupsDir)) {
        fs.rmSync(liveGroupsDir, { recursive: true, force: true });
      }
      if (accountsBackupFile && fs.existsSync(accountsBackupFile)) {
        fs.rmSync(liveAccountsFile, { force: true });
        moveOrCopyDir(accountsBackupFile, liveAccountsFile);
      } else if (tx.hadLiveAccounts === false && fs.existsSync(liveAccountsFile)) {
        fs.rmSync(liveAccountsFile, { force: true });
      }
      fs.rmSync(txPath, { force: true });
      return { recovered: true, action: 'rolled_back_missing_next_state' };
    }

    // State is 'swapping' (or corrupt tx): only roll back if baseline was NOT already committed for this tx.
    if (
      !isBaselineAlreadyAtOrBeyond(currentState, tx)
      && (
        (backupDir && fs.existsSync(backupDir))
        || (accountsBackupFile && fs.existsSync(accountsBackupFile))
        || tx?.hadLiveGroups === false
        || tx?.hadLiveAccounts === false
      )
    ) {
      if (backupDir && fs.existsSync(backupDir)) {
        if (fs.existsSync(liveGroupsDir)) fs.rmSync(liveGroupsDir, { recursive: true, force: true });
        moveOrCopyDir(backupDir, liveGroupsDir);
      } else if (tx?.hadLiveGroups === false && fs.existsSync(liveGroupsDir)) {
        fs.rmSync(liveGroupsDir, { recursive: true, force: true });
      }
      if (accountsBackupFile && fs.existsSync(accountsBackupFile)) {
        fs.rmSync(liveAccountsFile, { force: true });
        moveOrCopyDir(accountsBackupFile, liveAccountsFile);
      } else if (tx?.hadLiveAccounts === false && fs.existsSync(liveAccountsFile)) {
        fs.rmSync(liveAccountsFile, { force: true });
      }
      cleanupReplacementFiles();
      fs.rmSync(txPath, { force: true });
      return { recovered: true, action: 'rolled_back_from_tx' };
    }

    if (!fs.existsSync(liveGroupsDir) && replacementDir && fs.existsSync(replacementDir)) {
      moveOrCopyDir(replacementDir, liveGroupsDir);
      if (replacementAccountsFile && fs.existsSync(replacementAccountsFile)) {
        fs.rmSync(liveAccountsFile, { force: true });
        moveOrCopyDir(replacementAccountsFile, liveAccountsFile);
      }
      if (tx?.nextSyncState && typeof tx.nextSyncState === 'object' && !isBaselineAlreadyAtOrBeyond(currentState, tx)) {
        writeJsonAtomic(syncStatePath, tx.nextSyncState);
      }
      fs.rmSync(txPath, { force: true });
      return { recovered: true, action: 'completed_from_replacement' };
    }

    if (isBaselineAlreadyAtOrBeyond(currentState, tx)) {
      cleanupBackupFiles();
    }
    fs.rmSync(txPath, { force: true });
  }

  // Fallback guard even if tx file was missing: if live groups/ is absent while a .groups-backup-* exists, restore it.
  if (!fs.existsSync(liveGroupsDir)) {
    const backups = fs.readdirSync(root, { withFileTypes: true })
      .filter((e) => e.isDirectory() && e.name.startsWith(BACKUP_DIR_PREFIX))
      .map((e) => e.name)
      .sort()
      .reverse();
    if (backups.length > 0) {
      const latestBackup = path.join(root, backups[0]);
      moveOrCopyDir(latestBackup, liveGroupsDir);
      for (const stale of backups.slice(1)) {
        fs.rmSync(path.join(root, stale), { recursive: true, force: true });
      }
      return { recovered: true, action: 'restored_orphan_backup' };
    }
  }

  return { recovered: false };
}

/**
 * Crash-safe single-commit-point transaction combining live `groups/` swap AND `.hub-sync-state.json` persistence.
 *
 * Failure boundary:
 *  - BEFORE `.hub-sync-state.json` is written: any failure rolls back `liveGroupsDir` from `backupDir` and throws.
 *  - AFTER `.hub-sync-state.json` is durably written: the restore is COMMITTED. Any subsequent failure while writing
 *    the `committed` marker or cleaning `backupDir`/`txPath` MUST NEVER roll back `liveGroupsDir` — next boot sees
 *    `stateSeq`/`restoreTxId` already committed and finishes cleanup without touching live data or overwriting newer baselines.
 */
function commitRestoreTransaction(dataDir, { replacementDir = null, replacementAccountsFile = null, swapDirectory = true, nextSyncState = null, hooks = {} } = {}) {
  const root = path.resolve(dataDir);
  const liveGroupsDir = path.join(root, 'groups');
  const liveAccountsFile = path.join(root, 'accounts.json');
  const txPath = path.join(root, SWAP_TX_FILENAME);
  const syncStatePath = path.join(root, SYNC_STATE_FILENAME);
  const txId = nextSyncState?.restoreTxId || `tx_${Date.now()}_${randomBytes(4).toString('hex')}`;
  const backupDir = path.join(root, `${BACKUP_DIR_PREFIX}${process.pid}-${Date.now()}`);
  const accountsBackupFile = path.join(root, `${ACCOUNTS_BACKUP_PREFIX}${process.pid}-${Date.now()}.json`);
  const hadLive = swapDirectory && fs.existsSync(liveGroupsDir);
  const hadLiveAccounts = swapDirectory && fs.existsSync(liveAccountsFile);

  const writeBaseline = hooks.writeSyncState || writeJsonAtomic;
  const writeTx = hooks.writeTx || writeJsonAtomic;
  const removePath = hooks.rmSync || ((p, opts) => fs.rmSync(p, opts));

  if (!swapDirectory) {
    if (nextSyncState) writeBaseline(syncStatePath, nextSyncState);
    return { txId, cleanupWarnings: [] };
  }

  // === PHASE A: BEFORE COMMIT POINT (rollback-safe) ===
  let baselineCommitted = false;
  let movedOldToBackup = false;
  let movedOldAccountsToBackup = false;
  let installedReplacementDir = false;
  let installedReplacementAccounts = false;
  try {
    writeTx(txPath, {
      state: 'swapping',
      txId,
      hadLiveGroups: hadLive,
      hadLiveAccounts,
      backupDir: hadLive ? backupDir : null,
      replacementDir: replacementDir ? path.resolve(replacementDir) : null,
      accountsBackupFile: hadLiveAccounts ? accountsBackupFile : null,
      replacementAccountsFile: replacementAccountsFile ? path.resolve(replacementAccountsFile) : null,
      targetEmpty: !replacementDir && !replacementAccountsFile,
      nextSyncState,
      startedAt: new Date().toISOString(),
    });

    if (hadLive) {
      moveOrCopyDir(liveGroupsDir, backupDir);
      movedOldToBackup = true;
    }
    if (replacementDir && fs.existsSync(replacementDir)) {
      moveOrCopyDir(replacementDir, liveGroupsDir);
      installedReplacementDir = true;
    }
    if (hadLiveAccounts) {
      moveOrCopyDir(liveAccountsFile, accountsBackupFile);
      movedOldAccountsToBackup = true;
    }
    if (replacementAccountsFile && fs.existsSync(replacementAccountsFile)) {
      moveOrCopyDir(replacementAccountsFile, liveAccountsFile);
      installedReplacementAccounts = true;
    }
    if (nextSyncState) {
      writeTx(txPath, {
        state: 'applying_state',
        txId,
        hadLiveGroups: hadLive,
        hadLiveAccounts,
        backupDir: hadLive ? backupDir : null,
        replacementDir: null,
        accountsBackupFile: hadLiveAccounts ? accountsBackupFile : null,
        replacementAccountsFile: null,
        targetEmpty: !replacementDir && !replacementAccountsFile,
        nextSyncState,
        swappedAt: new Date().toISOString(),
      });
      // >>> SINGLE COMMIT POINT <<<
      writeBaseline(syncStatePath, nextSyncState);
    }
    baselineCommitted = true;
  } catch (err) {
    if (!baselineCommitted) {
      try {
        if (movedOldToBackup) {
          fs.rmSync(liveGroupsDir, { recursive: true, force: true });
          if (fs.existsSync(backupDir)) moveOrCopyDir(backupDir, liveGroupsDir);
        } else if (installedReplacementDir) {
          fs.rmSync(liveGroupsDir, { recursive: true, force: true });
        }
        if (movedOldAccountsToBackup) {
          fs.rmSync(liveAccountsFile, { force: true });
          if (fs.existsSync(accountsBackupFile)) moveOrCopyDir(accountsBackupFile, liveAccountsFile);
        } else if (installedReplacementAccounts) {
          fs.rmSync(liveAccountsFile, { force: true });
        }
        fs.rmSync(txPath, { force: true });
      } catch {
        // Leave tx/backup in place so next-boot recoverInterruptedSwap() completes rollback.
      }
      throw err;
    }
  }

  // === PHASE B: AFTER COMMIT POINT (NEVER roll back liveGroupsDir or liveAccountsFile!) ===
  const cleanupWarnings = [];
  try {
    writeTx(txPath, {
      state: 'committed',
      txId,
      backupDir: hadLive ? backupDir : null,
      accountsBackupFile: hadLiveAccounts ? accountsBackupFile : null,
      committedAt: new Date().toISOString(),
    });
  } catch (err) {
    cleanupWarnings.push(`mark_committed: ${err.message}`);
  }
  try {
    if (hadLive && fs.existsSync(backupDir)) {
      removePath(backupDir, { recursive: true, force: true });
    }
    if (hadLiveAccounts && fs.existsSync(accountsBackupFile)) {
      removePath(accountsBackupFile, { force: true });
    }
  } catch (err) {
    cleanupWarnings.push(`remove_backup: ${err.message}`);
  }
  try {
    removePath(txPath, { force: true });
  } catch (err) {
    cleanupWarnings.push(`remove_tx: ${err.message}`);
  }
  return { txId, cleanupWarnings };
}

/**
 * Recovers an interrupted process during first-run local browser owner bootstrap.
 * The journal names the unique account ID created by this attempt. An unrelated account
 * or a legacy journal without a matching ID is never changed by recovery.
 *
 * Commit point = durable write of owner's password hash in `.hub-runtime.json`.
 *  - If password hash IS already committed: keep `accounts.json` and delete `.hub-bootstrap-tx.json`.
 *  - If password hash is NOT committed: remove partial `accounts.json` and `.hub-bootstrap-tx.json`
 *    so the blank instance safely re-arms the local bootstrap wizard on restart.
 */
export function recoverInterruptedBootstrap(dataDir, runtimeState = null) {
  const root = path.resolve(dataDir);
  const txPath = path.join(root, BOOTSTRAP_TX_FILENAME);
  if (!fs.existsSync(txPath)) return { recovered: false };
  const tx = readJsonSafe(txPath);
  const accountsPath = path.join(root, 'accounts.json');
  const parsed = readJsonSafe(accountsPath);
  const list = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.accounts) ? parsed.accounts : []);
  const ownerAcc = list[0];
  const matchesAttempt = tx?.state === 'pending' && typeof tx.accountId === 'string'
    && /^acc_bootstrap_[0-9a-f]{32}$/.test(tx.accountId) && list.length === 1
    && ownerAcc?.role === 'owner' && ownerAcc.accountId === tx.accountId && ownerAcc.username === tx.username;
  if (!matchesAttempt) {
    fs.rmSync(txPath, { force: true });
    return { recovered: true, action: 'discarded_unmatched_bootstrap' };
  }
  const storedHash = runtimeState?.accountCredentials?.[tx.accountId]?.passwordHash;
  if (typeof storedHash === 'string' && storedHash.length > 0) {
    fs.rmSync(txPath, { force: true });
    return { recovered: true, action: 'cleaned_committed_bootstrap' };
  }
  fs.rmSync(accountsPath, { force: true });
  fs.rmSync(txPath, { force: true });
  return { recovered: true, action: 'rolled_back_interrupted_bootstrap' };
}

export class NodeHubService {
  constructor({ dataDir, env = {}, githubOptions = {}, txHooks = {}, remoteOptions = {}, localBootstrap = false } = {}) {
    this.runtime = 'node';
    this.dataDir = path.resolve(dataDir || env.HUB_DATA_DIR || path.join(process.cwd(), 'data'));
    this.env = env;
    this.txHooks = txHooks;
    this.localBootstrapEnabled = Boolean(localBootstrap);
    this.bootstrapState = null;
    this.runtimeStatePath = path.join(this.dataDir, '.hub-runtime.json');
    this.syncStatePath = path.join(this.dataDir, SYNC_STATE_FILENAME);
    this.clients = new Set();
    this.waiters = new Set();
    this.humanPresence = new Map();
    this.github = new GitHubSync(env, githubOptions);
    this.syncTimer = null;
    this.pushing = null;
    this.restoring = null;

    fs.mkdirSync(this.dataDir, { recursive: true });
    // MUST recover any interrupted directory swap / baseline write BEFORE reading groups or computing pending diffs.
    recoverInterruptedSwap(this.dataDir);
    this.state = this.#loadRuntimeState();
    // MUST recover any interrupted first-run local bootstrap AFTER loading runtime credentials
    // and BEFORE initializing hubInstance (leaves backup-restored passwordless accounts untouched).
    recoverInterruptedBootstrap(this.dataDir, this.state);
    if (this.state.syncMaxRetries !== undefined && this.state.syncMaxRetries !== null) {
      this.github.setMaxRetries(this.state.syncMaxRetries);
    }
    this.remotes = new RemoteHubManager(this.dataDir, remoteOptions);
    this.hubInstance = core.createHub({ dataDir: this.dataDir });

    const persisted = this.#loadSyncState();
    const sameRemote = this.github.enabled
      && persisted.repo === this.github.repo
      && persisted.branch === this.github.branch;

    this.stateSeq = sameRemote ? Number(persisted.stateSeq || 0) : 0;
    this.syncedCommit = sameRemote ? (persisted.syncedCommit || null) : null;
    this.syncedDigests = new Map(sameRemote ? Object.entries(persisted.syncedDigests || {}) : []);
    this.pendingPaths = new Map(sameRemote ? Object.entries(persisted.pendingPaths || {}) : []);
    this.syncMeta = {
      ready: !this.github.enabled,
      emptyRemote: sameRemote ? Boolean(persisted.emptyRemote) : false,
      lastError: null,
      lastPullAt: sameRemote ? (persisted.lastPullAt || null) : null,
      lastSyncAt: sameRemote ? (persisted.lastSyncAt || null) : null,
    };

    if (this.github.enabled && sameRemote) {
      // Detect any unpushed local edits or deletions that occurred right before a restart.
      this.#refreshPendingFromDisk();
    }

    // Arm a short-TTL, single-use, in-memory local bootstrap credential ONLY when explicitly started
    // as a fresh loopback blank instance (0 accounts & 0 groups). Never persisted or logged.
    if (this.localBootstrapEnabled && this.hubInstance.listAccounts().length === 0 && this.hubInstance.listGroups().length === 0) {
      this.bootstrapState = {
        token: randomBytes(32).toString('hex'),
        expiresAt: Date.now() + 15 * 60_000,
      };
    }
  }

  canLocalBootstrap() {
    if (!this.localBootstrapEnabled || !this.bootstrapState) return false;
    // Never allow blank-instance wizard while GitHub private-repo restore is pending, running, or failed.
    if (this.github.enabled && (!this.syncMeta.ready || this.restoring || Boolean(this.syncMeta.lastError))) {
      return false;
    }
    if (Date.now() > this.bootstrapState.expiresAt) {
      this.bootstrapState = null;
      return false;
    }
    if (this.hubInstance.listAccounts().length > 0 || this.hubInstance.listGroups().length > 0) {
      this.bootstrapState = null;
      return false;
    }
    return true;
  }

  getLocalBootstrapToken() {
    return this.canLocalBootstrap() ? this.bootstrapState.token : null;
  }

  verifyLocalBootstrapToken(candidate) {
    if (!this.canLocalBootstrap() || typeof candidate !== 'string' || !candidate) return false;
    const expected = this.bootstrapState.token;
    if (candidate.length !== expected.length) return false;
    let diff = 0;
    for (let i = 0; i < expected.length; i++) diff |= candidate.charCodeAt(i) ^ expected.charCodeAt(i);
    return diff === 0;
  }

  bootstrapOwnerAccount({ bootstrapToken, username, passwordHash, name, avatar = null, remark = '' }) {
    // Synchronous zero-await atomic check + owner creation + credential persistence with full rollback on failure.
    if (!this.verifyLocalBootstrapToken(bootstrapToken)) {
      throw Object.assign(new Error('首次本机初始化引导已失效或不可用，请使用部署口令或账号密码登录'), { status: 403 });
    }
    const hub = this.hubInstance;
    if (hub.listAccounts().length > 0 || hub.listGroups().length > 0) {
      this.bootstrapState = null;
      throw Object.assign(new Error('当前实例已完成初始化，请直接登录'), { status: 409 });
    }

    const accountsPath = path.join(this.dataDir, 'accounts.json');
    const txPath = path.join(this.dataDir, BOOTSTRAP_TX_FILENAME);
    const prevAccountsBytes = fs.existsSync(accountsPath) ? fs.readFileSync(accountsPath) : null;
    const accountId = `acc_bootstrap_${randomBytes(16).toString('hex')}`;
    const cleanUsername = String(username || '').trim().toLowerCase();
    let acc;
    try {
      // Persist crash-recovery WAL BEFORE writing accounts.json (never stores password or hash).
      writeJsonAtomic(txPath, {
        state: 'pending',
        accountId,
        username: cleanUsername,
      });
      acc = hub.createAccount({
        accountId,
        role: 'owner',
        username: cleanUsername,
        profile: {
          name: String(name || '').trim() || '群主',
          avatar: avatar || null,
          remark: String(remark || '').trim() || '统筹多条主线与最终拍板',
        },
      });
      // >>> COMMIT POINT: durable password hash write in .hub-runtime.json <<<
      this.setAccountPasswordHash(acc.accountId, passwordHash);
    } catch (err) {
      // Roll back accounts.json, WAL marker, and in-memory credential entry so no unrecoverable
      // half-created owner remains and the bootstrap token stays valid for retry.
      try {
        if (prevAccountsBytes === null) {
          fs.rmSync(accountsPath, { force: true });
        } else {
          const tmp = `${accountsPath}.${process.pid}.${randomBytes(3).toString('hex')}.rollback.tmp`;
          fs.writeFileSync(tmp, prevAccountsBytes);
          fs.renameSync(tmp, accountsPath);
        }
        delete this.state.accountCredentials[accountId];
        fs.rmSync(txPath, { force: true });
      } catch {
        // Best-effort rollback; if interrupted mid-rollback, next-boot recoverInterruptedBootstrap() finishes cleanup.
      }
      throw err;
    }

    // Best-effort cleanup of WAL marker after commit point (next boot also cleans if killed right here).
    try {
      fs.rmSync(txPath, { force: true });
    } catch { /* ignore */ }

    // Consume single-use bootstrap credential ONLY after both profile & password hash succeeded durably.
    this.bootstrapState = null;
    if (this.github.enabled) {
      this.#refreshPendingFromDisk();
      if (this.pendingPaths.size > 0) this.#schedulePush(2500);
    }
    return acc;
  }

  #emptyRuntimeState() {
    return {
      ownerSessions: {},
      memberTokens: {},
      invites: {},
      humanPasscodes: {},
      humanSessions: {},
      accountCredentials: {},
      accountSessions: {},
      humanInviteCards: {},
      accountResetCodes: {},
      loginAttempts: {},
    };
  }

  #loadRuntimeState() {
    try {
      if (fs.existsSync(this.runtimeStatePath)) {
        const parsed = JSON.parse(fs.readFileSync(this.runtimeStatePath, 'utf8'));
        return { ...this.#emptyRuntimeState(), ...parsed };
      }
    } catch {
      // Fallback to fresh runtime state if file is unreadable.
    }
    return this.#emptyRuntimeState();
  }

  #saveRuntimeState() {
    writeJsonAtomic(this.runtimeStatePath, this.state);
    try { fs.chmodSync(this.runtimeStatePath, 0o600); } catch { /* ignore on Windows */ }
  }

  #loadSyncState() {
    try {
      if (fs.existsSync(this.syncStatePath)) {
        const parsed = JSON.parse(fs.readFileSync(this.syncStatePath, 'utf8'));
        if (parsed && typeof parsed === 'object') return parsed;
      }
    } catch {
      // Ignore corrupt sync state and re-derive cleanly.
    }
    return {};
  }

  #saveSyncState() {
    if (!this.github.enabled) return;
    this.stateSeq += 1;
    writeJsonAtomic(this.syncStatePath, {
      stateSeq: this.stateSeq,
      repo: this.github.repo,
      branch: this.github.branch,
      syncedCommit: this.syncedCommit,
      syncedDigests: Object.fromEntries(this.syncedDigests.entries()),
      pendingPaths: Object.fromEntries(this.pendingPaths.entries()),
      emptyRemote: this.syncMeta.emptyRemote,
      lastPullAt: this.syncMeta.lastPullAt,
      lastSyncAt: this.syncMeta.lastSyncAt,
    });
  }

  hub() {
    return this.hubInstance;
  }

  authInfo() {
    return {
      roles: core.ROLES,
      taskStates: core.TASK_STATES,
      avatarPresets: core.AVATAR_PRESETS,
      personaPresets: core.PERSONA_PRESETS,
    };
  }

  #refreshPendingFromDisk() {
    if (!this.github.enabled) return false;
    const current = collectDataFiles(this.dataDir);
    let mutated = false;

    for (const [repoPath, info] of current) {
      if (this.syncedDigests.get(repoPath) !== info.digest) {
        const prev = this.pendingPaths.get(repoPath);
        if (!prev || prev.deleted !== false) {
          this.pendingPaths.set(repoPath, { deleted: false });
          mutated = true;
        }
      } else if (this.pendingPaths.has(repoPath)) {
        this.pendingPaths.delete(repoPath);
        mutated = true;
      }
    }
    for (const repoPath of this.syncedDigests.keys()) {
      if (!current.has(repoPath)) {
        const prev = this.pendingPaths.get(repoPath);
        if (!prev || prev.deleted !== true) {
          this.pendingPaths.set(repoPath, { deleted: true });
          mutated = true;
        }
      }
    }
    if (mutated) this.#saveSyncState();
    return mutated;
  }

  #schedulePush(delayMs = 2500) {
    if (!this.github.enabled) return;
    if (this.syncTimer) clearTimeout(this.syncTimer);
    this.syncTimer = setTimeout(() => {
      this.syncTimer = null;
      void this.push();
    }, delayMs);
    this.syncTimer.unref?.();
  }

  async startupSync() {
    if (!this.github.enabled) {
      this.syncMeta.ready = true;
      return { skipped: true, reason: '本地存储模式（未配置 GitHub 同步）' };
    }
    this.#refreshPendingFromDisk();
    if (this.pendingPaths.size > 0) {
      // Local has persisted unpushed edits or deletions from before restart:
      // NEVER overwrite local state with stale remote data; mark ready and flush pending queue.
      this.syncMeta.ready = true;
      this.syncMeta.lastError = null;
      this.#schedulePush(500);
      return {
        restored: false,
        preservedPending: true,
        pending: this.pendingPaths.size,
      };
    }
    return this.restore({ manual: false });
  }

  async status() {
    this.#refreshPendingFromDisk();
    return {
      enabled: this.github.enabled,
      repo: this.github.repo || null,
      branch: this.github.branch,
      ready: this.syncMeta.ready && !this.restoring,
      emptyRemote: this.syncMeta.emptyRemote,
      pending: this.pendingPaths.size,
      maxRetries: this.github.maxRetries,
      lastError: this.syncMeta.lastError,
      lastPullAt: this.syncMeta.lastPullAt,
      lastSyncAt: this.syncMeta.lastSyncAt,
    };
  }

  getSyncConfig() {
    return { maxRetries: this.github.maxRetries };
  }

  setSyncConfig({ maxRetries } = {}) {
    const clean = normalizeSyncRetries(maxRetries, this.github.maxRetries);
    this.github.setMaxRetries(clean);
    this.state.syncMaxRetries = clean;
    this.#saveRuntimeState();
    return { maxRetries: clean };
  }

  async restore({ manual = false } = {}) {
    if (!this.github.enabled) return { skipped: true, reason: '未配置 GitHub 同步' };
    if (!this.restoring) {
      this.restoring = this.#doRestore({ manual }).finally(() => { this.restoring = null; });
    }
    return this.restoring;
  }

  async #doRestore({ manual = false } = {}) {
    try {
      const inspection = await this.github.inspect();
      const localGroups = this.hub().listGroups();
      const localAccounts = this.hub().listAccounts();
      const localHasData = localGroups.length > 0 || localAccounts.length > 0;

      if (!inspection.hasData) {
        // Case 1: Remote has a real committed empty snapshot (e.g., last group/accounts were deleted on another instance).
        if (!inspection.emptyRepo) {
          const hadSyncedBefore = this.syncedCommit !== null || this.syncedDigests.size > 0;
          if (manual && localHasData && !hadSyncedBefore) {
            this.syncMeta.emptyRemote = true;
            this.syncMeta.lastPullAt = new Date().toISOString();
            this.syncMeta.lastError = null;
            this.#saveSyncState();
            return {
              restored: false,
              emptyRemote: true,
              skipped: true,
              reason: '远端私库目前暂无可恢复备份，已保留本地数据（如需上传请点击“立即同步”）',
            };
          }
          const now = new Date().toISOString();
          const shouldClearLocal = hadSyncedBefore && localHasData;
          const nextSeq = this.stateSeq + 1;
          const restoreTxId = `tx_${Date.now()}_${randomBytes(4).toString('hex')}`;
          const nextSyncState = {
            stateSeq: nextSeq,
            restoreTxId,
            repo: this.github.repo,
            branch: this.github.branch,
            syncedCommit: inspection.head,
            syncedDigests: {},
            pendingPaths: {},
            emptyRemote: true,
            lastPullAt: now,
            lastSyncAt: this.syncMeta.lastSyncAt,
          };
          commitRestoreTransaction(this.dataDir, {
            replacementDir: null,
            replacementAccountsFile: null,
            swapDirectory: shouldClearLocal,
            nextSyncState,
            hooks: this.txHooks,
          });
          this.stateSeq = nextSeq;
          this.syncedCommit = inspection.head;
          this.syncedDigests.clear();
          this.pendingPaths.clear();
          if (!hadSyncedBefore && localHasData && !manual) {
            this.#refreshPendingFromDisk();
          }
          this.syncMeta.ready = true;
          this.syncMeta.emptyRemote = true;
          this.syncMeta.lastPullAt = now;
          this.syncMeta.lastError = null;
          if (shouldClearLocal) {
            this.broadcast({ groupId: '*', kind: 'github_pulled' });
          }
          return { restored: true, emptyRemote: true, emptyRepo: false, pulled: 0 };
        }

        // Case 2: Remote is a true 0-commit empty repository.
        if (manual && localHasData) {
          this.syncMeta.emptyRemote = true;
          this.syncMeta.lastPullAt = new Date().toISOString();
          this.syncMeta.lastError = null;
          this.#saveSyncState();
          return {
            restored: false,
            emptyRemote: true,
            skipped: true,
            reason: '远端私库尚无提交，已保留本地数据（如需首次初始化上传请点击“立即同步”）',
          };
        }
        this.syncedCommit = null;
        this.syncedDigests.clear();
        this.pendingPaths.clear();
        if (localHasData) {
          this.#refreshPendingFromDisk();
        }
        this.syncMeta.ready = true;
        this.syncMeta.emptyRemote = true;
        this.syncMeta.lastPullAt = new Date().toISOString();
        this.syncMeta.lastError = null;
        this.#saveSyncState();
        return { restored: true, emptyRemote: true, emptyRepo: true, pulled: 0 };
      }

      // Case 3: Remote has group and/or account data -> stage, validate, then atomically commit groups/ + accounts.json + sync baseline.
      const stageDir = path.join(this.dataDir, `.restore-${process.pid}-${Date.now()}`);
      fs.mkdirSync(stageDir, { recursive: true });
      const nextDigests = new Map();
      const now = new Date().toISOString();
      try {
        for (const file of inspection.files) {
          const bytes = await this.github.readFile(file.sha);
          if (bytes.byteLength !== file.size) throw new Error('GitHub 文件大小不符');
          const rel = file.path.slice('data/'.length);
          const target = path.join(stageDir, ...rel.split('/'));
          fs.mkdirSync(path.dirname(target), { recursive: true });
          fs.writeFileSync(target, bytes);
          nextDigests.set(file.path, sha256Hex(bytes));
        }
        const stageHub = core.createHub({ dataDir: stageDir });
        if (!stageHub.listGroups().length && !stageHub.listAccounts().length) {
          throw new Error('恢复的备份文件无法读取');
        }

        const stageGroupsDir = path.join(stageDir, 'groups');
        const stageAccountsFile = path.join(stageDir, 'accounts.json');
        const nextSeq = this.stateSeq + 1;
        const restoreTxId = `tx_${Date.now()}_${randomBytes(4).toString('hex')}`;
        const nextSyncState = {
          stateSeq: nextSeq,
          restoreTxId,
          repo: this.github.repo,
          branch: this.github.branch,
          syncedCommit: inspection.head,
          syncedDigests: Object.fromEntries(nextDigests.entries()),
          pendingPaths: {},
          emptyRemote: false,
          lastPullAt: now,
          lastSyncAt: this.syncMeta.lastSyncAt,
        };
        commitRestoreTransaction(this.dataDir, {
          replacementDir: fs.existsSync(stageGroupsDir) ? stageGroupsDir : null,
          replacementAccountsFile: fs.existsSync(stageAccountsFile) ? stageAccountsFile : null,
          swapDirectory: true,
          nextSyncState,
          hooks: this.txHooks,
        });
        this.stateSeq = nextSeq;
      } finally {
        fs.rmSync(stageDir, { recursive: true, force: true });
      }

      this.syncedCommit = inspection.head;
      this.syncedDigests = nextDigests;
      this.pendingPaths.clear();
      this.syncMeta.ready = true;
      this.syncMeta.emptyRemote = false;
      this.syncMeta.lastPullAt = now;
      this.syncMeta.lastError = null;
      this.broadcast({ groupId: '*', kind: 'github_pulled' });
      return { restored: true, emptyRemote: false, pulled: inspection.files.length };
    } catch (error) {
      this.syncMeta.lastError = error.message;
      // If local data already exists (or was previously synced), keep local workspace usable on restore interruption.
      if (this.hub().listGroups().length > 0 || this.syncedCommit !== null) {
        this.syncMeta.ready = true;
      }
      return { restored: false, error: error.message };
    }
  }

  async pull() {
    if (!this.github.enabled) throw unavailable('GitHub 同步还未配置');
    this.#refreshPendingFromDisk();
    if (this.pushing || this.pendingPaths.size > 0) {
      throw unavailable('本地变更正在同步，请稍后再拉取', 409);
    }
    return this.restore({ manual: true });
  }

  async push() {
    if (!this.github.enabled) return { skipped: true, reason: '未配置 GitHub 同步' };
    if (!this.syncMeta.ready || this.restoring) return { skipped: true, reason: 'restoring' };
    if (this.syncTimer) {
      clearTimeout(this.syncTimer);
      this.syncTimer = null;
    }
    if (!this.pushing) {
      this.pushing = this.#flushAll().finally(() => { this.pushing = null; });
    }
    return this.pushing;
  }

  async #flushAll() {
    this.#refreshPendingFromDisk();
    if (this.pendingPaths.size === 0) {
      return { changed: 0, uploaded: 0, deleted: 0 };
    }

    let totalChanged = 0;
    let totalUploaded = 0;
    let totalDeleted = 0;

    try {
      while (this.pendingPaths.size > 0) {
        const diskFiles = collectDataFiles(this.dataDir);
        const batch = [];
        let batchBytes = 0;

        for (const [repoPath] of this.pendingPaths) {
          if (batch.length >= PUSH_BATCH) break;
          const onDisk = diskFiles.get(repoPath);
          const size = onDisk ? onDisk.bytes.length : 0;
          if (batch.length > 0 && batchBytes + size > PUSH_BYTES) break;
          batch.push({
            path: repoPath,
            bytes: onDisk ? onDisk.bytes : null,
            digest: onDisk ? onDisk.digest : null,
          });
          batchBytes += size;
        }

        if (batch.length === 0) break;
        const result = await this.github.pushFiles(batch.map(({ path: p, bytes }) => ({ path: p, bytes })));
        totalChanged += result.changed || 0;
        totalUploaded += result.uploaded || 0;
        totalDeleted += result.deleted || 0;
        if (result.head) this.syncedCommit = result.head;

        for (const item of batch) {
          if (item.digest === null) {
            this.syncedDigests.delete(item.path);
          } else {
            this.syncedDigests.set(item.path, item.digest);
          }
          const latestDisk = collectDataFiles(this.dataDir).get(item.path);
          const latestDigest = latestDisk ? latestDisk.digest : null;
          if (latestDigest === item.digest) {
            this.pendingPaths.delete(item.path);
          }
        }
        this.#saveSyncState();
      }

      this.syncMeta.lastSyncAt = new Date().toISOString();
      this.syncMeta.lastError = null;
      this.syncMeta.emptyRemote = this.hub().listGroups().length === 0;
      this.#saveSyncState();
      return { changed: totalChanged, uploaded: totalUploaded, deleted: totalDeleted };
    } catch (error) {
      this.syncMeta.lastError = error.message;
      return { error: error.message };
    }
  }

  async run(operation, { changed, memberClaim } = {}) {
    if (!this.syncMeta.ready || this.restoring) {
      if (!this.github.enabled) {
        this.syncMeta.ready = true;
      } else {
        const restored = await this.startupSync();
        if (!this.syncMeta.ready) {
          throw unavailable(restored?.error || '正在从 GitHub 私库初始化或恢复，请稍后重试');
        }
      }
    }
    const result = operation(this.hub());
    if (memberClaim) {
      const { groupId, memberId, tokenHash } = memberClaim(result);
      this.state.memberTokens[`${groupId}::${memberId}`] = { groupId, memberId, token: tokenHash };
      this.#saveRuntimeState();
    }
    if (changed) {
      const event = typeof changed === 'function' ? changed(result) : changed;
      if (event) this.broadcast(event);
    }
    if (this.github.enabled) {
      this.#refreshPendingFromDisk();
      if (this.pendingPaths.size > 0) this.#schedulePush(2500);
    }
    return result;
  }

  readAttachment(found) {
    if (!found?.fullPath || !fs.existsSync(found.fullPath)) return null;
    return fs.readFileSync(found.fullPath);
  }

  hasMember(groupId, memberId, tokenHash) {
    const rec = this.state.memberTokens[`${groupId}::${memberId}`];
    return Boolean(rec && rec.token === tokenHash);
  }

  lookupMemberToken(tokenHash) {
    for (const rec of Object.values(this.state.memberTokens)) {
      if (rec.token === tokenHash) return { groupId: rec.groupId, memberId: rec.memberId };
    }
    return null;
  }

  revokeMemberToken(groupId, memberId) {
    delete this.state.memberTokens[`${groupId}::${memberId}`];
    this.#saveRuntimeState();
  }

  revokeHumanAndOwnedAccess(groupId, memberId, cascadedIds = []) {
    delete this.state.memberTokens[`${groupId}::${memberId}`];
    for (const [k, v] of Object.entries(this.state.humanPasscodes)) {
      if (v.groupId === groupId && v.memberId === memberId) delete this.state.humanPasscodes[k];
    }
    for (const [k, v] of Object.entries(this.state.humanSessions)) {
      if (v.groupId === groupId && v.memberId === memberId) delete this.state.humanSessions[k];
    }
    for (const [k, v] of Object.entries(this.state.invites)) {
      if (v.groupId === groupId && v.createdBy === memberId) delete this.state.invites[k];
    }
    for (const [k, v] of Object.entries(this.state.humanInviteCards || {})) {
      if (v.groupId === groupId && v.createdBy === memberId) delete this.state.humanInviteCards[k];
    }
    for (const cid of cascadedIds) {
      delete this.state.memberTokens[`${groupId}::${cid}`];
    }
    this.#saveRuntimeState();
    this.closeClients((c) => c.sessionType === 'human' && c.groupId === groupId && c.memberId === memberId);
  }

  revokeLegacyHumanPasscodeAndSessions(groupId, memberId) {
    for (const [k, v] of Object.entries(this.state.humanPasscodes)) {
      if (v.groupId === groupId && v.memberId === memberId) delete this.state.humanPasscodes[k];
    }
    for (const [k, v] of Object.entries(this.state.humanSessions)) {
      if (v.groupId === groupId && v.memberId === memberId) delete this.state.humanSessions[k];
    }
    this.#saveRuntimeState();
    this.closeClients((c) => c.sessionType === 'human' && c.groupId === groupId && c.memberId === memberId);
  }

  async redeemHumanInviteCard(code, opts = {}) {
    if (!this.syncMeta.ready || this.restoring) {
      if (!this.github.enabled) {
        this.syncMeta.ready = true;
      } else {
        const restored = await this.startupSync();
        if (!this.syncMeta.ready) throw unavailable(restored?.error || '正在从 GitHub 私库初始化或恢复，请稍后重试');
      }
    }
    // Synchronous atomic block (zero awaits) using ONE shared authorization timestamp + rollback on any failure.
    const cleanCode = String(code || '').trim().toUpperCase();
    const nowMs = Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
    const card = this.getHumanInviteCard(cleanCode, nowMs);
    if (!card) throw Object.assign(new Error('邀请卡片无效、已过期或已用完'), { status: 410 });
    const hub = this.hub();
    if (!hub.getGroup(card.groupId)) throw Object.assign(new Error('目标群组不存在或已解散'), { status: 404 });

    if (opts.mode === 'register') {
      if (hub.findAccountByUsername(opts.username)) {
        throw Object.assign(new Error(`账号「${opts.username}」已被占用，若这是你的账号请切换「已有账号登录入群」`), { status: 409 });
      }
    } else if (!hub.getAccount(opts.existingAccountId)) {
      throw Object.assign(new Error('账号不存在'), { status: 401 });
    }

    // Snapshot pre-redeem files, sessions directory, and runtime entries so any mid-operation failure rolls back cleanly without orphans.
    const accountsPath = path.join(this.dataDir, 'accounts.json');
    const groupDir = path.join(this.dataDir, 'groups', card.groupId);
    const sessionsDir = path.join(groupDir, 'sessions');
    const groupFiles = ['meta.json', 'members.json', 'messages.json', 'state.json'].map((f) => path.join(groupDir, f));
    const snapFile = (p) => (fs.existsSync(p) ? fs.readFileSync(p) : null);
    const prevAccountsBytes = snapFile(accountsPath);
    const prevGroupSnapshots = groupFiles.map((p) => [p, snapFile(p)]);
    const hadSessionsDir = fs.existsSync(sessionsDir);
    const prevSessionFiles = new Set(hadSessionsDir ? fs.readdirSync(sessionsDir) : []);
    const prevCardSnapshot = { ...card };
    let createdAccountId = null;

    let result;
    try {
      if (opts.mode === 'register') {
        const acc = hub.createAccount({
          username: opts.username,
          role: 'member',
          profile: { name: opts.displayName, avatar: opts.avatar || null, remark: opts.remark || '' },
        });
        createdAccountId = acc.accountId;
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
      } else {
        const acc = hub.getAccount(opts.existingAccountId);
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
      }
    } catch (err) {
      // Roll back accounts.json, group meta/members/messages/state, newly created session files, credentials, and card state completely
      try {
        if (prevAccountsBytes === null) fs.rmSync(accountsPath, { force: true });
        else fs.writeFileSync(accountsPath, prevAccountsBytes);
        for (const [p, bytes] of prevGroupSnapshots) {
          if (bytes === null) fs.rmSync(p, { force: true });
          else fs.writeFileSync(p, bytes);
        }
        if (fs.existsSync(sessionsDir)) {
          for (const fname of fs.readdirSync(sessionsDir)) {
            if (!prevSessionFiles.has(fname)) {
              fs.rmSync(path.join(sessionsDir, fname), { force: true });
            }
          }
          if (!hadSessionsDir) {
            fs.rmSync(sessionsDir, { recursive: true, force: true });
          }
        }
        if (createdAccountId) delete this.state.accountCredentials[createdAccountId];
        if (prevCardSnapshot.expiresAt > Date.now()) {
          this.state.humanInviteCards[cleanCode] = prevCardSnapshot;
        }
        this.#saveRuntimeState();
      } catch { /* best-effort rollback */ }
      throw err;
    }

    this.broadcast({ groupId: result.groupId, kind: 'member_joined' });
    if (this.github.enabled) {
      this.#refreshPendingFromDisk();
      if (this.pendingPaths.size > 0) this.#schedulePush(2500);
    }
    return result;
  }

  revokeGroupAccess(groupId) {
    for (const [k, v] of Object.entries(this.state.memberTokens)) {
      if (v.groupId === groupId) delete this.state.memberTokens[k];
    }
    for (const [k, v] of Object.entries(this.state.invites)) {
      if (v.groupId === groupId) delete this.state.invites[k];
    }
    for (const [k, v] of Object.entries(this.state.humanInviteCards || {})) {
      if (v.groupId === groupId) delete this.state.humanInviteCards[k];
    }
    for (const [k, v] of Object.entries(this.state.humanPasscodes)) {
      if (v.groupId === groupId) delete this.state.humanPasscodes[k];
    }
    for (const [k, v] of Object.entries(this.state.humanSessions)) {
      if (v.groupId === groupId) delete this.state.humanSessions[k];
    }
    this.#saveRuntimeState();
    this.closeClients((c) => c.sessionType === 'human' && c.groupId === groupId);
  }

  setAccountPasswordHash(accountId, passwordHash) {
    this.state.accountCredentials[accountId] = { passwordHash, updatedAt: new Date().toISOString() };
    this.#saveRuntimeState();
  }

  getAccountPasswordHash(accountId) {
    return this.state.accountCredentials[accountId]?.passwordHash || null;
  }

  hasAccountPassword(accountId) {
    return Boolean(this.getAccountPasswordHash(accountId));
  }

  createAccountSession(tokenHash, accountId, role, expiresAt) {
    const now = Date.now();
    for (const [k, v] of Object.entries(this.state.accountSessions)) {
      if (v.expiresAt <= now) delete this.state.accountSessions[k];
    }
    this.state.accountSessions[tokenHash] = { accountId, role, expiresAt };
    this.#saveRuntimeState();
  }

  lookupAccountSession(tokenHash) {
    const rec = this.state.accountSessions[tokenHash];
    if (!rec || rec.expiresAt <= Date.now()) return null;
    return { accountId: rec.accountId, role: rec.role };
  }

  deleteAccountSession(tokenHash) {
    delete this.state.accountSessions[tokenHash];
    this.#saveRuntimeState();
    this.closeClients((c) => c.sessionType === 'account' && c.sessionTokenHash === tokenHash);
  }

  revokeAccountSessions(accountId) {
    for (const [k, v] of Object.entries(this.state.accountSessions)) {
      if (v.accountId === accountId) delete this.state.accountSessions[k];
    }
    this.#saveRuntimeState();
    this.closeClients((c) => c.sessionType === 'account' && c.accountId === accountId);
  }

  createHumanInviteCard({ groupId, isGroupAdmin = false, maxUses = 1, expiresInMinutes = 7 * 24 * 60, createdBy = 'owner' }) {
    const alphabet = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
    const rand = (n) => Array.from(randomBytes(n), (b) => alphabet[b % alphabet.length]).join('');
    const code = `HINV-${rand(4)}-${rand(4)}`;
    const now = Date.now();
    const expiresAt = now + Math.max(10, Math.min(30 * 24 * 60, Number(expiresInMinutes) || 7 * 24 * 60)) * 60_000;
    const uses = Math.max(1, Math.min(50, Math.trunc(Number(maxUses) || 1)));
    const createdAt = new Date(now).toISOString();
    const creator = String(createdBy || 'owner');
    for (const [k, v] of Object.entries(this.state.humanInviteCards)) {
      if (v.expiresAt <= now) delete this.state.humanInviteCards[k];
    }
    const rec = {
      code, groupId, isGroupAdmin: Boolean(isGroupAdmin), maxUses: uses, usedCount: 0,
      expiresAt, createdAt, createdBy: creator,
    };
    this.state.humanInviteCards[code] = rec;
    this.#saveRuntimeState();
    return rec;
  }

  listHumanInviteCards(groupId, createdBy = null) {
    const now = Date.now();
    let pruned = false;
    for (const [k, v] of Object.entries(this.state.humanInviteCards)) {
      if (v.expiresAt <= now) { delete this.state.humanInviteCards[k]; pruned = true; }
    }
    if (pruned) this.#saveRuntimeState();
    return Object.values(this.state.humanInviteCards)
      .filter((r) => r.groupId === groupId && (!createdBy || r.createdBy === createdBy))
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  }

  getHumanInviteCard(code, nowMs = Date.now()) {
    const clean = String(code || '').trim().toUpperCase();
    const rec = this.state.humanInviteCards[clean];
    if (!rec) return null;
    if (rec.expiresAt <= nowMs) {
      delete this.state.humanInviteCards[clean];
      this.#saveRuntimeState();
      return null;
    }
    if (rec.usedCount >= rec.maxUses) return null;
    return rec;
  }

  consumeHumanInviteCard(code, nowMs = Date.now()) {
    const clean = String(code || '').trim().toUpperCase();
    const card = this.getHumanInviteCard(clean, nowMs);
    if (!card) throw Object.assign(new Error('邀请卡片无效、已过期或已用完'), { status: 410 });
    const nextUsed = card.usedCount + 1;
    if (nextUsed >= card.maxUses) {
      delete this.state.humanInviteCards[clean];
    } else {
      card.usedCount = nextUsed;
    }
    this.#saveRuntimeState();
    return { ...card, usedCount: nextUsed };
  }

  revokeHumanInviteCard(groupId, code, createdBy = null) {
    const clean = String(code || '').trim().toUpperCase();
    const existing = this.state.humanInviteCards[clean];
    if (!existing || existing.groupId !== groupId) return;
    if (createdBy && existing.createdBy !== createdBy) {
      throw Object.assign(new Error('仅可吊销自己生成的邀请卡片'), { status: 403 });
    }
    delete this.state.humanInviteCards[clean];
    this.#saveRuntimeState();
  }

  createAccountResetCode(accountId, codeHash, { expiresInMinutes = 24 * 60, createdBy = 'owner' } = {}) {
    const now = Date.now();
    for (const [k, v] of Object.entries(this.state.accountResetCodes)) {
      if (v.expiresAt <= now || v.accountId === accountId) delete this.state.accountResetCodes[k];
    }
    const expiresAt = now + Math.max(10, Math.min(7 * 24 * 60, Number(expiresInMinutes) || 24 * 60)) * 60_000;
    const createdAt = new Date(now).toISOString();
    this.state.accountResetCodes[codeHash] = { accountId, expiresAt, createdAt, createdBy: String(createdBy || 'owner') };
    this.#saveRuntimeState();
    return { accountId, expiresAt, createdAt };
  }

  consumeAccountResetCode(codeHash) {
    const now = Date.now();
    let pruned = false;
    for (const [k, v] of Object.entries(this.state.accountResetCodes)) {
      if (v.expiresAt <= now) { delete this.state.accountResetCodes[k]; pruned = true; }
    }
    const rec = this.state.accountResetCodes[codeHash];
    if (!rec) {
      if (pruned) this.#saveRuntimeState();
      return null;
    }
    delete this.state.accountResetCodes[codeHash];
    this.#saveRuntimeState();
    return { accountId: rec.accountId };
  }

  createHumanPasscode(groupId, memberId, displayName, passcodeHash) {
    this.state.humanPasscodes[passcodeHash] = {
      groupId, memberId, displayName, createdAt: new Date().toISOString(),
    };
    this.#saveRuntimeState();
  }

  lookupHumanPasscode(passcodeHash) {
    return this.state.humanPasscodes[passcodeHash] || null;
  }

  issueLegacyHumanSessionIfValid(passcodeHash, tokenHash, expiresAt) {
    // Synchronous zero-await check + issuance guarantees mutual exclusion with upgrade-legacy-member revocation.
    const hp = this.state.humanPasscodes[passcodeHash];
    if (!hp) return null;
    const g = this.hub().getGroup(hp.groupId);
    const mem = g?.members?.find((m) => m.memberId === hp.memberId);
    if (!mem || mem.accountId) {
      delete this.state.humanPasscodes[passcodeHash];
      this.#saveRuntimeState();
      return null;
    }
    const now = Date.now();
    for (const [k, v] of Object.entries(this.state.humanSessions)) {
      if (v.expiresAt <= now) delete this.state.humanSessions[k];
    }
    this.state.humanSessions[tokenHash] = { groupId: hp.groupId, memberId: hp.memberId, expiresAt };
    this.#saveRuntimeState();
    return { groupId: hp.groupId, memberId: hp.memberId };
  }

  createHumanSession(tokenHash, groupId, memberId, expiresAt) {
    const now = Date.now();
    for (const [k, v] of Object.entries(this.state.humanSessions)) {
      if (v.expiresAt <= now) delete this.state.humanSessions[k];
    }
    this.state.humanSessions[tokenHash] = { groupId, memberId, expiresAt };
    this.#saveRuntimeState();
  }

  lookupHumanSession(tokenHash) {
    const rec = this.state.humanSessions[tokenHash];
    if (!rec || rec.expiresAt <= Date.now()) return null;
    return { groupId: rec.groupId, memberId: rec.memberId };
  }

  deleteHumanSession(tokenHash) {
    delete this.state.humanSessions[tokenHash];
    this.#saveRuntimeState();
    this.closeClients((c) => c.sessionType === 'human' && c.sessionTokenHash === tokenHash);
  }

  createInvite({ groupId, trackId = null, roles = ['observer'], maxUses = 1, expiresInMinutes = 60, createdBy = 'owner' }) {
    const alphabet = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
    const rand = (n) => Array.from(randomBytes(n), (b) => alphabet[b % alphabet.length]).join('');
    const code = `INV-${rand(4)}-${rand(4)}`;
    const now = Date.now();
    const expiresAt = now + Math.max(5, Math.min(7 * 24 * 60, Number(expiresInMinutes) || 60)) * 60_000;
    const uses = Math.max(1, Math.min(50, Math.trunc(Number(maxUses) || 1)));
    const createdAt = new Date(now).toISOString();
    const cleanRoles = core.normalizeRoles(roles, false);
    const ownerId = String(createdBy || 'owner');
    for (const [k, v] of Object.entries(this.state.invites)) {
      if (v.expiresAt <= now) delete this.state.invites[k];
    }
    const rec = {
      code, groupId, trackId: trackId || null, roles: cleanRoles,
      maxUses: uses, usedCount: 0, expiresAt, createdAt, createdBy: ownerId,
    };
    this.state.invites[code] = rec;
    this.#saveRuntimeState();
    return rec;
  }

  listInvites(groupId, createdBy = null) {
    const now = Date.now();
    let pruned = false;
    for (const [k, v] of Object.entries(this.state.invites)) {
      if (v.expiresAt <= now) { delete this.state.invites[k]; pruned = true; }
    }
    if (pruned) this.#saveRuntimeState();
    return Object.values(this.state.invites)
      .filter((r) => r.groupId === groupId && (!createdBy || r.createdBy === createdBy))
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  }

  revokeInvite(groupId, code, createdBy = null) {
    const clean = String(code || '').trim().toUpperCase();
    const existing = this.state.invites[clean];
    if (!existing || existing.groupId !== groupId) return;
    if (createdBy && existing.createdBy !== createdBy) {
      throw Object.assign(new Error('仅可吊销自己生成的邀请码'), { status: 403 });
    }
    delete this.state.invites[clean];
    this.#saveRuntimeState();
  }

  async redeemInvite(code, joinPayload, tokenHash) {
    if (!this.syncMeta.ready || this.restoring) {
      if (!this.github.enabled) {
        this.syncMeta.ready = true;
      } else {
        const restored = await this.startupSync();
        if (!this.syncMeta.ready) throw unavailable(restored?.error || '正在从 GitHub 私库初始化或恢复，请稍后重试');
      }
    }
    const cleanCode = String(code || '').trim().toUpperCase();
    const inv = this.state.invites[cleanCode];
    if (!inv) throw Object.assign(new Error('邀请码无效或已被吊销'), { status: 404 });
    if (inv.expiresAt <= Date.now()) {
      delete this.state.invites[cleanCode];
      this.#saveRuntimeState();
      throw Object.assign(new Error('邀请码已过期，请让邀请人重新生成'), { status: 410 });
    }
    if (inv.usedCount >= inv.maxUses) {
      throw Object.assign(new Error('邀请码已达使用上限，请让邀请人重新生成'), { status: 410 });
    }
    const joined = this.hub().joinGroup(inv.groupId, {
      ...joinPayload,
      trackId: inv.trackId || joinPayload.trackId || null,
      roles: inv.roles,
      invitedBy: inv.createdBy || 'owner',
      isHuman: false,
    });
    inv.usedCount += 1;
    if (inv.usedCount >= inv.maxUses) delete this.state.invites[cleanCode];
    this.state.memberTokens[`${inv.groupId}::${joined.member.memberId}`] = {
      groupId: inv.groupId, memberId: joined.member.memberId, token: tokenHash,
    };
    this.#saveRuntimeState();
    this.broadcast({ groupId: inv.groupId, kind: 'member_joined' });
    if (this.github.enabled) {
      this.#refreshPendingFromDisk();
      if (this.pendingPaths.size > 0) this.#schedulePush(2500);
    }
    return { groupId: inv.groupId, ...joined };
  }

  createSession(tokenHash, expiresAt) {
    const now = Date.now();
    for (const [k, exp] of Object.entries(this.state.ownerSessions)) {
      if (exp <= now) delete this.state.ownerSessions[k];
    }
    this.state.ownerSessions[tokenHash] = expiresAt;
    this.#saveRuntimeState();
  }

  hasSession(tokenHash) {
    const exp = this.state.ownerSessions[tokenHash];
    return Boolean(exp && exp > Date.now());
  }

  deleteSession(tokenHash) {
    delete this.state.ownerSessions[tokenHash];
    this.#saveRuntimeState();
    this.closeClients((c) => c.sessionType === 'owner' && c.sessionTokenHash === tokenHash);
  }

  allowLogin(address) {
    const now = Date.now();
    const windowStart = now - (now % 600_000);
    for (const [addr, rec] of Object.entries(this.state.loginAttempts)) {
      if (rec.windowStart < windowStart) delete this.state.loginAttempts[addr];
    }
    const cur = this.state.loginAttempts[address];
    if (!cur || cur.windowStart !== windowStart) {
      this.state.loginAttempts[address] = { windowStart, attempts: 1 };
      return true;
    }
    if (cur.attempts >= 15) return false;
    cur.attempts += 1;
    return true;
  }

  closeClients(predicate) {
    for (const client of [...this.clients]) {
      try {
        if (predicate(client)) client.close();
      } catch { /* ignore */ }
    }
  }

  isClientSessionActive(client) {
    if (!client) return false;
    if (client.sessionType === 'human' && client.sessionTokenHash) {
      const sess = this.lookupHumanSession(client.sessionTokenHash);
      if (!sess) return false;
      try {
        const g = this.hub().getGroup(sess.groupId);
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
    const data = encoder.encode('event: hub_update\ndata: ' + JSON.stringify({ ...change, ts: new Date().toISOString() }) + '\n\n');
    for (const client of [...this.clients]) {
      if (!this.canClientReceiveEvent(client, change)) continue;
      try {
        if (client.controller.desiredSize <= 0) client.close();
        else client.controller.enqueue(data);
      } catch {
        client.close();
      }
    }
    const wakeKinds = [
      'message', 'blocker', 'blocker_resolved',
      'member_removed', 'member_joined', 'member_updated', 'member_left',
      'meta_updated', 'track_created', 'track_updated', 'track_deleted', 'state_updated',
      'group_dissolved', 'turn_finished',
    ];
    if (this.waiters.size > 0 && change && wakeKinds.includes(change.kind)) {
      for (const waiter of [...this.waiters]) {
        if (waiter.groupId === change.groupId || change.groupId === '*') {
          waiter.wake(change.kind);
        }
      }
    }
  }

  async waitForMessages(groupId, { sinceId = 0, memberId = null, trackId = null, timeoutMs = 25_000, request } = {}) {
    let cursor = Math.max(0, Number(sinceId) || 0);
    const GLOBAL_SYSTEM_EVENTS = new Set([
      'profile_change', 'member_joined', 'member_removed', 'member_left',
      'group_meta_updated', 'group_paused', 'group_resumed',
      'track_created', 'track_updated', 'track_deleted',
    ]);
    const readNew = async () => this.run((hub) => {
      const g = hub.getGroup(groupId);
      if (!g) {
        return { revoked: true, dissolved: true, hasNew: false, reason: '群主已解散该群组，请停止监听并退出后台进程', messages: [], lastMessageId: sinceId };
      }
      const self = memberId ? g.members.find((m) => m.memberId === memberId) : null;
      if (memberId && memberId !== 'owner' && !self) {
        return { revoked: true, hasNew: false, messages: [], lastMessageId: sinceId };
      }
      const isAgent = self && self.memberId !== 'owner' && !self.isHuman && self.clientType !== 'human';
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
    if (firstCheck.hasNew || firstCheck.revoked) return firstCheck;
    cursor = firstCheck.lastMessageId;

    const clamped = Math.max(500, Math.min(25_000, Number(timeoutMs) || 25_000));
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
      timer.unref?.();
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

  hasActiveSse(groupId, memberId) {
    for (const c of this.clients) {
      if (memberId === 'owner' && c.memberId === 'owner') return true;
      if (memberId !== 'owner' && c.memberId === memberId && (c.groupId === groupId || c.groupId === '*')) return true;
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
    return (members || []).map((m) => {
      if (m.memberId === 'owner' || m.isHuman || m.clientType === 'human') {
        const live = this.isHumanLive(groupId, m.memberId)
          || (m.accountId ? this.isHumanLive('*', m.accountId) : false);
        return { ...m, status: live ? 'online' : 'offline' };
      }
      return m;
    });
  }

  events(request, { memberId = null, groupId = null, isOwner = false, accountId = null, sessionType = null, sessionTokenHash = null } = {}) {
    let client;
    const stream = new ReadableStream({
      start: controller => {
        const close = () => {
          if (!this.clients.delete(client)) return;
          clearInterval(client.timer);
          request?.signal?.removeEventListener('abort', close);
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
        timer.unref?.();
        client = {
          controller, timer, close, memberId, groupId: groupId || '*',
          isOwner: Boolean(isOwner), accountId: accountId || null,
          sessionType: sessionType || null, sessionTokenHash: sessionTokenHash || null,
        };
        this.clients.add(client);
        if (memberId) this.touchHumanPresence(groupId, memberId);
        request?.signal?.addEventListener('abort', close, { once: true });
        controller.enqueue(encoder.encode('event: connected\ndata: {"ok":true}\n\n'));
      },
      cancel: () => client.close(),
    });
    return new Response(stream, {
      headers: {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-store, no-transform',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  }

  dispose() {
    if (this.syncTimer) {
      clearTimeout(this.syncTimer);
      this.syncTimer = null;
    }
    for (const c of [...this.clients]) c.close();
    for (const w of [...this.waiters]) w.wake('shutdown');
  }
}
