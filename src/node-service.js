import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { createSyncProvider, listSyncDrivers, isDataFile, normalizeSyncRetries } from './sync-provider.js';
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

function gitBlobShaHex(bytes) {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  return createHash('sha1').update(`blob ${buf.length}\0`).update(buf).digest('hex');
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
    map.set('data/accounts.json', { full: accountsFile, bytes, digest: sha256Hex(bytes), gitSha: gitBlobShaHex(bytes) });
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
        map.set(rel, { full, bytes, digest: sha256Hex(bytes), gitSha: gitBlobShaHex(bytes) });
      }
    }
  };
  walk(groupsRoot);
  return map;
}

function summarizeDataDir(dataDir, filesMap = null) {
  const hub = core.createHub({ dataDir });
  const groups = hub.listGroups();
  const accounts = hub.listAccounts();
  let messages = 0;
  let attachments = 0;
  let latestMs = 0;
  let latestUpdatedAt = null;
  const considerTs = (ts) => {
    if (!ts) return;
    const ms = Date.parse(ts);
    if (Number.isFinite(ms) && ms > latestMs) {
      latestMs = ms;
      latestUpdatedAt = new Date(ms).toISOString();
    }
  };
  for (const acc of accounts) {
    considerTs(acc.updatedAt || acc.createdAt);
  }
  for (const gMeta of groups) {
    considerTs(gMeta.updatedAt || gMeta.createdAt);
    const g = hub.getGroup(gMeta.id);
    if (!g) continue;
    const msgs = Array.isArray(g.messages) ? g.messages : [];
    messages += msgs.length;
    const atts = Array.isArray(g.state?.attachments) ? g.state.attachments.filter((a) => !a.isAvatar) : [];
    attachments += atts.length;
    considerTs(g.state?.updatedAt);
    if (msgs.length > 0) considerTs(msgs[msgs.length - 1].createdAt);
  }
  const fileCount = filesMap ? filesMap.size : collectDataFiles(dataDir).size;
  return {
    groups: groups.length,
    messages,
    attachments,
    accounts: accounts.length,
    latestUpdatedAt,
    fileCount,
    groupNames: groups.map((g) => g.name || g.id).slice(0, 12),
  };
}

function pickLocalDigest(info, digestAlgorithm = 'git-sha1') {
  return digestAlgorithm === 'git-sha1' ? info.gitSha : info.digest;
}

function compareLocalAndRemoteFiles(localFiles, remoteFiles, digestAlgorithm = 'git-sha1') {
  const remoteMap = new Map((remoteFiles || []).map((f) => [f.path, f]));
  let differentSamePathCount = 0;
  let localOnlyCount = 0;
  let remoteOnlyCount = 0;
  let identicalCount = 0;
  let accountsDiffer = false;

  for (const [repoPath, info] of localFiles) {
    const rem = remoteMap.get(repoPath);
    if (!rem) {
      localOnlyCount += 1;
      if (repoPath === 'data/accounts.json') accountsDiffer = true;
    } else if (rem.sha !== pickLocalDigest(info, digestAlgorithm)) {
      differentSamePathCount += 1;
      if (repoPath === 'data/accounts.json') accountsDiffer = true;
    } else {
      identicalCount += 1;
    }
  }
  for (const [repoPath] of remoteMap) {
    if (!localFiles.has(repoPath)) {
      remoteOnlyCount += 1;
      if (repoPath === 'data/accounts.json') accountsDiffer = true;
    }
  }
  const identical = differentSamePathCount === 0 && localOnlyCount === 0 && remoteOnlyCount === 0;
  return {
    identical,
    differentSamePathCount,
    localOnlyCount,
    remoteOnlyCount,
    identicalCount,
    accountsDiffer,
  };
}

