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

    // Custom cross-group photo avatar via PATCH /api/auth/profile (accepts safe raster data URL, rejects SVG XSS)
    const samplePng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7+8Z8AAAAASUVORK5CYII=';
    const avatarRes = await ownerApi('/api/auth/profile', {
      method: 'PATCH',
      body: JSON.stringify({ avatar: { type: 'image', value: samplePng } }),
    });
    assert.equal(avatarRes.status, 200);
    assert.equal(avatarRes.data.account.profile.avatar.type, 'image');
    assert.equal(avatarRes.data.account.profile.avatar.value, samplePng);
    const detailAfterAvatar = (await ownerApi(`/api/groups/${encodeURIComponent(gA)}`)).data;
    const ownerMemAfterAv = detailAfterAvatar.members.find((m) => m.memberId === 'owner');
    assert.equal(ownerMemAfterAv.avatar.type, 'image');
    assert.equal(ownerMemAfterAv.avatar.value, samplePng);

    // SVG data URL must be rejected and fall back safely to a preset
    const svgRes = await ownerApi('/api/auth/profile', {
      method: 'PATCH',
      body: JSON.stringify({ avatar: { type: 'image', value: 'data:image/svg+xml;base64,PHN2Zy8+' } }),
    });
    assert.equal(svgRes.status, 200);
    assert.equal(svgRes.data.account.profile.avatar.type, 'preset');

    // Verify built frontend bundle & modular React sources keep read-only avatar card (0 buttons), onboarding Step 2, failed-bubble retry, scrollable login screen, account custom avatar upload, and clean inspector header
    const publicDir = path.join(__dirname, '..', 'public');
    const assetsDir = path.join(publicDir, 'assets');
    const builtBundle = [
      fs.readFileSync(path.join(publicDir, 'index.html'), 'utf8'),
      ...fs.readdirSync(assetsDir).filter((f) => /^hub-.*\.(js|css)$/.test(f)).map((f) => fs.readFileSync(path.join(assetsDir, f), 'utf8')),
    ].join('\n');
    const webSrcDir = path.join(__dirname, '..', 'web', 'src');
    const appSrc = fs.readFileSync(path.join(webSrcDir, 'App.tsx'), 'utf8');
    const avatarPickerSrc = fs.readFileSync(path.join(webSrcDir, 'components', 'AvatarPicker.tsx'), 'utf8');
    const statusPopoverSrc = fs.readFileSync(path.join(webSrcDir, 'components', 'MemberStatusPopover.tsx'), 'utf8');

    assert.match(builtBundle, /完成设置并邀请我的 AI/);
    assert.match(builtBundle, /clientMessageId/);
    assert.match(builtBundle, /发送中…/);
    assert.match(appSrc, /retryPendingMessage/);
    assert.match(appSrc, /dismissPendingMessage/);
    assert.match(avatarPickerSrc, /uploadAccountAvatarFile/);
    assert.match(builtBundle, /insp-header-bar/);
    assert.match(builtBundle, /\.login-screen\{[^}]*overflow-y:auto|\.login-screen\s*\{[^}]*overflow-y:\s*auto/);
    const cardButtons = statusPopoverSrc.match(/<button\b[^>]*>/gi) || [];
    assert.equal(cardButtons.length, 0, 'Read-only MemberStatusPopover must contain zero interactive buttons');
    assert.equal(/updateMember|removeMember|createReconnectCode/.test(statusPopoverSrc), false);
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

