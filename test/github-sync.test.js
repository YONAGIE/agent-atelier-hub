'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { pathToFileURL } = require('node:url');

function gitBlobSha(buf) {
  return crypto.createHash('sha1').update(Buffer.concat([Buffer.from(`blob ${buf.length}\0`), buf])).digest('hex');
}

function fakeSha(seed) {
  return crypto.createHash('sha1').update(String(seed)).digest('hex');
}

/**
 * Minimal in-memory GitHub REST & Git Data API mock server for testing:
 * - 0-commit empty repo (HTTP 409 on /git/ref, 0 branches, Contents API bootstrap)
 * - Existing repo with wrong branch name (HTTP 404 on /git/ref, non-empty branches)
 * - Existing repo with README only (valid empty snapshot without data/)
 * - Atomic Tree + Commit push (including sha: null file deletions)
 * - Full blob restore & 401/403/404 error handling
 */
function createMockGitHub({
  owner = 'tester',
  repo = 'private-data',
  token = 'test-pat-123456',
  defaultBranch = 'main',
  mode = 'zero-commit', // 'zero-commit' | 'readme-only' | 'has-data'
  writable = true,
  isPrivate = true,
  initialFiles = {},
} = {}) {
  const blobs = new Map(); // sha -> Buffer
  const trees = new Map(); // sha -> Map(filePath -> { sha, mode })
  const commits = new Map(); // sha -> { treeSha, parents, message }
  const refs = new Map(); // branch -> commitSha
  let seq = 1;
  let failBlobReadAfter = Infinity;
  let blobReadCount = 0;
  let currentPrivate = isPrivate;
  let currentVisibility = undefined;
  let writeAttempts = 0;

  function storeBlob(buf) {
    const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
    const sha = gitBlobSha(b);
    blobs.set(sha, b);
    return sha;
  }

  function createCommit(branch, fileMap, parents = [], message = 'init') {
    const treeSha = fakeSha(`tree:${seq++}`);
    trees.set(treeSha, new Map(fileMap));
    const commitSha = fakeSha(`commit:${seq++}`);
    commits.set(commitSha, { treeSha, parents, message });
    refs.set(branch, commitSha);
    return commitSha;
  }

  if (mode === 'readme-only') {
    const files = new Map();
    files.set('README.md', { sha: storeBlob('# Empty Data Repo\n'), mode: '100644' });
    createCommit(defaultBranch, files);
  } else if (mode === 'has-data') {
    const files = new Map();
    for (const [p, content] of Object.entries(initialFiles)) {
      files.set(p, { sha: storeBlob(content), mode: '100644' });
    }
    createCommit(defaultBranch, files);
  }

  const server = http.createServer(async (req, res) => {
    const send = (status, body, contentType = 'application/json') => {
      res.writeHead(status, { 'Content-Type': contentType });
      if (Buffer.isBuffer(body)) res.end(body);
      else res.end(typeof body === 'string' ? body : JSON.stringify(body));
    };

    if (req.headers.authorization !== `Bearer ${token}`) {
      return send(401, { message: 'Bad credentials' });
    }

    const url = new URL(req.url, 'http://127.0.0.1');
    const prefix = `/repos/${owner}/${repo}`;
    if (!url.pathname.startsWith(prefix)) {
      return send(404, { message: 'Not Found' });
    }
    const sub = url.pathname.slice(prefix.length);

    let body = {};
    if (['POST', 'PUT', 'PATCH'].includes(req.method)) {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (raw) body = JSON.parse(raw);
    }

    // Repo info
    if (req.method === 'GET' && sub === '') {
      const repoPayload = {
        full_name: `${owner}/${repo}`,
        default_branch: defaultBranch,
        permissions: { pull: true, push: writable },
      };
      if (currentPrivate !== undefined) repoPayload.private = currentPrivate;
      if (currentVisibility !== undefined) repoPayload.visibility = currentVisibility;
      return send(200, repoPayload);
    }

    if (['POST', 'PUT', 'PATCH'].includes(req.method)) {
      writeAttempts += 1;
    }

    // Branches list
    if (req.method === 'GET' && sub === '/branches') {
      return send(200, [...refs.keys()].map((name) => ({ name, commit: { sha: refs.get(name) } })));
    }

    // Contents API (bootstrap initial commit on 0-commit repo)
    const mContents = /^\/contents\/(.+)$/.exec(sub);
    if (req.method === 'PUT' && mContents) {
      if (!writable) return send(403, { message: 'Forbidden' });
      const filePath = mContents[1].split('/').map(decodeURIComponent).join('/');
      const branch = body.branch || defaultBranch;
      const buf = Buffer.from(body.content || '', 'base64');
      const sha = storeBlob(buf);
      const existingCommit = refs.get(branch);
      const baseFiles = existingCommit ? new Map(trees.get(commits.get(existingCommit).treeSha)) : new Map();
      baseFiles.set(filePath, { sha, mode: '100644' });
      const newCommit = createCommit(branch, baseFiles, existingCommit ? [existingCommit] : [], body.message || 'init');
      return send(201, { content: { path: filePath, sha }, commit: { sha: newCommit } });
    }

    // Git ref GET / PATCH
    const mRef = /^\/git\/refs?\/heads\/(.+)$/.exec(sub);
    if (mRef) {
      const branch = mRef[1].split('/').map(decodeURIComponent).join('/');
      if (req.method === 'GET') {
        if (refs.size === 0) return send(409, { message: 'Git Repository is empty.' });
        const head = refs.get(branch);
        if (!head) return send(404, { message: 'Not Found' });
        return send(200, { ref: `refs/heads/${branch}`, object: { sha: head } });
      }
      if (req.method === 'PATCH') {
        if (!writable) return send(403, { message: 'Forbidden' });
        if (!commits.has(body.sha)) return send(422, { message: 'Invalid commit sha' });
        refs.set(branch, body.sha);
        return send(200, { ref: `refs/heads/${branch}`, object: { sha: body.sha } });
      }
    }

    // Git commit GET / POST
    if (req.method === 'GET' && sub.startsWith('/git/commits/')) {
      const sha = sub.slice('/git/commits/'.length);
      const c = commits.get(sha);
      if (!c) return send(404, { message: 'Not Found' });
      return send(200, { sha, tree: { sha: c.treeSha }, parents: c.parents.map((p) => ({ sha: p })) });
    }
    if (req.method === 'POST' && sub === '/git/commits') {
      if (!writable) return send(403, { message: 'Forbidden' });
      const commitSha = fakeSha(`commit:${seq++}`);
      commits.set(commitSha, { treeSha: body.tree, parents: body.parents || [], message: body.message || '' });
      return send(201, { sha: commitSha });
    }

    // Git blobs GET / POST
    if (req.method === 'POST' && sub === '/git/blobs') {
      if (!writable) return send(403, { message: 'Forbidden' });
      const buf = Buffer.from(body.content || '', body.encoding || 'utf8');
      const sha = storeBlob(buf);
      return send(201, { sha });
    }
    if (req.method === 'GET' && sub.startsWith('/git/blobs/')) {
      blobReadCount += 1;
      if (blobReadCount > failBlobReadAfter) return send(502, { message: 'Simulated mid-restore interruption' });
      const sha = sub.slice('/git/blobs/'.length);
      const buf = blobs.get(sha);
      if (!buf) return send(404, { message: 'Not Found' });
      return send(200, buf, 'application/octet-stream');
    }

    // Git trees GET / POST
    if (req.method === 'POST' && sub === '/git/trees') {
      if (!writable) return send(403, { message: 'Forbidden' });
      const base = trees.get(body.base_tree) ? new Map(trees.get(body.base_tree)) : new Map();
      for (const entry of (body.tree || [])) {
        if (entry.sha === null) base.delete(entry.path);
        else base.set(entry.path, { sha: entry.sha, mode: entry.mode || '100644' });
      }
      const treeSha = fakeSha(`tree:${seq++}`);
      trees.set(treeSha, base);
      return send(201, { sha: treeSha });
    }
    if (req.method === 'GET' && sub.startsWith('/git/trees/')) {
      const sha = sub.slice('/git/trees/'.length);
      const recursive = url.searchParams.get('recursive') === '1';
      // Support data subtree sha (`data:<rootSha>`)
      if (sha.startsWith('dddddddddddddddddddddddddddddddddddddddd'.slice(0, 4)) && trees.has(sha)) {
        const subFiles = trees.get(sha);
        const list = [...subFiles.entries()].map(([p, info]) => ({
          path: p,
          type: 'blob',
          mode: info.mode,
          sha: info.sha,
          size: blobs.get(info.sha).length,
        }));
        return send(200, { sha, truncated: false, tree: list });
      }
      const rootFiles = trees.get(sha);
      if (!rootFiles) return send(404, { message: 'Not Found' });
      if (!recursive) {
        const hasData = [...rootFiles.keys()].some((p) => p.startsWith('data/'));
        const entries = [];
        if (hasData) {
          const dataSubSha = 'dddd' + fakeSha(`data-sub:${sha}`).slice(4);
          const dataMap = new Map();
          for (const [p, info] of rootFiles.entries()) {
            if (p.startsWith('data/')) dataMap.set(p.slice('data/'.length), info);
          }
          trees.set(dataSubSha, dataMap);
          entries.push({ path: 'data', type: 'tree', mode: '040000', sha: dataSubSha });
        }
        return send(200, { sha, truncated: false, tree: entries });
      }
      return send(200, { sha, truncated: false, tree: [] });
    }

    return send(404, { message: `Unhandled ${req.method} ${sub}` });
  });

  return {
    server,
    setPrivate(val) {
      currentPrivate = val;
    },
    setVisibility(val) {
      currentVisibility = val;
    },
    getWriteAttempts() {
      return writeAttempts;
    },
    setFailBlobReadAfter(limit) {
      failBlobReadAfter = limit;
      blobReadCount = 0;
    },
    getBranchFiles(branch = defaultBranch) {
      const head = refs.get(branch);
      if (!head) return null;
      const fileMap = trees.get(commits.get(head).treeSha);
      const out = {};
      for (const [p, info] of fileMap.entries()) {
        out[p] = blobs.get(info.sha);
      }
      return out;
    },
  };
}

