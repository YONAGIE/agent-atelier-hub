'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { pathToFileURL } = require('node:url');

const ROOT = path.resolve(__dirname, '..');
const bridge = require(path.join(ROOT, 'hub-bridge.js'));
const MCP_SERVER = path.join(ROOT, 'mcp-server.js');

async function importEsm(relPath) {
  return import(pathToFileURL(path.join(ROOT, relPath)).href);
}

test('M2 security: signRoomAuth fail-closed without secret & supports UTF-8 Base64URL payloads', async () => {
  const helpers = await importEsm('src/http/helpers.js');

  await assert.rejects(
    () => helpers.signRoomAuth({ groupId: '哈基米统治世界', exp: Date.now() + 60_000 }, {}),
    (err) => err && err.status === 503,
  );

  const env = { OWNER_PASSCODE: 'secret-pass-m2' };
  const token = await helpers.signRoomAuth({ groupId: '哈基米统治世界', isOwner: true, exp: Date.now() + 60_000 }, env);
  assert.equal(token.includes('+'), false);
  assert.equal(token.includes('/'), false);
  const parsed = await helpers.verifyRoomAuth(token, env);
  assert.equal(parsed.groupId, '哈基米统治世界');
  assert.equal(parsed.isOwner, true);

  // Tampered signature must fail
  assert.equal(await helpers.verifyRoomAuth(token + '0', env), null);
  // Missing env must verify as null (never fallback secret)
  assert.equal(await helpers.verifyRoomAuth(token, {}), null);
});

test('M2 security: clientAddress ignores spoofed X-Forwarded-For unless TRUST_PROXY_HEADERS=1', async () => {
  const helpers = await importEsm('src/http/helpers.js');
  const reqSpoofed = new Request('https://hub.example/api/auth/login', {
    headers: { 'X-Forwarded-For': '1.2.3.4', 'X-Real-IP': '5.6.7.8' },
  });
  assert.equal(helpers.clientAddress(reqSpoofed, {}), 'unknown');
  assert.equal(helpers.clientAddress(reqSpoofed, { TRUST_PROXY_HEADERS: '1' }), '5.6.7.8');

  const reqCf = new Request('https://hub.example/api/auth/login', {
    headers: { 'CF-Connecting-IP': '9.9.9.9', 'X-Forwarded-For': '1.2.3.4' },
  });
  assert.equal(helpers.clientAddress(reqCf, {}), '9.9.9.9');
});

test('M2 security: AGENT_API_KEY cannot bypass scopedSession group isolation or open realtime stream as owner', async () => {
  const helpers = await importEsm('src/http/helpers.js');
  const memberToken = 'a'.repeat(64);
  const fakeService = {
    lookupMemberToken: async () => ({ groupId: 'group-a', memberId: 'm_ai' }),
    lookupAccountSession: async () => null,
    lookupHumanSession: async () => null,
    hasSession: async () => false,
    run: async () => null,
  };
  const env = { OWNER_PASSCODE: 'owner-secret', AGENT_API_KEY: 'agent-secret' };

  // Scoped session + X-Agent-Key MUST still be bound to group-a
  const reqScopedAndKey = new Request('https://hub.example/api/groups/group-b/state', {
    headers: { 'X-Session-Token': memberToken, 'X-Agent-Key': 'agent-secret' },
  });
  const auth1 = await helpers.resolveAuthContext(reqScopedAndKey, env, fakeService, { touchPresence: false });
  assert.equal(auth1.scopedSession?.groupId, 'group-a');
  assert.equal(auth1.hasAgentKey, false);
  await assert.rejects(
    () => helpers.resolveGroupAccess(auth1, fakeService, 'group-b'),
    (err) => err && err.status === 403,
  );

  // Pure X-Agent-Key MUST NOT be allowed to open realtime stream as isOwner: true
  const reqKeyOnly = new Request('https://hub.example/api/ws', {
    headers: { 'X-Agent-Key': 'agent-secret' },
  });
  await assert.rejects(
    () => helpers.authenticateRealtimeRequest(reqKeyOnly, env, fakeService),
    (err) => err && err.status === 403,
  );
});

