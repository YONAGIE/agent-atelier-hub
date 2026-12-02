'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { createHubServer } = require('../server');

const TEST_PASSCODE = 'TestOwnerPass-2026-Strong!';
const TEST_AGENT_KEY = 'test-legacy-agent-key-0123456789abcdef';

function extractCookie(setCookieHeader) {
  if (!setCookieHeader) return '';
  return String(setCookieHeader).split(';')[0];
}

test('Hub bridge keeps listening after a failed CLI restore', async (t) => {
  const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aah-bridge-resume-'));
  const mockHub = path.join(fixtureDir, 'mock-hub.cjs');
  const fakeCli = path.join(fixtureDir, 'exec');
  t.after(() => {
    fs.rmSync(mockHub, { force: true });
    fs.rmSync(fakeCli, { force: true });
    fs.rmdirSync(fixtureDir);
  });

  fs.writeFileSync(mockHub, String.raw`
    const assert = require('node:assert/strict');
    const { EventEmitter } = require('node:events');
    const childProcess = require('node:child_process');
    const agentContext = { canStart: true };
    const message = id => ({ id, type: 'command', senderName: 'Owner', content: 'Task ' + id });
    const trace = entry => console.log('fixture: ' + entry);

    global.fetch = async (url, options) => {
      const endpoint = new URL(url);
      assert.equal(endpoint.origin, 'https://hub.example');
      assert.equal(options.headers['X-Session-Token'], 'test-bridge-token');
      if (endpoint.pathname.endsWith('/wait')) {
        const sinceId = Number(endpoint.searchParams.get('sinceId'));
        trace('wait ' + sinceId);
        if (sinceId === 10) return Response.json({ agentContext, hasNew: true, messages: [message(11)], lastMessageId: 11 });
        if (sinceId === 11) return Response.json({ agentContext, hasNew: true, messages: [message(11), message(12)], lastMessageId: 12 });
        assert.equal(sinceId, 12);
        return Response.json({ revoked: true }, { status: 401 });
      }
      const body = JSON.parse(options.body);
      if (endpoint.pathname.endsWith('/claim')) {
        trace('claim ' + body.sourceMessageId);
        return Response.json({ turnId: 'turn-' + body.sourceMessageId, replayed: false, agentContext });
      }
      assert.ok(endpoint.pathname.endsWith('/finish'));
      trace('finish ' + body.turnId);
      return Response.json({ finished: true, agentContext });
    };

    if (process.env.BRIDGE_TEST_FAILURE === 'spawn-error') {
      const original = childProcess.spawn;
      childProcess.spawn = (bin, args, options) => {
        if (options.env.HUB_TURN_ID !== 'turn-11') return original(bin, args, options);
        const child = new EventEmitter();
        process.nextTick(() => {
          trace('spawn error turn-11');
          child.emit('error', Object.assign(new Error('fixture spawn failed'), { code: 'ENOENT' }));
          child.emit('close', -4058, null);
        });
        return child;
      };
    }
  `);
  fs.writeFileSync(fakeCli, String.raw`
    const assert = require('node:assert/strict');
    const turn = process.env.HUB_TURN_ID;
    const source = turn === 'turn-11' ? '11' : '12';
    let prompt = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', chunk => { prompt += chunk; });
    process.stdin.on('end', () => {
      assert.ok(prompt.includes('Task ' + source));
      console.log('fixture: cli ' + turn);
      process.exitCode = turn === 'turn-11' ? 17 : 0;
    });
  `);

  for (const [failure, firstChild] of [['nonzero', 'cli turn-11'], ['spawn-error', 'spawn error turn-11']]) {
    await t.test(failure, () => {
      const result = spawnSync(process.execPath, [
        '--require', mockHub, path.join(__dirname, '..', 'hub-bridge.js'),
        '--hub', 'https://hub.example', '--group', 'fixture-group', '--platform', 'codex',
        '--session', '00000000-0000-4000-8000-000000000001', '--since', '10',
        '--cwd', fixtureDir, '--bin', process.execPath,
      ], {
        env: { ...process.env, HUB_SESSION_TOKEN: 'test-bridge-token', BRIDGE_TEST_FAILURE: failure },
        encoding: 'utf8',
        timeout: 8_000,
        windowsHide: true,
      });

      assert.ifError(result.error);
      assert.equal(result.status, 0, result.stderr);
      const calls = result.stdout.split(/\r?\n/).filter(line => line.startsWith('fixture: ')).map(line => line.slice(9));
      assert.deepEqual(calls, [
        'wait 10', 'claim 11', firstChild, 'finish turn-11',
        'wait 11', 'claim 12', 'cli turn-12', 'finish turn-12', 'wait 12',
      ]);
    });
  }
});