test('GitHubSync: 0-commit empty repo bootstrap, deletion sync without resurrection, and restore', async (t) => {
  const { NodeHubService } = await import(pathToFileURL(path.join(__dirname, '..', 'src', 'node-service.js')).href);
  const mock = createMockGitHub({ mode: 'zero-commit' });
  await new Promise((resolve) => mock.server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${mock.server.address().port}`;

  const dirA = fs.mkdtempSync(path.join(os.tmpdir(), 'aah-sync-a-'));
  const dirB = fs.mkdtempSync(path.join(os.tmpdir(), 'aah-sync-b-'));
  const dirC = fs.mkdtempSync(path.join(os.tmpdir(), 'aah-sync-c-'));

  t.after(async () => {
    await new Promise((resolve) => mock.server.close(resolve));
    fs.rmSync(dirA, { recursive: true, force: true });
    fs.rmSync(dirB, { recursive: true, force: true });
    fs.rmSync(dirC, { recursive: true, force: true });
  });

  const env = {
    GITHUB_SYNC_REPO: 'tester/private-data',
    GITHUB_SYNC_BRANCH: 'main',
    GITHUB_TOKEN: 'test-pat-123456',
    GITHUB_API_ORIGIN: origin,
  };

  // 1. First startup on a 0-commit empty private repo MUST succeed cleanly with 0 groups
  const svcA = new NodeHubService({ dataDir: dirA, env });
  const startupA = await svcA.startupSync();
  assert.equal(startupA.restored, true);
  assert.equal(startupA.emptyRemote, true);
  assert.equal(startupA.emptyRepo, true);
  assert.equal((await svcA.status()).ready, true);
  assert.deepEqual(svcA.hub().listGroups(), []);

  // 2. Create first group, message, and binary attachment, then push to empty repo
  const created = await svcA.run((hub) => hub.createGroup({
    name: '空私库首测群',
    trackTitle: '主线一 · 初始化',
    goal: '验证首次写入与恢复',
    rules: ['禁止回退旧配置'],
  }));
  const gid = created.meta.id;
  const binPayload = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
  const att = await svcA.run((hub) => hub.addAttachment(gid, {
    name: 'sample.png',
    mimeType: 'image/png',
    base64Data: binPayload.toString('base64'),
    uploadedBy: '群主',
  }));
  await svcA.run((hub) => hub.sendMessage(gid, {
    memberId: 'owner',
    type: 'command',
    content: '第一条需要备份的消息',
    attachmentIds: [att.id],
  }));

  const push1 = await svcA.push();
  assert.ok(!push1.error, `Expected push success, got ${push1.error}`);
  assert.ok(push1.changed > 0);
  const statusAfterPush = await svcA.status();
  assert.equal(statusAfterPush.pending, 0);
  assert.equal(statusAfterPush.lastError, null);
  assert.equal(statusAfterPush.emptyRemote, false);

  // Verify runtime secrets file (.hub-runtime.json) is NEVER pushed to GitHub
  const remoteFiles = mock.getBranchFiles('main');
  assert.ok(remoteFiles[`data/groups/${gid}/meta.json`]);
  assert.ok(remoteFiles[`data/groups/${gid}/messages.json`]);
  assert.ok(!Object.keys(remoteFiles).some((k) => k.includes('.hub-runtime')));

  // 3. Second clean instance restores full group, message, and exact attachment bytes
  const svcB = new NodeHubService({ dataDir: dirB, env });
  const startupB = await svcB.startupSync();
  assert.equal(startupB.restored, true);
  assert.equal(startupB.emptyRemote, false);
  const restoredGroups = svcB.hub().listGroups();
  assert.equal(restoredGroups.length, 1);
  assert.equal(restoredGroups[0].name, '空私库首测群');
  const restoredAtt = svcB.hub().getAttachmentFile(gid, att.id);
  assert.ok(restoredAtt);
  assert.deepEqual(svcB.readAttachment(restoredAtt), binPayload);

  // 4. Dissolve the last group -> push deletion -> pending MUST reach 0 -> third clean instance MUST NOT resurrect it
  await svcA.run((hub) => hub.deleteGroup(gid));
  const pushDelete = await svcA.push();
  assert.ok(!pushDelete.error, `Expected delete push success, got ${pushDelete.error}`);
  assert.ok(pushDelete.deleted > 0);
  assert.equal((await svcA.status()).pending, 0);

  const remoteAfterDelete = mock.getBranchFiles('main');
  assert.equal(Object.keys(remoteAfterDelete).filter((k) => k.startsWith(`data/groups/${gid}/`)).length, 0);

  const svcC = new NodeHubService({ dataDir: dirC, env });
  const startupC = await svcC.startupSync();
  assert.equal(startupC.restored, true);
  assert.equal(startupC.emptyRemote, true);
  assert.deepEqual(svcC.hub().listGroups(), []);

  svcA.dispose();
  svcB.dispose();
  svcC.dispose();
});

test('GitHubSync: Node splits a large message history and restores its logical git digest on a fresh checkout', async t => {
  const { NodeHubService } = await import('../src/node-service.js');
  const { PARTS_PREFIX, MAX_BATCH_BYTES, parseManifest } = await import('../src/storage/backup-parts.js');
  const mock = createMockGitHub({ mode: 'zero-commit' });
  await new Promise(resolve => mock.server.listen(0, '127.0.0.1', resolve));
  const env = {
    GITHUB_SYNC_REPO: 'tester/private-data', GITHUB_TOKEN: 'test-pat-123456',
    GITHUB_API_ORIGIN: 'http://127.0.0.1:' + mock.server.address().port,
  };
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-git-parts-'));
  const services = [];
  const open = name => {
    const service = new NodeHubService({ dataDir: path.join(root, name), env });
    services.push(service);
    return service;
  };
  t.after(async () => {
    for (const service of services) service.dispose();
    await new Promise(resolve => mock.server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  });
  const writer = open('writer');
  await writer.startupSync();
  await writer.run(hub => hub.createGroup({ id: 'large', name: 'Large group' }));
  const key = 'data/groups/large/messages.json';
  const rel = 'groups/large/messages.json';
  const bytes = Buffer.alloc(MAX_BATCH_BYTES + 101, 32);
  bytes.write('[{"id":1,"type":"chat","content":"history"}]');
  fs.writeFileSync(path.join(root, 'writer', rel), bytes);
  const result = await writer.push();
  assert.equal(result.error, undefined);
  const files = mock.getBranchFiles();
  const manifest = parseManifest(key, files[key]);
  assert.equal(manifest.gitSha, gitBlobSha(bytes));
  assert.equal(manifest.parts.length, 7);
  assert.equal(Object.keys(files).filter(p => p.startsWith(PARTS_PREFIX)).length, 3, 'identical middle chunks stored once');
  const reader = open('reader');
  assert.equal((await reader.startupSync()).restored, true);
  assert.equal(gitBlobSha(fs.readFileSync(path.join(root, 'reader', rel))), manifest.gitSha);
  assert.equal((await reader.status()).pending, 0);
  assert.equal(fs.existsSync(path.join(root, 'reader', '.hub-parts')), false);
  fs.cpSync(path.join(root, 'reader', 'groups'), path.join(root, 'mirror', 'groups'), { recursive: true });
  assert.equal((await open('mirror').startupSync()).identical, true);
  await writer.run(hub => hub.deleteGroup('large'));
  assert.equal((await writer.push()).error, undefined);
  assert.equal(Object.keys(mock.getBranchFiles()).some(p => p.startsWith(PARTS_PREFIX)), false);
});

test('GitHubSync: distinguishes misspelled branch, bad token, read-only token, and README-only empty snapshot', async (t) => {
  const { GitHubSync } = await import(pathToFileURL(path.join(__dirname, '..', 'src', 'github-sync.js')).href);

  // Repo already has commits on `main` (README only)
  const mock = createMockGitHub({ mode: 'readme-only', defaultBranch: 'main' });
  await new Promise((resolve) => mock.server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${mock.server.address().port}`;
  t.after(() => new Promise((resolve) => mock.server.close(resolve)));

  // 1. Valid README-only snapshot on `main` -> emptyRepo=false, hasGroups=false
  const validEmpty = new GitHubSync({
    GITHUB_SYNC_REPO: 'tester/private-data',
    GITHUB_SYNC_BRANCH: 'main',
    GITHUB_TOKEN: 'test-pat-123456',
    GITHUB_API_ORIGIN: origin,
  });
  const snap = await validEmpty.inspect();
  assert.equal(snap.emptyRepo, false);
  assert.equal(snap.hasGroups, false);
  assert.deepEqual(snap.files, []);

  // 2. Misspelled branch `mian` MUST throw clear error instead of masquerading as empty repo
  const wrongBranch = new GitHubSync({
    GITHUB_SYNC_REPO: 'tester/private-data',
    GITHUB_SYNC_BRANCH: 'mian',
    GITHUB_TOKEN: 'test-pat-123456',
    GITHUB_API_ORIGIN: origin,
  });
  await assert.rejects(() => wrongBranch.inspect(), /分支 "mian" 不存在.*main/);

  // 3. Invalid token -> HTTP 401 error
  const badToken = new GitHubSync({
    GITHUB_SYNC_REPO: 'tester/private-data',
    GITHUB_SYNC_BRANCH: 'main',
    GITHUB_TOKEN: 'wrong-token',
    GITHUB_API_ORIGIN: origin,
  });
  await assert.rejects(() => badToken.inspect(), /HTTP 401/);

  // 4. Non-existent repo -> HTTP 404 error
  const missingRepo = new GitHubSync({
    GITHUB_SYNC_REPO: 'tester/does-not-exist',
    GITHUB_SYNC_BRANCH: 'main',
    GITHUB_TOKEN: 'test-pat-123456',
    GITHUB_API_ORIGIN: origin,
  });
  await assert.rejects(() => missingRepo.inspect(), /HTTP 404/);

  // 5. Read-only token on 0-commit repo -> HTTP 403 error
  const roMock = createMockGitHub({ mode: 'zero-commit', writable: false });
  await new Promise((resolve) => roMock.server.listen(0, '127.0.0.1', resolve));
  const roOrigin = `http://127.0.0.1:${roMock.server.address().port}`;
  t.after(() => new Promise((resolve) => roMock.server.close(resolve)));

  const roSync = new GitHubSync({
    GITHUB_SYNC_REPO: 'tester/private-data',
    GITHUB_SYNC_BRANCH: 'main',
    GITHUB_TOKEN: 'test-pat-123456',
    GITHUB_API_ORIGIN: roOrigin,
  });
  await assert.rejects(() => roSync.inspect(), /403/);
});

test('GitHubSync: backward-compatible restore of legacy backup missing replyMode/groupMode/contentFormat', async (t) => {
  const { NodeHubService } = await import(pathToFileURL(path.join(__dirname, '..', 'src', 'node-service.js')).href);
  const legacyGroupId = 'legacy-team';
  const mock = createMockGitHub({
    mode: 'has-data',
    initialFiles: {
      [`data/groups/${legacyGroupId}/meta.json`]: JSON.stringify({
        id: legacyGroupId,
        name: '历史迁移群',
        maxTracks: 3,
        maxTopicRounds: 3,
        maxTotalRounds: 20,
      }),
      [`data/groups/${legacyGroupId}/state.json`]: JSON.stringify({
        tracks: [{ id: 'track-1', title: '主线一', status: 'in_progress', goal: '旧数据兼容', rules: ['保持兼容'] }],
        attachments: [],
      }),
      [`data/groups/${legacyGroupId}/members.json`]: JSON.stringify([
        { memberId: 'owner', name: '群主', roles: ['owner'], clientType: 'hub' },
        { memberId: 'm_legacy', name: '老成员', roles: ['worker'], trackId: 'track-1', clientType: 'codex' },
      ]),
      [`data/groups/${legacyGroupId}/messages.json`]: JSON.stringify([
        { id: 1, memberId: 'm_legacy', senderName: '老成员', type: 'chat', content: '历史消息原文' },
      ]),
    },
  });
  await new Promise((resolve) => mock.server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${mock.server.address().port}`;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aah-legacy-'));

  t.after(async () => {
    await new Promise((resolve) => mock.server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const svc = new NodeHubService({
    dataDir: dir,
    env: {
      GITHUB_SYNC_REPO: 'tester/private-data',
      GITHUB_SYNC_BRANCH: 'main',
      GITHUB_TOKEN: 'test-pat-123456',
      GITHUB_API_ORIGIN: origin,
    },
  });
  const res = await svc.startupSync();
  assert.equal(res.restored, true);
  const g = svc.hub().getGroup(legacyGroupId);
  assert.ok(g);
  assert.equal(g.meta.groupMode, 'open');
  const legacyMember = g.members.find((m) => m.memberId === 'm_legacy');
  assert.equal(legacyMember.replyMode, 'auto');
  assert.equal(g.messages[0].content, '历史消息原文');
  assert.equal(Object.hasOwn(g.messages[0], 'contentFormat'), false);
  svc.dispose();
});

test('NodeHubService restart safety: unpushed local deletion survives restart, remote committed empty snapshot clears stale local, and mid-restore failure keeps local usable', async (t) => {
  const { NodeHubService } = await import(pathToFileURL(path.join(__dirname, '..', 'src', 'node-service.js')).href);
  const mock = createMockGitHub({ mode: 'zero-commit' });
  await new Promise((resolve) => mock.server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${mock.server.address().port}`;

  const dirA = fs.mkdtempSync(path.join(os.tmpdir(), 'aah-restart-a-'));
  const dirB = fs.mkdtempSync(path.join(os.tmpdir(), 'aah-restart-b-'));

  t.after(async () => {
    await new Promise((resolve) => mock.server.close(resolve));
    fs.rmSync(dirA, { recursive: true, force: true });
    fs.rmSync(dirB, { recursive: true, force: true });
  });

  const env = {
    GITHUB_SYNC_REPO: 'tester/private-data',
    GITHUB_SYNC_BRANCH: 'main',
    GITHUB_TOKEN: 'test-pat-123456',
    GITHUB_API_ORIGIN: origin,
  };

  // Setup: Instance A creates a group and syncs to remote; Instance B syncs the same group locally.
  const svcA1 = new NodeHubService({ dataDir: dirA, env });
  await svcA1.startupSync();
  const created = await svcA1.run((hub) => hub.createGroup({ name: '重启安全测试群', trackTitle: '主线一', goal: '验证重启不丢删除' }));
  const gid = created.meta.id;
  assert.ok(!(await svcA1.push()).error);

  const svcB1 = new NodeHubService({ dataDir: dirB, env });
  await svcB1.startupSync();
  assert.equal(svcB1.hub().listGroups().length, 1);

  // Scenario 1: Local deletes group on A, then A restarts BEFORE pushing!
  // After restart, old group MUST NOT be restored and pending deletion MUST survive and push cleanly.
  await svcA1.run((hub) => hub.deleteGroup(gid));
  svcA1.dispose(); // Simulate abrupt restart before debounce timer fires

  const svcA2 = new NodeHubService({ dataDir: dirA, env });
  const startA2 = await svcA2.startupSync();
  assert.equal(startA2.preservedPending, true);
  assert.ok(startA2.pending > 0);
  assert.deepEqual(svcA2.hub().listGroups(), []);

  const pushAfterRestart = await svcA2.push();
  assert.ok(!pushAfterRestart.error);
  assert.ok(pushAfterRestart.deleted > 0);
  assert.equal((await svcA2.status()).pending, 0);

  // Scenario 2: Remote now has a committed empty snapshot (with data/.hub-keep).
  // Old Instance B (which still has the old group on disk and syncedCommit from earlier) restarts:
  // B MUST clear stale local group instead of re-queueing and pushing it back to remote!
  svcB1.dispose();
  const svcB2 = new NodeHubService({ dataDir: dirB, env });
  const startB2 = await svcB2.startupSync();
  assert.equal(startB2.restored, true);
  assert.equal(startB2.emptyRemote, true);
  assert.deepEqual(svcB2.hub().listGroups(), []);
  assert.equal((await svcB2.status()).pending, 0);

  // Scenario 3: Mid-restore interruption keeps existing local group intact and usable.
  const created2 = await svcA2.run((hub) => hub.createGroup({ name: '中断回滚测试群', trackTitle: '主线一', goal: '验证中断不破坏本地' }));
  assert.ok(!(await svcA2.push()).error);
  await svcB2.pull();
  assert.equal(svcB2.hub().listGroups().length, 1);

  // Add another message on A so remote changes, then simulate blob failure halfway during B's manual pull.
  await svcA2.run((hub) => hub.sendMessage(created2.meta.id, { memberId: 'owner', type: 'command', content: '远端新消息' }));
  assert.ok(!(await svcA2.push()).error);

  mock.setFailBlobReadAfter(1);
  const failedPull = await svcB2.pull();
  assert.equal(failedPull.restored, false);
  assert.ok(failedPull.error);
  // Local data on B MUST remain completely intact and readable!
  assert.equal(svcB2.hub().listGroups().length, 1);
  assert.equal(svcB2.hub().listGroups()[0].name, '中断回滚测试群');
  assert.equal((await svcB2.status()).ready, true);

  mock.setFailBlobReadAfter(Infinity);
  svcA2.dispose();
  svcB2.dispose();
});

test('NodeHubService hard-kill crash recovery: interrupted directory swap never deletes remote groups', async (t) => {
  const { NodeHubService } = await import(pathToFileURL(path.join(__dirname, '..', 'src', 'node-service.js')).href);
  const mock = createMockGitHub({ mode: 'zero-commit' });
  await new Promise((resolve) => mock.server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${mock.server.address().port}`;

  const dirTx = fs.mkdtempSync(path.join(os.tmpdir(), 'aah-hardkill-tx-'));
  const dirOrphan = fs.mkdtempSync(path.join(os.tmpdir(), 'aah-hardkill-orphan-'));

  t.after(async () => {
    await new Promise((resolve) => mock.server.close(resolve));
    fs.rmSync(dirTx, { recursive: true, force: true });
    fs.rmSync(dirOrphan, { recursive: true, force: true });
  });

  const env = {
    GITHUB_SYNC_REPO: 'tester/private-data',
    GITHUB_SYNC_BRANCH: 'main',
    GITHUB_TOKEN: 'test-pat-123456',
    GITHUB_API_ORIGIN: origin,
  };

  // Seed remote with a normal group and complete initial restore on both local directories.
  const seed = new NodeHubService({ dataDir: dirTx, env });
  await seed.startupSync();
  const created = await seed.run((hub) => hub.createGroup({ name: '硬中断保护群', trackTitle: '主线一', goal: '防误删远端' }));
  const gid = created.meta.id;
  assert.ok(!(await seed.push()).error);
  seed.dispose();

  const peer = new NodeHubService({ dataDir: dirOrphan, env });
  await peer.startupSync();
  assert.equal(peer.hub().listGroups().length, 1);
  peer.dispose();

  // Case A: Simulate SIGKILL right after moving live groups/ -> .groups-backup-* with `.hub-swap-tx.json` in 'swapping' state.
  const liveA = path.join(dirTx, 'groups');
  const backupA = path.join(dirTx, '.groups-backup-99999-1700000000000');
  const fakeStageA = path.join(dirTx, '.restore-99999-1700000000000', 'groups');
  fs.mkdirSync(fakeStageA, { recursive: true });
  fs.renameSync(liveA, backupA);
  fs.writeFileSync(path.join(dirTx, '.hub-swap-tx.json'), JSON.stringify({
    state: 'swapping',
    backupDir: backupA,
    replacementDir: fakeStageA,
    targetEmpty: false,
    startedAt: new Date().toISOString(),
  }));

  // Restart after hard kill -> MUST restore live groups BEFORE computing pending; pending MUST be 0 and remote MUST NOT receive deletions!
  const recoveredA = new NodeHubService({ dataDir: dirTx, env });
  const statusA = await recoveredA.status();
  assert.equal(statusA.pending, 0, 'Interrupted swap must not generate pending deletions');
  assert.equal(recoveredA.hub().listGroups().length, 1);
  assert.equal(recoveredA.hub().listGroups()[0].id, gid);
  assert.equal(fs.existsSync(path.join(dirTx, '.hub-swap-tx.json')), false);
  await recoveredA.startupSync();
  const pushA = await recoveredA.push();
  assert.equal(pushA.deleted || 0, 0);
  assert.ok(mock.getBranchFiles('main')[`data/groups/${gid}/meta.json`], 'Remote meta.json must remain intact');
  recoveredA.dispose();

  // Case B: Simulate extreme hard kill where live groups/ was moved to .groups-backup-* even without tx file.
  const liveB = path.join(dirOrphan, 'groups');
  const backupB = path.join(dirOrphan, '.groups-backup-88888-1700000000001');
  fs.renameSync(liveB, backupB);

  const recoveredB = new NodeHubService({ dataDir: dirOrphan, env });
  const statusB = await recoveredB.status();
  assert.equal(statusB.pending, 0, 'Orphan backup recovery must prevent pending deletions');
  assert.equal(recoveredB.hub().listGroups().length, 1);
  assert.equal(recoveredB.hub().listGroups()[0].id, gid);
  await recoveredB.startupSync();
  const pushB = await recoveredB.push();
  assert.equal(pushB.deleted || 0, 0);
  assert.ok(mock.getBranchFiles('main')[`data/groups/${gid}/meta.json`], 'Remote meta.json must remain intact after orphan backup recovery');
  recoveredB.dispose();
});

test('NodeHubService unified replayable tx: crash after directory swap before saving sync baseline when remote has advanced', async (t) => {
  const { NodeHubService } = await import(pathToFileURL(path.join(__dirname, '..', 'src', 'node-service.js')).href);
  const mock = createMockGitHub({ mode: 'zero-commit' });
  await new Promise((resolve) => mock.server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${mock.server.address().port}`;

  const dirPeer = fs.mkdtempSync(path.join(os.tmpdir(), 'aah-tx-peer-'));
  const dirEmptyCrash = fs.mkdtempSync(path.join(os.tmpdir(), 'aah-tx-empty-'));
  const dirNonEmptyCrash = fs.mkdtempSync(path.join(os.tmpdir(), 'aah-tx-nonempty-'));

  t.after(async () => {
    await new Promise((resolve) => mock.server.close(resolve));
    fs.rmSync(dirPeer, { recursive: true, force: true });
    fs.rmSync(dirEmptyCrash, { recursive: true, force: true });
    fs.rmSync(dirNonEmptyCrash, { recursive: true, force: true });
  });

  const env = {
    GITHUB_SYNC_REPO: 'tester/private-data',
    GITHUB_SYNC_BRANCH: 'main',
    GITHUB_TOKEN: 'test-pat-123456',
    GITHUB_API_ORIGIN: origin,
  };

  // 1. Peer creates group with fixed ID `shared-team` and pushes it.
  const peer = new NodeHubService({ dataDir: dirPeer, env });
  await peer.startupSync();
  await peer.run((hub) => hub.createGroup({ id: 'shared-team', name: '初始版本群', trackTitle: '主线一', goal: 'v1' }));
  assert.ok(!(await peer.push()).error);

  // Both local instances sync v1 locally so they have old `.hub-sync-state.json` referencing `shared-team`.
  const instEmpty = new NodeHubService({ dataDir: dirEmptyCrash, env });
  await instEmpty.startupSync();
  assert.equal(instEmpty.hub().listGroups().length, 1);
  instEmpty.dispose();

  const instNonEmpty = new NodeHubService({ dataDir: dirNonEmptyCrash, env });
  await instNonEmpty.startupSync();
  assert.equal(instNonEmpty.hub().listGroups().length, 1);
  instNonEmpty.dispose();

  // 2. Peer deletes `shared-team` (remote becomes committed empty snapshot), then recreates SAME ID `shared-team` (remote advances!).
  await peer.run((hub) => hub.deleteGroup('shared-team'));
  const delPush = await peer.push();
  assert.ok(!delPush.error);
  const emptyCommitHead = delPush.head;

  await peer.run((hub) => hub.createGroup({ id: 'shared-team', name: '远端重建新群', trackTitle: '主线一', goal: 'v2' }));
  const v2Push = await peer.push();
  assert.ok(!v2Push.error);
  const v2CommitHead = v2Push.head;
  peer.dispose();

  // Case A (Empty swap crash before baseline write, while remote has already rebuilt `shared-team`!):
  // Simulate instEmpty swapped live groups/ -> .groups-backup-* (targetEmpty=true), wrote `applying_state` tx with empty nextSyncState,
  // and crashed BEFORE writing `.hub-sync-state.json` (which still holds old v1 syncedDigests!).
  const backupEmpty = path.join(dirEmptyCrash, '.groups-backup-77777-1700000000002');
  fs.renameSync(path.join(dirEmptyCrash, 'groups'), backupEmpty);
  fs.writeFileSync(path.join(dirEmptyCrash, '.hub-swap-tx.json'), JSON.stringify({
    state: 'applying_state',
    backupDir: backupEmpty,
    replacementDir: null,
    targetEmpty: true,
    nextSyncState: {
      repo: env.GITHUB_SYNC_REPO,
      branch: env.GITHUB_SYNC_BRANCH,
      syncedCommit: emptyCommitHead,
      syncedDigests: {},
      pendingPaths: {},
      emptyRemote: true,
      lastPullAt: new Date().toISOString(),
      lastSyncAt: null,
    },
  }));

  // Reboot instEmpty: MUST replay empty nextSyncState BEFORE pending scan (0 deletions!), then pull rebuilt remote v2 group intact!
  const rebootEmpty = new NodeHubService({ dataDir: dirEmptyCrash, env });
  assert.equal((await rebootEmpty.status()).pending, 0, 'Replayed empty baseline must produce 0 pending deletions');
  const startEmpty = await rebootEmpty.startupSync();
  assert.equal(startEmpty.restored, true);
  assert.equal(rebootEmpty.hub().getGroup('shared-team')?.meta?.name, '远端重建新群');
  assert.equal((await rebootEmpty.status()).pending, 0);
  // Remote rebuilt group MUST still exist on GitHub untouched!
  const remoteMeta = JSON.parse(mock.getBranchFiles('main')['data/groups/shared-team/meta.json'].toString('utf8'));
  assert.equal(remoteMeta.name, '远端重建新群');
  rebootEmpty.dispose();

  // Case B (Non-empty restore crash after directory swap before baseline write):
  // Simulate instNonEmpty already swapped v2 files into live `groups/`, recorded `applying_state` with v2 digests,
  // and crashed BEFORE updating `.hub-sync-state.json` (which still had v1 digests).
  const v2Files = mock.getBranchFiles('main');
  const backupNonEmpty = path.join(dirNonEmptyCrash, '.groups-backup-77778-1700000000003');
  fs.renameSync(path.join(dirNonEmptyCrash, 'groups'), backupNonEmpty);
  const v2Digests = {};
  for (const [repoPath, buf] of Object.entries(v2Files)) {
    if (!repoPath.startsWith('data/groups/')) continue;
    const rel = repoPath.slice('data/'.length);
    const target = path.join(dirNonEmptyCrash, ...rel.split('/'));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, buf);
    v2Digests[repoPath] = crypto.createHash('sha256').update(buf).digest('hex');
  }
  fs.writeFileSync(path.join(dirNonEmptyCrash, '.hub-swap-tx.json'), JSON.stringify({
    state: 'applying_state',
    backupDir: backupNonEmpty,
    replacementDir: null,
    targetEmpty: false,
    nextSyncState: {
      repo: env.GITHUB_SYNC_REPO,
      branch: env.GITHUB_SYNC_BRANCH,
      syncedCommit: v2CommitHead,
      syncedDigests: v2Digests,
      pendingPaths: {},
      emptyRemote: false,
      lastPullAt: new Date().toISOString(),
      lastSyncAt: null,
    },
  }));

  // Reboot instNonEmpty: MUST replay v2 baseline so restored files are NOT misqueued as local pending modifications!
  const rebootNonEmpty = new NodeHubService({ dataDir: dirNonEmptyCrash, env });
  assert.equal((await rebootNonEmpty.status()).pending, 0, 'Replayed v2 baseline must not misqueue restored files as pending');
  assert.equal(rebootNonEmpty.hub().getGroup('shared-team')?.meta?.name, '远端重建新群');
  assert.equal(fs.existsSync(backupNonEmpty), false);
  assert.equal(fs.existsSync(path.join(dirNonEmptyCrash, '.hub-swap-tx.json')), false);
  rebootNonEmpty.dispose();
});

test('NodeHubService commit-point fault injection: pre-baseline failure rolls back; post-baseline committed/cleanup failures NEVER roll back or overwrite newer baseline', async (t) => {
  const { NodeHubService } = await import(pathToFileURL(path.join(__dirname, '..', 'src', 'node-service.js')).href);
  const mock = createMockGitHub({ mode: 'zero-commit' });
  await new Promise((resolve) => mock.server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${mock.server.address().port}`;

  const dirPeer = fs.mkdtempSync(path.join(os.tmpdir(), 'aah-fi-peer-'));
  const dirPreFail = fs.mkdtempSync(path.join(os.tmpdir(), 'aah-fi-pre-'));
  const dirCommitMarkFail = fs.mkdtempSync(path.join(os.tmpdir(), 'aah-fi-mark-'));
  const dirCleanupFail = fs.mkdtempSync(path.join(os.tmpdir(), 'aah-fi-clean-'));

  t.after(async () => {
    await new Promise((resolve) => mock.server.close(resolve));
    fs.rmSync(dirPeer, { recursive: true, force: true });
    fs.rmSync(dirPreFail, { recursive: true, force: true });
    fs.rmSync(dirCommitMarkFail, { recursive: true, force: true });
    fs.rmSync(dirCleanupFail, { recursive: true, force: true });
  });

  const env = {
    GITHUB_SYNC_REPO: 'tester/private-data',
    GITHUB_SYNC_BRANCH: 'main',
    GITHUB_TOKEN: 'test-pat-123456',
    GITHUB_API_ORIGIN: origin,
  };

  // Seed v1 group on remote and pull into all three test directories.
  const peer = new NodeHubService({ dataDir: dirPeer, env });
  await peer.startupSync();
  await peer.run((hub) => hub.createGroup({ id: 'fi-group', name: 'v1旧名称', trackTitle: '主线一', goal: 'v1' }));
  assert.ok(!(await peer.push()).error);

  for (const d of [dirPreFail, dirCommitMarkFail, dirCleanupFail]) {
    const init = new NodeHubService({ dataDir: d, env });
    await init.startupSync();
    assert.equal(init.hub().getGroup('fi-group')?.meta?.name, 'v1旧名称');
    init.dispose();
  }

  // Advance remote to v2.
  await peer.run((hub) => hub.updateGroupMeta('fi-group', { name: 'v2新名称' }));
  assert.ok(!(await peer.push()).error);
  peer.dispose();

  // Fault Injection 1: I/O error BEFORE baseline commits (writeSyncState throws EIO).
  // Must roll back live groups/ to v1, keep old baseline intact, and produce 0 pending overwrites on reboot.
  const svcPre = new NodeHubService({
    dataDir: dirPreFail,
    env,
    txHooks: {
      writeSyncState() {
        throw new Error('EIO: simulated sync-state write failure');
      },
    },
  });
  await svcPre.startupSync();
  // Reset dirPreFail back to v1 state before testing pull with injected writeSyncState error:
  // (startupSync above already failed on writeSyncState and rolled back!)
  assert.equal(svcPre.hub().getGroup('fi-group')?.meta?.name, 'v1旧名称');
  svcPre.dispose();

  const rebootPre = new NodeHubService({ dataDir: dirPreFail, env });
  assert.equal((await rebootPre.status()).pending, 0, 'Pre-commit rollback must leave 0 pending changes');
  assert.equal(rebootPre.hub().getGroup('fi-group')?.meta?.name, 'v1旧名称');
  assert.equal(JSON.parse(mock.getBranchFiles('main')['data/groups/fi-group/meta.json'].toString('utf8')).name, 'v2新名称');
  rebootPre.dispose();

  // Fault Injection 2: Baseline succeeds, then writing `committed` tx marker throws EIO!
  // MUST NOT roll back live groups/ to v1! Subsequent reboot MUST keep v2 with 0 pending and NEVER overwrite remote!
  const svcMark = new NodeHubService({
    dataDir: dirCommitMarkFail,
    env,
    txHooks: {
      writeTx(filePath, data) {
        if (data?.state === 'committed') throw new Error('EIO: simulated committed marker write failure');
        fs.writeFileSync(filePath, JSON.stringify(data, null, 2) + '\n', 'utf8');
      },
    },
  });
  const pullMark = await svcMark.startupSync();
  assert.equal(pullMark.restored, true);
  assert.equal(svcMark.hub().getGroup('fi-group')?.meta?.name, 'v2新名称');
  svcMark.dispose();

  // Reboot after committed-marker failure: live groups/ & baseline both match v2, pending=0, push does NOT overwrite remote!
  const rebootMark = new NodeHubService({ dataDir: dirCommitMarkFail, env });
  assert.equal((await rebootMark.status()).pending, 0, 'Post-commit marker failure must not produce pending overwrites');
  assert.equal(rebootMark.hub().getGroup('fi-group')?.meta?.name, 'v2新名称');
  await rebootMark.startupSync();
  const pushMark = await rebootMark.push();
  assert.equal(pushMark.changed, 0);
  assert.equal(JSON.parse(mock.getBranchFiles('main')['data/groups/fi-group/meta.json'].toString('utf8')).name, 'v2新名称');
  rebootMark.dispose();

  // Fault Injection 3: Baseline & committed marker succeed, then removing backupDir AND txPath throws EIO!
  // Plus: before next reboot, user performs a new local write advancing `.hub-sync-state.json` stateSeq.
  // Next reboot MUST clean stale backup/tx WITHOUT rolling back directory AND WITHOUT overwriting the newer baseline!
  const svcClean = new NodeHubService({
    dataDir: dirCleanupFail,
    env,
    txHooks: {
      rmSync() {
        throw new Error('EIO: simulated backup/tx cleanup failure');
      },
    },
  });
  const pullClean = await svcClean.startupSync();
  assert.equal(pullClean.restored, true);
  assert.equal(svcClean.hub().getGroup('fi-group')?.meta?.name, 'v2新名称');
  assert.equal(fs.existsSync(path.join(dirCleanupFail, '.hub-swap-tx.json')), true, 'Residual tx should remain after injected cleanup error');

  // Simulate tx file stuck in applying_state even though user already moved baseline forward via a new local edit:
  const oldTxPath = path.join(dirCleanupFail, '.hub-swap-tx.json');
  const staleTx = JSON.parse(fs.readFileSync(oldTxPath, 'utf8'));
  const seqAfterPull = JSON.parse(fs.readFileSync(path.join(dirCleanupFail, '.hub-sync-state.json'), 'utf8')).stateSeq;
  await svcClean.run((hub) => hub.sendMessage('fi-group', { memberId: 'owner', type: 'command', content: '新基线之后的本地消息' }));
  const seqAfterNewWrite = JSON.parse(fs.readFileSync(path.join(dirCleanupFail, '.hub-sync-state.json'), 'utf8')).stateSeq;
  assert.ok(seqAfterNewWrite > seqAfterPull);
  // Put stale applying_state tx with older stateSeq back to verify recovery NEVER overwrites newer baseline!
  fs.writeFileSync(oldTxPath, JSON.stringify({
    state: 'applying_state',
    txId: 'stale_tx_id',
    backupDir: staleTx.backupDir,
    nextSyncState: { stateSeq: seqAfterPull, syncedDigests: {}, pendingPaths: {} },
  }));
  svcClean.dispose();

  const rebootClean = new NodeHubService({ dataDir: dirCleanupFail, env });
  const persistedAfterReboot = JSON.parse(fs.readFileSync(path.join(dirCleanupFail, '.hub-sync-state.json'), 'utf8'));
  assert.equal(persistedAfterReboot.stateSeq, seqAfterNewWrite, 'Recovery replay MUST NOT overwrite a newer baseline');
  assert.equal(fs.existsSync(oldTxPath), false);
  assert.equal(fs.existsSync(staleTx.backupDir), false);
  assert.ok((await rebootClean.status()).pending > 0, 'Pending local message written after restore must be preserved');
  assert.ok(rebootClean.hub().getGroup('fi-group').messages.some((m) => m.content === '新基线之后的本地消息'));
  rebootClean.dispose();
});


test('NodeHubService accounts-only backup restore: restores data/accounts.json with 0 groups cleanly and updates sync baseline', async (t) => {
  const { NodeHubService } = await import(pathToFileURL(path.join(__dirname, '..', 'src', 'node-service.js')).href);
  const mock = createMockGitHub({ mode: 'zero-commit' });
  await new Promise((resolve) => mock.server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${mock.server.address().port}`;
  const dirA = fs.mkdtempSync(path.join(os.tmpdir(), 'aah-acconly-a-'));
  const dirB = fs.mkdtempSync(path.join(os.tmpdir(), 'aah-acconly-b-'));

  t.after(async () => {
    await new Promise((resolve) => mock.server.close(resolve));
    fs.rmSync(dirA, { recursive: true, force: true });
    fs.rmSync(dirB, { recursive: true, force: true });
  });

  const env = {
    GITHUB_SYNC_REPO: 'tester/private-data',
    GITHUB_SYNC_BRANCH: 'main',
    GITHUB_TOKEN: 'test-pat-123456',
    GITHUB_API_ORIGIN: origin,
  };

  // Seed instance A with ONLY an owner account (0 groups) and push to empty repo
  const svcA = new NodeHubService({ dataDir: dirA, env });
  await svcA.startupSync();
  await svcA.run((hub) => hub.createAccount({
    username: 'soloowner',
    role: 'owner',
    profile: { name: '独立群主', remark: '零群备份测试' },
  }));
  const pushed = await svcA.push();
  assert.ok(!pushed.error);
  assert.ok(mock.getBranchFiles('main')['data/accounts.json'], 'accounts.json must be pushed to remote');
  svcA.dispose();

  // Fresh instance B starts up and restores ONLY accounts.json (0 groups)
  const svcB = new NodeHubService({ dataDir: dirB, env });
  const restored = await svcB.startupSync();
  assert.equal(restored.restored, true);
  assert.equal(restored.emptyRemote, false);
  assert.equal(svcB.hub().listGroups().length, 0);
  const accs = svcB.hub().listAccounts();
  assert.equal(accs.length, 1);
  assert.equal(accs[0].username, 'soloowner');
  assert.equal(accs[0].profile.name, '独立群主');
  assert.equal((await svcB.status()).pending, 0, 'Sync baseline must include restored accounts.json with 0 pending');
  svcB.dispose();

  // Rollback test when prior local instance has NO accounts.json and baseline write fails before commit point:
  // Newly installed accounts.json MUST be removed on rollback (leaving zero leftover accounts.json)!
  const dirNoPriorAcc = fs.mkdtempSync(path.join(os.tmpdir(), 'aah-acconly-rollback-'));
  try {
    assert.equal(fs.existsSync(path.join(dirNoPriorAcc, 'accounts.json')), false);
    const svcFail = new NodeHubService({
      dataDir: dirNoPriorAcc,
      env,
      txHooks: {
        writeSyncState() {
          throw new Error('ENOSPC: simulated baseline write failure during accounts restore');
        },
      },
    });
    const failed = await svcFail.startupSync();
    assert.equal(failed.restored, false);
    assert.equal(fs.existsSync(path.join(dirNoPriorAcc, 'accounts.json')), false,
      'Rollback must delete newly written accounts.json when no prior accounts.json existed');
    assert.equal(fs.existsSync(path.join(dirNoPriorAcc, '.hub-swap-tx.json')), false);
    svcFail.dispose();

    // Hard-crash recovery test when tx was left in 'swapping' with hadLiveAccounts: false
    fs.writeFileSync(path.join(dirNoPriorAcc, 'accounts.json'), JSON.stringify({ version: 1, accounts: [{ accountId: 'acc_leak' }] }));
    fs.writeFileSync(path.join(dirNoPriorAcc, '.hub-swap-tx.json'), JSON.stringify({
      state: 'swapping',
      txId: 'tx_no_prior_acc',
      hadLiveGroups: false,
      hadLiveAccounts: false,
      backupDir: null,
      accountsBackupFile: null,
    }));
    const svcRecovered = new NodeHubService({ dataDir: dirNoPriorAcc, env });
    assert.equal(fs.existsSync(path.join(dirNoPriorAcc, 'accounts.json')), false,
      'recoverInterruptedSwap must delete newly written accounts.json when hadLiveAccounts was false');
    assert.equal(fs.existsSync(path.join(dirNoPriorAcc, '.hub-swap-tx.json')), false);
    svcRecovered.dispose();
  } finally {
    fs.rmSync(dirNoPriorAcc, { recursive: true, force: true });
  }
});

test('GitHubSync: avoids Workers Illegal invocation, retries transient failures (default 3), and persists configurable maxRetries', async (t) => {
  const { GitHubSync } = await import(pathToFileURL(path.join(__dirname, '..', 'src', 'github-sync.js')).href);
  const { NodeHubService } = await import(pathToFileURL(path.join(__dirname, '..', 'src', 'node-service.js')).href);

  // 1. Strict workerd-like fetch receiver check + transient retry (3 failures then success on 4th attempt)
  let calls = 0;
  function strictWorkerdFetch(request) {
    if (this !== undefined && this !== globalThis) {
      throw new TypeError('Illegal invocation: function called with incorrect this reference');
    }
    calls += 1;
    if (calls <= 2) return Promise.reject(new Error('ECONNRESET'));
    if (calls === 3) return Promise.resolve(new Response('bad gateway', { status: 503 }));
    if (request.url.endsWith('/git/ref/heads/main')) {
      return Promise.resolve(new Response(JSON.stringify({ message: 'Git Repository is empty.' }), { status: 409 }));
    }
    return Promise.resolve(new Response(JSON.stringify({ private: true, default_branch: 'main', permissions: { push: true } }), { status: 200 }));
  }

  const gh = new GitHubSync(
    { GITHUB_SYNC_REPO: 'tester/retry-repo', GITHUB_SYNC_BRANCH: 'main', GITHUB_TOKEN: 'tok_retry' },
    { fetch: strictWorkerdFetch, retryDelayMs: 5 },
  );
  assert.equal(gh.maxRetries, 3);
  const inspected = await gh.inspect();
  assert.equal(inspected.emptyRepo, true);
  assert.equal(calls, 6, 'First call takes 4 attempts (3 retries) for private repo check + 1 ref 409 + 1 classify check');

  // 1b. Public GitHub repository MUST be blocked with HTTP 403 before inspecting or pushing any group data
  const publicMock = createMockGitHub({ repo: 'public-oops', isPrivate: false, mode: 'zero-commit' });
  await new Promise((resolve) => publicMock.server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => publicMock.server.close(resolve)));
  const publicOrigin = `http://127.0.0.1:${publicMock.server.address().port}`;
  const ghPublic = new GitHubSync({
    GITHUB_SYNC_REPO: 'tester/public-oops',
    GITHUB_SYNC_BRANCH: 'main',
    GITHUB_TOKEN: 'test-pat-123456',
    GITHUB_API_ORIGIN: publicOrigin,
  });
  await assert.rejects(() => ghPublic.inspect(), /公开仓库|Public/);
  await assert.rejects(() => ghPublic.pushFiles([{ path: 'data/accounts.json', bytes: '{}' }]), /公开仓库|Public/);
  assert.equal(publicMock.getWriteAttempts(), 0, 'Public repo must be blocked before any write request');

  // 1c. Per-batch re-verification: if the SAME repo flips Private -> Public (or ambiguous metadata) between batch 1 & batch 2,
  // batch 2 MUST be blocked fail-closed BEFORE uploading any blobs or commits!
  const flipMock = createMockGitHub({ repo: 'flip-visibility', isPrivate: true, mode: 'zero-commit' });
  await new Promise((resolve) => flipMock.server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => flipMock.server.close(resolve)));
  const flipOrigin = `http://127.0.0.1:${flipMock.server.address().port}`;
  const ghFlip = new GitHubSync({
    GITHUB_SYNC_REPO: 'tester/flip-visibility',
    GITHUB_SYNC_BRANCH: 'main',
    GITHUB_TOKEN: 'test-pat-123456',
    GITHUB_API_ORIGIN: flipOrigin,
  });
  const firstPush = await ghFlip.pushFiles([{ path: 'data/accounts.json', bytes: '{"v":1}' }]);
  assert.equal(firstPush.changed, 1);
  const writesAfterBatch1 = flipMock.getWriteAttempts();
  assert.ok(writesAfterBatch1 > 0);

  // Flip repo from Private to Public on the SAME GitHubSync instance
  flipMock.setPrivate(false);
  await assert.rejects(
    () => ghFlip.pushFiles([{ path: 'data/accounts.json', bytes: '{"v":2}' }]),
    /公开仓库|Public/,
  );
  assert.equal(flipMock.getWriteAttempts(), writesAfterBatch1, 'Batch 2 after repo turned public must perform ZERO write requests');

  // Ambiguous metadata (missing `private` boolean) must also fail-closed with ZERO write requests
  flipMock.setPrivate(undefined);
  await assert.rejects(() => ghFlip.inspect(), /无法确认|私有/);
  await assert.rejects(
    () => ghFlip.pushFiles([{ path: 'data/accounts.json', bytes: '{"v":3}' }]),
    /无法确认|私有/,
  );
  assert.equal(flipMock.getWriteAttempts(), writesAfterBatch1, 'Ambiguous metadata must fail-closed with ZERO write requests');

  // Enterprise internal repo (`private: true` + `visibility: "internal"`) MUST be rejected with ZERO write requests
  flipMock.setPrivate(true);
  flipMock.setVisibility('internal');
  await assert.rejects(() => ghFlip.inspect(), /internal|非 Private/);
  await assert.rejects(
    () => ghFlip.pushFiles([{ path: 'data/accounts.json', bytes: '{"v":4}' }]),
    /internal|非 Private/,
  );
  assert.equal(flipMock.getWriteAttempts(), writesAfterBatch1, 'Enterprise internal repo must be rejected with ZERO write requests');

  // 1d. Cloudflare wizard (`scripts/deploy-cf.js`) pre-validation: reject internal visibility, invalid git branch names,
  //     and missing remote branches on non-empty repos BEFORE mutating wrangler.toml or writing Secrets.
  const deployCf = require(path.join(__dirname, '..', 'scripts', 'deploy-cf.js'));
  for (const badBranch of ['', 'main..dev', 'feat bad', 'bad"quote', '/main', 'main/', 'a//b', 'feat.lock', '.hidden', 'a@{b}', '@']) {
    assert.throws(() => deployCf.validateGitBranchName(badBranch), /分支名/);
  }
  assert.equal(deployCf.validateGitBranchName('release/v1.0-hub'), 'release/v1.0-hub');
  assert.equal(deployCf.serializeTomlString('release/v1.0-hub'), '"release/v1.0-hub"');

  await assert.rejects(
    () => deployCf.verifyPrivateRepo('tester/flip-visibility', 'test-pat-123456', 'main', { apiOrigin: flipOrigin }),
    /internal|非 Private/,
  );
  flipMock.setVisibility('private');
  await assert.rejects(
    () => deployCf.verifyPrivateRepo('tester/flip-visibility', 'test-pat-123456', 'nonexistent-branch', { apiOrigin: flipOrigin }),
    /不存在/,
  );
  const okCfRepo = await deployCf.verifyPrivateRepo('tester/flip-visibility', 'test-pat-123456', 'main', { apiOrigin: flipOrigin });
  assert.equal(okCfRepo.branch, 'main');
  assert.equal(okCfRepo.emptyRepo, false);

  const tmpTomlDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aah-cf-toml-'));
  t.after(() => fs.rmSync(tmpTomlDir, { recursive: true, force: true }));
  const tmpToml = path.join(tmpTomlDir, 'wrangler.toml');
  fs.writeFileSync(tmpToml, 'name = "test"\n[vars]\nGITHUB_SYNC_REPO = ""\nGITHUB_SYNC_BRANCH = "main"\n', 'utf8');
  assert.throws(() => deployCf.updateWranglerVars('tester/flip-visibility', 'bad"branch', tmpToml), /分支名/);
  assert.match(fs.readFileSync(tmpToml, 'utf8'), /GITHUB_SYNC_BRANCH = "main"/, 'Invalid branch must not mutate wrangler.toml');
  deployCf.updateWranglerVars('tester/flip-visibility', 'release/v1.0', tmpToml);
  assert.match(fs.readFileSync(tmpToml, 'utf8'), /GITHUB_SYNC_REPO = "tester\/flip-visibility"/);
  assert.match(fs.readFileSync(tmpToml, 'utf8'), /GITHUB_SYNC_BRANCH = "release\/v1\.0"/);
  deployCf.updateWranglerVars('tester/flip-visibility', 'release/$&', tmpToml);
  assert.ok(fs.readFileSync(tmpToml, 'utf8').includes('GITHUB_SYNC_BRANCH = "release/$&"'));
  const incompleteToml = '[vars]\nGITHUB_SYNC_REPO = ""\n';
  fs.writeFileSync(tmpToml, incompleteToml, 'utf8');
  assert.throws(() => deployCf.updateWranglerVars('tester/flip-visibility', 'main', tmpToml), /缺少可更新/);
  assert.equal(fs.readFileSync(tmpToml, 'utf8'), incompleteToml);

  // 2. Non-retryable 401 fails fast on 1st attempt without wasting retries
  let authCalls = 0;
  const ghAuthFail = new GitHubSync(
    { GITHUB_SYNC_REPO: 'tester/retry-repo', GITHUB_SYNC_BRANCH: 'main', GITHUB_TOKEN: 'bad_tok' },
    {
      retryDelayMs: 5,
      fetch() {
        authCalls += 1;
        return Promise.resolve(new Response('Unauthorized', { status: 401 }));
      },
    },
  );
  await assert.rejects(() => ghAuthFail.inspect(), /HTTP 401/);
  assert.equal(authCalls, 1, '401 must not be retried');

  // 3. Exhausting retries reports retry count accurately
  let exhaustCalls = 0;
  const ghExhaust = new GitHubSync(
    { GITHUB_SYNC_REPO: 'tester/retry-repo', GITHUB_SYNC_BRANCH: 'main', GITHUB_TOKEN: 'tok_retry' },
    {
      maxRetries: 2,
      retryDelayMs: 5,
      fetch() {
        exhaustCalls += 1;
        return Promise.reject(new Error('network down'));
      },
    },
  );
  await assert.rejects(() => ghExhaust.inspect(), /已自动重试 2 次/);
  assert.equal(exhaustCalls, 3, '1 initial attempt + 2 retries = 3 total attempts');

  // 4. NodeHubService persists maxRetries via setSyncConfig across restarts
  const dirCfg = fs.mkdtempSync(path.join(os.tmpdir(), 'aah-retry-cfg-'));
  t.after(() => fs.rmSync(dirCfg, { recursive: true, force: true }));
  const svc1 = new NodeHubService({ dataDir: dirCfg, env: {} });
  assert.equal((await svc1.status()).maxRetries, 3);
  const updated = svc1.setSyncConfig({ maxRetries: 5 });
  assert.equal(updated.maxRetries, 5);
  assert.equal((await svc1.status()).maxRetries, 5);
  svc1.dispose();

  const svc2 = new NodeHubService({ dataDir: dirCfg, env: {} });
  assert.equal((await svc2.status()).maxRetries, 5, 'Saved maxRetries must persist across restarts');
  svc2.dispose();
});

test('Phase 2 first-bind 6-case preflight: local mode, identical baseline, dual conflict blocking, stale 409, idempotency, full overwrite_remote with crash recovery, and overwrite_local', async (t) => {
  const { NodeHubService } = await import(pathToFileURL(path.join(__dirname, '..', 'src', 'node-service.js')).href);
  const mock = createMockGitHub({ mode: 'zero-commit' });
  await new Promise((resolve) => mock.server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${mock.server.address().port}`;

  const dirs = [];
  const mkDir = (tag) => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), `aah-p2-${tag}-`));
    dirs.push(d);
    return d;
  };
  t.after(async () => {
    await new Promise((resolve) => mock.server.close(resolve));
    for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
  });

  const env = {
    GITHUB_SYNC_REPO: 'tester/private-data',
    GITHUB_SYNC_BRANCH: 'main',
    GITHUB_TOKEN: 'test-pat-123456',
    GITHUB_API_ORIGIN: origin,
  };

  // 1. Local Edition (no GitHub config) -> mode='local', exposes dataDir, creates group cleanly
  const dirLocal = mkDir('local');
  const localOnly = new NodeHubService({ dataDir: dirLocal, env: {} });
  const localStart = await localOnly.startupSync();
  assert.equal(localStart.mode, 'local');
  const localStatus = await localOnly.status();
  assert.equal(localStatus.mode, 'local');
  assert.equal(localStatus.enabled, false);
  assert.equal(localStatus.dataDir, path.resolve(dirLocal));
  const localGroup = await localOnly.run((hub) => hub.createGroup({ name: '本地首发群', trackTitle: '主线一', goal: '本地运行' }));
  const localGid = localGroup.meta.id;
  await localOnly.run((hub) => hub.sendMessage(localGid, { memberId: 'owner', type: 'command', content: '本地消息 1' }));
  localOnly.dispose();

  // 2. First-bind Scenario 2: Local has data + Remote is empty -> initializes remote from local cleanly!
  const upgradeToEmpty = new NodeHubService({ dataDir: dirLocal, env });
  const upRes = await upgradeToEmpty.startupSync();
  assert.equal(upRes.scenario, 'local_only_init');
  assert.equal(upRes.initializedFromLocal, true);
  assert.ok(!(await upgradeToEmpty.push({ manual: true })).error);
  upgradeToEmpty.dispose();

  // 3. First-bind Scenario 4: Copy exact local data to a fresh folder with NO sync state -> identical contents register baseline with 0 writes!
  const dirIdentical = mkDir('identical');
  fs.cpSync(path.join(dirLocal, 'groups'), path.join(dirIdentical, 'groups'), { recursive: true });
  const writesBeforeIdentical = mock.getWriteAttempts();
  const svcIdentical = new NodeHubService({ dataDir: dirIdentical, env });
  const idRes = await svcIdentical.startupSync();
  assert.equal(idRes.scenario, 'identical_baseline');
  assert.equal(idRes.identical, true);
  assert.equal(mock.getWriteAttempts(), writesBeforeIdentical, 'identical baseline must perform zero writes');
  assert.equal((await svcIdentical.status()).baselineVerified, true);
  svcIdentical.dispose();

  // 4. First-bind Scenario 5 (CONFLICT): Fresh local dir with its own distinct group & account binds to non-empty remote!
  const dirConflict = mkDir('conflict');
  const seedConflict = new NodeHubService({ dataDir: dirConflict, env: {} });
  const cGrp = await seedConflict.run((hub) => hub.createGroup({ name: '本地冲突群', trackTitle: '主线一', goal: '验证首绑冲突拦截' }));
  const cGid = cGrp.meta.id;
  await seedConflict.run((hub) => hub.sendMessage(cGid, { memberId: 'owner', type: 'command', content: '本地独有消息' }));
  seedConflict.dispose();

  const writesBeforeConflict = mock.getWriteAttempts();
  const svcConflict = new NodeHubService({ dataDir: dirConflict, env });
  const cStart = await svcConflict.startupSync();
  assert.equal(cStart.scenario, 'conflict_paused');
  assert.equal(cStart.conflict, true);
  assert.equal(mock.getWriteAttempts(), writesBeforeConflict, 'conflict must NEVER write to remote');

  // Verify summary contains accurate counts & impact
  assert.equal(cStart.summary.local.groups, 1);
  assert.equal(cStart.summary.remote.groups, 1);
  assert.ok(cStart.summary.diff.localOnlyCount > 0);
  assert.ok(cStart.summary.diff.remoteOnlyCount > 0);
  assert.ok(cStart.summary.snapshotToken);

  // Local chat MUST remain usable during conflict while auto/manual sync & pull are ALL blocked with 409!
  await svcConflict.run((hub) => hub.sendMessage(cGid, { memberId: 'owner', type: 'chat', content: '冲突期间本地继续聊' }));
  assert.equal(mock.getWriteAttempts(), writesBeforeConflict, 'local edits during conflict must NOT push');
  await assert.rejects(() => svcConflict.push({ manual: true }), (err) => err.status === 409 && err.code === 'sync_conflict');
  await assert.rejects(() => svcConflict.pull(), (err) => err.status === 409 && err.code === 'sync_conflict');

  // Stale snapshotToken MUST fail with 409 snapshot_stale and return refreshed conflict summary!
  await assert.rejects(
    () => svcConflict.resolveSyncConflict({ action: 'overwrite_remote', snapshotToken: cStart.summary.snapshotToken }),
    (err) => err.status === 409 && err.code === 'snapshot_stale' && Boolean(err.conflict?.snapshotToken),
  );

  // Choose keep_local_paused -> persists across restart without touching remote or local
  const pausedRes = await svcConflict.resolveSyncConflict({ action: 'keep_local_paused' });
  assert.equal(pausedRes.ok, true);
  assert.equal(pausedRes.status.pausedByUser, true);
  svcConflict.dispose();

  const svcConflictRestarted = new NodeHubService({ dataDir: dirConflict, env });
  const restartPaused = await svcConflictRestarted.startupSync();
  assert.equal(restartPaused.pausedByUser, true);
  assert.equal(mock.getWriteAttempts(), writesBeforeConflict);
  const inspected = await svcConflictRestarted.inspectSyncConflict();
  assert.equal(inspected.conflict, true);
  const freshToken = inspected.summary.snapshotToken;

  // Concurrent double-click on resolveSyncConflict executes ONLY ONCE (second throws 409)
  const [r1, r2] = await Promise.allSettled([
    svcConflictRestarted.resolveSyncConflict({ action: 'overwrite_remote', snapshotToken: freshToken }),
    svcConflictRestarted.resolveSyncConflict({ action: 'overwrite_remote', snapshotToken: freshToken }),
  ]);
  assert.equal([r1, r2].filter((x) => x.status === 'fulfilled').length, 1);
  assert.equal([r1, r2].filter((x) => x.status === 'rejected' && x.reason?.status === 409).length, 1);

  // Verify TRUE full-snapshot overwrite_remote: local group uploaded AND old remote-only group DELETED!
  const remoteAfterOverwrite = mock.getBranchFiles('main');
  assert.ok(remoteAfterOverwrite[`data/groups/${cGid}/meta.json`], 'local group must be pushed to remote');
  assert.equal(
    Object.keys(remoteAfterOverwrite).filter((k) => k.startsWith(`data/groups/${localGid}/`)).length,
    0,
    'remote-only old group files MUST be deleted on overwrite_remote',
  );
  assert.equal((await svcConflictRestarted.status()).pending, 0);
  svcConflictRestarted.dispose();

  // 5. Interrupted overwrite_remote recovery: simulate push failure during overwrite_remote, then recover cleanly on restart!
  const dirInterrupt = mkDir('interrupt-overwrite');
  const seedInt = new NodeHubService({ dataDir: dirInterrupt, env: {} });
  const intGrp = await seedInt.run((hub) => hub.createGroup({ name: '中断覆盖恢复群', trackTitle: '主线一', goal: '中断续传删除远端旧文件' }));
  const intGid = intGrp.meta.id;
  seedInt.dispose();

  const svcInt1 = new NodeHubService({ dataDir: dirInterrupt, env });
  const intStart = await svcInt1.startupSync();
  assert.equal(intStart.conflict, true);
  // Make repo temporarily non-writable so push fails right after durable overwrite plan is committed
  const origPushFiles = svcInt1.github.pushFiles.bind(svcInt1.github);
  svcInt1.github.pushFiles = async () => { throw new Error('Simulated mid-overwrite network drop'); };
  const intAttempt = await svcInt1.resolveSyncConflict({ action: 'overwrite_remote', snapshotToken: intStart.summary.snapshotToken });
  assert.equal(intAttempt.ok, false);
  assert.ok(intAttempt.pending > 0);
  svcInt1.github.pushFiles = origPushFiles;
  svcInt1.dispose();

  // Restart -> MUST NOT re-enter conflict; resumes flushing BOTH local uploads AND remote-only deletions!
  const svcInt2 = new NodeHubService({ dataDir: dirInterrupt, env });
  const intRestart = await svcInt2.startupSync();
  assert.equal(intRestart.preservedPending, true);
  const intFinish = await svcInt2.push({ manual: true });
  assert.ok(!intFinish.error);
  const remoteAfterIntRecover = mock.getBranchFiles('main');
  assert.ok(remoteAfterIntRecover[`data/groups/${intGid}/meta.json`]);
  assert.equal(
    Object.keys(remoteAfterIntRecover).filter((k) => k.startsWith(`data/groups/${cGid}/`)).length,
    0,
    'interrupted overwrite_remote must still delete all remote-only files on restart',
  );
  svcInt2.dispose();

  // 6. overwrite_local replaces local data atomically with remote snapshot and clears conflict
  const dirOverLocal = mkDir('overwrite-local');
  const seedOL = new NodeHubService({ dataDir: dirOverLocal, env: {} });
  await seedOL.run((hub) => hub.createGroup({ name: '将被远端覆盖的本地群', trackTitle: '主线一', goal: '验证以远端覆盖本地' }));
  seedOL.dispose();

  const svcOL = new NodeHubService({ dataDir: dirOverLocal, env });
  const olStart = await svcOL.startupSync();
  assert.equal(olStart.conflict, true);
  const olRes = await svcOL.resolveSyncConflict({ action: 'overwrite_local', snapshotToken: olStart.summary.snapshotToken });
  assert.equal(olRes.ok, true);
  assert.equal(olRes.status.mode, 'github_backup');
  assert.equal(olRes.status.conflict, null);
  const localGroupsAfterOL = svcOL.hub().listGroups();
  assert.equal(localGroupsAfterOL.length, 1);
  assert.equal(localGroupsAfterOL[0].id, intGid);
  svcOL.dispose();
});

test('Sync conflict races: overwrite_local blocks concurrent writes & re-verifies local snapshot; overwrite_remote enforces expectedHead CAS', async (t) => {
  const { NodeHubService } = await import(pathToFileURL(path.join(__dirname, '..', 'src', 'node-service.js')).href);
  const mock = createMockGitHub({ mode: 'zero-commit', isPrivate: true });
  await new Promise((resolve) => mock.server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${mock.server.address().port}`;
  const dirs = [];
  const mkDir = (tag) => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), `aah-race-${tag}-`));
    dirs.push(d);
    return d;
  };
  t.after(async () => {
    await new Promise((resolve) => mock.server.close(resolve));
    for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
  });
  const env = {
    GITHUB_SYNC_REPO: 'tester/private-data',
    GITHUB_SYNC_BRANCH: 'main',
    GITHUB_TOKEN: 'test-pat-123456',
    GITHUB_API_ORIGIN: origin,
  };

  // Seed remote with one group
  const dirSeed = mkDir('seed');
  const seed = new NodeHubService({ dataDir: dirSeed, env });
  await seed.startupSync();
  const grp = await seed.run((h) => h.createGroup({ name: '并发竞态测试群', trackTitle: '主线一', goal: '验证同步安全' }));
  const gid = grp.meta.id;
  await seed.push({ manual: true });
  seed.dispose();

  async function makeConflictingInstance(tag) {
    const dir = mkDir(tag);
    fs.cpSync(path.join(dirSeed, 'groups'), path.join(dir, 'groups'), { recursive: true });
    const prep = new NodeHubService({ dataDir: dir, env: {} });
    await prep.run((h) => h.sendMessage(gid, { memberId: 'owner', type: 'chat', content: `${tag}:local-diverged` }));
    prep.dispose();
    const svc = new NodeHubService({ dataDir: dir, env });
    const snap = await svc.inspectSyncConflict();
    assert.equal(snap.conflict, true);
    return { dir, svc, token: snap.summary.snapshotToken };
  }

  // Case 1a: Concurrent service.run() write during overwrite_local MUST be rejected with 409 (never accepted then wiped!)
  {
    const { svc, token } = await makeConflictingInstance('ol-block-run');
    let injected = false;
    let runError = null;
    const origRead = svc.github.readFile.bind(svc.github);
    svc.github.readFile = async (sha) => {
      if (!injected) {
        injected = true;
        assert.notEqual(svc.restoring, null, 'overwrite_local must mark service.restoring active');
        try {
          await svc.run((h) => h.sendMessage(gid, { memberId: 'owner', type: 'chat', content: 'should-be-blocked-during-restore' }));
        } catch (err) {
          runError = err;
        }
      }
      return origRead(sha);
    };
    const res = await svc.resolveSyncConflict({ action: 'overwrite_local', snapshotToken: token });
    assert.equal(res.ok, true);
    assert.ok(runError && runError.status === 409, 'Concurrent write during overwrite_local must be rejected with HTTP 409');
    svc.dispose();
  }

  // Case 1b: Even if local disk mutates directly mid-download (bypassing run()), pre-commit re-check aborts with 409 snapshot_stale!
  {
    const { svc, token } = await makeConflictingInstance('ol-disk-drift');
    let injected = false;
    const origRead = svc.github.readFile.bind(svc.github);
    svc.github.readFile = async (sha) => {
      if (!injected) {
        injected = true;
        svc.hub().sendMessage(gid, { memberId: 'owner', type: 'chat', content: 'direct-disk-write-during-download' });
      }
      return origRead(sha);
    };
    await assert.rejects(
      () => svc.resolveSyncConflict({ action: 'overwrite_local', snapshotToken: token }),
      (err) => err.status === 409 && err.code === 'snapshot_stale' && Boolean(err.conflict?.snapshotToken),
    );
    assert.ok(
      svc.hub().getGroup(gid).messages.some((m) => m.content === 'direct-disk-write-during-download'),
      'Pre-commit snapshot check must abort swap and preserve newly written local message',
    );
    svc.dispose();
  }

  // Case 2: Concurrent remote push after snapshot confirmation MUST fail overwrite_remote with 409 snapshot_stale & preserve peer message!
  {
    const { svc, token } = await makeConflictingInstance('or-stale-head');
    const peer = new NodeHubService({ dataDir: mkDir('or-peer'), env });
    await peer.startupSync();
    let injectedPeer = false;
    const origPush = svc.github.pushFiles.bind(svc.github);
    svc.github.pushFiles = async (files, opts) => {
      if (!injectedPeer) {
        injectedPeer = true;
        await peer.run((h) => h.sendMessage(gid, { memberId: 'owner', type: 'chat', content: 'peer-message-after-confirm' }));
        const peerPush = await peer.push({ manual: true });
        assert.ok(!peerPush.error);
      }
      return origPush(files, opts);
    };
    await assert.rejects(
      () => svc.resolveSyncConflict({ action: 'overwrite_remote', snapshotToken: token }),
      (err) => err.status === 409 && err.code === 'snapshot_stale' && Boolean(err.conflict?.snapshotToken),
    );
    const remoteMsgs = mock.getBranchFiles('main')[`data/groups/${gid}/messages.json`].toString('utf8');
    assert.ok(remoteMsgs.includes('peer-message-after-confirm'), 'Peer commit must NOT be overwritten by stale confirmation');
    assert.equal((await svc.status()).baselineVerified, false, 'Aborted overwrite_remote must keep baselineVerified=false');
    peer.dispose();
    svc.dispose();
  }

  // Case 3: Single-batch overwrite_remote commit succeeds on remote, HTTP ACK lost -> restart reconciles identical baseline cleanly!
  {
    const { dir, svc, token } = await makeConflictingInstance('or-ack-lost');
    let hit = false;
    const origPush = svc.github.pushFiles.bind(svc.github);
    svc.github.pushFiles = async (files, opts) => {
      const result = await origPush(files, opts);
      if (!hit) {
        hit = true;
        throw new Error('commit accepted on GitHub but HTTP response lost');
      }
      return result;
    };
    const attempt = await svc.resolveSyncConflict({ action: 'overwrite_remote', snapshotToken: token });
    assert.equal(attempt.ok, false);
    svc.dispose();

    const reboot = new NodeHubService({ dataDir: dir, env });
    await reboot.startupSync();
    const res = await reboot.push({ manual: true });
    assert.ok(!res.error, 'Lost-ACK identical snapshot should reconcile cleanly without deadlock');
    assert.equal(res.reconciledIdentical, true);
    const st = await reboot.status();
    assert.equal(st.mode, 'github_backup');
    assert.equal(st.pending, 0);
    assert.equal(reboot.strictExpectedHead, undefined);
    // Subsequent pull & push work normally
    assert.equal((await reboot.pull()).restored, true);
    reboot.dispose();
  }

  // Case 4: Multi-batch overwrite_remote interrupted -> peer pushes new commit -> restart transitions into recoverable conflict_paused!
  {
    const dir = mkDir('or-multibatch-diverged');
    fs.cpSync(path.join(dirSeed, 'groups'), path.join(dir, 'groups'), { recursive: true });
    const prep = new NodeHubService({ dataDir: dir, env: {} });
    await prep.run((h) => h.sendMessage(gid, { memberId: 'owner', type: 'chat', content: 'multi-batch-local-change' }));
    for (let i = 0; i < 20; i++) {
      fs.writeFileSync(path.join(dir, 'groups', gid, `extra-${String(i).padStart(2, '0')}.txt`), `payload-${i}`);
    }
    prep.dispose();

    const svc = new NodeHubService({ dataDir: dir, env });
    const snap = await svc.startupSync();
    assert.equal(snap.conflict, true);

    // Let batch 1 succeed on remote, drop network before batch 2
    let pushCount = 0;
    const origPush = svc.github.pushFiles.bind(svc.github);
    svc.github.pushFiles = async (files, opts) => {
      pushCount += 1;
      if (pushCount === 2) throw new Error('network dropped before batch 2');
      return origPush(files, opts);
    };
    const mid = await svc.resolveSyncConflict({ action: 'overwrite_remote', snapshotToken: snap.summary.snapshotToken });
    assert.equal(mid.ok, false);
    assert.equal(pushCount, 2);
    svc.dispose();

    // Peer pushes a new commit after batch 1
    const peer = new NodeHubService({ dataDir: mkDir('or-multibatch-peer'), env });
    await peer.startupSync();
    await peer.run((h) => h.sendMessage(gid, { memberId: 'owner', type: 'chat', content: 'peer-commit-mid-resume' }));
    assert.ok(!(await peer.push({ manual: true })).error);
    peer.dispose();

    // Original instance restarts and tries to resume -> MUST preserve peer commit AND expose recoverable conflict!
    const reboot = new NodeHubService({ dataDir: dir, env });
    const start = await reboot.startupSync();
    assert.equal(start.preservedPending, true);
    const resumeRes = await reboot.push({ manual: true });
    assert.equal(resumeRes.code, 'remote_head_changed');
    assert.ok(mock.getBranchFiles('main')[`data/groups/${gid}/messages.json`].toString('utf8').includes('peer-commit-mid-resume'));

    const st = await reboot.status();
    assert.equal(st.mode, 'conflict_paused');
    assert.equal(st.baselineVerified, false);
    assert.equal(st.pending, 0);
    assert.equal(reboot.strictExpectedHead, undefined);
    const inspected = await reboot.inspectSyncConflict();
    assert.equal(inspected.conflict, true);
    assert.ok(inspected.summary?.snapshotToken);

    // keep_local_paused works (no "当前没有待处理冲突" dead-end!), and overwrite_local with fresh snapshotToken recovers cleanly!
    const paused = await reboot.resolveSyncConflict({ action: 'keep_local_paused' });
    assert.equal(paused.ok, true);
    assert.equal(paused.status.pausedByUser, true);

    // Even after another restart, conflict remains safely paused until owner explicitly confirms!
    reboot.dispose();
    const reboot2 = new NodeHubService({ dataDir: dir, env });
    await reboot2.startupSync();
    const inspected2 = await reboot2.inspectSyncConflict();
    assert.equal(inspected2.conflict, true);
    const recovered = await reboot2.resolveSyncConflict({ action: 'overwrite_local', snapshotToken: inspected2.summary.snapshotToken });
    assert.equal(recovered.ok, true);
    assert.equal(recovered.status.mode, 'github_backup');
    assert.ok(reboot2.hub().getGroup(gid).messages.some((m) => m.content === 'peer-commit-mid-resume'));
    reboot2.dispose();
  }

  // Case 5: Read-only inspectSyncConflict() MUST preserve user pause & perform ZERO writes/restores across ALL 3 edge states:
  //         (a) remote became empty (deleted last group), (b) local became empty, (c) both sides became identical!
  {
    // 5a. Multi-batch overwrite interrupted -> peer deletes last group -> resume enters conflict -> user pauses -> refresh summary MUST NOT unpause or resurrect remote group!
    const dirA = mkDir('pause-refresh-remote-empty');
    fs.cpSync(path.join(dirSeed, 'groups'), path.join(dirA, 'groups'), { recursive: true });
    const prepA = new NodeHubService({ dataDir: dirA, env: {} });
    await prepA.run((h) => h.sendMessage(gid, { memberId: 'owner', type: 'chat', content: 'local-before-empty' }));
    for (let i = 0; i < 16; i++) {
      fs.writeFileSync(path.join(dirA, 'groups', gid, `pad-${String(i).padStart(2, '0')}.txt`), `p-${i}`);
    }
    prepA.dispose();

    const svcA = new NodeHubService({ dataDir: dirA, env });
    const snapA = await svcA.startupSync();
    assert.equal(snapA.conflict, true);
    let cA = 0;
    const origPushA = svcA.github.pushFiles.bind(svcA.github);
    svcA.github.pushFiles = async (files, opts) => {
      if (++cA === 2) throw new Error('drop before batch 2');
      return origPushA(files, opts);
    };
    assert.equal((await svcA.resolveSyncConflict({ action: 'overwrite_remote', snapshotToken: snapA.summary.snapshotToken })).ok, false);
    svcA.dispose();

    // Peer deletes the last group on remote -> remote is now a valid committed empty snapshot!
    const peerDel = new NodeHubService({ dataDir: mkDir('peer-del-last'), env });
    await peerDel.startupSync();
    await peerDel.run((h) => h.deleteGroup(gid));
    assert.ok(!(await peerDel.push({ manual: true })).error);
    peerDel.dispose();

    const rebootA = new NodeHubService({ dataDir: dirA, env });
    await rebootA.startupSync();
    const resA = await rebootA.push({ manual: true });
    assert.equal(resA.code, 'remote_head_changed');
    assert.equal((await rebootA.resolveSyncConflict({ action: 'keep_local_paused' })).status.pausedByUser, true);

    const writesBeforeA = mock.getWriteAttempts();
    const refreshA = await rebootA.inspectSyncConflict();
    await new Promise((r) => setTimeout(r, 700));
    assert.equal(refreshA.status.pausedByUser, true, 'Refresh must keep pausedByUser=true when remote is empty');
    assert.equal(refreshA.status.mode, 'conflict_paused');
    assert.equal(refreshA.status.baselineVerified, false);
    assert.equal(refreshA.status.pending, 0);
    assert.equal(refreshA.conflict, true);
    assert.equal(mock.getWriteAttempts(), writesBeforeA, 'Refresh must perform ZERO remote writes');
    assert.equal(Boolean(mock.getBranchFiles('main')[`data/groups/${gid}/meta.json`]), false, 'Deleted remote group must NOT be resurrected');

    // Restart while paused + remote empty -> STILL paused with zero writes; explicit overwrite_local accepts empty remote cleanly!
    rebootA.dispose();
    const rebootA2 = new NodeHubService({ dataDir: dirA, env });
    assert.equal((await rebootA2.startupSync()).pausedByUser, true);
    const refreshA2 = await rebootA2.inspectSyncConflict();
    assert.equal(refreshA2.status.pausedByUser, true);
    assert.equal(mock.getWriteAttempts(), writesBeforeA);
    const acceptEmpty = await rebootA2.resolveSyncConflict({ action: 'overwrite_local', snapshotToken: refreshA2.summary.snapshotToken });
    assert.equal(acceptEmpty.ok, true);
    assert.equal(acceptEmpty.emptyRemote, true);
    assert.equal(rebootA2.hub().listGroups().length, 0);
    rebootA2.dispose();

    // Re-seed remote with a group for 5b & 5c
    const reseed = new NodeHubService({ dataDir: mkDir('reseed-5bc'), env });
    await reseed.startupSync();
    const g2 = await reseed.run((h) => h.createGroup({ name: '暂停刷新验证群', trackTitle: '主线一', goal: '验证本地空与双端一致' }));
    const g2Id = g2.meta.id;
    assert.ok(!(await reseed.push({ manual: true })).error);
    const reseedDir = reseed.dataDir;
    reseed.dispose();

    // 5b. Local becomes empty while user is paused -> refresh MUST NOT auto-restore remote data or unpause!
    const dirB = mkDir('pause-refresh-local-empty');
    const seedB = new NodeHubService({ dataDir: dirB, env: {} });
    await seedB.run((h) => h.createGroup({ name: '将被删除的本地群', trackTitle: '主线一', goal: '制造初始冲突' }));
    seedB.dispose();
    const svcB = new NodeHubService({ dataDir: dirB, env });
    assert.equal((await svcB.startupSync()).conflict, true);
    assert.equal((await svcB.resolveSyncConflict({ action: 'keep_local_paused' })).status.pausedByUser, true);
    // Delete all local groups while paused
    for (const lg of svcB.hub().listGroups()) await svcB.run((h) => h.deleteGroup(lg.id));
    assert.equal(svcB.hub().listGroups().length, 0);
    const writesBeforeB = mock.getWriteAttempts();
    const refreshB = await svcB.inspectSyncConflict();
    assert.equal(refreshB.status.pausedByUser, true, 'Refresh must keep pausedByUser=true when local is empty');
    assert.equal(refreshB.status.mode, 'conflict_paused');
    assert.equal(refreshB.status.baselineVerified, false);
    assert.equal(refreshB.conflict, true);
    assert.equal(svcB.hub().listGroups().length, 0, 'Refresh must NOT silently restore remote data into empty local dir');
    assert.equal(mock.getWriteAttempts(), writesBeforeB);
    svcB.dispose();

    // 5c. Both sides become identical while user is paused -> refresh MUST keep pausedByUser=true with zero writes!
    const dirC = mkDir('pause-refresh-identical');
    const seedC = new NodeHubService({ dataDir: dirC, env: {} });
    await seedC.run((h) => h.createGroup({ name: '临时差异群', trackTitle: '主线一', goal: '制造初始冲突' }));
    seedC.dispose();
    const svcC = new NodeHubService({ dataDir: dirC, env });
    assert.equal((await svcC.startupSync()).conflict, true);
    assert.equal((await svcC.resolveSyncConflict({ action: 'keep_local_paused' })).status.pausedByUser, true);
    // Replace local groups/ with exact remote contents so both sides are now byte-for-byte identical while paused
    fs.rmSync(path.join(dirC, 'groups'), { recursive: true, force: true });
    fs.cpSync(path.join(reseedDir, 'groups'), path.join(dirC, 'groups'), { recursive: true });
    const writesBeforeC = mock.getWriteAttempts();
    const refreshC = await svcC.inspectSyncConflict();
    assert.equal(refreshC.status.pausedByUser, true, 'Refresh must keep pausedByUser=true even when both sides match');
    assert.equal(refreshC.status.mode, 'conflict_paused');
    assert.equal(refreshC.status.baselineVerified, false);
    assert.equal(refreshC.conflict, true);
    assert.equal(refreshC.summary.diff.identical, true);
    assert.equal(mock.getWriteAttempts(), writesBeforeC, 'Refresh must perform ZERO remote writes when identical');
    // Explicit user confirmation later resumes cleanly with 0 extra commits!
    const resumeC = await svcC.resolveSyncConflict({ action: 'overwrite_remote', snapshotToken: refreshC.summary.snapshotToken });
    assert.equal(resumeC.ok, true);
    assert.equal(resumeC.status.mode, 'github_backup');
    assert.equal(resumeC.status.pausedByUser, false);
    assert.equal(mock.getWriteAttempts(), writesBeforeC, 'Confirming already-identical snapshot needs 0 remote writes');
    assert.equal(svcC.hub().listGroups()[0].id, g2Id);
    svcC.dispose();
  }
});