function computeConflictSnapshotToken(localFiles, remoteHead, remoteFiles, digestAlgorithm = 'git-sha1') {
  const localEntries = [...localFiles.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([p, info]) => `L:${p}:${pickLocalDigest(info, digestAlgorithm)}`);
  const remoteEntries = [...(remoteFiles || [])]
    .sort((a, b) => a.path.localeCompare(b.path))
    .map((f) => `R:${f.path}:${f.sha}`);
  return sha256Hex(Buffer.from(JSON.stringify({ head: remoteHead || null, localEntries, remoteEntries }), 'utf8'));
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
  constructor({ dataDir, env = {}, syncOptions = {}, syncProvider = null, githubOptions = {}, txHooks = {}, remoteOptions = {}, localBootstrap = false, bridgeScriptPath = null } = {}) {
    this.runtime = 'node';
    this.dataDir = path.resolve(dataDir || env.HUB_DATA_DIR || path.join(process.cwd(), 'data'));
    this.env = env;
    this.txHooks = txHooks;
    this.localBootstrapEnabled = Boolean(localBootstrap);
    this.bootstrapState = null;
    this.runtimeStatePath = path.join(this.dataDir, '.hub-runtime.json');
    this.syncStatePath = path.join(this.dataDir, SYNC_STATE_FILENAME);
    this.clients = new Set();
    this.wsClients = new Set();
    this.waiters = new Set();
    this.humanPresence = new Map();
    this.liveActivities = new Map();
    this.bridgeRegistry = new core.BridgeTelemetryRegistry();
    this.bridgeScriptPath = bridgeScriptPath
      ? path.resolve(bridgeScriptPath)
      : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'public', 'hub-bridge.js');
    this.bridgeVersionCache = { mtimeMs: -1, version: core.BRIDGE_VERSION };
    this.syncProvider = createSyncProvider(env, {
      ...githubOptions,
      ...syncOptions,
      ...(syncProvider ? { syncProvider } : {}),
    });
    this.github = this.syncProvider;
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
      this.syncProvider.setMaxRetries(this.state.syncMaxRetries);
    }
    this.remotes = new RemoteHubManager(this.dataDir, remoteOptions);
    this.hubInstance = core.createHub({ dataDir: this.dataDir });

    const persisted = this.#loadSyncState();
    const sameRemote = this.syncProvider.enabled && (
      persisted.target
        ? persisted.target === this.syncProvider.target
        : (
          this.syncProvider.driver === 'github'
          && persisted.repo === this.syncProvider.repo
          && persisted.branch === this.syncProvider.branch
        )
    );

    this.stateSeq = sameRemote ? Number(persisted.stateSeq || 0) : 0;
    this.syncedCommit = sameRemote ? (persisted.syncedCommit || null) : null;
    this.syncedDigests = new Map(sameRemote ? Object.entries(persisted.syncedDigests || {}) : []);
    this.pendingPaths = new Map(sameRemote ? Object.entries(persisted.pendingPaths || {}) : []);
    this.baselineVerified = Boolean(
      sameRemote && (
        typeof persisted.baselineVerified === 'boolean'
          ? persisted.baselineVerified
          : (
            persisted.syncedCommit !== null
            || Object.keys(persisted.syncedDigests || {}).length > 0
            || (persisted.emptyRemote === true && Boolean(persisted.lastPullAt))
          )
      )
    );
    this.syncPausedByUser = Boolean(sameRemote && persisted.pausedByUser === true);
    this.conflictOrigin = sameRemote && typeof persisted.conflictOrigin === 'string'
      ? persisted.conflictOrigin
      : null;
    this.strictExpectedHead = sameRemote && persisted.strictExpectedHead !== undefined
      ? persisted.strictExpectedHead
      : undefined;
    this.blockingWritesForRestore = false;
    this.syncConflict = null;
    this.resolvingConflict = null;
    this.syncMeta = {
      ready: !this.syncProvider.enabled,
      emptyRemote: sameRemote ? Boolean(persisted.emptyRemote) : false,
      lastError: null,
      lastPullAt: sameRemote ? (persisted.lastPullAt || null) : null,
      lastSyncAt: sameRemote ? (persisted.lastSyncAt || null) : null,
    };

    if (this.syncProvider.enabled && sameRemote && this.baselineVerified && !this.syncPausedByUser) {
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
    // Never allow blank-instance wizard while remote storage restore is pending, running, conflicted, or failed.
    if (this.syncProvider.enabled && (!this.syncMeta.ready || this.restoring || Boolean(this.syncMeta.lastError) || Boolean(this.syncConflict))) {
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
    if (this.blockingWritesForRestore) {
      throw unavailable('正在从远端恢复本地数据，请稍后再试', 409);
    }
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
    if (this.syncProvider.enabled) {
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
    if (!this.syncProvider.enabled) return;
    this.stateSeq += 1;
    writeJsonAtomic(this.syncStatePath, {
      stateSeq: this.stateSeq,
      driver: this.syncProvider.driver,
      target: this.syncProvider.target,
      repo: this.syncProvider.repo || null,
      branch: this.syncProvider.branch || '',
      baselineVerified: this.baselineVerified,
      pausedByUser: this.syncPausedByUser,
      ...(this.conflictOrigin ? { conflictOrigin: this.conflictOrigin } : {}),
      ...(this.strictExpectedHead !== undefined ? { strictExpectedHead: this.strictExpectedHead } : {}),
      syncedCommit: this.syncedCommit,
      syncedDigests: Object.fromEntries(this.syncedDigests.entries()),
      pendingPaths: Object.fromEntries(this.pendingPaths.entries()),
      emptyRemote: this.syncMeta.emptyRemote,
      lastPullAt: this.syncMeta.lastPullAt,
      lastSyncAt: this.syncMeta.lastSyncAt,
    });
  }

  #canAutoSync() {
    return Boolean(this.syncProvider.enabled && this.baselineVerified && !this.syncConflict && !this.syncPausedByUser);
  }

  getPublicSyncConflict() {
    if (!this.syncConflict) return null;
    return {
      driver: this.syncConflict.driver || this.syncProvider.driver,
      providerLabel: this.syncConflict.providerLabel || this.syncProvider.label,
      displayTarget: this.syncConflict.displayTarget || this.syncProvider.displayTarget,
      repo: this.syncConflict.repo,
      branch: this.syncConflict.branch,
      detectedAt: this.syncConflict.detectedAt,
      snapshotToken: this.syncConflict.snapshotToken,
      pausedByUser: this.syncPausedByUser,
      local: this.syncConflict.local,
      remote: this.syncConflict.remote,
      diff: this.syncConflict.diff,
      impact: this.syncConflict.impact,
    };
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
    if (!this.#canAutoSync()) return false;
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
    if (!this.#canAutoSync()) return;
    if (this.syncTimer) clearTimeout(this.syncTimer);
    this.syncTimer = setTimeout(() => {
      this.syncTimer = null;
      void this.push();
    }, delayMs);
    this.syncTimer.unref?.();
  }

  #digestAlgorithm() {
    return this.syncProvider.digestAlgorithm || 'git-sha1';
  }

  #remoteDisplayName() {
    return this.syncProvider.driver === 'github'
      ? '远端私库'
      : `远端存储（${this.syncProvider.label}）`;
  }

  async #stageAndCommitRestore(inspection, { expectedLocalToken = null, allowEmptyRemote = false } = {}) {
    const stageDir = path.join(this.dataDir, `.restore-${process.pid}-${Date.now()}-${randomBytes(2).toString('hex')}`);
    fs.mkdirSync(stageDir, { recursive: true });
    const nextDigests = new Map();
    const now = new Date().toISOString();
    const prevBlocking = this.blockingWritesForRestore;
    const digestAlgorithm = this.#digestAlgorithm();
    this.blockingWritesForRestore = true;
    let emptyTarget = false;
    try {
      for (const file of inspection.files) {
        const bytes = await this.syncProvider.readFile(file.sha, file.path);
        if (Number.isInteger(file.size) && file.size >= 0 && bytes.byteLength !== file.size) {
          throw new Error('远端文件大小不符');
        }
        const rel = file.path.slice('data/'.length);
        const target = path.join(stageDir, ...rel.split('/'));
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, bytes);
        nextDigests.set(file.path, sha256Hex(bytes));
      }
      const stageHub = core.createHub({ dataDir: stageDir });
      const stageHasData = stageHub.listGroups().length > 0 || stageHub.listAccounts().length > 0;
      if (!stageHasData) {
        if (!allowEmptyRemote || inspection.hasData) {
          throw new Error('恢复的备份文件无法读取');
        }
        emptyTarget = true;
      }

      if (expectedLocalToken !== null) {
        const currentLocalFiles = collectDataFiles(this.dataDir);
        const currentLocalToken = computeConflictSnapshotToken(currentLocalFiles, inspection.head, inspection.files, digestAlgorithm);
        if (currentLocalToken !== expectedLocalToken) {
          const diff = compareLocalAndRemoteFiles(currentLocalFiles, inspection.files, digestAlgorithm);
          if (!this.syncPausedByUser && this.conflictOrigin !== 'resume_conflict' && (!inspection.hasData || currentLocalFiles.size === 0 || diff.identical)) {
            this.syncConflict = null;
          } else {
            this.syncConflict = await this.#buildConflictSummary(currentLocalFiles, inspection);
          }
          throw Object.assign(
            new Error('恢复提交前本地数据已发生变化，已中止覆盖并保留本地最新数据，请刷新后重新确认'),
            { status: 409, code: 'snapshot_stale', conflict: this.getPublicSyncConflict() },
          );
        }
      }

      const stageGroupsDir = path.join(stageDir, 'groups');
      const stageAccountsFile = path.join(stageDir, 'accounts.json');
      const nextSeq = this.stateSeq + 1;
      const restoreTxId = `tx_${Date.now()}_${randomBytes(4).toString('hex')}`;
      const nextSyncState = {
        stateSeq: nextSeq,
        restoreTxId,
        driver: this.syncProvider.driver,
        target: this.syncProvider.target,
        repo: this.syncProvider.repo || null,
        branch: this.syncProvider.branch || '',
        baselineVerified: true,
        pausedByUser: false,
        syncedCommit: inspection.head,
        syncedDigests: Object.fromEntries(nextDigests.entries()),
        pendingPaths: {},
        emptyRemote: emptyTarget,
        lastPullAt: now,
        lastSyncAt: this.syncMeta.lastSyncAt,
      };
      commitRestoreTransaction(this.dataDir, {
        replacementDir: !emptyTarget && fs.existsSync(stageGroupsDir) ? stageGroupsDir : null,
        replacementAccountsFile: !emptyTarget && fs.existsSync(stageAccountsFile) ? stageAccountsFile : null,
        swapDirectory: true,
        nextSyncState,
        hooks: this.txHooks,
      });
      this.stateSeq = nextSeq;
    } finally {
      this.blockingWritesForRestore = prevBlocking;
      fs.rmSync(stageDir, { recursive: true, force: true });
    }

    this.baselineVerified = true;
    this.syncPausedByUser = false;
    this.conflictOrigin = null;
    this.strictExpectedHead = undefined;
    this.syncConflict = null;
    this.syncedCommit = inspection.head;
    this.syncedDigests = nextDigests;
    this.pendingPaths.clear();
    this.syncMeta.ready = true;
    this.syncMeta.emptyRemote = emptyTarget;
    this.syncMeta.lastPullAt = now;
    this.syncMeta.lastError = null;
    this.broadcast({ groupId: '*', kind: 'github_pulled' });
    return { restored: true, emptyRemote: emptyTarget, pulled: inspection.files.length };
  }

  async #buildConflictSummary(localFiles, inspection) {
    const digestAlgorithm = this.#digestAlgorithm();
    const diff = compareLocalAndRemoteFiles(localFiles, inspection.files, digestAlgorithm);
    const localSummary = summarizeDataDir(this.dataDir, localFiles);
    const stageDir = path.join(this.dataDir, `.inspect-${process.pid}-${Date.now()}-${randomBytes(2).toString('hex')}`);
    fs.mkdirSync(stageDir, { recursive: true });
    let remoteSummary;
    try {
      for (const file of inspection.files) {
        const bytes = await this.syncProvider.readFile(file.sha, file.path);
        if (Number.isInteger(file.size) && file.size >= 0 && bytes.byteLength !== file.size) {
          throw new Error('远端文件大小不符');
        }
        const rel = file.path.slice('data/'.length);
        const target = path.join(stageDir, ...rel.split('/'));
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, bytes);
      }
      remoteSummary = {
        ...summarizeDataDir(stageDir, new Map(inspection.files.map((f) => [f.path, f]))),
        head: inspection.head || null,
      };
    } finally {
      fs.rmSync(stageDir, { recursive: true, force: true });
    }
    const snapshotToken = computeConflictSnapshotToken(localFiles, inspection.head, inspection.files, digestAlgorithm);
    const remoteName = this.#remoteDisplayName();
    const impact = {
      overwriteRemote: `将以本地快照（${localSummary.groups} 个群、${localSummary.messages} 条消息、${localSummary.attachments} 个附件、${localSummary.accounts} 个账号）完整替换${remoteName}（替换 ${diff.differentSamePathCount} 个同名不同内容文件，新增 ${diff.localOnlyCount} 个本地独有文件，删除 ${diff.remoteOnlyCount} 个远端独有文件）。`,
      overwriteLocal: `将以${remoteName}快照（${remoteSummary.groups} 个群、${remoteSummary.messages} 条消息、${remoteSummary.attachments} 个附件、${remoteSummary.accounts} 个账号）完整替换本地数据（覆盖本地 ${localSummary.groups} 个群、${localSummary.accounts} 个账号、${localSummary.attachments} 个附件）。`,
    };
    return {
      driver: this.syncProvider.driver,
      providerLabel: this.syncProvider.label,
      displayTarget: this.syncProvider.displayTarget,
      repo: this.syncProvider.repo || null,
      branch: this.syncProvider.branch || '',
      detectedAt: new Date().toISOString(),
      snapshotToken,
      local: localSummary,
      remote: remoteSummary,
      diff,
      impact,
    };
  }

  async #preflightFirstBind() {
    try {
      const inspection = await this.syncProvider.inspect();
      const localFiles = collectDataFiles(this.dataDir);
      const localHasData = this.hub().listGroups().length > 0 || this.hub().listAccounts().length > 0 || localFiles.size > 0;
      const now = new Date().toISOString();

      // Never auto-push, auto-restore, or clear user pause when the user explicitly paused sync
      // OR when this instance entered a conflict from an interrupted overwrite (e.g., peer emptied remote).
      if (this.syncPausedByUser || this.conflictOrigin === 'resume_conflict') {
        this.syncConflict = await this.#buildConflictSummary(localFiles, inspection);
        this.baselineVerified = false;
        this.syncMeta.ready = true;
        this.syncMeta.emptyRemote = !inspection.hasData;
        this.syncMeta.lastPullAt = now;
        this.syncMeta.lastError = null;
        return {
          restored: false,
          conflict: true,
          pausedByUser: this.syncPausedByUser,
          summary: this.getPublicSyncConflict(),
          scenario: 'conflict_paused',
        };
      }

      // Scenario 1: Both local and remote are empty -> initialize baseline
      if (!localHasData && !inspection.hasData) {
        this.baselineVerified = true;
        this.syncPausedByUser = false;
        this.conflictOrigin = null;
        this.syncConflict = null;
        this.syncedCommit = inspection.head || null;
        this.syncedDigests.clear();
        this.pendingPaths.clear();
        this.syncMeta.ready = true;
        this.syncMeta.emptyRemote = true;
        this.syncMeta.lastPullAt = now;
        this.syncMeta.lastError = null;
        this.#saveSyncState();
        return { restored: true, emptyRemote: true, emptyRepo: inspection.emptyRepo, pulled: 0, scenario: 'both_empty' };
      }

      // Scenario 2: Local has data and remote is empty -> establish baseline & queue initial upload
      if (localHasData && !inspection.hasData) {
        this.baselineVerified = true;
        this.syncPausedByUser = false;
        this.conflictOrigin = null;
        this.syncConflict = null;
        this.syncedCommit = inspection.head || null;
        this.syncedDigests.clear();
        this.pendingPaths.clear();
        this.syncMeta.ready = true;
        this.syncMeta.emptyRemote = true;
        this.syncMeta.lastPullAt = now;
        this.syncMeta.lastError = null;
        this.#refreshPendingFromDisk();
        this.#saveSyncState();
        if (this.pendingPaths.size > 0) this.#schedulePush(500);
        return {
          restored: true,
          emptyRemote: true,
          emptyRepo: inspection.emptyRepo,
          initializedFromLocal: true,
          pending: this.pendingPaths.size,
          pulled: 0,
          scenario: 'local_only_init',
        };
      }

      // Scenario 3: Local is empty and remote has data -> restore from remote and establish baseline
      if (!localHasData && inspection.hasData) {
        const res = await this.#stageAndCommitRestore(inspection);
        return { ...res, scenario: 'remote_only_restore' };
      }

      // Both local and remote have data -> compare actual file contents byte-for-byte via provider digest algorithm
      const diff = compareLocalAndRemoteFiles(localFiles, inspection.files, this.#digestAlgorithm());
      // Scenario 4: Both sides have identical file contents -> register baseline with zero transfer
      if (diff.identical) {
        this.baselineVerified = true;
        this.syncPausedByUser = false;
        this.conflictOrigin = null;
        this.syncConflict = null;
        this.syncedCommit = inspection.head || null;
        this.syncedDigests = new Map([...localFiles.entries()].map(([p, info]) => [p, info.digest]));
        this.pendingPaths.clear();
        this.syncMeta.ready = true;
        this.syncMeta.emptyRemote = false;
        this.syncMeta.lastPullAt = now;
        this.syncMeta.lastError = null;
        this.#saveSyncState();
        return { restored: false, identical: true, emptyRemote: false, pulled: 0, scenario: 'identical_baseline' };
      }

      // Scenario 5: Both sides have differing data -> pause sync server-side, keep local chat usable!
      this.syncConflict = await this.#buildConflictSummary(localFiles, inspection);
      this.baselineVerified = false;
      this.conflictOrigin = this.conflictOrigin || 'first_bind';
      this.syncMeta.ready = true;
      this.syncMeta.emptyRemote = false;
      this.syncMeta.lastPullAt = now;
      this.syncMeta.lastError = null;
      return {
        restored: false,
        conflict: true,
        summary: this.getPublicSyncConflict(),
        scenario: 'conflict_paused',
      };
    } catch (error) {
      this.syncMeta.lastError = error.message;
      // Scenario 6 / network error: if local already has data, keep local chat usable while sync stays blocked.
      if (this.hub().listGroups().length > 0 || this.hub().listAccounts().length > 0) {
        this.syncMeta.ready = true;
      }
      return { restored: false, error: error.message };
    }
  }

  async startupSync() {
    if (!this.syncProvider.enabled) {
      this.syncMeta.ready = true;
      return { skipped: true, mode: 'local', reason: '本地存储模式（未绑定远端存储出口）' };
    }
    if (this.syncPausedByUser && !this.baselineVerified) {
      this.syncMeta.ready = true;
      return { restored: false, pausedByUser: true, conflict: Boolean(this.syncConflict), scenario: 'paused_by_user' };
    }
    if (!this.baselineVerified) {
      if (!this.restoring) {
        this.restoring = this.#preflightFirstBind().finally(() => { this.restoring = null; });
      }
      return this.restoring;
    }
    this.#refreshPendingFromDisk();
    if (this.pendingPaths.size > 0) {
      // Local has persisted unpushed edits or deletions from before restart on a verified baseline:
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

  async #reconcileStrictHeadMismatch(prefetchedInspection = null) {
    try {
      const latestInspection = prefetchedInspection || await this.syncProvider.inspect();
      const latestLocal = collectDataFiles(this.dataDir);
      const diff = compareLocalAndRemoteFiles(latestLocal, latestInspection.files, this.#digestAlgorithm());
      const now = new Date().toISOString();

      // If remote already holds the exact byte-for-byte local snapshot (e.g., commit succeeded on remote
      // but the HTTP ACK was lost before local baseline updated), verify & register the baseline cleanly.
      if (diff.identical) {
        this.baselineVerified = true;
        this.syncPausedByUser = false;
        this.conflictOrigin = null;
        this.strictExpectedHead = undefined;
        this.syncConflict = null;
        this.syncedCommit = latestInspection.head || null;
        this.syncedDigests = new Map([...latestLocal.entries()].map(([p, info]) => [p, info.digest]));
        this.pendingPaths.clear();
        this.syncMeta.ready = true;
        this.syncMeta.emptyRemote = !latestInspection.hasData;
        this.syncMeta.lastSyncAt = now;
        this.syncMeta.lastError = null;
        this.#saveSyncState();
        return { reconciledIdentical: true, conflict: null };
      }

      // Remote and local have diverged: drop the stale strict-overwrite plan and transition cleanly
      // into a persisted conflict_paused state so the owner can inspect & re-confirm without deadlock.
      this.baselineVerified = false;
      this.syncPausedByUser = false;
      this.conflictOrigin = 'resume_conflict';
      this.strictExpectedHead = undefined;
      this.syncedCommit = null;
      this.syncedDigests.clear();
      this.pendingPaths.clear();
      this.syncConflict = await this.#buildConflictSummary(latestLocal, latestInspection);
      this.syncMeta.ready = true;
      this.syncMeta.emptyRemote = !latestInspection.hasData;
      this.syncMeta.lastError = `续传前检测到${this.#remoteDisplayName()}已出现新提交，已暂停同步并生成最新冲突摘要，请在设置页核对后重新确认`;
      this.#saveSyncState();
      this.broadcast({ groupId: '*', kind: 'sync_conflict' });
      return { reconciledIdentical: false, conflict: this.getPublicSyncConflict() };
    } catch {
      this.baselineVerified = false;
      this.syncPausedByUser = false;
      this.conflictOrigin = 'resume_conflict';
      this.strictExpectedHead = undefined;
      this.syncedCommit = null;
      this.syncedDigests.clear();
      this.pendingPaths.clear();
      this.syncMeta.ready = true;
      this.syncMeta.lastError = `续传前检测到${this.#remoteDisplayName()}版本变化，且刷新对比摘要失败；请稍后刷新冲突摘要并重新确认`;
      this.#saveSyncState();
      return { reconciledIdentical: false, conflict: this.getPublicSyncConflict() };
    }
  }

  async #inspectConflictReadOnly() {
    // Strictly read-only summary refresh: NEVER pushes to remote, NEVER restores/modifies local data,
    // NEVER clears user pause (syncPausedByUser), and NEVER flips baselineVerified to true.
    try {
      const inspection = await this.syncProvider.inspect();
      const localFiles = collectDataFiles(this.dataDir);
      const localHasData = this.hub().listGroups().length > 0 || this.hub().listAccounts().length > 0 || localFiles.size > 0;
      const diff = compareLocalAndRemoteFiles(localFiles, inspection.files, this.#digestAlgorithm());
      const mustHoldForConfirmation = this.syncPausedByUser
        || this.conflictOrigin === 'resume_conflict'
        || (localHasData && inspection.hasData && !diff.identical);
      this.syncConflict = mustHoldForConfirmation
        ? await this.#buildConflictSummary(localFiles, inspection)
        : null;
      if (localHasData) this.syncMeta.ready = true;
      this.syncMeta.emptyRemote = !inspection.hasData;
      this.syncMeta.lastError = null;
    } catch (error) {
      this.syncMeta.lastError = error.message;
    }
  }

  async inspectSyncConflict() {
    if (!this.syncProvider.enabled) {
      return { conflict: false, summary: null, status: await this.status() };
    }
    if (!this.baselineVerified) {
      await this.#inspectConflictReadOnly();
    } else if (this.strictExpectedHead !== undefined && this.pendingPaths.size > 0 && !this.pushing) {
      try {
        const liveInspection = await this.syncProvider.inspect();
        if ((liveInspection.head || null) !== (this.strictExpectedHead || null)) {
          await this.#reconcileStrictHeadMismatch(liveInspection);
        }
      } catch (error) {
        this.syncMeta.lastError = error.message;
      }
    }
    return {
      conflict: Boolean(this.syncConflict),
      summary: this.getPublicSyncConflict(),
      status: await this.status(),
    };
  }

  async resolveSyncConflict({ action, snapshotToken = '' } = {}) {
    if (!this.syncProvider.enabled) throw unavailable('当前为本地存储模式，未绑定远端存储出口', 400);
    if (!['overwrite_remote', 'overwrite_local', 'keep_local_paused'].includes(action)) {
      throw unavailable('无效的冲突处理操作，支持 overwrite_remote / overwrite_local / keep_local_paused', 400);
    }
    if (this.resolvingConflict) {
      throw unavailable('同步冲突处理正在执行，请勿重复提交', 409);
    }
    if (this.baselineVerified && !this.syncConflict) {
      throw unavailable('当前没有待处理的同步冲突', 409);
    }

    const work = (async () => {
      if (action === 'keep_local_paused') {
        this.syncPausedByUser = true;
        this.syncMeta.ready = true;
        this.#saveSyncState();
        return { ok: true, action, status: await this.status() };
      }

      if (!snapshotToken || typeof snapshotToken !== 'string') {
        throw unavailable('缺少确认所需的快照指纹 snapshotToken，请先刷新冲突摘要', 400);
      }

      const digestAlgorithm = this.#digestAlgorithm();
      const liveInspection = await this.syncProvider.inspect();
      const liveLocalFiles = collectDataFiles(this.dataDir);
      const liveToken = computeConflictSnapshotToken(liveLocalFiles, liveInspection.head, liveInspection.files, digestAlgorithm);
      if (liveToken !== snapshotToken) {
        const diff = compareLocalAndRemoteFiles(liveLocalFiles, liveInspection.files, digestAlgorithm);
        const keepSummary = this.syncPausedByUser
          || this.conflictOrigin === 'resume_conflict'
          || (liveInspection.hasData && liveLocalFiles.size > 0 && !diff.identical);
        this.syncConflict = keepSummary
          ? await this.#buildConflictSummary(liveLocalFiles, liveInspection)
          : null;
        throw Object.assign(
          new Error('确认前本地或远端数据已发生变化，已刷新最新对比摘要，请核对后重新确认'),
          { status: 409, code: 'snapshot_stale', conflict: this.getPublicSyncConflict() },
        );
      }

      if (action === 'overwrite_local') {
        let startRestore;
        const gate = new Promise((resolve) => { startRestore = resolve; });
        const restoreWork = gate.then(() => this.#stageAndCommitRestore(liveInspection, {
          expectedLocalToken: liveToken,
          allowEmptyRemote: true,
        }));
        this.restoring = restoreWork.finally(() => { this.restoring = null; });
        startRestore();
        const restored = await this.restoring;
        return { ok: true, action, ...restored, status: await this.status() };
      }

      // action === 'overwrite_remote': full snapshot overwrite including remote-only file deletions & crash recovery!
      // Enforce approved remote HEAD strictly so concurrent commits on remote trigger 409 snapshot_stale instead of silent overwrite.
      const prevState = {
        syncedDigests: new Map(this.syncedDigests),
        syncedCommit: this.syncedCommit,
        pendingPaths: new Map(this.pendingPaths),
        baselineVerified: this.baselineVerified,
        syncPausedByUser: this.syncPausedByUser,
        conflictOrigin: this.conflictOrigin,
        syncConflict: this.syncConflict,
        strictExpectedHead: this.strictExpectedHead,
      };
      const nextDigests = new Map();
      for (const file of liveInspection.files) {
        const onDisk = liveLocalFiles.get(file.path);
        const localDigest = onDisk ? pickLocalDigest(onDisk, digestAlgorithm) : null;
        if (onDisk && localDigest === file.sha) {
          nextDigests.set(file.path, onDisk.digest);
        } else {
          // Sentinel digest guarantees #refreshPendingFromDisk queues modified files for upload
          // AND remote-only files for deletion (bytes: null), surviving mid-push crashes!
          nextDigests.set(file.path, `__remote__:${file.sha}`);
        }
      }
      this.syncedDigests = nextDigests;
      this.syncedCommit = liveInspection.head || null;
      this.strictExpectedHead = liveInspection.head || null;
      this.pendingPaths.clear();
      this.baselineVerified = true;
      this.syncPausedByUser = false;
      this.conflictOrigin = null;
      this.syncConflict = null;
      this.syncMeta.ready = true;
      this.syncMeta.lastError = null;
      this.#refreshPendingFromDisk();
      this.#saveSyncState();

      const pushResult = await this.push({ manual: false });
      if (pushResult?.code === 'remote_head_changed') {
        if ((pushResult.batchesCommitted || 0) === 0 && prevState.syncPausedByUser) {
          this.syncPausedByUser = true;
          this.#saveSyncState();
        }
        throw Object.assign(
          new Error(`执行覆盖前${this.#remoteDisplayName()}已出现新提交，已中止覆盖并刷新最新对比摘要，请核对后重新确认`),
          { status: 409, code: 'snapshot_stale', conflict: this.getPublicSyncConflict() },
        );
      }
      if (pushResult?.error) {
        return {
          ok: false,
          action,
          error: pushResult.error,
          pending: this.pendingPaths.size,
          status: await this.status(),
        };
      }
      return { ok: true, action, pushResult, status: await this.status() };
    })();

    this.resolvingConflict = work.finally(() => { this.resolvingConflict = null; });
    return this.resolvingConflict;
  }

  async status() {
    this.#refreshPendingFromDisk();
    const mode = !this.syncProvider.enabled
      ? 'local'
      : (
        (this.syncConflict || this.syncPausedByUser || !this.baselineVerified)
          ? 'conflict_paused'
          : (this.syncProvider.driver === 'github' ? 'github_backup' : 'remote_backup')
      );
    return {
      mode,
      driver: this.syncProvider.driver,
      providerLabel: this.syncProvider.label,
      target: this.syncProvider.target,
      displayTarget: this.syncProvider.displayTarget,
      digestAlgorithm: this.syncProvider.digestAlgorithm,
      supportedDrivers: listSyncDrivers(),
      dataDir: this.dataDir,
      enabled: this.syncProvider.enabled,
      repo: this.syncProvider.repo || null,
      branch: this.syncProvider.branch,
      ready: this.syncMeta.ready && !this.restoring,
      baselineVerified: this.baselineVerified,
      pausedByUser: this.syncPausedByUser,
      conflict: this.getPublicSyncConflict(),
      emptyRemote: this.syncMeta.emptyRemote,
      pending: this.pendingPaths.size,
      maxRetries: this.syncProvider.maxRetries,
      lastError: this.syncMeta.lastError,
      lastPullAt: this.syncMeta.lastPullAt,
      lastSyncAt: this.syncMeta.lastSyncAt,
    };
  }

  getSyncConfig() {
    return { maxRetries: this.syncProvider.maxRetries };
  }

  setSyncConfig({ maxRetries } = {}) {
    const clean = normalizeSyncRetries(maxRetries, this.syncProvider.maxRetries);
    this.syncProvider.setMaxRetries(clean);
    this.state.syncMaxRetries = clean;
    this.#saveRuntimeState();
    return { maxRetries: clean };
  }

  async restore({ manual = false } = {}) {
    if (!this.syncProvider.enabled) return { skipped: true, reason: '未配置远端存储同步' };
    if (!this.baselineVerified || this.syncConflict || this.syncPausedByUser) {
      if (manual) {
        throw Object.assign(
          new Error('首次绑定检测到双端数据冲突或同步已暂停，请先在设置页核对两端摘要并确认处理方式'),
          { status: 409, code: 'sync_conflict', conflict: this.getPublicSyncConflict() },
        );
      }
      return this.startupSync();
    }
    if (!this.restoring) {
      this.restoring = this.#doRestore({ manual }).finally(() => { this.restoring = null; });
    }
    return this.restoring;
  }

  async #doRestore({ manual = false } = {}) {
    try {
      const inspection = await this.syncProvider.inspect();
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
              reason: `${this.#remoteDisplayName()}目前暂无可恢复备份，已保留本地数据（如需上传请点击“立即同步”）`,
            };
          }
          const now = new Date().toISOString();
          const shouldClearLocal = hadSyncedBefore && localHasData;
          const nextSeq = this.stateSeq + 1;
          const restoreTxId = `tx_${Date.now()}_${randomBytes(4).toString('hex')}`;
          const nextSyncState = {
            stateSeq: nextSeq,
            restoreTxId,
            driver: this.syncProvider.driver,
            target: this.syncProvider.target,
            repo: this.syncProvider.repo || null,
            branch: this.syncProvider.branch || '',
            baselineVerified: true,
            pausedByUser: false,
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
          this.baselineVerified = true;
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
            reason: `${this.#remoteDisplayName()}尚无提交，已保留本地数据（如需首次初始化上传请点击“立即同步”）`,
          };
        }
        this.baselineVerified = true;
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
      return await this.#stageAndCommitRestore(inspection);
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
    if (!this.syncProvider.enabled) throw unavailable('远端存储同步还未配置', 400);
    if (!this.baselineVerified || this.syncConflict || this.syncPausedByUser) {
      throw Object.assign(
        new Error('首次绑定检测到双端数据冲突或同步已暂停，请先在设置页核对两端摘要并确认处理方式'),
        { status: 409, code: 'sync_conflict', conflict: this.getPublicSyncConflict() },
      );
    }
    this.#refreshPendingFromDisk();
    if (this.pushing || this.pendingPaths.size > 0) {
      throw unavailable('本地变更正在同步，请稍后再拉取', 409);
    }
    return this.restore({ manual: true });
  }

  async push({ manual = false } = {}) {
    if (!this.syncProvider.enabled) return { skipped: true, reason: '未配置远端存储同步' };
    if (!this.baselineVerified || this.syncConflict || this.syncPausedByUser) {
      if (manual) {
        throw Object.assign(
          new Error('首次绑定检测到双端数据冲突或同步已暂停，请先在设置页核对两端摘要并确认处理方式'),
          { status: 409, code: 'sync_conflict', conflict: this.getPublicSyncConflict() },
        );
      }
      return { skipped: true, conflict: true, reason: '首次绑定存在冲突或已暂停同步' };
    }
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
      if (this.strictExpectedHead !== undefined || this.conflictOrigin !== null) {
        this.strictExpectedHead = undefined;
        this.conflictOrigin = null;
        this.#saveSyncState();
      }
      return { changed: 0, uploaded: 0, deleted: 0 };
    }

    let totalChanged = 0;
    let totalUploaded = 0;
    let totalDeleted = 0;
    let batchesCommitted = 0;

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
        const payload = batch.map(({ path: p, bytes }) => ({ path: p, bytes }));
        const result = this.strictExpectedHead !== undefined
          ? await this.syncProvider.withExpectedHead(
            this.strictExpectedHead,
            () => this.syncProvider.pushFiles(payload, { expectedHead: this.strictExpectedHead }),
          )
          : await this.syncProvider.pushFiles(payload);
        batchesCommitted += 1;
        totalChanged += result.changed || 0;
        totalUploaded += result.uploaded || 0;
        totalDeleted += result.deleted || 0;
        if (result.head) {
          this.syncedCommit = result.head;
          if (this.strictExpectedHead !== undefined) this.strictExpectedHead = result.head;
        }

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

      this.strictExpectedHead = undefined;
      this.syncMeta.lastSyncAt = new Date().toISOString();
      this.syncMeta.lastError = null;
      this.syncMeta.emptyRemote = this.hub().listGroups().length === 0;
      this.#saveSyncState();
      return { changed: totalChanged, uploaded: totalUploaded, deleted: totalDeleted, batchesCommitted };
    } catch (error) {
      if (error?.code === 'remote_head_changed') {
        const reconciled = await this.#reconcileStrictHeadMismatch();
        if (reconciled.reconciledIdentical) {
          return {
            changed: totalChanged,
            uploaded: totalUploaded,
            deleted: totalDeleted,
            batchesCommitted,
            reconciledIdentical: true,
          };
        }
        return {
          error: this.syncMeta.lastError || error.message,
          code: 'remote_head_changed',
          status: 409,
          conflict: reconciled.conflict,
          batchesCommitted,
        };
      }
      this.syncMeta.lastError = error.message;
      return { error: error.message, code: error.code || null, status: error.status || null, batchesCommitted };
    }
  }

  async run(operation, { changed, memberClaim } = {}) {
    if (this.blockingWritesForRestore) {
      throw unavailable('正在从远端恢复本地数据，请稍后再试', 409);
    }
    if (!this.syncMeta.ready || this.restoring) {
      if (!this.syncProvider.enabled) {
        this.syncMeta.ready = true;
      } else {
        const restored = await this.startupSync();
        if (!this.syncMeta.ready) {
          throw unavailable(restored?.error || `正在从${this.#remoteDisplayName()}初始化或恢复，请稍后重试`);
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
    if (this.syncProvider.enabled) {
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
    for (const [k, v] of Object.entries(this.state.invites)) {
      if (v.groupId === groupId && v.reconnectMemberId === memberId) delete this.state.invites[k];
    }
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
    const targetIds = new Set([memberId, ...cascadedIds]);
    for (const [k, v] of Object.entries(this.state.invites)) {
      if (v.groupId === groupId && (v.createdBy === memberId || (v.reconnectMemberId && targetIds.has(v.reconnectMemberId)))) {
        delete this.state.invites[k];
      }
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
    if (this.blockingWritesForRestore) {
      throw unavailable('正在从远端恢复本地数据，请稍后再试', 409);
    }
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

  createInvite({ groupId, trackId = null, roles = ['observer'], maxUses = 1, expiresInMinutes = 60, createdBy = 'owner', createdByAccountId = null, createdByName = '' }) {
    const alphabet = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
    const rand = (n) => Array.from(randomBytes(n), (b) => alphabet[b % alphabet.length]).join('');
    const code = `INV-${rand(4)}-${rand(4)}`;
    const now = Date.now();
    const expiresAt = now + Math.max(5, Math.min(7 * 24 * 60, Number(expiresInMinutes) || 60)) * 60_000;
    const uses = Math.max(1, Math.min(50, Math.trunc(Number(maxUses) || 1)));
    const createdAt = new Date(now).toISOString();
    const cleanRoles = core.normalizeRoles(roles, false);
    const ownerId = String(createdBy || 'owner');
    const ownerAccId = createdByAccountId ? String(createdByAccountId) : null;
    const ownerName = String(createdByName || '').trim();
    for (const [k, v] of Object.entries(this.state.invites)) {
      if (v.expiresAt <= now) delete this.state.invites[k];
    }
    const rec = {
      code, groupId, trackId: trackId || null, roles: cleanRoles,
      maxUses: uses, usedCount: 0, expiresAt, createdAt, createdBy: ownerId,
      createdByAccountId: ownerAccId, createdByName: ownerName,
    };
    this.state.invites[code] = rec;
    this.#saveRuntimeState();
    return rec;
  }

  createReconnectCode({ groupId, memberId, expiresInMinutes = 30, createdBy = 'owner', createdByAccountId = null, createdByName = '' }) {
    const alphabet = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
    const rand = (n) => Array.from(randomBytes(n), (b) => alphabet[b % alphabet.length]).join('');
    const code = `RC-${rand(4)}-${rand(4)}`;
    const now = Date.now();
    const expiresAt = now + Math.max(5, Math.min(24 * 60, Number(expiresInMinutes) || 30)) * 60_000;
    const createdAt = new Date(now).toISOString();
    const ownerId = String(createdBy || 'owner');
    const ownerAccId = createdByAccountId ? String(createdByAccountId) : null;
    const ownerName = String(createdByName || '').trim();
    for (const [k, v] of Object.entries(this.state.invites)) {
      if (v.expiresAt <= now || (v.groupId === groupId && v.reconnectMemberId === memberId)) {
        delete this.state.invites[k];
      }
    }
    const rec = {
      code,
      mode: 'reconnect',
      groupId,
      memberId,
      reconnectMemberId: memberId,
      trackId: null,
      roles: [],
      maxUses: 1,
      usedCount: 0,
      expiresAt,
      createdAt,
      createdBy: ownerId,
      createdByAccountId: ownerAccId,
      createdByName: ownerName,
    };
    this.state.invites[code] = rec;
    this.#saveRuntimeState();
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
    let pruned = false;
    for (const [k, v] of Object.entries(this.state.invites)) {
      if (v.expiresAt <= now) { delete this.state.invites[k]; pruned = true; }
    }
    if (pruned) this.#saveRuntimeState();
    const filterObj = createdByFilter && typeof createdByFilter === 'object'
      ? createdByFilter
      : (createdByFilter ? { createdBy: String(createdByFilter), createdByAccountId: null } : null);
    return Object.values(this.state.invites)
      .filter((r) => {
        if (r.groupId !== groupId || r.reconnectMemberId) return false;
        if (!filterObj || (!filterObj.createdBy && !filterObj.createdByAccountId)) return true;
        const matchAcc = Boolean(filterObj.createdByAccountId && r.createdByAccountId && r.createdByAccountId === filterObj.createdByAccountId);
        const matchMem = Boolean(filterObj.createdBy && r.createdBy === filterObj.createdBy);
        return matchAcc || matchMem;
      })
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  }

  revokeInvite(groupId, code, createdByFilter = null) {
    const clean = String(code || '').trim().toUpperCase();
    const existing = this.state.invites[clean];
    if (!existing || existing.groupId !== groupId) return;
    const filterObj = createdByFilter && typeof createdByFilter === 'object'
      ? createdByFilter
      : (createdByFilter ? { createdBy: String(createdByFilter), createdByAccountId: null } : null);
    if (filterObj && (filterObj.createdBy || filterObj.createdByAccountId)) {
      const matchAcc = Boolean(filterObj.createdByAccountId && existing.createdByAccountId && existing.createdByAccountId === filterObj.createdByAccountId);
      const matchMem = Boolean(filterObj.createdBy && existing.createdBy === filterObj.createdBy);
      if (!matchAcc && !matchMem) {
        throw Object.assign(new Error('仅可吊销自己生成的邀请码'), { status: 403 });
      }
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
    if (inv.reconnectMemberId) {
      const reconnected = this.hub().reconnectMember(inv.groupId, inv.reconnectMemberId, {
        retireActiveTurn: joinPayload?.retireActiveTurn !== false,
      });
      delete this.state.invites[cleanCode];
      this.state.memberTokens[`${inv.groupId}::${reconnected.member.memberId}`] = {
        groupId: inv.groupId, memberId: reconnected.member.memberId, token: tokenHash,
      };
      this.#saveRuntimeState();
      this.broadcast({ groupId: inv.groupId, kind: 'member_updated' });
      if (this.github.enabled) {
        this.#refreshPendingFromDisk();
        if (this.pendingPaths.size > 0) this.#schedulePush(2500);
      }
      return { groupId: inv.groupId, ...reconnected };
    }
    const joined = this.hub().joinGroup(inv.groupId, {
      ...joinPayload,
      trackId: inv.trackId || joinPayload.trackId || null,
      roles: inv.roles,
      invitedBy: inv.createdBy || 'owner',
      ownerAccountId: inv.createdByAccountId || null,
      ownerNameSnapshot: inv.createdByName || '',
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
    for (const client of [...this.wsClients]) {
      try {
        if (predicate(client)) client.close(4001, 'session_revoked');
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
    const payloadJson = JSON.stringify({ ...change, ts: new Date().toISOString() });
    if (this.clients.size > 0) {
      const data = encoder.encode('event: hub_update\ndata: ' + payloadJson + '\n\n');
      for (const client of [...this.clients]) {
        if (!this.canClientReceiveEvent(client, change)) continue;
        try {
          if (client.controller.desiredSize <= 0) client.close();
          else client.controller.enqueue(data);
        } catch {
          client.close();
        }
      }
    }
    if (this.wsClients.size > 0) {
      for (const client of [...this.wsClients]) {
        if (!this.canClientReceiveEvent(client, change)) continue;
        try {
          client.sendText(payloadJson);
        } catch {
          client.close(1011, 'send_failed');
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
    const envVer = core.sanitizeBridgeVersion(this.env?.HUB_BRIDGE_VERSION);
    if (envVer) return envVer;
    try {
      if (this.bridgeScriptPath && fs.existsSync(this.bridgeScriptPath)) {
        const st = fs.statSync(this.bridgeScriptPath);
        if (st.mtimeMs !== this.bridgeVersionCache.mtimeMs) {
          const head = fs.readFileSync(this.bridgeScriptPath, 'utf8').slice(0, 6000);
          const parsed = core.extractBridgeVersion(head) || core.BRIDGE_VERSION;
          this.bridgeVersionCache = { mtimeMs: st.mtimeMs, version: parsed };
        }
        return this.bridgeVersionCache.version;
      }
    } catch {
      // Fallback to canonical core version.
    }
    return core.BRIDGE_VERSION;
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
    for (const c of this.wsClients) {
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

  registerWebSocketClient({
    sendText,
    close,
    memberId = null,
    groupId = null,
    isOwner = false,
    accountId = null,
    sessionType = null,
    sessionTokenHash = null,
  } = {}) {
    let closed = false;
    const client = {
      sendText,
      memberId: memberId || null,
      groupId: groupId || '*',
      isOwner: Boolean(isOwner),
      accountId: accountId || null,
      sessionType: sessionType || null,
      sessionTokenHash: sessionTokenHash || null,
      close: (code = 1000, reason = '') => {
        if (closed) return;
        closed = true;
        this.wsClients.delete(client);
        try { close?.(code, reason); } catch { /* ignore */ }
        if (client.memberId && !this.hasActiveSse(client.groupId, client.memberId)) {
          this.clearHumanPresence(client.groupId, client.memberId);
        }
      },
    };
    this.wsClients.add(client);
    if (client.memberId) this.touchHumanPresence(client.groupId, client.memberId);
    try {
      sendText(JSON.stringify({ kind: 'connected', ok: true, transport: 'ws' }));
    } catch {
      client.close(1011, 'init_failed');
    }
    return {
      client,
      touch: () => {
        if (!this.isClientSessionActive(client)) {
          client.close(4001, 'session_expired');
          return false;
        }
        if (client.memberId) {
          this.humanPresence.set(this.presenceKey(client.groupId, client.memberId), Date.now());
        }
        return true;
      },
      unregister: () => client.close(1000, 'closed'),
    };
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
    for (const c of [...this.wsClients]) c.close(1001, 'server_shutdown');
    for (const w of [...this.waiters]) w.wake('shutdown');
  }
}