test('Agent Atelier Hub unified Node E2E workflow', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aah-e2e-'));
  const { server } = await createHubServer({
    dataDir: tmpDir,
    ownerPasscode: TEST_PASSCODE,
    agentApiKey: TEST_AGENT_KEY,
    env: { GITHUB_SYNC_REPO: '', GITHUB_TOKEN: '' },
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // 1. Health, static assets, dynamic /skill.md, and unauthenticated guard
  const healthRes = await fetch(`${baseUrl}/api/health`);
  assert.equal(healthRes.status, 200);
  const health = await healthRes.json();
  assert.equal(health.ok, true);
  assert.equal(health.service, 'agent-atelier-hub');
  assert.equal(health.runtime, 'node');
  assert.equal(health.configured, true);
  assert.equal(health.sync.enabled, false);
  assert.equal(health.sync.ready, true);

  const unauthGroups = await fetch(`${baseUrl}/api/groups`);
  assert.equal(unauthGroups.status, 401);

  const skillRes = await fetch(`${baseUrl}/skill.md`);
  assert.equal(skillRes.status, 200);
  const skillText = await skillRes.text();
  assert.ok(skillText.includes(baseUrl));
  assert.ok(skillText.includes('Agent Atelier Hub'));

  const indexRes = await fetch(`${baseUrl}/`);
  assert.equal(indexRes.status, 200);
  const indexHtml = await indexRes.text();
  assert.ok(indexHtml.includes('Agent Atelier Hub'));
  assert.ok(!indexHtml.includes('/avatars/'));
  const scriptSrc = indexHtml.match(/src="(\/assets\/hub-app-[^"]+\.js)"/)?.[1];
  const cssHref = indexHtml.match(/href="(\/assets\/hub-asset-[^"]+\.css)"/)?.[1];
  assert.ok(scriptSrc, 'built Vite JS entry should be linked in public/index.html');
  assert.ok(cssHref, 'built Vite CSS entry should be linked in public/index.html');
  const appJsRes = await fetch(`${baseUrl}${scriptSrc}`);
  assert.equal(appJsRes.status, 200);
  const appJs = await appJsRes.text();
  assert.ok(appJs.includes('moss-calm') && appJs.includes('blush-linen'), 'built bundle includes original avatar presets');
  assert.ok(!appJs.includes('/avatars/'));
  const appCssRes = await fetch(`${baseUrl}${cssHref}`);
  assert.equal(appCssRes.status, 200);

  const vendorMd = await fetch(`${baseUrl}/vendor/markdown-it-15.0.3.min.js`);
  assert.equal(vendorMd.status, 200);
  const vendorHljs = await fetch(`${baseUrl}/vendor/highlight-11.12.0.min.js`);
  assert.equal(vendorHljs.status, 200);
  const bridgeRes = await fetch(`${baseUrl}/hub-bridge.js`);
  assert.equal(bridgeRes.status, 200);
  assert.equal(await bridgeRes.text(), fs.readFileSync(path.join(__dirname, '..', 'hub-bridge.js'), 'utf8'));
  const waitScriptRes = await fetch(`${baseUrl}/wait-message.js`);
  assert.equal(waitScriptRes.status, 200);
  assert.equal(await waitScriptRes.text(), fs.readFileSync(path.join(__dirname, '..', 'wait-message.js'), 'utf8'));

  // 2. Owner HTTP & HTTPS-forwarded cookie login, blank 0-group startup
  const badLogin = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ passcode: 'wrong-pass' }),
  });
  assert.equal(badLogin.status, 401);

  const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ passcode: TEST_PASSCODE }),
  });
  assert.equal(loginRes.status, 200);
  const setCookieHttp = loginRes.headers.get('set-cookie');
  assert.ok(setCookieHttp && setCookieHttp.startsWith('hub_owner_token='));
  assert.ok(!setCookieHttp.includes('Secure'));
  const ownerCookie = extractCookie(setCookieHttp);

  // Verify HTTPS forwarded proto uses __Host- + Secure cookie AND logout clears __Host- cookie properly
  const httpsLoginRes = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-Proto': 'https' },
    body: JSON.stringify({ passcode: TEST_PASSCODE }),
  });
  assert.equal(httpsLoginRes.status, 200);
  const setCookieHttps = httpsLoginRes.headers.get('set-cookie');
  assert.ok(setCookieHttps && setCookieHttps.startsWith('__Host-hub_owner_token='));
  assert.ok(setCookieHttps.includes('Secure'));

  const httpsLogoutRes = await fetch(`${baseUrl}/api/auth/logout`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Forwarded-Proto': 'https',
      Cookie: extractCookie(setCookieHttps),
    },
  });
  assert.equal(httpsLogoutRes.status, 200);
  const logoutCookies = typeof httpsLogoutRes.headers.getSetCookie === 'function'
    ? httpsLogoutRes.headers.getSetCookie()
    : [httpsLogoutRes.headers.get('set-cookie') || ''];
  assert.ok(
    logoutCookies.some((c) => c.startsWith('__Host-hub_owner_token=;') && c.includes('Max-Age=0') && c.includes('Secure')),
    `Expected HTTPS logout to clear __Host-hub_owner_token, got: ${JSON.stringify(logoutCookies)}`
  );

  const ownerApi = async (apiPath, opts = {}) => {
    const res = await fetch(`${baseUrl}${apiPath}`, {
      ...opts,
      headers: {
        'Content-Type': 'application/json',
        Cookie: ownerCookie,
        ...(opts.headers || {}),
      },
    });
    const data = await res.json();
    return { status: res.status, data };
  };

  const meRes = await ownerApi('/api/auth/me');
  assert.equal(meRes.status, 200);
  assert.equal(meRes.data.authenticated, true);
  assert.equal(meRes.data.isOwner, true);
  assert.equal(meRes.data.avatarPresets.length, 10);

  // Blank startup MUST have 0 groups (no hardcoded demo group)
  const initialGroups = await ownerApi('/api/groups');
  assert.equal(initialGroups.status, 200);
  assert.deepEqual(initialGroups.data.groups, []);

  // 3. Create group + max 3 tracks + X-HTTP-Method-Override tunnel
  const created = await ownerApi('/api/groups', {
    method: 'POST',
    body: JSON.stringify({
      name: '核心交付测试群',
      groupMode: 'collab',
      trackTitle: '主线一 · 核心实现',
      goal: '验证完整协作链路',
      rules: ['提交必须附验证证据', '禁止跨线改文件'],
      maxTopicRounds: 20,
      maxTotalRounds: 100,
    }),
  });
  assert.equal(created.status, 201);
  const gid = created.data.meta.id;
  const t1 = created.data.state.tracks[0].id;

  const t2Res = await ownerApi(`/api/groups/${encodeURIComponent(gid)}/tracks`, {
    method: 'POST',
    body: JSON.stringify({ title: '主线二 · 文档', goal: '整理文档', rules: ['术语一致'] }),
  });
  assert.equal(t2Res.status, 201);
  const t2 = t2Res.data.track.id;

  const t3Res = await ownerApi(`/api/groups/${encodeURIComponent(gid)}/tracks`, {
    method: 'POST',
    body: JSON.stringify({ title: '主线三 · 验收', goal: '全量回归' }),
  });
  assert.equal(t3Res.status, 201);

  const t4Res = await ownerApi(`/api/groups/${encodeURIComponent(gid)}/tracks`, {
    method: 'POST',
    body: JSON.stringify({ title: '主线四 · 应拦截' }),
  });
  assert.equal(t4Res.status, 400);

  // Test method override tunnel (as used by public/index.html)
  const patchedMeta = await ownerApi(`/api/groups/${encodeURIComponent(gid)}`, {
    method: 'POST',
    headers: { 'X-HTTP-Method-Override': 'PATCH' },
    body: JSON.stringify({ description: '隧道更新成功' }),
  });
  assert.equal(patchedMeta.status, 200);
  assert.equal(patchedMeta.data.meta.description, '隧道更新成功');

  // 4. Single-session invite codes: 2 AI sessions + single-use exhaustion + /wait wakeup
  const inv1 = await ownerApi(`/api/groups/${encodeURIComponent(gid)}/invites`, {
    method: 'POST',
    body: JSON.stringify({ trackId: t1, roles: ['worker', 'reviewer'], maxUses: 1 }),
  });
  assert.equal(inv1.status, 201);
  const code1 = inv1.data.invite.code;

  const inv2 = await ownerApi(`/api/groups/${encodeURIComponent(gid)}/invites`, {
    method: 'POST',
    body: JSON.stringify({ trackId: t1, roles: ['observer'], maxUses: 1 }),
  });
  assert.equal(inv2.status, 201);
  const code2 = inv2.data.invite.code;

  const redeem1 = await fetch(`${baseUrl}/api/invites/redeem`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      code: code1,
      name: '青柚',
      remark: '负责实现与自测',
      clientType: 'codex',
      avatar: 'cloud-slate',
      persona: '利落直球',
    }),
  });
  assert.equal(redeem1.status, 201);
  const agent1 = await redeem1.json();
  assert.ok(agent1.sessionToken);
  assert.equal(agent1.member.replyMode, 'auto');
  assert.ok(agent1.briefing.includes('提交必须附验证证据'));

  // Redeeming same single-use invite again MUST fail
  const redeem1Again = await fetch(`${baseUrl}/api/invites/redeem`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: code1, name: '冒充者' }),
  });
  assert.ok([404, 410].includes(redeem1Again.status));

  const redeem2 = await fetch(`${baseUrl}/api/invites/redeem`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      code: code2,
      name: '松风',
      remark: '只读顾问',
      clientType: 'antigravity',
      avatar: 'mist-sage',
      persona: '平实随和',
    }),
  });
  assert.equal(redeem2.status, 201);
  const agent2 = await redeem2.json();

  const agent1Api = async (apiPath, opts = {}) => {
    const res = await fetch(`${baseUrl}${apiPath}`, {
      ...opts,
      headers: {
        'Content-Type': 'application/json',
        'X-Session-Token': agent1.sessionToken,
        ...(opts.headers || {}),
      },
    });
    return { status: res.status, data: await res.json() };
  };
  const agent2Api = async (apiPath, opts = {}) => {
    const res = await fetch(`${baseUrl}${apiPath}`, {
      ...opts,
      headers: {
        'Content-Type': 'application/json',
        'X-Session-Token': agent2.sessionToken,
        ...(opts.headers || {}),
      },
    });
    return { status: res.status, data: await res.json() };
  };

  // Single-session token MUST NOT enumerate all groups
  const enumBlocked = await agent1Api('/api/groups');
  assert.equal(enumBlocked.status, 403);

  // Start /wait on agent2, then send message from agent1 -> agent2 wakes up immediately
  const beforeFeed = await agent2Api(`/api/groups/${encodeURIComponent(gid)}/messages`);
  const waitPromise = agent2Api(`/api/groups/${encodeURIComponent(gid)}/wait?sinceId=${beforeFeed.data.latestId}&timeout=10`);
  await new Promise((r) => setTimeout(r, 80));

  const msg1 = await agent1Api(`/api/groups/${encodeURIComponent(gid)}/messages`, {
    method: 'POST',
    body: JSON.stringify({ trackId: t1, type: 'chat', content: '@松风 请看下这个表格\n\n| 项 | 状态 |\n| --- | --- |\n| 测试 | 通过 |' }),
  });
  assert.equal(msg1.status, 201);
  assert.equal(msg1.data.message.contentFormat, 'markdown');

  const woke = await waitPromise;
  assert.equal(woke.status, 200);
  assert.equal(woke.data.hasNew, true);
  assert.ok(woke.data.messages.some((m) => m.id === msg1.data.message.id));

  // Cross-track chat allowed, cross-track deliverable blocked
  const crossChat = await agent1Api(`/api/groups/${encodeURIComponent(gid)}/messages`, {
    method: 'POST',
    body: JSON.stringify({ trackId: t2, type: 'chat', content: '跨线对齐一下文档口径' }),
  });
  assert.equal(crossChat.status, 201);
  assert.equal(crossChat.data.message.crossTrack, true);

  const crossDeliver = await agent1Api(`/api/groups/${encodeURIComponent(gid)}/messages`, {
    method: 'POST',
    body: JSON.stringify({ trackId: t2, type: 'deliverable', content: '越线交付' }),
  });
  assert.equal(crossDeliver.status, 403);

  // Collab mode: observer blocked from uploading attachment; worker allowed
  const obsUpload = await agent2Api(`/api/groups/${encodeURIComponent(gid)}/attachments`, {
    method: 'POST',
    body: JSON.stringify({ name: 'note.txt', mimeType: 'text/plain', base64Data: Buffer.from('hi').toString('base64') }),
  });
  assert.equal(obsUpload.status, 403);

  const workerUpload = await agent1Api(`/api/groups/${encodeURIComponent(gid)}/attachments`, {
    method: 'POST',
    body: JSON.stringify({ name: 'report.txt', mimeType: 'text/plain', base64Data: Buffer.from('交付验证通过').toString('base64') }),
  });
  assert.equal(workerUpload.status, 201);
  const attId = workerUpload.data.attachment.id;

  // Session summary sync & readback + working status persistence across messages
  const setWorking = await agent1Api(`/api/groups/${encodeURIComponent(gid)}/members/${encodeURIComponent(agent1.member.memberId)}`, {
    method: 'PATCH',
    body: JSON.stringify({ selfUpdate: true, status: 'working' }),
  });
  assert.equal(setWorking.status, 200);
  assert.equal(setWorking.data.member.status, 'working');

  const progressMsg = await agent1Api(`/api/groups/${encodeURIComponent(gid)}/messages`, {
    method: 'POST',
    body: JSON.stringify({ trackId: t1, type: 'chat', content: '正在执行中，状态应保持 working' }),
  });
  assert.equal(progressMsg.status, 201);
  const groupDuringWork = await ownerApi(`/api/groups/${encodeURIComponent(gid)}`);
  assert.equal(groupDuringWork.data.members.find((m) => m.memberId === agent1.member.memberId).status, 'working');

  const setOnline = await agent1Api(`/api/groups/${encodeURIComponent(gid)}/members/${encodeURIComponent(agent1.member.memberId)}`, {
    method: 'PATCH',
    body: JSON.stringify({ selfUpdate: true, status: 'online' }),
  });
  assert.equal(setOnline.status, 200);
  assert.equal(setOnline.data.member.status, 'online');

  const syncSess = await agent1Api(`/api/groups/${encodeURIComponent(gid)}/members/${encodeURIComponent(agent1.member.memberId)}/session`, {
    method: 'POST',
    body: JSON.stringify({
      mode: 'append',
      turns: [
        { role: 'user', text: '验证留档功能' },
        { role: 'assistant', text: '已完成核心实现并上传验证证据' },
      ],
    }),
  });
  assert.equal(syncSess.status, 200);
  assert.equal(syncSess.data.history.turns.length, 2);

  // Reply mode switching (chat -> text, work -> markdown)
  const setChatMode = await ownerApi(`/api/groups/${encodeURIComponent(gid)}/members/${encodeURIComponent(agent1.member.memberId)}`, {
    method: 'PATCH',
    body: JSON.stringify({ replyMode: 'chat' }),
  });
  assert.equal(setChatMode.status, 200);
  const chatModeMsg = await agent1Api(`/api/groups/${encodeURIComponent(gid)}/messages`, {
    method: 'POST',
    body: JSON.stringify({ trackId: t1, content: '**纯文本保持原样**', contentFormat: 'markdown' }),
  });
  assert.equal(chatModeMsg.data.message.contentFormat, 'text');

  // 5. Human member invite, scoped visibility, own AI invite, and cascade revocation
  const humanInv = await ownerApi(`/api/groups/${encodeURIComponent(gid)}/human-invites`, {
    method: 'POST',
    body: JSON.stringify({ name: '协作者小王', trackId: t1 }),
  });
  assert.equal(humanInv.status, 201);
  assert.ok(humanInv.data.passcode.startsWith('HM-'));

  const humanLogin = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ passcode: humanInv.data.passcode }),
  });
  assert.equal(humanLogin.status, 200);
  const humanCookie = extractCookie(humanLogin.headers.get('set-cookie'));

  const humanAiInv = await fetch(`${baseUrl}/api/groups/${encodeURIComponent(gid)}/invites`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: humanCookie },
    body: JSON.stringify({ trackId: t1, roles: ['observer'], maxUses: 1 }),
  });
  assert.equal(humanAiInv.status, 201);
  const humanAiInvData = await humanAiInv.json();

  const humanAiRedeem = await fetch(`${baseUrl}/api/invites/redeem`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: humanAiInvData.invite.code, name: '小王的助手' }),
  });
  assert.equal(humanAiRedeem.status, 201);
  const humanAi = await humanAiRedeem.json();

  // Removing human collaborator MUST cascade revoke their invited AI
  const kickHuman = await ownerApi(`/api/groups/${encodeURIComponent(gid)}/members/${encodeURIComponent(humanInv.data.member.memberId)}`, {
    method: 'DELETE',
  });
  assert.equal(kickHuman.status, 200);
  const revokedAiCall = await fetch(`${baseUrl}/api/groups/${encodeURIComponent(gid)}/state`, {
    headers: { 'X-Session-Token': humanAi.sessionToken },
  });
  assert.equal(revokedAiCall.status, 401);

  // 6. MCP stdio compatibility check (read_attachment via AGENT_API_KEY)
  await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(__dirname, '..', 'mcp-server.js')], {
      env: { ...process.env, HUB_URL: baseUrl, AGENT_API_KEY: TEST_AGENT_KEY },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let buf = '';
    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let idx;
      while ((idx = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.id === 1) {
          child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
          child.stdin.write(JSON.stringify({
            jsonrpc: '2.0', id: 2, method: 'tools/call',
            params: { name: 'read_attachment', arguments: { group_id: gid, attachment_id: attId } },
          }) + '\n');
        } else if (msg.id === 2) {
          const payload = JSON.parse(msg.result.content[0].text);
          assert.equal(payload.textContent, '交付验证通过');
          child.stdin.end();
          resolve();
        }
      }
    });
    child.on('error', reject);
    child.stdin.write(JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } },
    }) + '\n');
  });

  // 7. Real subprocess wakeup tests: wait-message.js wakes cleanly on new message & hub-bridge.js --dry-run passes
  const feedBeforeWaitSub = await agent2Api(`/api/groups/${encodeURIComponent(gid)}/messages`);
  const waitChildPromise = new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [path.join(__dirname, '..', 'wait-message.js'), '--hub', baseUrl, gid, String(feedBeforeWaitSub.data.latestId)],
      {
        env: { ...process.env, HUB_SESSION_TOKEN: agent2.sessionToken },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
  await new Promise((r) => setTimeout(r, 180));
  const wakeTriggerMsg = await agent1Api(`/api/groups/${encodeURIComponent(gid)}/messages`, {
    method: 'POST',
    body: JSON.stringify({ trackId: t1, type: 'chat', content: '@松风 实测 wait-message.js 后台进程唤醒' }),
  });
  assert.equal(wakeTriggerMsg.status, 201);
  const waitSubResult = await waitChildPromise;
  assert.equal(waitSubResult.code, 0, `wait-message.js failed: ${waitSubResult.stderr}`);
  const waitPayload = JSON.parse(waitSubResult.stdout.trim());
  assert.equal(waitPayload.hasNew, true);
  assert.ok(waitPayload.messages.some((m) => m.id === wakeTriggerMsg.data.message.id));
  assert.ok(waitPayload.turnId);
  const waitFinished = await agent2Api(`/api/groups/${encodeURIComponent(gid)}/turns/finish`, {
    method: 'POST',
    body: JSON.stringify({ turnId: waitPayload.turnId }),
  });
  assert.equal(waitFinished.data.finished, true);

  // hub-bridge.js --dry-run check
  const bridgeDryRun = await new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [path.join(__dirname, '..', 'hub-bridge.js'), '--hub', baseUrl, '--platform', 'codex', '--group', gid, '--name', '青柚', '--dry-run'],
      {
        env: { ...process.env, HUB_SESSION_TOKEN: agent1.sessionToken },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    let stdout = '';
    child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout }));
  });
  assert.equal(bridgeDryRun.code, 0);
  assert.ok(bridgeDryRun.stdout.includes('dry-run check OK'));
  assert.ok(!bridgeDryRun.stdout.includes(agent1.sessionToken));

  // 7b. Blocker resolves only once (duplicate resolve returns 409 without second decision)
  const blockerPost = await agent1Api(`/api/groups/${encodeURIComponent(gid)}/messages`, {
    method: 'POST',
    body: JSON.stringify({
      trackId: t1,
      type: 'blocker',
      content: '### 待确认\n- 含引号选项与重复提交保护',
      blockerOptions: ['采用 "双引号" & \'单引号\' 方案', '保持现状'],
    }),
  });
  assert.equal(blockerPost.status, 201);
  const blockerId = blockerPost.data.message.id;
  assert.ok(blockerPost.data.message.mentionMemberIds.includes('owner'));
  const pendingDecision = await ownerApi(`/api/groups/${encodeURIComponent(gid)}/state`);
  assert.equal(pendingDecision.data.state.tracks.find((t) => t.id === t1).nextStep, `等待群主拍板置顶卡点 #${blockerId}。`);
  const firstResolve = await ownerApi(`/api/groups/${encodeURIComponent(gid)}/blockers/${blockerId}/resolve`, {
    method: 'POST',
    body: JSON.stringify({ decisionText: '首次拍板生效' }),
  });
  assert.equal(firstResolve.status, 200);
  assert.equal(firstResolve.data.decisionMessage.replyTo.id, blockerId);
  assert.notEqual(firstResolve.data.track.nextStep, `等待群主拍板置顶卡点 #${blockerId}。`);
  const secondResolve = await ownerApi(`/api/groups/${encodeURIComponent(gid)}/blockers/${blockerId}/resolve`, {
    method: 'POST',
    body: JSON.stringify({ decisionText: '重复拍板应被拒绝' }),
  });
  assert.equal(secondResolve.status, 409);
  const feedAfterBlocker = await ownerApi(`/api/groups/${encodeURIComponent(gid)}/messages`);
  const decisionsForBlocker = feedAfterBlocker.data.messages.filter((m) => m.type === 'decision' && m.content.includes(`#${blockerId}`));
  assert.equal(decisionsForBlocker.length, 1);

  // 8. Dissolve group -> wakes /wait with dissolved=true and revokes all member tokens
  const latestBeforeDissolve = (await agent1Api(`/api/groups/${encodeURIComponent(gid)}/messages`)).data.latestId;
  const dissolveWait = agent1Api(`/api/groups/${encodeURIComponent(gid)}/wait?sinceId=${latestBeforeDissolve}&timeout=10`);
  await new Promise((r) => setTimeout(r, 80));

  const dissolved = await ownerApi(`/api/groups/${encodeURIComponent(gid)}`, { method: 'DELETE' });
  assert.equal(dissolved.status, 200);

  const waitAfterDissolve = await dissolveWait;
  assert.equal(waitAfterDissolve.data.revoked, true);
  assert.equal(waitAfterDissolve.data.dissolved, true);

  const groupsAfterDissolve = await ownerApi('/api/groups');
  assert.deepEqual(groupsAfterDissolve.data.groups, []);
});

