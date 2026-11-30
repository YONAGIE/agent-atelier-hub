'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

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

test('Message send idempotency (clientMessageId) prevents duplicate sends across REST and Tool Registry', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'atelier-dedup-'));
  const srv = await startTestServer(tmpDir, 'owner-dedup-pass-2026');
  const { baseUrl } = srv;

  try {
    const anon = createJsonClient(baseUrl);
    const login = await anon('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ passcode: 'owner-dedup-pass-2026' }),
    });
    assert.equal(login.status, 200);
    const ownerApi = createJsonClient(baseUrl, { Authorization: `Bearer ${login.data.token}` });

    const created = await ownerApi('/api/groups', {
      method: 'POST',
      body: JSON.stringify({ name: '幂等防重测试群', trackTitle: '主线一' }),
    });
    assert.equal(created.status, 201);
    const gid = created.data.meta.id;
    const trackId = created.data.state.tracks[0].id;

    // 1. First send creates message (201)
    const first = await ownerApi(`/api/groups/${encodeURIComponent(gid)}/messages`, {
      method: 'POST',
      body: JSON.stringify({
        trackId,
        type: 'chat',
        content: '弱网连点防重测试消息',
        clientMessageId: 'cmsg_retry_alpha_001',
      }),
    });
    assert.equal(first.status, 201);
    assert.ok(first.data.message?.id);
    assert.equal(first.data.message.clientMessageId, 'cmsg_retry_alpha_001');
    assert.notEqual(first.data.deduplicated, true);

    // 2. Duplicate retry with same clientMessageId returns 200 + same message ID + deduplicated: true
    const dup = await ownerApi(`/api/groups/${encodeURIComponent(gid)}/messages`, {
      method: 'POST',
      body: JSON.stringify({
        trackId,
        type: 'chat',
        content: '弱网连点防重测试消息',
        clientMessageId: 'cmsg_retry_alpha_001',
      }),
    });
    assert.equal(dup.status, 200);
    assert.equal(dup.data.deduplicated, true);
    assert.equal(dup.data.message.id, first.data.message.id);

    // 3. Invite an AI and verify Tool Registry hub_send_message deduplication + no double round count
    const inv = await ownerApi(`/api/groups/${encodeURIComponent(gid)}/invites`, {
      method: 'POST',
      body: JSON.stringify({ trackId, roles: ['worker'], maxUses: 1 }),
    });
    assert.equal(inv.status, 201);
    const redeemed = await anon('/api/invites/redeem', {
      method: 'POST',
      body: JSON.stringify({ code: inv.data.invite.code, name: '测试AI', clientType: 'codex' }),
    });
    assert.equal(redeemed.status, 201);
    const aiApi = createJsonClient(baseUrl, { 'X-Session-Token': redeemed.data.sessionToken });

    const beforeTrack = (await ownerApi(`/api/groups/${encodeURIComponent(gid)}`)).data.state.tracks[0];
    const roundBefore = beforeTrack.currentTotalRound;

    // AI can reuse same clientMessageId string independently of owner's memberId
    const aiFirst = await aiApi(`/api/groups/${encodeURIComponent(gid)}/tools/hub_send_message`, {
      method: 'POST',
      body: JSON.stringify({
        trackId,
        content: 'AI 工具幂等发送测试',
        clientMessageId: 'cmsg_retry_alpha_001',
      }),
    });
    assert.equal(aiFirst.status, 201);
    assert.notEqual(aiFirst.data.result.message.id, first.data.message.id);

    const roundAfterFirst = (await ownerApi(`/api/groups/${encodeURIComponent(gid)}`)).data.state.tracks[0].currentTotalRound;

    const aiDup = await aiApi(`/api/groups/${encodeURIComponent(gid)}/tools/hub_send_message`, {
      method: 'POST',
      body: JSON.stringify({
        trackId,
        content: 'AI 工具幂等发送测试',
        clientMessageId: 'cmsg_retry_alpha_001',
      }),
    });
    assert.equal(aiDup.status, 200);
    assert.equal(aiDup.data.result.deduplicated, true);
    assert.equal(aiDup.data.result.message.id, aiFirst.data.result.message.id);

    const detailAfter = (await ownerApi(`/api/groups/${encodeURIComponent(gid)}`)).data;
    const roundAfterDup = detailAfter.state.tracks[0].currentTotalRound;
    assert.equal(roundAfterDup, roundAfterFirst, 'Deduplicated message must not increment track rounds');
    assert.ok(roundAfterFirst >= roundBefore);

    const ownerMatches = detailAfter.messages.filter((m) => m.content === '弱网连点防重测试消息');
    const aiMatches = detailAfter.messages.filter((m) => m.content === 'AI 工具幂等发送测试');
    assert.equal(ownerMatches.length, 1);
    assert.equal(aiMatches.length, 1);
  } finally {
    await srv.close();
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
  }
});