test('Explicit @mention wake rule: unmentioned messages wake 0 AIs; @AI / @所有人 / quote-reply / blocker-decision wake exact targets only', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'atelier-mention-rule-'));
  const srv = await startTestServer(tmpDir, 'owner-mention-pass-2026');
  const { baseUrl } = srv;
  try {
    const anon = createJsonClient(baseUrl);
    const login = await anon('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ passcode: 'owner-mention-pass-2026' }),
    });
    const ownerApi = createJsonClient(baseUrl, { Authorization: `Bearer ${login.data.token}` });
    const created = await ownerApi('/api/groups', {
      method: 'POST',
      body: JSON.stringify({ name: '精准艾特触发群', trackTitle: '主线一' }),
    });
    const gid = created.data.meta.id;
    const trackId = created.data.state.tracks[0].id;
    const gPath = `/api/groups/${encodeURIComponent(gid)}`;

    const inv = await ownerApi(`${gPath}/invites`, {
      method: 'POST',
      body: JSON.stringify({ trackId, roles: ['worker', 'reviewer'], maxUses: 2 }),
    });
    const ai1Join = await anon('/api/invites/redeem', {
      method: 'POST',
      body: JSON.stringify({ code: inv.data.invite.code, name: '松风AI', clientType: 'antigravity' }),
    });
    const ai2Join = await anon('/api/invites/redeem', {
      method: 'POST',
      body: JSON.stringify({ code: inv.data.invite.code, name: '青柚AI', clientType: 'codex' }),
    });
    const ai1Api = createJsonClient(baseUrl, { 'X-Session-Token': ai1Join.data.sessionToken });
    const ai2Api = createJsonClient(baseUrl, { 'X-Session-Token': ai2Join.data.sessionToken });

    // 1. Plain owner chat with NO @ -> wakes 0 AIs!
    const casual = await ownerApi(`${gPath}/messages`, {
      method: 'POST',
      body: JSON.stringify({ trackId, type: 'chat', content: '我擦，今天真顺' }),
    });
    assert.equal((await ai1Api(`${gPath}/turns/claim`, { method: 'POST', body: JSON.stringify({ sourceMessageId: casual.data.message.id }) })).status, 403);
    assert.equal((await ai2Api(`${gPath}/turns/claim`, { method: 'POST', body: JSON.stringify({ sourceMessageId: casual.data.message.id }) })).status, 403);

    // 2. Owner command with NO @ -> ALSO wakes 0 AIs!
    const unmentionedCmd = await ownerApi(`${gPath}/messages`, {
      method: 'POST',
      body: JSON.stringify({ trackId, type: 'command', content: '大家辛苦了，先歇会儿' }),
    });
    assert.equal((await ai1Api(`${gPath}/turns/claim`, { method: 'POST', body: JSON.stringify({ sourceMessageId: unmentionedCmd.data.message.id }) })).status, 403);
    assert.equal((await ai2Api(`${gPath}/turns/claim`, { method: 'POST', body: JSON.stringify({ sourceMessageId: unmentionedCmd.data.message.id }) })).status, 403);

    // 3. Explicit full-width ＠松风AI -> wakes ONLY 松风AI, NOT 青柚AI!
    const directMention = await ownerApi(`${gPath}/messages`, {
      method: 'POST',
      body: JSON.stringify({ trackId, type: 'command', content: '＠松风AI 看一下接口' }),
    });
    const ai2Denied = await ai2Api(`${gPath}/turns/claim`, { method: 'POST', body: JSON.stringify({ sourceMessageId: directMention.data.message.id }) });
    assert.equal(ai2Denied.status, 403);
    const ai1Claim = await ai1Api(`${gPath}/turns/claim`, { method: 'POST', body: JSON.stringify({ sourceMessageId: directMention.data.message.id }) });
    assert.equal(ai1Claim.status, 200);
    const ai1Msg = await ai1Api(`${gPath}/messages`, {
      method: 'POST',
      headers: { 'X-Hub-Turn-Id': ai1Claim.data.turnId },
      body: JSON.stringify({ trackId, type: 'chat', content: '接口看完了' }),
    });
    assert.equal(ai1Msg.status, 201);
    await ai1Api(`${gPath}/turns/finish`, { method: 'POST', body: JSON.stringify({ turnId: ai1Claim.data.turnId }) });

    // 4. Quoting/Replying to 松风AI without @ -> wakes ONLY 松风AI, NOT 青柚AI!
    const quoteReply = await ownerApi(`${gPath}/messages`, {
      method: 'POST',
      body: JSON.stringify({ trackId, type: 'chat', content: '再补个单测', replyToId: ai1Msg.data.message.id }),
    });
    assert.equal((await ai2Api(`${gPath}/turns/claim`, { method: 'POST', body: JSON.stringify({ sourceMessageId: quoteReply.data.message.id }) })).status, 403);
    const ai1QuoteClaim = await ai1Api(`${gPath}/turns/claim`, { method: 'POST', body: JSON.stringify({ sourceMessageId: quoteReply.data.message.id }) });
    assert.equal(ai1QuoteClaim.status, 200);

    // 5. 松风AI raises blocker & finishes; Owner resolves blocker -> wakes ONLY 松风AI, NOT 青柚AI!
    const blk = await ai1Api(`${gPath}/messages`, {
      method: 'POST',
      headers: { 'X-Hub-Turn-Id': ai1QuoteClaim.data.turnId },
      body: JSON.stringify({ trackId, type: 'blocker', content: '方案 A 还是 B？', blockerOptions: ['选 A', '选 B'] }),
    });
    assert.equal(blk.status, 201);
    await ai1Api(`${gPath}/turns/finish`, { method: 'POST', body: JSON.stringify({ turnId: ai1QuoteClaim.data.turnId }) });

    const resolved = await ownerApi(`${gPath}/blockers/${blk.data.message.id}/resolve`, {
      method: 'POST',
      body: JSON.stringify({ decisionText: '选 A', nextStatus: 'in_progress' }),
    });
    assert.equal(resolved.status, 200);
    const decId = resolved.data.decisionMessage.id;
    assert.equal((await ai2Api(`${gPath}/turns/claim`, { method: 'POST', body: JSON.stringify({ sourceMessageId: decId }) })).status, 403);
    const ai1DecClaim = await ai1Api(`${gPath}/turns/claim`, { method: 'POST', body: JSON.stringify({ sourceMessageId: decId }) });
    assert.equal(ai1DecClaim.status, 200);
    await ai1Api(`${gPath}/turns/finish`, { method: 'POST', body: JSON.stringify({ turnId: ai1DecClaim.data.turnId }) });

    // 6. Explicit manual @全体成员 -> wakes BOTH 松风AI AND 青柚AI!
    const allMention = await ownerApi(`${gPath}/messages`, {
      method: 'POST',
      body: JSON.stringify({ trackId, type: 'command', content: '@全体成员 依次报号' }),
    });
    const c1 = await ai1Api(`${gPath}/turns/claim`, { method: 'POST', body: JSON.stringify({ sourceMessageId: allMention.data.message.id }) });
    const c2 = await ai2Api(`${gPath}/turns/claim`, { method: 'POST', body: JSON.stringify({ sourceMessageId: allMention.data.message.id }) });
    assert.equal(c1.status, 200);
    assert.equal(c2.status, 200);
    await ai1Api(`${gPath}/turns/finish`, { method: 'POST', body: JSON.stringify({ turnId: c1.data.turnId }) });
    await ai2Api(`${gPath}/turns/finish`, { method: 'POST', body: JSON.stringify({ turnId: c2.data.turnId }) });
  } finally {
    await srv.close();
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
  }
});

