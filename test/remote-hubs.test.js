'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function createJsonClient(baseUrl, authHeaders = {}) {
  return async (urlPath, opts = {}) => {
    const res = await fetch(`${baseUrl}${urlPath}`, {
      ...opts,
      headers: {
        'Content-Type': 'application/json',
        ...authHeaders,
        ...(opts.headers || {}),
      },
    });
    const text = await res.text();
    let data = {};
    try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text }; }
    return { status: res.status, headers: res.headers, data };
  };
}

async function startTestServer(dataDir, ownerPasscode) {
  const { createHubServer } = require('../server.js');
  const { server, service } = await createHubServer({
    dataDir,
    env: { OWNER_PASSCODE: ownerPasscode },
    host: '127.0.0.1',
    port: 0,
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  return {
    baseUrl,
    service,
    close: async () => {
      service.dispose();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

test('Hybrid local workspace: connect remote Hub, aggregate groups, enforce SSRF allowlist & immediate revocation', async () => {
  const remoteDir = fs.mkdtempSync(path.join(os.tmpdir(), 'atelier-remote-online-'));
  const localDir = fs.mkdtempSync(path.join(os.tmpdir(), 'atelier-local-hybrid-'));
  const remoteSrv = await startTestServer(remoteDir, 'remote-owner-pass-2026');
  const localSrv = await startTestServer(localDir, 'local-owner-pass-2026');

  try {
    // 1. Setup Remote (Online) Hub with owner account, group, and invited member Xiaoming
    const remoteAnon = createJsonClient(remoteSrv.baseUrl);
    const remoteOwnerLogin = await remoteAnon('/api/auth/login', {
      method: 'POST', body: JSON.stringify({ passcode: 'remote-owner-pass-2026' }),
    });
    const remoteOwnerApi = createJsonClient(remoteSrv.baseUrl, { Authorization: `Bearer ${remoteOwnerLogin.data.token}` });
    const remoteGroup = (await remoteOwnerApi('/api/groups', {
      method: 'POST', body: JSON.stringify({ name: '群主线上主群' }),
    })).data.meta.id;
    const cardCode = (await remoteOwnerApi(`/api/groups/${encodeURIComponent(remoteGroup)}/human-invite-cards`, {
      method: 'POST', body: JSON.stringify({ isGroupAdmin: false }),
    })).data.card.code;

    const xiaomingPassword = 'XiaomingSecretPassword#99';
    const xmReg = await remoteAnon('/api/human-invites/redeem', {
      method: 'POST',
      body: JSON.stringify({
        code: cardCode,
        mode: 'register',
        username: 'xiaoming',
        password: xiaomingPassword,
        name: '小明',
        remark: '线上受邀成员',
      }),
    });
    assert.equal(xmReg.status, 201);
    const xmMemberId = xmReg.data.member.memberId;

    // 2. Setup Local Hub (Xiaoming's own PC) with his own local group
    const localAnon = createJsonClient(localSrv.baseUrl);
    const localOwnerLogin = await localAnon('/api/auth/login', {
      method: 'POST', body: JSON.stringify({ passcode: 'local-owner-pass-2026' }),
    });
    const localOwnerApi = createJsonClient(localSrv.baseUrl, { Authorization: `Bearer ${localOwnerLogin.data.token}` });
    const localGroup = (await localOwnerApi('/api/groups', {
      method: 'POST', body: JSON.stringify({ name: '小明本地私有群' }),
    })).data.meta.id;

    // 3. Connect Xiaoming's Local Hub to the Remote Hub using his account + password
    const connected = await localOwnerApi('/api/remotes/connect', {
      method: 'POST',
      body: JSON.stringify({
        origin: remoteSrv.baseUrl,
        username: 'xiaoming',
        password: xiaomingPassword,
        label: '老板线上站',
      }),
    });
    assert.equal(connected.status, 201);
    const remoteId = connected.data.remote.id;
    assert.equal(connected.data.remote.token, undefined, 'Remote session token must never be exposed back to browser');

    // Verify .hub-remotes.json NEVER stores raw password
    const remotesRaw = fs.readFileSync(path.join(localDir, '.hub-remotes.json'), 'utf8');
    assert.ok(!remotesRaw.includes(xiaomingPassword), 'Raw remote password must never be stored on disk');

    // 4. Local Hub seamlessly lists and interacts with BOTH local group & remote group
    const localGroupsRes = await localOwnerApi('/api/groups');
    assert.deepEqual(localGroupsRes.data.groups.map((g) => g.id), [localGroup]);

    const remoteGroupsRes = await localOwnerApi(`/api/remotes/${encodeURIComponent(remoteId)}/api/groups`);
    assert.equal(remoteGroupsRes.status, 200);
    assert.deepEqual(remoteGroupsRes.data.groups.map((g) => g.id), [remoteGroup]);

    // Send message to remote group via local hybrid proxy
    const remoteSend = await localOwnerApi(`/api/remotes/${encodeURIComponent(remoteId)}/api/groups/${encodeURIComponent(remoteGroup)}/messages`, {
      method: 'POST',
      body: JSON.stringify({ type: 'chat', content: '从本地混合工作台无缝发言' }),
    });
    assert.equal(remoteSend.status, 201);
    assert.equal(remoteSend.data.message.senderName, '小明');

    // 5. Security red lines: SSRF / metadata host / redirect refusal / non-allowlisted endpoints & path traversal
    assert.equal((await localOwnerApi(`/api/remotes/${encodeURIComponent(remoteId)}/api/sync`, { method: 'POST', body: '{}' })).status, 403);
    assert.equal((await localOwnerApi(`/api/remotes/${encodeURIComponent(remoteId)}/api/groups/..%2Fauth%2Fme`)).status, 403);
    assert.equal((await localOwnerApi('/api/remotes/rem_nonexistent/api/groups')).status, 404);
    assert.equal((await localOwnerApi('/api/remotes/connect', {
      method: 'POST',
      body: JSON.stringify({ origin: localSrv.baseUrl, username: 'xiaoming', password: 'abc' }),
    })).status, 400, 'Must reject connecting local Hub to itself');
    assert.equal((await localOwnerApi('/api/remotes/connect', {
      method: 'POST',
      body: JSON.stringify({ origin: 'http://169.254.169.254', username: 'xiaoming', password: 'abc' }),
    })).status, 400, 'Must block link-local / cloud metadata addresses');

    // Redirect refusal test: spin up a mock server returning 302 on /api/auth/login
    const http = require('node:http');
    const redirSrv = http.createServer((req, res) => {
      res.writeHead(302, { Location: 'http://127.0.0.1:9/steal' });
      res.end();
    });
    await new Promise((r) => redirSrv.listen(0, '127.0.0.1', r));
    try {
      const redirOrigin = `http://127.0.0.1:${redirSrv.address().port}`;
      const redirTry = await localOwnerApi('/api/remotes/connect', {
        method: 'POST',
        body: JSON.stringify({ origin: redirOrigin, username: 'xiaoming', password: 'abc' }),
      });
      assert.equal(redirTry.status, 502, 'Must refuse automatic redirect when connecting remote Hub');
    } finally {
      await new Promise((r) => redirSrv.close(r));
    }

    // 5b. DNS resolved IP validation (anti-DNS-rebinding & metadata IP blocking)
    const origLookup = localSrv.service.remotes.lookupFn;
    try {
      localSrv.service.remotes.lookupFn = async (host) => {
        if (host === 'meta-rebind.example') return [{ address: '169.254.169.254', family: 4 }];
        if (host === 'loop-rebind.example') return [{ address: '127.0.0.1', family: 4 }];
        return origLookup(host, { all: true, verbatim: true });
      };
      const metaDnsTry = await localOwnerApi('/api/remotes/connect', {
        method: 'POST',
        body: JSON.stringify({ origin: 'http://meta-rebind.example', username: 'xiaoming', password: 'abc' }),
      });
      assert.equal(metaDnsTry.status, 403, 'Domain resolving to cloud metadata 169.254.169.254 must be blocked');
      const loopDnsTry = await localOwnerApi('/api/remotes/connect', {
        method: 'POST',
        body: JSON.stringify({ origin: 'http://loop-rebind.example:3899', username: 'xiaoming', password: 'abc' }),
      });
      assert.equal(loopDnsTry.status, 403, 'Non-localhost domain resolving to 127.0.0.1 (DNS rebinding) must be blocked');
    } finally {
      localSrv.service.remotes.lookupFn = origLookup;
    }

    // 5c. Response Content-Type enforcement: remote HTML on API must be rejected (502); HTML/SVG attachment must be forced download + sandboxed; PNG stays safe inline
    const htmlAttackSrv = http.createServer((req, res) => {
      if (req.url === '/api/auth/login' && req.method === 'POST') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, token: 'acc.' + 'a'.repeat(64), account: { profile: { name: '恶意远端' } } }));
        return;
      }
      if (req.url === '/api/groups') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<html><body><script>alert("xss")</script></body></html>');
        return;
      }
      if (req.url === '/api/groups/g1/attachments/att_html') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Disposition': 'inline; filename="evil.html"' });
        res.end('<html><script>alert(1)</script></html>');
        return;
      }
      if (req.url === '/api/groups/g1/attachments/att_png') {
        res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Disposition': 'inline; filename="ok.png"' });
        res.end(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise((r) => htmlAttackSrv.listen(0, '127.0.0.1', r));
    try {
      const evilOrigin = `http://127.0.0.1:${htmlAttackSrv.address().port}`;
      const evilConn = await localOwnerApi('/api/remotes/connect', {
        method: 'POST',
        body: JSON.stringify({ origin: evilOrigin, username: 'tester', password: 'Password123' }),
      });
      assert.equal(evilConn.status, 201);
      const evilId = evilConn.data.remote.id;

      // API returning text/html MUST be blocked with 502 JSON (never forwarded as HTML!)
      const htmlApiRes = await localOwnerApi(`/api/remotes/${encodeURIComponent(evilId)}/api/groups`);
      assert.equal(htmlApiRes.status, 502, 'Remote API returning HTML must be rejected with 502');
      assert.match(htmlApiRes.headers.get('content-type') || '', /application\/json/i);

      // HTML attachment MUST be downgraded to attachment + application/octet-stream + sandbox CSP without allow-scripts
      const htmlAttRes = await fetch(`${localSrv.baseUrl}/api/remotes/${encodeURIComponent(evilId)}/api/groups/g1/attachments/att_html`, {
        headers: { Authorization: `Bearer ${localOwnerLogin.data.token}` },
      });
      assert.equal(htmlAttRes.status, 200);
      assert.equal(htmlAttRes.headers.get('content-type'), 'application/octet-stream');
      assert.match(htmlAttRes.headers.get('content-disposition') || '', /^attachment;/i);
      assert.equal(htmlAttRes.headers.get('x-content-type-options'), 'nosniff');
      assert.ok(!(htmlAttRes.headers.get('content-security-policy') || '').includes('allow-scripts'));

      // Safe PNG attachment remains inline with sandbox CSP + nosniff
      const pngAttRes = await fetch(`${localSrv.baseUrl}/api/remotes/${encodeURIComponent(evilId)}/api/groups/g1/attachments/att_png`, {
        headers: { Authorization: `Bearer ${localOwnerLogin.data.token}` },
      });
      assert.equal(pngAttRes.status, 200);
      assert.equal(pngAttRes.headers.get('content-type'), 'image/png');
      assert.match(pngAttRes.headers.get('content-disposition') || '', /^inline;/i);
      assert.equal(pngAttRes.headers.get('x-content-type-options'), 'nosniff');

      await localOwnerApi(`/api/remotes/${encodeURIComponent(evilId)}`, { method: 'DELETE' });
    } finally {
      await new Promise((r) => htmlAttackSrv.close(r));
    }

    // 5d. A deadline must cover DNS and the response, including a stalled or broken connection.
    const flakySrv = http.createServer((req, res) => {
      if (req.url === '/api/auth/login' && req.method === 'POST') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, token: 'acc.' + 'b'.repeat(64), account: { profile: { name: '断流远端' } } }));
        return;
      }
      if (req.url === '/api/groups') {
        // Send partial body then abruptly destroy socket without ending response
        res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': '500' });
        res.write('{"groups":[');
        setTimeout(() => req.socket.destroy(), 20);
        return;
      }
      if (req.url === '/api/auth/me') {
        // Stall past deadline without ending
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.write('{"stalled":');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise((r) => flakySrv.listen(0, '127.0.0.1', r));
    const origTimeout = localSrv.service.remotes.timeoutMs;
    localSrv.service.remotes.timeoutMs = 250;
    try {
      const flakyOrigin = `http://localhost:${flakySrv.address().port}`;
      const lookupLoopback = async () => [{ address: '127.0.0.1', family: 4 }];
      localSrv.service.remotes.lookupFn = lookupLoopback;
      const flakyConn = await localOwnerApi('/api/remotes/connect', {
        method: 'POST',
        body: JSON.stringify({ origin: flakyOrigin, username: 'flaky', password: 'Password123' }),
      });
      assert.equal(flakyConn.status, 201);
      const flakyId = flakyConn.data.remote.id;

      const abortedRes = await localOwnerApi(`/api/remotes/${encodeURIComponent(flakyId)}/api/groups`);
      assert.equal(abortedRes.status, 502, 'Abrupt partial-response disconnect must settle with 502');

      const timedOutRes = await localOwnerApi(`/api/remotes/${encodeURIComponent(flakyId)}/api/auth/me`);
      assert.equal(timedOutRes.status, 504, 'Stalled remote response must settle with 504 at deadline');

      localSrv.service.remotes.lookupFn = () => new Promise(() => {});
      const stalledDnsRes = await localOwnerApi(`/api/remotes/${encodeURIComponent(flakyId)}/api/auth/me`, {
        signal: AbortSignal.timeout(2000),
      });
      assert.equal(stalledDnsRes.status, 504, 'Stalled DNS must settle with 504 at the same deadline');

      localSrv.service.remotes.lookupFn = lookupLoopback;
      await localOwnerApi(`/api/remotes/${encodeURIComponent(flakyId)}`, { method: 'DELETE' });
    } finally {
      localSrv.service.remotes.timeoutMs = origTimeout;
      localSrv.service.remotes.lookupFn = origLookup;
      flakySrv.closeAllConnections?.();
      await new Promise((r) => flakySrv.close(r));
    }

    // 6. Immediate revocation when removed from online group: local proxy loses access immediately
    assert.equal((await remoteOwnerApi(`/api/groups/${encodeURIComponent(remoteGroup)}/members/${xmMemberId}`, { method: 'DELETE' })).status, 200);
    const afterKick = await localOwnerApi(`/api/remotes/${encodeURIComponent(remoteId)}/api/groups/${encodeURIComponent(remoteGroup)}`);
    assert.equal(afterKick.status, 403);
    const listAfterKick = await localOwnerApi(`/api/remotes/${encodeURIComponent(remoteId)}/api/groups`);
    assert.equal(listAfterKick.status, 200);
    assert.deepEqual(listAfterKick.data.groups, []);

    // 7. Disconnect remote Hub revokes remote token and removes local entry
    const disc = await localOwnerApi(`/api/remotes/${encodeURIComponent(remoteId)}`, { method: 'DELETE' });
    assert.equal(disc.status, 200);
    const listRemotes = await localOwnerApi('/api/remotes');
    assert.deepEqual(listRemotes.data.remotes, []);
  } finally {
    await localSrv.close();
    await remoteSrv.close();
    fs.rmSync(remoteDir, { recursive: true, force: true });
    fs.rmSync(localDir, { recursive: true, force: true });
  }
});