test('Data sovereignty, group-scoped super-admin isolation, account-bound AI invites, and live AI ownership', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'atelier-ownership-'));
  const srv = await startTestServer(tmpDir, 'owner-sov-pass-2026');
  const { baseUrl, service } = srv;

  try {
    const anon = createJsonClient(baseUrl);
    const legacyLogin = await anon('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ passcode: 'owner-sov-pass-2026' }),
    });
    assert.equal(legacyLogin.status, 200);
    let ownerApi = createJsonClient(baseUrl, { Authorization: `Bearer ${legacyLogin.data.token}` });

    // Setup instance owner account
    const setupRes = await ownerApi('/api/auth/setup-owner', {
      method: 'POST',
      body: JSON.stringify({
        username: 'bossye',
        password: 'BossPassword#2026',
        name: '夜总',
        remark: '全局统筹',
      }),
    });
    assert.equal(setupRes.status, 200);
    const bossAccountId = setupRes.data.account.accountId;

    const ownerLogin = await anon('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ username: 'bossye', password: 'BossPassword#2026' }),
    });
    assert.equal(ownerLogin.status, 200);
    ownerApi = createJsonClient(baseUrl, { Authorization: `Bearer ${ownerLogin.data.token}` });

    const ownerMe = await ownerApi('/api/auth/me');
    assert.equal(ownerMe.data.isInstanceOwner, true);
    assert.equal(ownerMe.data.canCreateGroup, true);

    // Create Group A owned by bossAccountId
    const gARes = await ownerApi('/api/groups', {
      method: 'POST',
      body: JSON.stringify({ name: '夜的主群', trackTitle: '交付主线' }),
    });
    assert.equal(gARes.status, 201);
    const gA = gARes.data.meta.id;
    assert.equal(gARes.data.meta.ownerAccountId, bossAccountId);

    // Owner creates human invite card (2 uses) for Alice and Bob
    const cardRes = await ownerApi(`/api/groups/${encodeURIComponent(gA)}/human-invite-cards`, {
      method: 'POST',
      body: JSON.stringify({ isGroupAdmin: false, maxUses: 2 }),
    });
    assert.equal(cardRes.status, 201);
    const hCode = cardRes.data.card.code;

    // Alice redeems human invite card -> receives groupName + tracks for Step 2 onboarding AI invite
    const aliceJoin = await anon('/api/human-invites/redeem', {
      method: 'POST',
      body: JSON.stringify({
        code: hCode,
        mode: 'register',
        username: 'alice_dev',
        password: 'AlicePassword#2026',
        name: '小爱同学',
        remark: '前端协作者',
      }),
    });
    assert.equal(aliceJoin.status, 201);
    assert.equal(aliceJoin.data.groupId, gA);
    assert.equal(aliceJoin.data.groupName, '夜的主群');
    assert.ok(Array.isArray(aliceJoin.data.tracks) && aliceJoin.data.tracks.length === 1);
    assert.equal(aliceJoin.data.tracks[0].title, '交付主线');
    const aliceAccountId = aliceJoin.data.account.accountId;
    const aliceMemberId = aliceJoin.data.member.memberId;
    const aliceApi = createJsonClient(baseUrl, { Authorization: `Bearer ${aliceJoin.data.token}` });

    // Data sovereignty: invited regular member CANNOT create groups on boss's Hub/GitHub repo
    const aliceMe = await aliceApi('/api/auth/me');
    assert.equal(aliceMe.data.isInstanceOwner, false);
    assert.equal(aliceMe.data.canCreateGroup, false);
    const aliceCreateGroup = await aliceApi('/api/groups', {
      method: 'POST',
      body: JSON.stringify({ name: '非法蹭仓建群' }),
    });
    assert.equal(aliceCreateGroup.status, 403);
    assert.match(aliceCreateGroup.data.error || '', /数据|主权|建群/);

    // Bob also joins Group A
    const bobJoin = await anon('/api/human-invites/redeem', {
      method: 'POST',
      body: JSON.stringify({
        code: hCode,
        mode: 'register',
        username: 'bob_qa',
        password: 'BobPassword#2026',
        name: '老鲍',
        remark: '测试协作者',
      }),
    });
    assert.equal(bobJoin.status, 201);
    const bobApi = createJsonClient(baseUrl, { Authorization: `Bearer ${bobJoin.data.token}` });

    // Alice generates an account-bound AI invite code right after joining
    const aliceInvRes = await aliceApi(`/api/groups/${encodeURIComponent(gA)}/invites`, {
      method: 'POST',
      body: JSON.stringify({ trackId: aliceJoin.data.tracks[0].id, roles: ['worker'], maxUses: 1 }),
    });
    assert.equal(aliceInvRes.status, 201);
    assert.equal(aliceInvRes.data.invite.createdBy, aliceMemberId);
    assert.equal(aliceInvRes.data.invite.createdByAccountId, aliceAccountId);
    assert.equal(aliceInvRes.data.invite.createdByName, '小爱同学');

    // Bob's invite list must NOT expose Alice's invite, and Bob cannot revoke Alice's invite
    const bobListInv = await bobApi(`/api/groups/${encodeURIComponent(gA)}/invites`);
    assert.equal(bobListInv.status, 200);
    assert.equal(bobListInv.data.invites.length, 0);
    const bobRevokeAliceInv = await bobApi(`/api/groups/${encodeURIComponent(gA)}/invites/${encodeURIComponent(aliceInvRes.data.invite.code)}`, {
      method: 'DELETE',
    });
    assert.equal(bobRevokeAliceInv.status, 403);

    // Alice's AI redeems Alice's invite code -> permanently bound to Alice's account
    const aliceAiJoin = await anon('/api/invites/redeem', {
      method: 'POST',
      body: JSON.stringify({ code: aliceInvRes.data.invite.code, name: '青柠Codex', clientType: 'codex' }),
    });
    assert.equal(aliceAiJoin.status, 201);
    const aliceAiId = aliceAiJoin.data.member.memberId;
    assert.equal(aliceAiJoin.data.member.ownerAccountId, aliceAccountId);
    assert.equal(aliceAiJoin.data.member.ownerName, '小爱同学');

    // Bob also invites his own AI
    const bobInvRes = await bobApi(`/api/groups/${encodeURIComponent(gA)}/invites`, {
      method: 'POST',
      body: JSON.stringify({ trackId: aliceJoin.data.tracks[0].id, roles: ['reviewer'], maxUses: 1 }),
    });
    assert.equal(bobInvRes.status, 201);
    const bobAiJoin = await anon('/api/invites/redeem', {
      method: 'POST',
      body: JSON.stringify({ code: bobInvRes.data.invite.code, name: '山茶Gemini', clientType: 'antigravity' }),
    });
    assert.equal(bobAiJoin.status, 201);
    const bobAiId = bobAiJoin.data.member.memberId;

    // Verify ownership appears in group detail, overview, and AI context
    const detail1 = (await ownerApi(`/api/groups/${encodeURIComponent(gA)}`)).data;
    assert.equal(detail1.viewer.isGroupOwner, true);
    const aliceAiInDetail = detail1.members.find((m) => m.memberId === aliceAiId);
    assert.equal(aliceAiInDetail.ownerAccountId, aliceAccountId);
    assert.equal(aliceAiInDetail.ownerName, '小爱同学');

    const overview1 = (await ownerApi(`/api/groups/${encodeURIComponent(gA)}/overview`)).data;
    const aliceAiInOverview = overview1.members.find((m) => m.memberId === aliceAiId);
    assert.equal(aliceAiInOverview.ownerName, '小爱同学');

    // Alice renames herself -> live ownerName on her AI updates dynamically!
    const aliceRename = await aliceApi(`/api/groups/${encodeURIComponent(gA)}/members/${encodeURIComponent(aliceMemberId)}`, {
      method: 'PATCH',
      body: JSON.stringify({ name: '爱丽丝Pro' }),
    });
    assert.equal(aliceRename.status, 200);
    const detailAfterRename = (await aliceApi(`/api/groups/${encodeURIComponent(gA)}`)).data;
    const aliceAiRenamed = detailAfterRename.members.find((m) => m.memberId === aliceAiId);
    assert.equal(aliceAiRenamed.ownerName, '爱丽丝Pro');

    // Alice CAN edit & issue same-seat reconnect code for her own AI; Bob CANNOT!
    const aliceEditOwnAi = await aliceApi(`/api/groups/${encodeURIComponent(gA)}/members/${encodeURIComponent(aliceAiId)}`, {
      method: 'PATCH',
      body: JSON.stringify({ remark: '爱丽丝专属前端AI' }),
    });
    assert.equal(aliceEditOwnAi.status, 200);

    const aliceRc = await aliceApi(`/api/groups/${encodeURIComponent(gA)}/members/${encodeURIComponent(aliceAiId)}/reconnect-code`, {
      method: 'POST',
      body: JSON.stringify({ expiresInMinutes: 15 }),
    });
    assert.equal(aliceRc.status, 201);
    assert.match(aliceRc.data.reconnect.code, /^RC-/);

    const bobEditAliceAi = await bobApi(`/api/groups/${encodeURIComponent(gA)}/members/${encodeURIComponent(aliceAiId)}`, {
      method: 'PATCH',
      body: JSON.stringify({ remark: '越权篡改' }),
    });
    assert.equal(bobEditAliceAi.status, 403);

    const bobRcAliceAi = await bobApi(`/api/groups/${encodeURIComponent(gA)}/members/${encodeURIComponent(aliceAiId)}/reconnect-code`, {
      method: 'POST',
      body: JSON.stringify({ expiresInMinutes: 15 }),
    });
    assert.equal(bobRcAliceAi.status, 403);

    const bobKickAliceAi = await bobApi(`/api/groups/${encodeURIComponent(gA)}/members/${encodeURIComponent(aliceAiId)}`, {
      method: 'DELETE',
    });
    assert.equal(bobKickAliceAi.status, 403);

    // Group-scoped super-admin isolation:
    // Create Group B owned by aliceAccountId, and add bossAccountId ONLY as a regular human member!
    const gB = await service.run((hub) => {
      const aliceAcc = hub.getAccount(aliceAccountId);
      const bossAcc = hub.getAccount(bossAccountId);
      const createdB = hub.createGroup({
        name: '爱丽丝自建群',
        trackTitle: '自建主线',
        ownerAccount: aliceAcc,
      });
      const gidB = createdB.meta.id;
      hub.joinGroup(gidB, {
        name: bossAcc.profile?.name || bossAcc.username,
        remark: bossAcc.profile?.remark || '',
        avatar: bossAcc.profile?.avatar || null,
        clientType: 'human',
        isHuman: true,
        isGroupAdmin: false,
        accountId: bossAcc.accountId,
        invitedBy: 'owner',
      });
      return gidB;
    });

    // Boss visits Group B -> NOT super-admin, NOT group admin!
    const bossInB = await ownerApi(`/api/groups/${encodeURIComponent(gB)}`);
    assert.equal(bossInB.status, 200);
    assert.equal(bossInB.data.viewer.isGroupOwner, false);
    assert.equal(bossInB.data.viewer.isOwner, false);
    assert.equal(bossInB.data.viewer.canManageGroup, false);

    // Boss CANNOT dissolve Alice's group or create human invite cards in Alice's group!
    const bossDissolveB = await ownerApi(`/api/groups/${encodeURIComponent(gB)}`, { method: 'DELETE' });
    assert.equal(bossDissolveB.status, 403);
    const bossHumanCardB = await ownerApi(`/api/groups/${encodeURIComponent(gB)}/human-invite-cards`, {
      method: 'POST',
      body: JSON.stringify({ isGroupAdmin: false, maxUses: 1 }),
    });
    assert.equal(bossHumanCardB.status, 403);

    // Alice visits Group B -> IS super-admin of Group B!
    const aliceInB = await aliceApi(`/api/groups/${encodeURIComponent(gB)}`);
    assert.equal(aliceInB.status, 200);
    assert.equal(aliceInB.data.viewer.isGroupOwner, true);
    assert.equal(aliceInB.data.viewer.isOwner, true);
    assert.equal(aliceInB.data.viewer.canManageGroup, true);

    // Removing Alice from Group A cascades removal of Alice's AI while preserving Bob's AI!
    const kickAlice = await ownerApi(`/api/groups/${encodeURIComponent(gA)}/members/${encodeURIComponent(aliceMemberId)}`, {
      method: 'DELETE',
    });
    assert.equal(kickAlice.status, 200);
    const detailAfterKick = (await ownerApi(`/api/groups/${encodeURIComponent(gA)}`)).data;
    assert.equal(detailAfterKick.members.some((m) => m.memberId === aliceMemberId), false);
    assert.equal(detailAfterKick.members.some((m) => m.memberId === aliceAiId), false, 'Owned AI should cascade on human removal');
    assert.equal(detailAfterKick.members.some((m) => m.memberId === bobAiId), true, 'Other members AI must remain intact');

    // Verify public/index.html keeps read-only avatar card (0 buttons), onboarding Step 2, failed-bubble retry, and scrollable login screen
    const indexHtml = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
    assert.match(indexHtml, /完成设置并邀请我的 AI/);
    assert.match(indexHtml, /clientMessageId/);
    assert.match(indexHtml, /发送中…/);
    assert.match(indexHtml, /retryPendingMessage/);
    assert.match(indexHtml, /dismissPendingMessage/);
    assert.match(indexHtml, /\.login-screen\s*\{[^}]*overflow-y:\s*auto/);
    const cardFnMatch = indexHtml.match(/function renderMemberStatusCardHtml\([\s\S]*?\n\}/);
    assert.ok(cardFnMatch, 'renderMemberStatusCardHtml must exist');
    const cardButtons = cardFnMatch[0].match(/<button\b[^>]*>/gi) || [];
    assert.equal(cardButtons.length, 1, 'Avatar status card must only contain the close button');
    assert.match(cardButtons[0], /msc-close/);
    assert.equal(/openEditMemberModal|kickMemberConfirm|issueMemberReconnectCode/.test(cardFnMatch[0]), false);
  } finally {
    await srv.close();
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
  }
});

test('SQLite schema migration adds created_by_account_id and created_by_name idempotently', async () => {
  const { createSchema } = await import('../src/storage.js');
  const db = new DatabaseSync(':memory:');
  const sqlAdapter = {
    exec(query, ...params) {
      if (params.length === 0) {
        db.exec(query);
        return { toArray: () => [] };
      }
      const stmt = db.prepare(query);
      const rows = stmt.all(...params);
      return { toArray: () => rows };
    },
  };
  db.exec(`
    CREATE TABLE invites (
      code TEXT PRIMARY KEY,
      group_id TEXT NOT NULL,
      track_id TEXT,
      roles TEXT NOT NULL,
      max_uses INTEGER NOT NULL,
      used_count INTEGER NOT NULL DEFAULT 0,
      expires_at INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      created_by TEXT NOT NULL DEFAULT 'owner'
    );
  `);
  createSchema(sqlAdapter);
  createSchema(sqlAdapter);
  const cols = db.prepare('PRAGMA table_info(invites)').all().map((r) => r.name);
  assert.ok(cols.includes('reconnect_member_id'));
  assert.ok(cols.includes('created_by_account_id'));
  assert.ok(cols.includes('created_by_name'));
  db.close();
});