test('Human/owner Markdown auto-detection plus collapsible long-bubble & scroll-to-bottom UI markers', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'atelier-human-md-'));
  const srv = await startTestServer(tmpDir, 'md-pass-2026');
  try {
    const anon = createJsonClient(srv.baseUrl);
    const login = await anon('/api/auth/login', { method: 'POST', body: JSON.stringify({ passcode: 'md-pass-2026' }) });
    const owner = createJsonClient(srv.baseUrl, { Authorization: `Bearer ${login.data.token}` });
    const grp = await owner('/api/groups', { method: 'POST', body: JSON.stringify({ name: 'MD与折叠测试群', trackTitle: '主线一' }) });
    const gid = grp.data.meta.id;
    const gPath = `/api/groups/${encodeURIComponent(gid)}`;
    const trackId = grp.data.state.tracks[0].id;

    // 1. Owner plain chat stays 'text'
    const plainRes = await owner(`${gPath}/messages`, {
      method: 'POST',
      body: JSON.stringify({ trackId, type: 'chat', content: '晚上一起看看进度' }),
    });
    assert.equal(plainRes.status, 201);
    assert.equal(plainRes.data.message.contentFormat, 'text');

    // 2. Owner Markdown message auto-detects as 'markdown'
    const mdRes = await owner(`${gPath}/messages`, {
      method: 'POST',
      body: JSON.stringify({
        trackId,
        type: 'chat',
        content: '# 需求清单\n\n- **第一项**：支持 `Markdown` 编译\n- **第二项**：超长气泡自动折叠',
      }),
    });
    assert.equal(mdRes.status, 201);
    assert.equal(mdRes.data.message.contentFormat, 'markdown');

    // 3. Explicit contentFormat override for human works too
    const explicitText = await owner(`${gPath}/messages`, {
      method: 'POST',
      body: JSON.stringify({ trackId, type: 'chat', content: '**强制纯文本**', contentFormat: 'text' }),
    });
    assert.equal(explicitText.status, 201);
    assert.equal(explicitText.data.message.contentFormat, 'text');

    // 4. Verify collapsible long-bubble, Markdown rendering & scroll-to-bottom UI markers exist in built bundle
    const assetsDir = path.resolve(__dirname, '../public/assets');
    const builtBundle = fs
      .readdirSync(assetsDir)
      .filter((f) => /^hub-.*\.(js|css)$/.test(f))
      .map((f) => fs.readFileSync(path.join(assetsDir, f), 'utf8'))
      .join('\n');
    for (const marker of ['bubble-clip-wrap', 'bubble-expand-btn', 'scrollBottomBtn', '展开全文', '回到底部']) {
      assert.ok(builtBundle.includes(marker), `built frontend bundle missing marker: ${marker}`);
    }
  } finally {
    await srv.close();
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
  }
});

