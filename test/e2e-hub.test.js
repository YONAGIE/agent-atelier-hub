'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createHubServer } = require('../server');

const TEST_PASSCODE = 'TestOwnerPass-2026-Strong!';
const TEST_AGENT_KEY = 'test-legacy-agent-key-0123456789abcdef';

function extractCookie(setCookieHeader) {
  if (!setCookieHeader) return '';
  return String(setCookieHeader).split(';')[0];
}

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
  assert.ok(indexHtml.includes('ORIGINAL_AVATAR_PRESETS'));
  assert.ok(!indexHtml.includes('/avatars/'));

  const vendorMd = await fetch(`${baseUrl}/vendor/markdown-it-15.0.3.min.js`);
  assert.equal(vendorMd.status, 200);
  const vendorHljs = await fetch(`${baseUrl}/vendor/highlight-11.12.0.min.js`);
  assert.equal(vendorHljs.status, 200);
  const bridgeRes = await fetch(`${baseUrl}/hub-bridge.js`);
  assert.equal(bridgeRes.status, 200);
  assert.equal(await bridgeRes.text(), fs.readFileSync(path.join(__dirname, '..', 'hub-bridge.js'), 'utf8'));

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
      maxTopicRounds: 3,
      maxTotalRounds: 5,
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
