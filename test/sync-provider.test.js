'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { pathToFileURL } = require('node:url');

const { createHubServer } = require('../server.js');

async function loadModules() {
  const [syncMod, serviceMod] = await Promise.all([
    import(pathToFileURL(path.join(__dirname, '..', 'src', 'sync-provider.js')).href),
    import(pathToFileURL(path.join(__dirname, '..', 'src', 'node-service.js')).href),
  ]);
  return { ...syncMod, NodeHubService: serviceMod.NodeHubService };
}

function sha256Hex(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function makeTempDir(prefix = 'hub-sync-provider-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/**
 * In-memory HTTP Remote Storage Server implementing the 3-endpoint Sync Protocol:
 *   GET  /snapshot?namespace=<ns>
 *   GET  /files?path=<p>&namespace=<ns>
 *   POST /commit
 */
async function createMockHttpStorageServer({ token = 'secret-http-token', omitSize = false } = {}) {
  const namespaces = new Map();
  let transientFailuresLeft = 0;
  let onBeforeCommit = null;
  const requests = [];

  function ensureNs(ns) {
    if (!namespaces.has(ns)) {
      namespaces.set(ns, { head: null, seq: 0, files: new Map() });
    }
    return namespaces.get(ns);
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    requests.push({ method: req.method, pathname: url.pathname, auth: req.headers.authorization || '' });

    if (token && req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Unauthorized' }));
      return;
    }

    if (transientFailuresLeft > 0) {
      transientFailuresLeft -= 1;
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Temporary storage unavailable' }));
      return;
    }

    if (req.method === 'GET' && url.pathname === '/snapshot') {
      const nsName = url.searchParams.get('namespace') || 'default';
      const ns = ensureNs(nsName);
      const files = [...ns.files.entries()].map(([p, bytes]) => ({
        path: p,
        sha: sha256Hex(bytes),
        ...(omitSize ? {} : { size: bytes.length }),
      }));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        head: ns.head,
        empty: ns.head === null && files.length === 0,
        files,
      }));
      return;
    }

    if (req.method === 'GET' && url.pathname === '/files') {
      const nsName = url.searchParams.get('namespace') || 'default';
      const filePath = url.searchParams.get('path') || '';
      const ns = ensureNs(nsName);
      const bytes = ns.files.get(filePath);
      if (!bytes) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Not found' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      res.end(bytes);
      return;
    }

    if (req.method === 'POST' && url.pathname === '/commit') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const nsName = body.namespace || 'default';
      const ns = ensureNs(nsName);

      if (typeof onBeforeCommit === 'function') {
        const hook = onBeforeCommit;
        onBeforeCommit = null;
        hook(ns, body);
      }

      if (Object.prototype.hasOwnProperty.call(body, 'expectedHead')) {
        const expected = body.expectedHead ?? null;
        if ((ns.head ?? null) !== expected) {
          res.writeHead(409, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            code: 'remote_head_changed',
            remoteHead: ns.head,
            error: 'Remote head changed concurrently',
          }));
          return;
        }
      }

      let uploaded = 0;
      let deleted = 0;
      for (const ch of body.changes || []) {
        if (ch.op === 'delete') {
          if (ns.files.delete(ch.path)) deleted += 1;
        } else if (ch.op === 'upsert') {
          const buf = Buffer.from(ch.contentBase64 || '', 'base64');
          assert.equal(sha256Hex(buf), ch.sha, `SHA mismatch for ${ch.path}`);
          ns.files.set(ch.path, buf);
          uploaded += 1;
        }
      }
      ns.seq += 1;
      ns.head = `rev-${ns.seq}`;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        head: ns.head,
        changed: uploaded + deleted,
        uploaded,
        deleted,
      }));
      return;
    }

    res.writeHead(404);
    res.end('Not Found');
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  return {
    baseUrl,
    token,
    requests,
    getNamespace(ns = 'default') {
      return ensureNs(ns);
    },
    injectTransientFailures(count) {
      transientFailuresLeft = count;
    },
    setBeforeCommitHook(fn) {
      onBeforeCommit = fn;
    },
    async close() {
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

test('Driver resolution: auto priority, explicit local override, validation errors', async () => {
  const { createSyncProvider } = await loadModules();

  const localDefault = createSyncProvider({});
  assert.equal(localDefault.driver, 'local');
  assert.equal(localDefault.enabled, false);

  const autoGithub = createSyncProvider({
    GITHUB_SYNC_REPO: 'owner/private-data',
    GITHUB_TOKEN: 'dummy-token',
  });
  assert.equal(autoGithub.driver, 'github');
  assert.equal(autoGithub.enabled, true);
  assert.equal(autoGithub.digestAlgorithm, 'git-sha1');

  const autoHttpWins = createSyncProvider({
    GITHUB_SYNC_REPO: 'owner/private-data',
    GITHUB_TOKEN: 'dummy-token',
    SYNC_HTTP_URL: 'https://storage.example.com/sync',
    SYNC_HTTP_NAMESPACE: 'team-a',
  });
  assert.equal(autoHttpWins.driver, 'http');
  assert.equal(autoHttpWins.enabled, true);
  assert.equal(autoHttpWins.digestAlgorithm, 'sha256');
  assert.equal(autoHttpWins.target, 'http:https://storage.example.com/sync#team-a');

  // Explicit SYNC_DRIVER=local overrides even when remote creds exist
  const forcedLocal = createSyncProvider({
    SYNC_DRIVER: 'local',
    GITHUB_SYNC_REPO: 'owner/private-data',
    GITHUB_TOKEN: 'dummy-token',
    SYNC_HTTP_URL: 'https://storage.example.com/sync',
  });
  assert.equal(forcedLocal.driver, 'local');
  assert.equal(forcedLocal.enabled, false);

  assert.throws(
    () => createSyncProvider({ SYNC_DRIVER: 'nonexistent' }),
    /不支持的存储驱动/,
  );
  assert.throws(
    () => createSyncProvider({ SYNC_DRIVER: 'http', SYNC_HTTP_URL: 'ftp://example.com/sync' }),
    /仅支持 http:\/\/ 或 https:\/\//,
  );
  assert.throws(
    () => createSyncProvider({ SYNC_DRIVER: 'http', SYNC_HTTP_URL: 'https://user:pass@example.com/sync' }),
    /不能内嵌账号密码/,
  );
});

test('HttpSyncProvider E2E: push, secrets excluded, restore (even without size), delete without resurrection, and transient 503 retry', async () => {
  const { NodeHubService } = await loadModules();
  const remote = await createMockHttpStorageServer({ token: 'http-sync-secret-1', omitSize: true });
  const dirA = makeTempDir('hub-http-a-');
  const dirB = makeTempDir('hub-http-b-');
  const dirC = makeTempDir('hub-http-c-');

  try {
    const env = {
      SYNC_DRIVER: 'http',
      SYNC_LABEL: '自建 R2 网关',
      SYNC_HTTP_URL: remote.baseUrl,
      SYNC_HTTP_TOKEN: remote.token,
      SYNC_HTTP_NAMESPACE: 'workspace-1',
    };

    const svcA = new NodeHubService({ dataDir: dirA, env, syncOptions: { retryDelayMs: 5 } });
    const startA = await svcA.startupSync();
    assert.equal(startA.restored, true);
    assert.equal(startA.emptyRemote, true);
    assert.equal(startA.scenario, 'both_empty');

    const statusA0 = await svcA.status();
    assert.equal(statusA0.mode, 'remote_backup');
    assert.equal(statusA0.driver, 'http');
    assert.equal(statusA0.providerLabel, '自建 R2 网关');
    assert.equal(statusA0.digestAlgorithm, 'sha256');
    assert.ok(statusA0.supportedDrivers.includes('http'));
    assert.ok(statusA0.supportedDrivers.includes('github'));
    assert.ok(statusA0.supportedDrivers.includes('local'));

    // Create group, message, binary attachment
    const created = await svcA.run((hub) => hub.createGroup({ name: 'R2 同步测试群' }));
    const groupId = created.meta.id;
    const rawPdf = Buffer.from('%PDF-1.4\nhello unified sync outlet\n', 'utf8');
    const att = await svcA.run((hub) => hub.addAttachment(groupId, {
      name: 'spec.pdf',
      mimeType: 'application/pdf',
      base64Data: rawPdf.toString('base64'),
      uploadedBy: '群主',
    }));
    await svcA.run((hub) => hub.sendMessage(groupId, {
      memberId: 'owner',
      type: 'command',
      content: '统一存储出口测试消息',
      attachmentIds: [att.id],
    }));

    // Inject 2 transient 503 errors -> should auto-retry and succeed!
    remote.injectTransientFailures(2);
    const pushRes = await svcA.push({ manual: true });
    assert.equal(pushRes.error, undefined);
    assert.ok(pushRes.uploaded >= 4);

    // Verify remote has data files and NEVER contains runtime/sync state files
    const ns = remote.getNamespace('workspace-1');
    assert.ok(ns.head);
    const remotePaths = [...ns.files.keys()];
    assert.ok(remotePaths.includes(`data/groups/${groupId}/meta.json`));
    assert.ok(remotePaths.includes(`data/groups/${groupId}/messages.json`));
    assert.ok(remotePaths.some((p) => p.includes(`/attachments/${att.id}`)));
    assert.ok(!remotePaths.some((p) => p.includes('.hub-runtime') || p.includes('.hub-sync-state')));

    // Fresh instance B restores everything from HTTP remote (with omitSize=true)
    const svcB = new NodeHubService({ dataDir: dirB, env, syncOptions: { retryDelayMs: 5 } });
    const startB = await svcB.startupSync();
    assert.equal(startB.restored, true);
    assert.equal(startB.scenario, 'remote_only_restore');
    const restoredGroup = svcB.hub().getGroup(groupId);
    assert.equal(restoredGroup.meta.name, 'R2 同步测试群');
    assert.ok(restoredGroup.messages.some((m) => m.content === '统一存储出口测试消息'));
    const foundAtt = svcB.hub().getAttachmentFile(groupId, att.id);
    assert.ok(foundAtt);
    const restoredBytes = svcB.readAttachment(foundAtt);
    assert.deepEqual(Buffer.from(restoredBytes), rawPdf);

    // Delete group on A, push deletion, verify fresh instance C sees 0 groups (no resurrection)
    await svcA.run((hub) => hub.deleteGroup(groupId));
    const delPush = await svcA.push({ manual: true });
    assert.equal(delPush.error, undefined);
    assert.ok(delPush.deleted >= 4);
    assert.equal(ns.files.has(`data/groups/${groupId}/meta.json`), false);

    const svcC = new NodeHubService({ dataDir: dirC, env, syncOptions: { retryDelayMs: 5 } });
    const startC = await svcC.startupSync();
    assert.equal(startC.emptyRemote, true);
    assert.equal(svcC.hub().listGroups().length, 0);

    svcA.dispose();
    svcB.dispose();
    svcC.dispose();
  } finally {
    await remote.close();
    fs.rmSync(dirA, { recursive: true, force: true });
    fs.rmSync(dirB, { recursive: true, force: true });
    fs.rmSync(dirC, { recursive: true, force: true });
  }
});

test('HTTP Node: split commits chain CAS heads, fail closed on missing parts, and compact back to an ordinary file', async t => {
  const { NodeHubService } = await loadModules();
  const { PARTS_PREFIX, PART_BYTES, MAX_BATCH_BYTES, parseManifest } = await import('../src/storage/backup-parts.js');
  const remote = await createMockHttpStorageServer({ omitSize: true });
  const ns = remote.getNamespace('large');
  const env = { SYNC_DRIVER: 'http', SYNC_HTTP_URL: remote.baseUrl,
    SYNC_HTTP_TOKEN: remote.token, SYNC_HTTP_NAMESPACE: 'large' };
  const root = makeTempDir('hub-http-parts-');
  const services = [];
  const open = (name, config = env) => {
    const service = new NodeHubService({ dataDir: path.join(root, name), env: config });
    services.push(service);
    return service;
  };
  t.after(async () => {
    for (const service of services) service.dispose();
    await remote.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const seed = open('seed');
  await seed.startupSync();
  await seed.run(h => h.createGroup({ id: 'old', name: 'Existing snapshot' }));
  await seed.push();
  const local = open('writer', {});
  await local.run(h => h.createGroup({ id: 'big', name: 'New group' }));
  local.dispose();
  const key = 'data/groups/big/messages.json';
  const rel = 'groups/big/messages.json';
  const bytes = Buffer.alloc(MAX_BATCH_BYTES + 20, 32);
  bytes.write('[{"id":1,"type":"chat","content":"');
  for (let i = 1; i <= 6; i++) bytes.write('界' + i, i * PART_BYTES - 1);
  bytes.write('"}]', bytes.length - 3);
  fs.writeFileSync(path.join(root, 'writer', rel), bytes);
  const writer = open('writer');
  const conflict = await writer.startupSync();
  assert.equal(conflict.conflict, true);
  let commits = 0;
  const check = (state, body) => {
    assert.equal(body.expectedHead, state.head);
    assert.ok(body.changes.length <= 12);
    assert.ok(body.changes.reduce((sum, ch) => sum + (ch.size || 0), 0) <= MAX_BATCH_BYTES);
    commits++;
    remote.setBeforeCommitHook(check);
  };
  remote.setBeforeCommitHook(check);
  const resolved = await writer.resolveSyncConflict({ action: 'overwrite_remote', snapshotToken: conflict.summary.snapshotToken });
  remote.setBeforeCommitHook(null);
  assert.equal(resolved.ok, true);
  assert.ok(commits >= 3);
  const manifest = parseManifest(key, ns.files.get(key));
  assert.equal(manifest.sha256, sha256Hex(bytes));
  const reader = open('reader');
  assert.equal((await reader.startupSync()).restored, true);
  const localHash = () => sha256Hex(fs.readFileSync(path.join(root, 'reader', rel)));
  assert.equal(localHash(), manifest.sha256);
  const parts = [...ns.files].filter(([p]) => p.startsWith(PARTS_PREFIX));
  assert.equal(parts.length, 7);
  for (const [p] of parts) ns.files.delete(p);
  assert.match((await reader.pull()).error, /分片/);
  for (const [p, data] of parts) ns.files.set(p, data);
  ns.files.set(parts[0][0], Buffer.from('corrupt'));
  assert.match((await reader.pull()).error, /分片/);
  assert.equal(localHash(), manifest.sha256);
  ns.files.set(...parts[0]);
  fs.writeFileSync(path.join(root, 'reader', rel), '[]');
  assert.equal((await reader.push()).error, undefined);
  assert.equal(ns.files.get(key).toString(), '[]');
  assert.equal([...ns.files.keys()].some(p => p.startsWith(PARTS_PREFIX)), false);
});

test('HttpSyncProvider first-bind dual conflict + CAS 409 snapshot_stale + overwrite_remote / overwrite_local', async () => {
  const { NodeHubService } = await loadModules();
  const remote = await createMockHttpStorageServer({ token: 'conflict-token' });
  const seedDir = makeTempDir('hub-http-seed-');
  const conflictDir = makeTempDir('hub-http-conflict-');
  const pullDir = makeTempDir('hub-http-pull-');

  try {
    const env = {
      SYNC_DRIVER: 'http',
      SYNC_LABEL: '对象存储网关',
      SYNC_HTTP_URL: remote.baseUrl,
      SYNC_HTTP_TOKEN: remote.token,
      SYNC_HTTP_NAMESPACE: 'conflict-ns',
    };

    // 1. Seed remote with "远端群"
    const seeder = new NodeHubService({ dataDir: seedDir, env, syncOptions: { retryDelayMs: 5 } });
    await seeder.startupSync();
    await seeder.run((hub) => hub.createGroup({ name: '远端群' }));
    await seeder.push({ manual: true });
    seeder.dispose();

    // 2. Create an independent local-only dir with "本地群"
    const localInit = new NodeHubService({ dataDir: conflictDir, env: {} });
    await localInit.run((hub) => hub.createGroup({ name: '本地群' }));
    localInit.dispose();

    // 3. Bind local dir to remote -> must detect conflict_paused (SHA-256 diff)
    const conflicted = new NodeHubService({ dataDir: conflictDir, env, syncOptions: { retryDelayMs: 5 } });
    const preflight = await conflicted.startupSync();
    assert.equal(preflight.conflict, true);
    assert.equal(preflight.scenario, 'conflict_paused');
    assert.equal(preflight.summary.driver, 'http');
    assert.equal(preflight.summary.providerLabel, '对象存储网关');
    assert.equal(preflight.summary.local.groups, 1);
    assert.equal(preflight.summary.remote.groups, 1);

    const stPaused = await conflicted.status();
    assert.equal(stPaused.mode, 'conflict_paused');

    // Manual push while paused must throw 409 sync_conflict
    await assert.rejects(() => conflicted.push({ manual: true }), (err) => err.status === 409 && err.code === 'sync_conflict');

    // 4. Simulate concurrent remote change right before commit -> CAS expectedHead triggers 409 snapshot_stale!
    const oldToken = preflight.summary.snapshotToken;
    remote.setBeforeCommitHook((ns) => {
      ns.seq += 1;
      ns.head = `rev-concurrent-${ns.seq}`;
      const extra = Buffer.from(JSON.stringify({ id: 'g_extra', name: '并发写入群' }));
      ns.files.set('data/groups/g_extra/meta.json', extra);
    });
    await assert.rejects(
      () => conflicted.resolveSyncConflict({ action: 'overwrite_remote', snapshotToken: oldToken }),
      (err) => err.status === 409 && err.code === 'snapshot_stale',
    );

    // 5. Refresh conflict summary and re-confirm overwrite_remote -> succeeds cleanly and deletes remote-only files
    const refreshed = await conflicted.inspectSyncConflict();
    assert.equal(refreshed.conflict, true);
    const resolved = await conflicted.resolveSyncConflict({
      action: 'overwrite_remote',
      snapshotToken: refreshed.summary.snapshotToken,
    });
    assert.equal(resolved.ok, true);
    assert.equal(resolved.status.mode, 'remote_backup');

    // Verify fresh instance pulling from remote now sees ONLY "本地群"
    const verifyPull = new NodeHubService({ dataDir: pullDir, env, syncOptions: { retryDelayMs: 5 } });
    await verifyPull.startupSync();
    const groups = verifyPull.hub().listGroups();
    assert.equal(groups.length, 1);
    assert.equal(groups[0].name, '本地群');

    conflicted.dispose();
    verifyPull.dispose();
  } finally {
    await remote.close();
    fs.rmSync(seedDir, { recursive: true, force: true });
    fs.rmSync(conflictDir, { recursive: true, force: true });
    fs.rmSync(pullDir, { recursive: true, force: true });
  }
});

test('Custom SyncProvider via registerSyncDriver() and createHubServer({ syncProvider }) with /api/health & /api/sync/status', async () => {
  const { registerSyncDriver, listSyncDrivers, NodeHubService } = await loadModules();
  const store = new Map();
  let head = null;
  let seq = 0;

  function createMemoryProvider(label = '内存对象存储') {
    return {
      driver: 'memory',
      label,
      target: 'memory://unit-test',
      displayTarget: 'memory://unit-test',
      digestAlgorithm: 'sha256',
      enabled: true,
      async inspect() {
        const files = [...store.entries()].map(([p, buf]) => ({
          path: p,
          sha: sha256Hex(buf),
          size: buf.length,
        }));
        const hasGroups = files.some((f) => /^data\/groups\/[^/]+\/meta\.json$/u.test(f.path));
        const hasAccounts = files.some((f) => f.path === 'data/accounts.json');
        return { emptyRepo: head === null && files.length === 0, hasGroups, hasAccounts, hasData: hasGroups || hasAccounts, head, files };
      },
      async readFile(_sha, filePath) {
        const buf = store.get(filePath);
        if (!buf) throw new Error('missing ' + filePath);
        return new Uint8Array(buf);
      },
      async pushFiles(files) {
        let uploaded = 0;
        let deleted = 0;
        for (const { path: p, bytes } of files) {
          if (bytes === null) {
            if (store.delete(p)) deleted += 1;
          } else {
            store.set(p, Buffer.from(bytes));
            uploaded += 1;
          }
        }
        seq += 1;
        head = `mem-${seq}`;
        return { changed: uploaded + deleted, uploaded, deleted, head };
      },
    };
  }

  // 1. Test registerSyncDriver
  registerSyncDriver('memory_custom', () => createMemoryProvider('自定义注册驱动'));
  assert.ok(listSyncDrivers().includes('memory_custom'));

  const regDir = makeTempDir('hub-custom-reg-');
  const srvDir = makeTempDir('hub-custom-srv-');
  let server = null;
  try {
    const svc = new NodeHubService({ dataDir: regDir, env: { SYNC_DRIVER: 'memory_custom' } });
    await svc.startupSync();
    await svc.run((hub) => hub.createGroup({ name: '自定义驱动群' }));
    const pushRes = await svc.push({ manual: true });
    assert.equal(pushRes.error, undefined);
    assert.ok(store.size >= 3);
    svc.dispose();

    // 2. Test createHubServer({ syncProvider }) direct injection + HTTP API verification
    const passcode = 'test-passcode-sync-outlet';
    const created = await createHubServer({
      dataDir: srvDir,
      ownerPasscode: passcode,
      syncProvider: createMemoryProvider('直注 S3 适配器'),
    });
    server = created.server;
    await created.service.startupSync();
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;

    // Anonymous /api/health returns minimal safe status only — never leaks driver, label, target, or token
    const healthRes = await fetch(`${baseUrl}/api/health`);
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.sync.enabled, true);
    assert.equal(health.sync.mode, 'remote_backup');
    assert.equal(health.sync.driver, undefined);
    assert.equal(health.sync.providerLabel, undefined);
    assert.equal(health.sync.target, undefined);

    // Owner /api/sync/status returns full descriptor + restored groups
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ passcode }),
    });
    assert.equal(loginRes.status, 200);
    const ownerCookie = (loginRes.headers.get('set-cookie') || '').split(';')[0];
    assert.ok(ownerCookie.startsWith('hub_owner_token='));

    const syncRes = await fetch(`${baseUrl}/api/sync/status`, {
      headers: { Cookie: ownerCookie },
    });
    assert.equal(syncRes.status, 200);
    const { status } = await syncRes.json();
    assert.equal(status.driver, 'memory');
    assert.equal(status.providerLabel, '直注 S3 适配器');
    assert.equal(status.target, 'memory://unit-test');
    assert.equal(status.displayTarget, 'memory://unit-test');
    assert.equal(status.mode, 'remote_backup');

    const groupsRes = await fetch(`${baseUrl}/api/groups`, {
      headers: { Cookie: ownerCookie },
    });
    assert.equal(groupsRes.status, 200);
    const { groups } = await groupsRes.json();
    assert.equal(groups.length, 1);
    assert.equal(groups[0].name, '自定义驱动群');
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    fs.rmSync(regDir, { recursive: true, force: true });
    fs.rmSync(srvDir, { recursive: true, force: true });
  }
});