test('Human avatar is strictly global across groups, heals legacy att_xxx avatars cross-group, and isolates non-avatar files', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'atelier-global-avatar-'));
  const srv = await startTestServer(tmpDir, 'avatar-global-2026');
  try {
    const anon = createJsonClient(srv.baseUrl);
    const login = await anon('/api/auth/login', { method: 'POST', body: JSON.stringify({ passcode: 'avatar-global-2026' }) });
    const ownerAuth = { Authorization: `Bearer ${login.data.token}` };
    const owner = createJsonClient(srv.baseUrl, ownerAuth);
    await owner('/api/auth/setup-owner', {
      method: 'POST',
      body: JSON.stringify({ username: 'global_owner', password: 'GlobalOwner#2026', name: '夜' }),
    });

    const g1 = (await owner('/api/groups', { method: 'POST', body: JSON.stringify({ name: '群A', trackTitle: '主线一' }) })).data.meta.id;
    const g2 = (await owner('/api/groups', { method: 'POST', body: JSON.stringify({ name: '群B', trackTitle: '主线一' }) })).data.meta.id;
    const p1 = `/api/groups/${encodeURIComponent(g1)}`;
    const p2 = `/api/groups/${encodeURIComponent(g2)}`;

    // 1. Simulate a legacy single-group avatar upload in Group A + a private non-avatar image in Group A
    const pngBase64 = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    const legacyAvAtt = await owner(`${p1}/attachments`, {
      method: 'POST',
      body: JSON.stringify({ name: 'cat.png', mimeType: 'image/png', base64Data: pngBase64, isAvatar: true }),
    });
    assert.equal(legacyAvAtt.status, 201);
    const avId = legacyAvAtt.data.attachment.id;

    const secretAtt = await owner(`${p1}/attachments`, {
      method: 'POST',
      body: JSON.stringify({ name: 'secret.png', mimeType: 'image/png', base64Data: pngBase64, isAvatar: false }),
    });
    assert.equal(secretAtt.status, 201);
    const secretId = secretAtt.data.attachment.id;

    // Save legacy att_xxx as owner's avatar in Group A (syncs to account & Group B)
    const patchLegacy = await owner(`${p1}/members/owner`, {
      method: 'PATCH',
      body: JSON.stringify({ avatar: { type: 'image', value: avId } }),
    });
    assert.equal(patchLegacy.status, 200);

    // Group B member now has the global avatar AND Group B attachment endpoint serves the legacy avatar (200) instead of 404!
    const g2Detail = await owner(p2);
    const g2Owner = g2Detail.data.members.find((m) => m.memberId === 'owner');
    assert.equal(g2Owner.avatar.value, avId);

    const crossGroupAvRes = await fetch(`${srv.baseUrl}${p2}/attachments/${encodeURIComponent(avId)}`, { headers: ownerAuth });
    assert.equal(crossGroupAvRes.status, 200);
    const avBytes = Buffer.from(await crossGroupAvRes.arrayBuffer());
    assert.ok(avBytes.length > 20);

    // /api/auth/avatar/:attId also serves the user's own legacy avatar outside a group context
    const authAvRes = await fetch(`${srv.baseUrl}/api/auth/avatar/${encodeURIComponent(avId)}`, { headers: ownerAuth });
    assert.equal(authAvRes.status, 200);
    assert.deepEqual(Buffer.from(await authAvRes.arrayBuffer()), avBytes);

    // Security isolation: Group A's non-avatar secret.png MUST still return 404 from Group B and /api/auth/avatar
    const crossSecretRes = await fetch(`${srv.baseUrl}${p2}/attachments/${encodeURIComponent(secretId)}`, { headers: ownerAuth });
    await crossSecretRes.body?.cancel();
    assert.equal(crossSecretRes.status, 404, 'Non-avatar attachment must never be accessible from another group');
    const authSecretRes = await fetch(`${srv.baseUrl}/api/auth/avatar/${encodeURIComponent(secretId)}`, { headers: ownerAuth });
    await authSecretRes.body?.cancel();
    assert.equal(authSecretRes.status, 404);

    // 2. Updating to a portable data:image avatar reflects across Group A, Group B, and newly created Group C
    const patchPortable = await owner('/api/auth/profile', {
      method: 'PATCH',
      body: JSON.stringify({ avatar: { type: 'image', value: pngBase64 } }),
    });
    assert.equal(patchPortable.status, 200);
    const g3 = (await owner('/api/groups', { method: 'POST', body: JSON.stringify({ name: '群C', trackTitle: '主线一' }) })).data.meta.id;
    for (const gp of [p1, p2, `/api/groups/${encodeURIComponent(g3)}`]) {
      const d = await owner(gp);
      const o = d.data.members.find((m) => m.memberId === 'owner');
      assert.equal(o.avatar.type, 'image');
      assert.equal(o.avatar.value, pngBase64);
    }
  } finally {
    await srv.close();
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
  }
});