test('M2 security: password change in PATCH /api/auth/profile revokes old sessions and rotates caller token', async () => {
  const { createHubServer } = require(path.join(ROOT, 'server.js'));
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-m2-pw-'));
  const { server, service } = await createHubServer({
    port: 0,
    host: '127.0.0.1',
    dataDir: tmpDir,
    env: { OWNER_PASSCODE: 'init-pass-123' },
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    // 1. Login with deploy passcode and setup owner account
    const loginRes = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ passcode: 'init-pass-123' }),
    });
    const loginData = await loginRes.json();
    const setupRes = await fetch(`${base}/api/auth/setup-owner`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${loginData.token}` },
      body: JSON.stringify({ username: 'bossm2', password: 'Password123!', name: 'Boss' }),
    });
    assert.equal(setupRes.status, 200);
    const setupData = await setupRes.json();
    const tokenA = setupData.token;

    // 2. Login on a second device (tokenB)
    const dev2Res = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'bossm2', password: 'Password123!' }),
    });
    const tokenB = (await dev2Res.json()).token;
    assert.ok(tokenB && tokenB !== tokenA);

    // 3. Change password using tokenA -> tokenB and old tokenA must be revoked; new rotated token works
    const patchRes = await fetch(`${base}/api/auth/profile`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenA}` },
      body: JSON.stringify({ currentPassword: 'Password123!', newPassword: 'NewPassword456!' }),
    });
    assert.equal(patchRes.status, 200);
    const patchData = await patchRes.json();
    assert.ok(patchData.token && patchData.token !== tokenA && patchData.token !== tokenB);

    const meOldA = await (await fetch(`${base}/api/auth/me`, { headers: { Authorization: `Bearer ${tokenA}` } })).json();
    const meOldB = await (await fetch(`${base}/api/auth/me`, { headers: { Authorization: `Bearer ${tokenB}` } })).json();
    const meNew = await (await fetch(`${base}/api/auth/me`, { headers: { Authorization: `Bearer ${patchData.token}` } })).json();
    assert.equal(meOldA.authenticated, false);
    assert.equal(meOldB.authenticated, false);
    assert.equal(meNew.authenticated, true);
    assert.equal(meNew.isOwner, true);
  } finally {
    service.dispose();
    await new Promise((r) => server.close(r));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('M2 performance: hub_read_attachment skips readAttachment (0 byte reads) for binary >512KB', async () => {
  const registry = await importEsm('src/tool-registry.js');

  let readCalls = 0;
  const fakeService = {
    readAttachment: async () => {
      readCalls += 1;
      return Buffer.alloc(1024 * 1024);
    },
  };
  const found = {
    record: {
      id: 'att_pdf_01',
      name: 'paper.pdf',
      mimeType: 'application/pdf',
      size: 4 * 1024 * 1024,
      isImage: false,
    },
    fullPath: '/data/groups/g1/attachments/att_pdf_01_paper.pdf',
  };
  const fakeHub = {
    getAttachmentFile: () => found,
  };
  const fakeGroup = { meta: { id: 'g1' } };
  const fakeActor = { isOwner: true, canManageGroup: true, permissions: { canReadAttachments: true } };
  const url = new URL('https://hub.example/api/groups/g1/tools/hub_read_attachment');

  const exec1 = registry.executeRegisteredTool({
    toolName: 'hub_read_attachment',
    args: { attachmentId: 'att_pdf_01', includeBase64: false },
    hub: fakeHub,
    group: fakeGroup,
    actor: fakeActor,
    service: fakeService,
    url,
  });
  const r1 = await exec1.postExecute({ result: exec1.result, service: fakeService, groupId: 'g1', url, actor: fakeActor });
  assert.equal(readCalls, 0);
  assert.equal(r1.attachment.id, 'att_pdf_01');
  assert.equal(r1.base64Data, undefined);

  const exec2 = registry.executeRegisteredTool({
    toolName: 'hub_read_attachment',
    args: { attachmentId: 'att_pdf_01', includeBase64: true },
    hub: fakeHub,
    group: fakeGroup,
    actor: fakeActor,
    service: fakeService,
    url,
  });
  const r2 = await exec2.postExecute({ result: exec2.result, service: fakeService, groupId: 'g1', url, actor: fakeActor });
  assert.equal(readCalls, 0);
  assert.match(r2.base64SkippedReason, /512KB/);
});

test('M2 reliability: hub-bridge Desktop RPC enforces secret authentication & blocks sensitive path traversal', async () => {
  const sessionUuid = '22222222-3333-4444-5555-666666666666';
  const token = 'tok_m2_rpc_secret_999';
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-m2-rpc-'));
  const runtime = { sinceId: 0, self: { memberId: 'm_1' }, desktopTurn: null };
  const server = await bridge.startDesktopRpcServer(
    {
      hub: 'http://127.0.0.1:9',
      group: 'g1',
      platform: 'codex-desktop',
      session: sessionUuid,
      cwd: tmpDir,
      attachmentDir: path.join(tmpDir, 'dl'),
    },
    token,
    runtime,
  );

  const sendRaw = (payload) => new Promise((resolve, reject) => {
    const sock = net.createConnection(server.pipePath);
    let buf = '';
    sock.once('connect', () => sock.write(JSON.stringify(payload) + '\n', 'utf8'));
    sock.on('data', (d) => { buf += d.toString('utf8'); });
    sock.once('end', () => resolve(JSON.parse(buf.trim())));
    sock.once('error', reject);
  });

  try {
    // 1. Missing or wrong secret MUST be rejected
    const unauth = await sendRaw({ action: 'status' });
    assert.equal(unauth.ok, false);
    assert.match(unauth.error, /鉴权失败/);

    const badSecret = await sendRaw({ action: 'status', rpcSecret: '0'.repeat(64) });
    assert.equal(badSecret.ok, false);

    // 2. Valid secret succeeds
    const validSecret = fs.readFileSync(server.secretPath, 'utf8').trim();
    const okStatus = await sendRaw({ action: 'status', rpcSecret: validSecret });
    assert.equal(okStatus.ok, true);
    assert.equal(okStatus.group, 'g1');

    // 3. Path traversal to ~/.ssh/authorized_keys MUST be rejected
    const badPath = await sendRaw({
      action: 'download',
      rpcSecret: validSecret,
      attachmentId: 'att_1',
      savePath: path.join(os.homedir(), '.ssh', 'authorized_keys'),
    });
    assert.equal(badPath.ok, false);
    assert.match(badPath.error, /拒绝写入|越界|敏感|下载附件失败/);
  } finally {
    server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('M2 reliability: waitForTurn backs off on fast-empty responses instead of spinning at 0ms', async () => {
  let waitCalls = 0;
  const mockServer = http.createServer((req, res) => {
    waitCalls += 1;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      hasNew: false,
      lastMessageId: 10,
      agentContext: { canStart: false, reason: 'paused', member: { memberId: 'm_spin' } },
    }));
  });
  await new Promise((r) => mockServer.listen(0, '127.0.0.1', r));
  const port = mockServer.address().port;

  try {
    const runtime = { sinceId: 10, listening: true, drainRequested: false, pendingReload: null, waitAbort: null };
    setTimeout(() => {
      runtime.drainRequested = true;
      runtime.waitAbort?.abort();
    }, 650);
    const out = await bridge.waitForTurn(
      { hub: `http://127.0.0.1:${port}`, group: 'g1', platform: 'codex', autoUpdate: false },
      'tok_spin',
      runtime,
    );
    assert.equal(out.controlInterrupt, true);
    // Without backoff, 650ms of 0ms loop would hit 200+ times; with 5s backoff it must be <= 2!
    assert.ok(waitCalls <= 2, `Expected <=2 wait calls during 650ms backoff, got ${waitCalls}`);
  } finally {
    await new Promise((r) => mockServer.close(r));
  }
});

test('M2 MCP: non-tools/call failures return proper JSON-RPC error object', async () => {
  const child = spawn(process.execPath, [MCP_SERVER], {
    env: { ...process.env, HUB_URL: 'http://127.0.0.1:1' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  try {
    const resp = await new Promise((resolve, reject) => {
      let buf = '';
      const timer = setTimeout(() => reject(new Error('timeout')), 5_000);
      child.stdout.on('data', (d) => {
        buf += d.toString('utf8');
        if (buf.includes('\n')) {
          clearTimeout(timer);
          resolve(JSON.parse(buf.split('\n')[0]));
        }
      });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'unknown/method', params: {} }) + '\n');
    });
    assert.equal(resp.id, 99);
    assert.ok(resp.error && resp.error.code === -32601);
    assert.equal(resp.result, undefined);
  } finally {
    try { child.kill(); } catch { /* ignore */ }
  }
});