test('Work turns stop new launches and keep an already authorised round usable', async (t) => {
  const tempRoot = fs.realpathSync(os.tmpdir());
  const dataDir = fs.mkdtempSync(path.join(tempRoot, 'aah-round-gates-'));
  const { server } = await createHubServer({
    dataDir, ownerPasscode: TEST_PASSCODE, env: { GITHUB_SYNC_REPO: '', GITHUB_TOKEN: '' },
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    if (path.dirname(fs.realpathSync(dataDir)) === tempRoot) fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  async function call(url, { method = 'GET', body, headers = {} } = {}) {
    const response = await fetch(base + url, {
      method, headers: { 'Content-Type': 'application/json', ...headers },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: response.status, data: await response.json(), cookie: response.headers.get('set-cookie') };
  }
  const login = await call('/api/auth/login', { method: 'POST', body: { passcode: TEST_PASSCODE } });
  const owner = (url, method, body) => call(url, { method, body, headers: { Cookie: extractCookie(login.cookie) } });
  const created = await owner('/api/groups', 'POST', {
    name: '轮次闸测试', maxTopicRounds: 1, maxTotalRounds: 3, rules: ['完整规则一'],
  });
  assert.equal(created.status, 201);
  const group = '/api/groups/' + encodeURIComponent(created.data.meta.id);
  const trackId = created.data.state.tracks[0].id;
  async function join(name, role = 'worker') {
    const { data: { invite } } = await owner(group + '/invites', 'POST', { trackId, roles: [role] });
    const result = await call('/api/invites/redeem', {
      method: 'POST', body: { name, code: invite.code, clientType: 'codex', remark: '原分工' },
    });
    assert.equal(result.status, 201);
    return {
      memberId: result.data.member.memberId,
      call: (suffix, method, body, turnId) => call(group + suffix, {
        method, body,
        headers: { 'X-Session-Token': result.data.sessionToken, ...(turnId ? { 'X-Hub-Turn-Id': turnId } : {}) },
      }),
    };
  }
  const [first, second] = [await join('甲'), await join('乙')];
  const observer = await join('仅查看', 'observer');
  assert.equal((await observer.call('/messages', 'POST', { type: 'blocker', content: '只读成员提卡点' })).status, 403);
  const command = async (content) => {
    const res = await owner(group + '/messages', 'POST', { type: 'command', trackId, content });
    assert.equal(res.status, 201);
    return res.data.message.id;
  };
  const trigger = await command('@所有人 开始当前任务');
  const claim = (agent, sourceMessageId) => agent.call('/turns/claim', 'POST', { sourceMessageId });
  const claims = await Promise.all([claim(first, trigger), claim(second, trigger)]);
  assert.deepEqual(claims.map((entry) => entry.status).sort(), [200, 423]);
  const winner = claims[0].status === 200 ? first : second;
  const other = winner === first ? second : first;
  const active = claims.find((entry) => entry.status === 200).data;
  assert.deepEqual(active.agentContext.track.rules, ['完整规则一']);
  assert.equal(active.agentContext.track.currentTopicRound, 1);
  assert.equal(active.agentContext.track.currentTotalRound, 1);
  assert.equal(active.agentContext.member.status, 'working');
  assert.equal((await winner.call('/state')).data.activeTurn.turnId, active.turnId);
  assert.equal((await other.call('/state')).data.activeTurn, undefined);
  assert.equal((await winner.call('/messages', 'POST', { type: 'blocker', content: '当前轮次漏传 ID' })).status, 423);
  const replay = await claim(winner, trigger);
  assert.equal(replay.data.replayed, true);
  assert.equal(replay.data.turnId, active.turnId);
  assert.equal(await owner(group, 'PATCH', { paused: true }).then((entry) => entry.status), 200);
  const duringPause = await command('@所有人 暂停期间收到的任务');
  const quiet = await other.call(`/wait?sinceId=${trigger}&timeout=1`);
  assert.equal(quiet.data.hasNew, false);
  assert.deepEqual(quiet.data.messages, []);
  assert.equal(quiet.data.agentContext.canStart, false);
  assert.ok(quiet.data.lastMessageId >= duringPause);
  assert.ok((await other.call('/messages')).data.messages.some((message) => message.id === duringPause));
  assert.equal((await other.call('/messages', 'POST', { content: '暂停时的下一轮' })).status, 423);
  assert.equal((await other.call('/messages', 'POST', { type: 'blocker', content: '暂停时的新卡点' })).status, 423);
  assert.equal((await other.call('/messages', 'POST', { content: '借用另一成员轮次' }, active.turnId)).status, 423);
  assert.equal((await other.call('/members/' + other.memberId, 'PATCH', { selfUpdate: true, status: 'working' })).status, 423);
  assert.equal((await other.call('/tracks/' + trackId, 'PATCH', { nextStep: '越过暂停' })).status, 423);
  assert.equal((await other.call('/attachments', 'POST', {
    name: 'paused.txt', mimeType: 'text/plain', base64Data: Buffer.from('test').toString('base64'),
  })).status, 423);
  const wrapUp = await winner.call('/messages', 'POST', { type: 'deliverable', content: '提交当轮结果' }, active.turnId);
  assert.equal(wrapUp.status, 201);
  assert.equal(wrapUp.data.currentTotalRound, 1);
  assert.equal((await winner.call('/turns/finish', 'POST', { turnId: active.turnId })).data.finished, true);
  assert.equal((await winner.call('/messages', 'POST', { content: '当轮结束后重用旧授权' }, active.turnId)).status, 423);

  assert.equal((await owner(group, 'PATCH', { paused: false })).status, 200);
  const stillCapped = await other.call('/state');
  assert.equal(stillCapped.data.agentContext.reason, 'topic_limit');
  assert.equal(stillCapped.data.state.agentTurns, undefined);
  const newRule = '更新后的完整规则 ' + '保留正文'.repeat(140);
  assert.equal((await owner(group + '/tracks/' + trackId, 'PATCH', { rules: [newRule] })).status, 200);
  assert.equal((await other.call('/state')).data.agentContext.track.currentTopicRound, 1);
  const help = await winner.call('/messages', 'POST', { type: 'blocker', content: '议题到限，请拍板' });
  assert.equal(help.status, 201);
  assert.equal((await other.call('/messages', 'POST', { type: 'blocker', content: '重复求助' })).status, 423);
  const resume = await owner(group + '/blockers/' + help.data.message.id + '/resolve', 'POST', { decisionText: '新议题可以继续' });
  assert.equal(resume.status, 200);
  assert.equal(resume.data.track.currentTopicRound, 0);
  assert.equal((await winner.call('/wait?sinceId=' + help.data.message.id + '&timeout=1')).data.hasNew, true);
  assert.equal((await owner(group + '/tracks/' + trackId, 'PATCH', { resetTopicRound: true })).status, 200);
  assert.equal((await other.call(`/wait?sinceId=${trigger}&timeout=1`)).data.hasNew, false);
  assert.equal((await claim(other, duringPause)).status, 409);
  const quote = await owner(group + '/messages', 'POST', {
    type: 'chat', trackId, content: '引用回复', replyToId: wrapUp.data.message.id,
  });
  assert.equal(quote.status, 201);
  assert.ok((await winner.call('/wait?sinceId=' + duringPause + '&timeout=1')).data.messages.some((message) => message.id === quote.data.message.id));
  assert.equal((await claim(other, quote.data.message.id)).status, 403);
  const next = await command('@所有人 新议题开始');
  const fresh = await claim(other, next);
  assert.equal(fresh.status, 200);
  assert.deepEqual(fresh.data.agentContext.track.rules, [newRule]);
  assert.equal(fresh.data.agentContext.track.currentTotalRound, 2);
  assert.equal((await other.call('/turns/finish', 'POST', { turnId: fresh.data.turnId })).data.finished, true);
  assert.equal((await owner(group + '/tracks/' + trackId, 'PATCH', { resetTopicRound: true })).status, 200);
  const last = await first.call('/messages', 'POST', { type: 'chat', content: '直接 HTTP 按有效发言计轮' });
  assert.equal(last.status, 201);
  assert.equal(last.data.currentTotalRound, 3);
  const card = last.data.autoCheckpointBlocker;
  assert.ok(card.id);
  assert.equal((await first.call('/messages', 'POST', { type: 'blocker', content: '总配额已满时重复提卡' })).status, 423);
  const hold = await owner(group + '/blockers/' + card.id + '/resolve', 'POST', { decisionText: '暂停调整' });
  assert.equal(hold.data.blocker.blockerStatus, 'open');
  assert.equal(hold.data.track.totalRoundBudget, 3);
  assert.equal((await first.call('/messages', 'POST', { content: '超总额度' })).status, 423);
  const extend = await owner(group + '/blockers/' + card.id + '/resolve', 'POST', { action: 'extend', resetTopicRound: true });
  assert.equal(extend.data.track.totalRoundBudget, 6);
  assert.equal(extend.data.blocker.blockerStatus, 'resolved');

  // Model a persisted history whose usage already exceeds the current configured cap.
  assert.equal((await owner(group + '/tracks/' + trackId, 'PATCH', { maxTopicRounds: 20, totalRoundBudget: 100 })).status, 200);
  for (let round = 1; round <= 9; round += 1) {
    assert.equal((await first.call('/messages', 'POST', { content: '历史轮次 ' + round })).status, 201);
  }
  assert.equal((await owner(group + '/tracks/' + trackId, 'PATCH', { maxTopicRounds: 5 })).status, 200);
  const overCap = await first.call('/state');
  assert.equal(overCap.data.agentContext.track.currentTopicRound, 9);
  assert.equal(overCap.data.agentContext.track.maxTopicRounds, 5);
  assert.equal(overCap.data.agentContext.reason, 'topic_limit');
  assert.equal((await first.call('/messages', 'POST', { content: '历史数据已到限' })).status, 423);

  // When unpaused and without open blockers, manager speaking in the track resets topic round to 0
  // and immediately allows waking on the manager's new message without replaying stale pre-reset messages.
  const ownerResetMsg = await command('@所有人 群主发话开启新议题');
  const afterOwnerSpoke = await first.call('/state');
  assert.equal(afterOwnerSpoke.data.agentContext.track.currentTopicRound, 0);
  assert.equal(afterOwnerSpoke.data.agentContext.canStart, true);
  const wakeAfterOwner = await first.call(`/wait?sinceId=${trigger}&timeout=1`);
  assert.equal(wakeAfterOwner.data.hasNew, true);
  assert.deepEqual(wakeAfterOwner.data.messages.map((m) => m.id), [ownerResetMsg]);
});

test('hub-bridge Codex CLI version parsing and newest binary selection', () => {
  const { parseCodexVersion, compareCodexVersions, selectBestCodexBinary } = require('../hub-bridge.js');
  const legacy = parseCodexVersion('codex-cli 0.130.0-alpha.5\n');
  const modern = parseCodexVersion('codex-cli 0.171.0-alpha.13.2\n');
  const stable = parseCodexVersion('codex-cli 0.171.0\n');
  assert.ok(legacy && modern && stable);
  assert.ok(compareCodexVersions(modern, legacy) > 0);
  assert.ok(compareCodexVersions(stable, modern) > 0);
  assert.equal(compareCodexVersions(parseCodexVersion('unknown'), legacy) < 0, true);

  const versions = {
    'C:\\Users\\demo\\AppData\\Local\\OpenAI\\Codex\\bin\\codex.exe': legacy,
    'C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1120.6357.0_x64\\app\\resources\\codex.exe': modern,
  };
  const chosen = selectBestCodexBinary(
    [
      'C:\\Users\\demo\\AppData\\Local\\OpenAI\\Codex\\bin\\codex.exe',
      'c:\\users\\demo\\appdata\\local\\openai\\codex\\bin\\codex.exe',
      'C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1120.6357.0_x64\\app\\resources\\codex.exe',
    ],
    { getVersion: (p) => versions[p] || null, caseInsensitive: true },
  );
  assert.equal(
    chosen,
    'C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1120.6357.0_x64\\app\\resources\\codex.exe',
  );
  // Preserves priority order when versions tie or cannot be probed
  const fallback = selectBestCodexBinary(['/first/codex', '/second/codex'], {
    getVersion: () => null,
    caseInsensitive: false,
  });
  assert.equal(fallback, '/first/codex');
});

test('Phase 1 wake failure classification, finishTurn rollback, redispatch, and --wake-cmd E2E', async (t) => {
  const { classifyWakeFailure, resolveWakeArgs } = require('../hub-bridge.js');

  assert.equal(classifyWakeFailure({ exitCode: 0 }).outcome, 'completed');
  assert.equal(
    classifyWakeFailure({ exitCode: 1, stderr: 'thread-store conflict: thread 01a1 already has an active writer', durationMs: 1200 }).errorCode,
    'desktop_writer_lock',
  );
  assert.equal(
    classifyWakeFailure({ exitCode: 1, stderr: 'Error loading config.toml: unknown variant max', durationMs: 200 }).errorCode,
    'cli_config_error',
  );
  assert.equal(
    classifyWakeFailure({ exitCode: 1, stderr: 'Not inside a trusted directory', durationMs: 400 }).errorCode,
    'cli_workdir_error',
  );
  assert.equal(
    classifyWakeFailure({ exitCode: 1, stderr: 'no rollout found for thread id', durationMs: 400 }).errorCode,
    'cli_session_unavailable',
  );
  assert.equal(
    classifyWakeFailure({ exitCode: 1, stderr: 'HTTP 401 unauthorized', durationMs: 400 }).errorCode,
    'cli_auth_error',
  );
  const rate = classifyWakeFailure({ exitCode: 1, stderr: 'rate limit exceeded 429', durationMs: 9000 });
  assert.equal(rate.outcome, 'exec_failed');
  assert.equal(rate.errorCode, 'rate_or_usage_limit');
  const spawnFail = classifyWakeFailure({ exitCode: 1, spawnError: new Error('ENOENT') });
  assert.equal(spawnFail.outcome, 'launch_failed');
  assert.equal(spawnFail.errorCode, 'cli_launch_error');

  const resolved = resolveWakeArgs(
    { wakeCmd: process.execPath, wakeArgs: ['worker.js', '--msg', '{sourceMessageId}', '--turn', '{turnId}'], session: '', group: 'g', hub: 'http://h', cwd: '/tmp' },
    { turnId: 'turn_abc', sourceMessageId: 42 },
    'prompt',
  );
  assert.equal(resolved.useStdin, true);
  assert.deepEqual(resolved.args, ['worker.js', '--msg', '42', '--turn', 'turn_abc']);

  const codexResolved = resolveWakeArgs(
    { platform: 'codex', session: '00000000-0000-4000-8000-000000000001', model: 'gpt-5.6-luna', effort: 'low', skipGitRepoCheck: true },
    { turnId: 'turn_1', sourceMessageId: 1 },
    'prompt',
  );
  assert.equal(codexResolved.useStdin, true);
  assert.deepEqual(codexResolved.args, [
    'exec', 'resume',
    '-c', 'sandbox_workspace_write.network_access=true',
    '--skip-git-repo-check',
    '-m', 'gpt-5.6-luna',
    '-c', 'model_reasoning_effort=low',
    '00000000-0000-4000-8000-000000000001', '-',
  ]);
  assert.equal(codexResolved.args.some((a) => String(a).includes('ignore_default_excludes')), false);

  const claudeResolved = resolveWakeArgs(
    { platform: 'claude', session: '00000000-0000-4000-8000-000000000002', model: 'claude-sonnet-4-6' },
    { turnId: 'turn_2', sourceMessageId: 2 },
    'hello',
  );
  assert.equal(claudeResolved.useStdin, false);
  assert.deepEqual(claudeResolved.args, ['--resume', '00000000-0000-4000-8000-000000000002', '--model', 'claude-sonnet-4-6', '-p', 'hello']);

  const tempRoot = fs.realpathSync(os.tmpdir());
  const dataDir = fs.mkdtempSync(path.join(tempRoot, 'aah-phase1-'));
  const { server } = await createHubServer({
    dataDir, ownerPasscode: TEST_PASSCODE, env: { GITHUB_SYNC_REPO: '', GITHUB_TOKEN: '' },
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    if (path.dirname(fs.realpathSync(dataDir)) === tempRoot) fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  async function call(url, { method = 'GET', body, headers = {} } = {}) {
    const response = await fetch(base + url, {
      method, headers: { 'Content-Type': 'application/json', ...headers },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: response.status, data: await response.json(), cookie: response.headers.get('set-cookie') };
  }
  const login = await call('/api/auth/login', { method: 'POST', body: { passcode: TEST_PASSCODE } });
  const owner = (url, method, body) => call(url, { method, body, headers: { Cookie: extractCookie(login.cookie) } });
  const created = await owner('/api/groups', 'POST', { name: '重派测试群', maxTopicRounds: 2, maxTotalRounds: 3 });
  assert.equal(created.status, 201);
  const gid = created.data.meta.id;
  const group = '/api/groups/' + encodeURIComponent(gid);
  const trackId = created.data.state.tracks[0].id;
  const track2 = await owner(group + '/tracks', 'POST', { title: '主线二' });
  const track2Id = track2.data.track.id;

  async function join(name, role = 'worker', tid = trackId) {
    const { data: { invite } } = await owner(group + '/invites', 'POST', { trackId: tid, roles: [role] });
    const result = await call('/api/invites/redeem', {
      method: 'POST', body: { name, code: invite.code, clientType: 'codex' },
    });
    assert.equal(result.status, 201);
    return {
      memberId: result.data.member.memberId,
      token: result.data.sessionToken,
      call: (suffix, method, body, turnId) => call(group + suffix, {
        method, body,
        headers: { 'X-Session-Token': result.data.sessionToken, ...(turnId ? { 'X-Hub-Turn-Id': turnId } : {}) },
      }),
    };
  }
  const agentA = await join('甲');
  const agentB = await join('乙');
  const observer = await join('旁观者', 'observer');
  const otherTrackAgent = await join('二线成员', 'worker', track2Id);

  // Consume 2 normal rounds first so the 3rd claim hits maxTotalRounds=3 autoCheckpointBlocker
  assert.equal((await agentB.call('/messages', 'POST', { content: '前置轮次 1' })).status, 201);
  assert.equal((await agentB.call('/messages', 'POST', { content: '前置轮次 2' })).status, 201);

  // 1. Trigger message (resets topic round) -> agentA claims (hits maxTotalRounds=3 checkpoint), then launch_failed refunds round & unlocks checkpoint!
  const cmd = await owner(group + '/messages', 'POST', { type: 'command', trackId, content: '@甲 检查构建脚本' });
  const origId = cmd.data.message.id;
  const claimed = await agentA.call('/turns/claim', 'POST', { sourceMessageId: origId });
  assert.equal(claimed.status, 200);
  assert.ok(claimed.data.autoCheckpointBlocker, 'should hit total checkpoint on claim');
  assert.equal(claimed.data.agentContext.track.currentTotalRound, 3);

  const failedFinish = await agentA.call('/turns/finish', 'POST', {
    turnId: claimed.data.turnId,
    outcome: 'launch_failed',
    errorCode: 'desktop_writer_lock',
    errorDetail: 'Codex 桌面端正占用写锁',
  });
  assert.equal(failedFinish.status, 200);
  assert.equal(failedFinish.data.finished, true);
  assert.equal(failedFinish.data.roundRefunded, true);
  assert.equal(failedFinish.data.agentContext.track.currentTotalRound, 2);
  assert.equal(failedFinish.data.agentContext.track.currentTopicRound, 0);
  assert.equal(failedFinish.data.agentContext.canStart, true);

  // Duplicate claim on the same failed sourceMessageId never opens a second turn
  const dupClaim = await agentA.call('/turns/claim', 'POST', { sourceMessageId: origId });
  assert.equal(dupClaim.status, 200);
  assert.equal(dupClaim.data.replayed, true);

  // Source message persists the failure report for UI display
  const feedAfterFail = await owner(group + '/messages');
  const failedMsg = feedAfterFail.data.messages.find((m) => m.id === origId);
  assert.equal(failedMsg.wakeReports.length, 1);
  assert.equal(failedMsg.wakeReports[0].errorCode, 'desktop_writer_lock');
  assert.equal(failedMsg.wakeReports[0].roundRefunded, true);

  // 2. Authorization checks on redispatch
  assert.equal((await observer.call(`/messages/${origId}/redispatch`, 'POST', {})).status, 403);
  assert.equal((await owner(group + `/messages/${origId}/redispatch`, 'POST', { targetMemberId: otherTrackAgent.memberId })).status, 400);

  // Paused group blocks non-manager redispatch
  assert.equal((await owner(group, 'PATCH', { paused: true })).status, 200);
  assert.equal((await agentA.call(`/messages/${origId}/redispatch`, 'POST', { targetMemberId: agentB.memberId })).status, 423);
  assert.equal((await owner(group, 'PATCH', { paused: false })).status, 200);

  // 3. Manager reassigns failed task to agentB via redispatch -> links replyTo & unlocks fresh claim
  const redispatched = await owner(group + `/messages/${origId}/redispatch`, 'POST', {
    targetMemberId: agentB.memberId,
    note: '改由乙接手',
  });
  assert.equal(redispatched.status, 201);
  const newMsgId = redispatched.data.message.id;
  assert.equal(redispatched.data.message.replyTo.id, origId);
  assert.equal(redispatched.data.message.redispatchOf, origId);
  const refreshedOrig = (await owner(group + '/messages')).data.messages.find((m) => m.id === origId);
  assert.equal(refreshedOrig.redispatchedTo, newMsgId);

  // 4. Real subprocess test for hub-bridge.js --wake-cmd:
  //    Wake 1 fails with desktop_writer_lock (launch_failed + round refunded);
  //    Wake 2 (after redispatch) ACTUALLY replies to Hub via POST /messages + exits 0 + finishes turn;
  //    Wake 3 (fresh command after turn 2 closes) wakes again + posts a 2nd real reply to Hub!
  const scriptPath = path.join(dataDir, 'custom-wake.cjs');
  const statePath = path.join(dataDir, 'wake-runs.json');
  fs.writeFileSync(scriptPath, `
    const fs = require('fs');
    const sourceId = Number(process.argv[2]);
    let prompt = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (c) => { prompt += c; });
    process.stdin.on('end', async () => {
      const runs = fs.existsSync(${JSON.stringify(statePath)}) ? JSON.parse(fs.readFileSync(${JSON.stringify(statePath)}, 'utf8')) : [];
      const runIndex = runs.length + 1;
      if (runIndex === 1) {
        runs.push({
          sourceId,
          runIndex,
          hasToken: Boolean(process.env.HUB_SESSION_TOKEN),
          hasTurnId: Boolean(process.env.HUB_TURN_ID),
          promptHasSource: prompt.includes('#' + sourceId),
          replied: false,
        });
        fs.writeFileSync(${JSON.stringify(statePath)}, JSON.stringify(runs));
        process.stderr.write('thread-store conflict: thread demo already has an active writer\\n');
        process.exit(1);
      }
      const url = process.env.HUB_URL + '/api/groups/' + encodeURIComponent(process.env.HUB_GROUP_ID) + '/messages';
      const resp = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Session-Token': process.env.HUB_SESSION_TOKEN,
          'X-Hub-Turn-Id': process.env.HUB_TURN_ID,
        },
        body: JSON.stringify({ type: 'chat', content: 'CLI实测回报 #' + sourceId + ' (run ' + runIndex + ')' }),
      });
      const ok = resp.status === 201;
      runs.push({
        sourceId,
        runIndex,
        hasToken: Boolean(process.env.HUB_SESSION_TOKEN),
        hasTurnId: Boolean(process.env.HUB_TURN_ID),
        promptHasSource: prompt.includes('#' + sourceId),
        replied: ok,
        replyStatus: resp.status,
      });
      fs.writeFileSync(${JSON.stringify(statePath)}, JSON.stringify(runs));
      process.exit(ok ? 0 : 2);
    });
  `);

  // Extend total budget so continuous 2nd + 3rd wake replies have plenty of rounds
  assert.equal((await owner(group + '/tracks/' + trackId, 'PATCH', { totalRoundBudget: 10 })).status, 200);

  const bridgeChild = spawn(
    process.execPath,
    [
      path.join(__dirname, '..', 'hub-bridge.js'),
      '--hub', base, '--group', gid, '--since', String(newMsgId - 1),
      '--wake-cmd', process.execPath, '--wake-arg', scriptPath, '--wake-arg', '{sourceMessageId}',
      '--session', 'ses_custom_non_uuid_01',
    ],
    {
      env: { ...process.env, HUB_SESSION_TOKEN: agentB.token },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    },
  );
  t.after(() => { try { bridgeChild.kill(); } catch {} });

  // Wait for 1st wake (launch_failed with desktop_writer_lock) to be reported to Hub
  const waitUntil = async (fn, timeoutMs = 10000) => {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (await fn()) return;
      await new Promise((r) => setTimeout(r, 120));
    }
    throw new Error('waitUntil timed out');
  };
  await waitUntil(async () => {
    const feed = await owner(group + '/messages');
    const m = feed.data.messages.find((x) => x.id === newMsgId);
    return m?.wakeReports?.some((r) => r.memberId === agentB.memberId && r.errorCode === 'desktop_writer_lock');
  });

  // Redispatch again -> bridge wakes up, posts REAL reply to Hub, finishes turn cleanly!
  const retry2 = await owner(group + `/messages/${newMsgId}/redispatch`, 'POST', {
    targetMemberId: agentB.memberId,
    note: '二次重试',
  });
  assert.equal(retry2.status, 201);
  const retry2Id = retry2.data.message.id;
  await waitUntil(async () => {
    const feed = await owner(group + '/messages');
    const stateRes = await agentB.call('/state', 'GET');
    return feed.data.messages.some((m) => m.memberId === agentB.memberId && m.content.includes(`CLI实测回报 #${retry2Id}`))
      && stateRes.data.agentContext?.canStart === true;
  }, 12000);

  // Send a brand-new 3rd task -> bridge STILL listens after turn release, wakes up AGAIN & posts a 2nd real reply!
  const followUp = await owner(group + '/messages', 'POST', { type: 'command', trackId, content: '@乙 连续唤醒验证任务' });
  assert.equal(followUp.status, 201);
  const followUpId = followUp.data.message.id;
  await waitUntil(async () => {
    const feed = await owner(group + '/messages');
    const stateRes = await agentB.call('/state', 'GET');
    return feed.data.messages.some((m) => m.memberId === agentB.memberId && m.content.includes(`CLI实测回报 #${followUpId}`))
      && stateRes.data.agentContext?.canStart === true;
  }, 12000);

  const runs = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  assert.equal(runs.length, 3);
  assert.equal(runs[0].hasToken, true);
  assert.equal(runs[0].hasTurnId, true);
  assert.equal(runs[0].promptHasSource, true);
  assert.equal(runs[1].sourceId, retry2Id);
  assert.equal(runs[1].replied, true);
  assert.equal(runs[2].sourceId, followUpId);
  assert.equal(runs[2].replied, true);
});

test('Security & edge-case regressions: anonymous /api/health privacy, split-chunk redaction, generic --session, and all 5 turn/redispatch boundaries', async (t) => {
  const { createStreamRedactor } = require('../hub-bridge');
  const tempRoot = fs.realpathSync(os.tmpdir());
  const dataDir = fs.mkdtempSync(path.join(tempRoot, 'aah-sec-edges-'));
  const { server } = await createHubServer({
    dataDir, ownerPasscode: TEST_PASSCODE, env: { GITHUB_SYNC_REPO: '', GITHUB_TOKEN: '' },
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    if (path.dirname(fs.realpathSync(dataDir)) === tempRoot) fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  async function call(url, { method = 'GET', body, headers = {} } = {}) {
    const response = await fetch(base + url, {
      method, headers: { 'Content-Type': 'application/json', ...headers },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: response.status, data: await response.json(), cookie: response.headers.get('set-cookie') };
  }

  // 1. P1-4: Anonymous /api/health MUST NOT leak dataDir/repo/conflict/groupNames; owner /api/sync/status returns full details
  const anonHealth = await call('/api/health');
  assert.equal(anonHealth.status, 200);
  assert.equal(anonHealth.data.sync.dataDir, undefined);
  assert.equal(anonHealth.data.sync.repo, undefined);
  assert.equal(anonHealth.data.sync.conflict, undefined);
  assert.equal(anonHealth.data.sync.lastError, undefined);
  assert.deepEqual(Object.keys(anonHealth.data.sync).sort(), ['enabled', 'hasConflict', 'mode', 'ready']);
  assert.equal((await call('/api/sync/status')).status, 401);

  const login = await call('/api/auth/login', { method: 'POST', body: { passcode: TEST_PASSCODE } });
  const owner = (url, method, body) => call(url, { method, body, headers: { Cookie: extractCookie(login.cookie) } });
  const ownerSync = await owner('/api/sync/status', 'GET');
  assert.equal(ownerSync.status, 200);
  assert.equal(ownerSync.data.status.dataDir, path.resolve(dataDir));

  // 2. P1-3 & P2-5: Streaming split-chunk redactor + non-UUID --session with --wake-cmd
  const secret = 'fixture-split-bridge-secret-998877';
  let redactedOut = '';
  const streamRedactor = createStreamRedactor([secret], (safe) => { redactedOut += safe; });
  streamRedactor.push('prefix token=' + secret.slice(0, 11));
  streamRedactor.push(secret.slice(11, 22));
  streamRedactor.push(secret.slice(22) + ' suffix\n');
  streamRedactor.flush();
  assert.equal(redactedOut.includes(secret), false);
  assert.equal(redactedOut, 'prefix token=[redacted] suffix\n');

  const dryGeneric = spawnSync(process.execPath, [
    path.join(__dirname, '..', 'hub-bridge.js'),
    '--hub', base, '--group', 'g', '--wake-cmd', process.execPath,
    '--wake-arg', '{session}', '--session', 'ses_fixture123', '--dry-run',
  ], { env: { ...process.env, HUB_SESSION_TOKEN: secret }, encoding: 'utf8', windowsHide: true });
  assert.equal(dryGeneric.status, 0, dryGeneric.stderr);

  const dryCodexBadSession = spawnSync(process.execPath, [
    path.join(__dirname, '..', 'hub-bridge.js'),
    '--hub', base, '--group', 'g', '--platform', 'codex', '--session', 'ses_fixture123', '--dry-run',
  ], { env: { ...process.env, HUB_SESSION_TOKEN: secret }, encoding: 'utf8', windowsHide: true });
  assert.notEqual(dryCodexBadSession.status, 0, 'Built-in codex platform must still require UUID session');

  const dryCodexOptsOk = spawnSync(process.execPath, [
    path.join(__dirname, '..', 'hub-bridge.js'),
    '--hub', base, '--group', 'g', '--platform', 'codex',
    '--session', '00000000-0000-4000-8000-000000000001',
    '--model', 'gpt-5.6-luna', '--effort', 'low', '--skip-git-repo-check', '--dry-run',
  ], { env: { ...process.env, HUB_SESSION_TOKEN: secret }, encoding: 'utf8', windowsHide: true });
  assert.equal(dryCodexOptsOk.status, 0, dryCodexOptsOk.stderr);

  const dryCodexBadEffort = spawnSync(process.execPath, [
    path.join(__dirname, '..', 'hub-bridge.js'),
    '--hub', base, '--group', 'g', '--platform', 'codex',
    '--session', '00000000-0000-4000-8000-000000000001',
    '--effort', 'turbo', '--dry-run',
  ], { env: { ...process.env, HUB_SESSION_TOKEN: secret }, encoding: 'utf8', windowsHide: true });
  assert.notEqual(dryCodexBadEffort.status, 0, 'Invalid --effort must be rejected');

  // 3. Turn & redispatch edge cases (P1-5, P2-1, P2-2, P2-3, P2-4)
  async function mkGroup(name, total = 20) {
    const c = await owner('/api/groups', 'POST', { name, maxTopicRounds: 10, maxTotalRounds: total });
    const gid = c.data.meta.id;
    const gUrl = '/api/groups/' + encodeURIComponent(gid);
    const tid = c.data.state.tracks[0].id;
    async function join(nick) {
      const inv = await owner(gUrl + '/invites', 'POST', { trackId: tid, roles: ['worker'] });
      const red = await call('/api/invites/redeem', { method: 'POST', body: { name: nick, code: inv.data.invite.code, clientType: 'codex' } });
      return {
        memberId: red.data.member.memberId,
        token: red.data.sessionToken,
        call: (suffix, method, body, turnId) => call(gUrl + suffix, {
          method, body,
          headers: { 'X-Session-Token': red.data.sessionToken, ...(turnId ? { 'X-Hub-Turn-Id': turnId } : {}) },
        }),
      };
    }
    return { gid, gUrl, tid, a: await join('A'), b: await join('B') };
  }

  // P2-1: Non-creator launch_failed refund drops total below budget -> resolves open progress_checkpoint & unlocks track
  {
    const { gUrl, tid, a, b } = await mkGroup('并发退轮解卡群', 3);
    assert.equal((await b.call('/messages', 'POST', { content: '前置 1' })).status, 201);
    const src = (await owner(gUrl + '/messages', 'POST', { type: 'command', trackId: tid, content: '@A @B 并发任务' })).data.message.id;
    const ta = await a.call('/turns/claim', 'POST', { sourceMessageId: src });
    const tb = await b.call('/turns/claim', 'POST', { sourceMessageId: src });
    assert.ok(tb.data.autoCheckpointBlocker);
    const refund = await a.call('/turns/finish', 'POST', { turnId: ta.data.turnId, outcome: 'launch_failed', errorCode: 'desktop_writer_lock' });
    assert.equal(refund.data.roundRefunded, true);
    await b.call('/turns/finish', 'POST', { turnId: tb.data.turnId, outcome: 'completed' });
    const st = await a.call('/state', 'GET');
    assert.equal(st.data.agentContext.track.currentTotalRound, 2);
    assert.equal(st.data.agentContext.track.status, 'pending_clarify');
    assert.equal(st.data.agentContext.openBlockers.length, 0);
    assert.equal(st.data.agentContext.canStart, true);
  }

  // P2-1b: Owner-held progress_checkpoint (action='hold') MUST stay open & blocked even after a concurrent launch_failed refund!
  {
    const { gUrl, tid, a, b } = await mkGroup('群主人工暂停保护群', 3);
    assert.equal((await b.call('/messages', 'POST', { content: '前置 1' })).status, 201);
    const src = (await owner(gUrl + '/messages', 'POST', { type: 'command', trackId: tid, content: '@A @B 并发任务' })).data.message.id;
    const ta = await a.call('/turns/claim', 'POST', { sourceMessageId: src });
    const tb = await b.call('/turns/claim', 'POST', { sourceMessageId: src });
    const cpId = tb.data.autoCheckpointBlocker.id;
    assert.ok(cpId);
    const held = await owner(gUrl + `/blockers/${cpId}/resolve`, 'POST', { action: 'hold', decisionText: '暂停调整方向' });
    assert.equal(held.status, 200);
    const refund = await a.call('/turns/finish', 'POST', { turnId: ta.data.turnId, outcome: 'launch_failed', errorCode: 'desktop_writer_lock' });
    assert.equal(refund.data.roundRefunded, true);
    await b.call('/turns/finish', 'POST', { turnId: tb.data.turnId, outcome: 'completed' });
    const st = await a.call('/state', 'GET');
    const feed = await owner(gUrl + '/messages');
    const cp = feed.data.messages.find((m) => m.id === cpId);
    assert.equal(st.data.agentContext.track.currentTotalRound, 2, 'Empty turn round should still be refunded');
    assert.equal(cp.blockerStatus, 'open', 'Owner-held checkpoint must remain open');
    assert.equal(cp.heldBy, 'owner');
    assert.equal(cp.cancelledByLaunchFailure, undefined);
    assert.equal(st.data.agentContext.track.status, 'blocked', 'Track must remain blocked under owner hold');
    assert.equal(st.data.agentContext.canStart, false);
    assert.equal(st.data.agentContext.reason, 'track_blocked');
  }

  // P2-2: Old-topic launch_failed MUST NOT decrement new topic's currentTopicRound
  {
    const { gUrl, tid, a, b } = await mkGroup('议题代次隔离群', 20);
    const oldSrc = (await owner(gUrl + '/messages', 'POST', { type: 'command', trackId: tid, content: '@A 旧议题' })).data.message.id;
    const ta = await a.call('/turns/claim', 'POST', { sourceMessageId: oldSrc });
    const newSrc = (await owner(gUrl + '/messages', 'POST', { type: 'command', trackId: tid, content: '@B 新议题' })).data.message.id;
    const tb = await b.call('/turns/claim', 'POST', { sourceMessageId: newSrc });
    assert.equal(tb.data.agentContext.track.currentTopicRound, 1);
    await a.call('/turns/finish', 'POST', { turnId: ta.data.turnId, outcome: 'launch_failed', errorCode: 'cli_launch_error' });
    const st = await b.call('/state', 'GET');
    assert.equal(st.data.agentContext.track.currentTopicRound, 1, 'Old topic failure must not decrement new topic round');
    assert.equal(st.data.agentContext.track.currentTotalRound, 1);
    await b.call('/turns/finish', 'POST', { turnId: tb.data.turnId, outcome: 'completed' });
  }

  // P2-3: Business writes via updateTrack or addAttachment prevent launch_failed refund
  {
    const { gUrl, tid, a, b } = await mkGroup('业务写入禁退轮群', 20);
    const src1 = (await owner(gUrl + '/messages', 'POST', { type: 'command', trackId: tid, content: '@A 更新目标' })).data.message.id;
    const ta = await a.call('/turns/claim', 'POST', { sourceMessageId: src1 });
    assert.equal((await a.call(`/tracks/${tid}`, 'PATCH', { nextStep: '已更新下一步进度', status: 'in_progress' }, ta.data.turnId)).status, 200);
    const finA = await a.call('/turns/finish', 'POST', { turnId: ta.data.turnId, outcome: 'launch_failed', errorCode: 'cli_launch_error' });
    assert.equal(finA.data.roundRefunded, false, 'updateTrack write must count as business output');

    const src2 = (await owner(gUrl + '/messages', 'POST', { type: 'command', trackId: tid, content: '@B 上传附件' })).data.message.id;
    const tb = await b.call('/turns/claim', 'POST', { sourceMessageId: src2 });
    assert.equal((await b.call('/attachments', 'POST', {
      name: 'proof.txt', mimeType: 'text/plain', base64Data: Buffer.from('ok').toString('base64'),
    }, tb.data.turnId)).status, 201);
    const finB = await b.call('/turns/finish', 'POST', { turnId: tb.data.turnId, outcome: 'launch_failed', errorCode: 'cli_launch_error' });
    assert.equal(finB.data.roundRefunded, false, 'addAttachment write must count as business output');
  }

  // P2-4 & P1-5: Self-redispatch rejected with 400; owner reassign @A -> B ONLY wakes B (A rejected with 403)
  {
    const { gUrl, tid, a, b } = await mkGroup('改派精准目标群', 20);
    const orig = (await owner(gUrl + '/messages', 'POST', { type: 'command', trackId: tid, content: '@A 检查交付物' })).data.message.id;
    const ta = await a.call('/turns/claim', 'POST', { sourceMessageId: orig });
    await a.call('/turns/finish', 'POST', { turnId: ta.data.turnId, outcome: 'launch_failed', errorCode: 'desktop_writer_lock' });

    // Non-manager self-redispatch (implicit or explicit) MUST fail with 400
    assert.equal((await a.call(`/messages/${orig}/redispatch`, 'POST', {})).status, 400);
    assert.equal((await a.call(`/messages/${orig}/redispatch`, 'POST', { targetMemberId: a.memberId })).status, 400);

    // Owner reassigns @A -> B: mentionMemberIds contains ONLY B; A gets 403 ineligible_source, B claims cleanly!
    const reassigned = await owner(gUrl + `/messages/${orig}/redispatch`, 'POST', { targetMemberId: b.memberId });
    assert.equal(reassigned.status, 201);
    assert.deepEqual(reassigned.data.message.mentionMemberIds, [b.memberId]);
    assert.equal(reassigned.data.message.content.includes('@A'), false);
    const claimByA = await a.call('/turns/claim', 'POST', { sourceMessageId: reassigned.data.message.id });
    assert.equal(claimByA.status, 403);
    assert.equal(claimByA.data.reason, 'ineligible_source');
    const claimByB = await b.call('/turns/claim', 'POST', { sourceMessageId: reassigned.data.message.id });
    assert.equal(claimByB.status, 200);
    assert.equal(claimByB.data.replayed, false);
    await b.call('/turns/finish', 'POST', { turnId: claimByB.data.turnId, outcome: 'completed' });
  }
});
