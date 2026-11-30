'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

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

async function startTestServer(dataDir, ownerPasscode, extraOpts = {}) {
  const { createHubServer } = require('../server.js');
  const { server, service } = await createHubServer({
    dataDir,
    env: { OWNER_PASSCODE: ownerPasscode },
    host: '127.0.0.1',
    port: 0,
    ...extraOpts,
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

test('Accounts, card-based human invites, 3-tier RBAC (owner > admin > member), legacy upgrade & disaster recovery', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'atelier-accounts-rbac-'));
  const ownerPasscode = 'owner-init-pass-987654';
  const srv = await startTestServer(tmpDir, ownerPasscode);
  const { baseUrl } = srv;

  try {
    const anon = createJsonClient(baseUrl);

    // 1. Owner logs in with initial deployment passcode, sets up owner account + persistent profile
    const ownerLegacyLogin = await anon('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ passcode: ownerPasscode }),
    });
    assert.equal(ownerLegacyLogin.status, 200);
    let ownerApi = createJsonClient(baseUrl, { Authorization: `Bearer ${ownerLegacyLogin.data.token}` });

    const meBefore = await ownerApi('/api/auth/me');
    assert.equal(meBefore.data.needsOwnerAccountSetup, true);

    const setupOwner = await ownerApi('/api/auth/setup-owner', {
      method: 'POST',
      body: JSON.stringify({
        username: 'superboss',
        password: 'OwnerPassword#2026',
        name: '林总',
        remark: '全局架构拍板',
        avatar: { type: 'preset', value: 'cloud-slate' },
      }),
    });
    assert.equal(setupOwner.status, 200);
    assert.equal(setupOwner.data.account.username, 'superboss');

    // Re-login with username + password
    const ownerPwLogin = await anon('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ username: 'superboss', password: 'OwnerPassword#2026' }),
    });
    assert.equal(ownerPwLogin.status, 200);
    assert.equal(ownerPwLogin.data.isOwner, true);
    ownerApi = createJsonClient(baseUrl, { Authorization: `Bearer ${ownerPwLogin.data.token}` });

    // Create two groups -> owner profile (name/avatar/remark) persists automatically!
    const gA = (await ownerApi('/api/groups', { method: 'POST', body: JSON.stringify({ name: '群A · 核心交付' }) })).data.meta.id;
    const gB = (await ownerApi('/api/groups', { method: 'POST', body: JSON.stringify({ name: '群B · 隐私群' }) })).data.meta.id;
    const gADetail = (await ownerApi(`/api/groups/${encodeURIComponent(gA)}`)).data;
    const ownerInA = gADetail.members.find((m) => m.memberId === 'owner');
    assert.equal(ownerInA.name, '林总');
    assert.equal(ownerInA.avatar.value, 'cloud-slate');
    assert.equal(ownerInA.remark, '全局架构拍板');

    // 2. Card-based human invites: create normal member card & admin card (no pre-filled name/avatar)
    const normalCardRes = await ownerApi(`/api/groups/${encodeURIComponent(gA)}/human-invite-cards`, {
      method: 'POST',
      body: JSON.stringify({ isGroupAdmin: false, maxUses: 1 }),
    });
    assert.equal(normalCardRes.status, 201);
    const normalCode = normalCardRes.data.card.code;
    assert.match(normalCode, /^HINV-/);

    const adminCardRes = await ownerApi(`/api/groups/${encodeURIComponent(gA)}/human-invite-cards`, {
      method: 'POST',
      body: JSON.stringify({ isGroupAdmin: true, maxUses: 1 }),
    });
    assert.equal(adminCardRes.status, 201);
    const adminCode = adminCardRes.data.card.code;

    // Public card peek leaks only minimal info (no messages/members)
    const peek = await anon(`/api/human-invites/${encodeURIComponent(normalCode)}`);
    assert.equal(peek.status, 200);
    assert.equal(peek.data.groupName, '群A · 核心交付');
    assert.equal(peek.data.isGroupAdmin, false);
    assert.equal(peek.data.messages, undefined);
    assert.equal(peek.data.members, undefined);

    // 3. Normal human self-registers via card
    const aliceReg = await anon('/api/human-invites/redeem', {
      method: 'POST',
      body: JSON.stringify({
        code: normalCode,
        mode: 'register',
        username: 'alice01',
        password: 'AlicePassword123',
        name: '阿狸',
        remark: '前端联调',
        avatar: { type: 'preset', value: 'warm-oat' },
      }),
    });
    assert.equal(aliceReg.status, 201);
    const aliceApi = createJsonClient(baseUrl, { Authorization: `Bearer ${aliceReg.data.token}` });
    const aliceMemberId = aliceReg.data.member.memberId;

    // Alice only sees group A, cannot see group B, cannot create group
    const aliceGroups = (await aliceApi('/api/groups')).data.groups;
    assert.deepEqual(aliceGroups.map((g) => g.id), [gA]);
    assert.equal((await aliceApi(`/api/groups/${encodeURIComponent(gB)}`)).status, 403);
    assert.equal((await aliceApi('/api/groups', { method: 'POST', body: JSON.stringify({ name: '非法建群' }) })).status, 403);

    // Same username cannot be registered again (409)
    const extraCard = (await ownerApi(`/api/groups/${encodeURIComponent(gB)}/human-invite-cards`, {
      method: 'POST', body: JSON.stringify({ isGroupAdmin: false }),
    })).data.card.code;
    const dupReg = await anon('/api/human-invites/redeem', {
      method: 'POST',
      body: JSON.stringify({ code: extraCard, mode: 'register', username: 'alice01', password: 'OtherPassword1', name: '冒充者' }),
    });
    assert.equal(dupReg.status, 409);

    // Alice joins Group B with existing account -> keeps original avatar/name/remark intact!
    const aliceJoinB = await anon('/api/human-invites/redeem', {
      method: 'POST',
      body: JSON.stringify({ code: extraCard, mode: 'login', username: 'alice01', password: 'AlicePassword123' }),
    });
    assert.equal(aliceJoinB.status, 200);
    assert.equal(aliceJoinB.data.member.name, '阿狸');
    assert.equal(aliceJoinB.data.member.avatar.value, 'warm-oat');
    assert.equal(aliceJoinB.data.member.remark, '前端联调');
    assert.equal((await aliceApi('/api/groups')).data.groups.length, 2);

    // Updating Alice's account profile syncs across BOTH groups
    const profilePatch = await aliceApi('/api/auth/profile', {
      method: 'PATCH',
      body: JSON.stringify({ name: '阿狸V2', remark: '全栈联调' }),
    });
    assert.equal(profilePatch.status, 200);
    const aliceInB = (await ownerApi(`/api/groups/${encodeURIComponent(gB)}`)).data.members.find((m) => m.accountId === aliceReg.data.account.accountId);
    assert.equal(aliceInB.name, '阿狸V2');
    assert.equal(aliceInB.remark, '全栈联调');

    // Alice invites her own AI; owner invites another AI
    const aliceAiInv = (await aliceApi(`/api/groups/${encodeURIComponent(gA)}/invites`, {
      method: 'POST', body: JSON.stringify({ roles: ['worker'] }),
    })).data.invite.code;
    const aliceAi = (await anon('/api/invites/redeem', {
      method: 'POST', body: JSON.stringify({ code: aliceAiInv, name: '阿狸-GPT', clientType: 'codex' }),
    })).data;
    const ownerAiInv = (await ownerApi(`/api/groups/${encodeURIComponent(gA)}/invites`, {
      method: 'POST', body: JSON.stringify({ roles: ['reviewer'] }),
    })).data.invite.code;
    const ownerAi = (await anon('/api/invites/redeem', {
      method: 'POST', body: JSON.stringify({ code: ownerAiInv, name: '老板-Gemini', clientType: 'antigravity' }),
    })).data;

    // Normal member permissions: can edit own AI profile, CANNOT change its roles or touch owner's AI or group settings
    assert.equal((await aliceApi(`/api/groups/${encodeURIComponent(gA)}/members/${aliceAi.member.memberId}`, {
      method: 'PATCH', body: JSON.stringify({ remark: '改一下备注' }),
    })).status, 200);
    assert.equal((await aliceApi(`/api/groups/${encodeURIComponent(gA)}/members/${aliceAi.member.memberId}`, {
      method: 'PATCH', body: JSON.stringify({ roles: ['reviewer'] }),
    })).status, 403);
    assert.equal((await aliceApi(`/api/groups/${encodeURIComponent(gA)}/members/${ownerAi.member.memberId}`, {
      method: 'PATCH', body: JSON.stringify({ remark: '越权修改' }),
    })).status, 403);
    assert.equal((await aliceApi(`/api/groups/${encodeURIComponent(gA)}`, {
      method: 'PATCH', body: JSON.stringify({ name: '越权改群名' }),
    })).status, 403);

    // 4. Group Admin registers via admin card & verifies 3-tier permissions
    const bobReg = await anon('/api/human-invites/redeem', {
      method: 'POST',
      body: JSON.stringify({
        code: adminCode,
        mode: 'register',
        username: 'bobadmin',
        password: 'BobPassword123',
        name: '老王',
        remark: '群管理员',
      }),
    });
    assert.equal(bobReg.status, 201);
    assert.equal(bobReg.data.member.isGroupAdmin, true);
    const bobApi = createJsonClient(baseUrl, { Authorization: `Bearer ${bobReg.data.token}` });
    const bobMemberId = bobReg.data.member.memberId;

    // Admin CAN edit group meta, create track, resolve blocker, edit any AI roles, issue normal human card
    assert.equal((await bobApi(`/api/groups/${encodeURIComponent(gA)}`, {
      method: 'PATCH', body: JSON.stringify({ description: '管理员更新群说明' }),
    })).status, 200);
    assert.equal((await bobApi(`/api/groups/${encodeURIComponent(gA)}/tracks`, {
      method: 'POST', body: JSON.stringify({ title: '主线二 · 管理员新建', goal: '验证管理员权限' }),
    })).status, 201);
    assert.equal((await bobApi(`/api/groups/${encodeURIComponent(gA)}/members/${ownerAi.member.memberId}`, {
      method: 'PATCH', body: JSON.stringify({ roles: ['worker', 'reviewer'] }),
    })).status, 200);
    const bobNormalCard = await bobApi(`/api/groups/${encodeURIComponent(gA)}/human-invite-cards`, {
      method: 'POST', body: JSON.stringify({ isGroupAdmin: false }),
    });
    assert.equal(bobNormalCard.status, 201);

    // Admin resolves a blocker
    const ownerAiApi = createJsonClient(baseUrl, { 'X-Session-Token': ownerAi.sessionToken });
    const blk = (await ownerAiApi(`/api/groups/${encodeURIComponent(gA)}/messages`, {
      method: 'POST', body: JSON.stringify({ type: 'blocker', content: '管理员可拍板测试' }),
    })).data.message;
    assert.equal((await bobApi(`/api/groups/${encodeURIComponent(gA)}/blockers/${blk.id}/resolve`, {
      method: 'POST', body: JSON.stringify({ decisionText: '老王拍板通过' }),
    })).status, 200);

    // Admin CANNOT: dissolve group, grant admin card, promote/demote admins, edit/kick owner
    assert.equal((await bobApi(`/api/groups/${encodeURIComponent(gA)}`, { method: 'DELETE' })).status, 403);
    assert.equal((await bobApi(`/api/groups/${encodeURIComponent(gA)}/human-invite-cards`, {
      method: 'POST', body: JSON.stringify({ isGroupAdmin: true }),
    })).status, 403);
    assert.equal((await bobApi(`/api/groups/${encodeURIComponent(gA)}/members/${aliceMemberId}`, {
      method: 'PATCH', body: JSON.stringify({ isGroupAdmin: true }),
    })).status, 403);
    assert.equal((await bobApi(`/api/groups/${encodeURIComponent(gA)}/members/owner`, {
      method: 'PATCH', body: JSON.stringify({ name: '改群主' }),
    })).status, 403);

    // Super-admin (owner) promotes Alice to admin, then demotes Bob
    assert.equal((await ownerApi(`/api/groups/${encodeURIComponent(gA)}/members/${aliceMemberId}`, {
      method: 'PATCH', body: JSON.stringify({ isGroupAdmin: true }),
    })).status, 200);
    assert.equal((await ownerApi(`/api/groups/${encodeURIComponent(gA)}/members/${bobMemberId}`, {
      method: 'PATCH', body: JSON.stringify({ isGroupAdmin: false }),
    })).status, 200);
    // Demoted Bob immediately loses admin ability
    assert.equal((await bobApi(`/api/groups/${encodeURIComponent(gA)}`, {
      method: 'PATCH', body: JSON.stringify({ description: '已被取消管理员' }),
    })).status, 403);

    // Removing Alice from Group A revokes Group A immediately while keeping Group B intact!
    assert.equal((await ownerApi(`/api/groups/${encodeURIComponent(gA)}/members/${aliceMemberId}`, { method: 'DELETE' })).status, 200);
    assert.equal((await aliceApi(`/api/groups/${encodeURIComponent(gA)}`)).status, 403);
    assert.equal((await aliceApi(`/api/groups/${encodeURIComponent(gB)}`)).status, 200);

    // 4b. Concurrent redemption of a single-use admin invite card -> strictly 1 succeeds (201), others fail (410), only 1 admin created
    const raceCard = (await ownerApi(`/api/groups/${encodeURIComponent(gA)}/human-invite-cards`, {
      method: 'POST', body: JSON.stringify({ isGroupAdmin: true, maxUses: 1 }),
    })).data.card.code;
    const beforeAdmins = (await ownerApi(`/api/groups/${encodeURIComponent(gA)}`)).data.members.filter((m) => m.isGroupAdmin).length;
    const raceResults = await Promise.all([1, 2, 3, 4, 5].map((n) => anon('/api/human-invites/redeem', {
      method: 'POST',
      body: JSON.stringify({
        code: raceCard,
        mode: 'register',
        username: `racer${n}`,
        password: 'RacePassword123',
        name: `并发者${n}`,
      }),
    })));
    assert.equal(raceResults.filter((r) => r.status === 201).length, 1, 'Strictly one concurrent redeem must succeed');
    assert.equal(raceResults.filter((r) => r.status === 410).length, 4, 'Remaining concurrent redeems must return 410');
    const afterAdmins = (await ownerApi(`/api/groups/${encodeURIComponent(gA)}`)).data.members.filter((m) => m.isGroupAdmin).length;
    assert.equal(afterAdmins, beforeAdmins + 1, 'Exactly one new admin must be added to the group');

    // 4c. SSE event filtering: Alice (only in Group B after removal from A) must NOT receive Group A events
    const sseController = new AbortController();
    const sseRes = await fetch(`${baseUrl}/api/events`, {
      headers: { Authorization: `Bearer ${aliceReg.data.token}` },
      signal: sseController.signal,
    });
    assert.equal(sseRes.status, 200);
    const sseReader = sseRes.body.getReader();
    const sseDecoder = new TextDecoder();
    let sseBuf = '';
    const readChunk = async () => {
      const { value } = await sseReader.read();
      if (value) sseBuf += sseDecoder.decode(value, { stream: true });
    };
    await readChunk(); // connected
    // Emit message in Group A (Alice is NOT a member) then Group B (Alice IS a member)
    await ownerApi(`/api/groups/${encodeURIComponent(gA)}/messages`, {
      method: 'POST', body: JSON.stringify({ type: 'chat', content: 'A群机密事件' }),
    });
    await ownerApi(`/api/groups/${encodeURIComponent(gB)}/messages`, {
      method: 'POST', body: JSON.stringify({ type: 'chat', content: 'B群可见事件' }),
    });
    await readChunk();
    sseController.abort();
    assert.ok(!sseBuf.includes(gA), 'SSE must not leak events for groups the account is not in');
    assert.ok(sseBuf.includes(gB), 'SSE must deliver events for groups the account belongs to');

    // 5. Legacy HM- member upgrades to full account preserving memberId & invitedBy AND revoking old passcode/session & closing open SSE
    const legacyHm = await ownerApi(`/api/groups/${encodeURIComponent(gA)}/human-invites`, {
      method: 'POST', body: JSON.stringify({ name: '旧成员小周', remark: '历史留存' }),
    });
    assert.equal(legacyHm.status, 201);
    const oldMemberId = legacyHm.data.member.memberId;
    const legacyLogin = await anon('/api/auth/login', {
      method: 'POST', body: JSON.stringify({ passcode: legacyHm.data.passcode }),
    });
    const legacyApi = createJsonClient(baseUrl, { Authorization: `Bearer ${legacyLogin.data.token}` });

    // Open an SSE stream using the legacy human session BEFORE upgrading
    const legacySseRes = await fetch(`${baseUrl}/api/events`, {
      headers: { Authorization: `Bearer ${legacyLogin.data.token}` },
    });
    assert.equal(legacySseRes.status, 200);
    const legacySseReader = legacySseRes.body.getReader();
    const legacyFirstChunk = await legacySseReader.read();
    assert.equal(legacyFirstChunk.done, false);

    const upgraded = await legacyApi('/api/auth/upgrade-legacy-member', {
      method: 'POST',
      body: JSON.stringify({ username: 'zhoulegacy', password: 'ZhouPassword123', name: '小周正式版' }),
    });
    assert.equal(upgraded.status, 200);
    assert.equal(upgraded.data.member.memberId, oldMemberId);

    // Emit a new message in Group A after upgrade: old legacy SSE stream MUST be closed and receive ZERO post-upgrade events!
    await ownerApi(`/api/groups/${encodeURIComponent(gA)}/messages`, {
      method: 'POST', body: JSON.stringify({ type: 'chat', content: '升级后旧流不可见消息' }),
    });
    const drainLegacy = async () => {
      let rest = '';
      for (;;) {
        const { done, value } = await legacySseReader.read();
        if (done) break;
        rest += sseDecoder.decode(value, { stream: true });
      }
      return rest;
    };
    const legacyAfterText = await Promise.race([
      drainLegacy(),
      new Promise((_, rej) => setTimeout(() => rej(new Error('Legacy SSE stream did not close after upgrade')), 2000)),
    ]);
    assert.ok(!legacyAfterText.includes('hub_update') || !legacyAfterText.includes('"kind":"message"'),
      'Closed legacy SSE stream must not deliver post-upgrade group message events');

    // Old HM- passcode & old human. session MUST be revoked immediately!
    assert.equal((await anon('/api/auth/login', {
      method: 'POST', body: JSON.stringify({ passcode: legacyHm.data.passcode }),
    })).status, 401, 'Old HM- passcode must be revoked after upgrade');
    assert.equal((await legacyApi(`/api/groups/${encodeURIComponent(gA)}`)).status, 401, 'Old legacy session must be revoked after upgrade');

    // Even if a legacy human. session were somehow created/retained for an already-bound member, auth middleware MUST reject it (401) and purge it!
    const crypto = require('node:crypto');
    const staleHumanToken = 'human.' + 'f'.repeat(64);
    const staleHash = crypto.createHash('sha256').update(staleHumanToken).digest('hex');
    srv.service.createHumanSession(staleHash, gA, oldMemberId, Date.now() + 60_000);
    const staleClient = createJsonClient(baseUrl, { Authorization: `Bearer ${staleHumanToken}` });
    assert.equal((await staleClient(`/api/groups/${encodeURIComponent(gA)}`)).status, 401, 'Legacy session for already-upgraded account must be rejected');
    assert.equal(srv.service.lookupHumanSession(staleHash), null, 'Rejected stale legacy session must be purged');

    // 5b. Invite card expiry / mid-redeem failure MUST share single timestamp or roll back cleanly with zero orphans (including meta.json & sessions/)
    const edgeCard = (await ownerApi(`/api/groups/${encodeURIComponent(gA)}/human-invite-cards`, {
      method: 'POST', body: JSON.stringify({ isGroupAdmin: false, maxUses: 1 }),
    })).data.card.code;
    const membersBeforeFail = (await ownerApi(`/api/groups/${encodeURIComponent(gA)}`)).data.members.length;
    const accountsBeforeFail = srv.service.hub().listAccounts().length;
    const groupDirA = path.join(tmpDir, 'groups', gA);
    const metaBeforeFail = fs.readFileSync(path.join(groupDirA, 'meta.json'), 'utf8');
    const sessionsDirA = path.join(groupDirA, 'sessions');
    const sessionsBeforeFail = fs.existsSync(sessionsDirA) ? fs.readdirSync(sessionsDirA).sort() : [];
    const origConsume = srv.service.consumeHumanInviteCard.bind(srv.service);
    srv.service.consumeHumanInviteCard = () => {
      throw Object.assign(new Error('邀请卡片无效、已过期或已用完'), { status: 410 });
    };
    try {
      const failRedeem = await anon('/api/human-invites/redeem', {
        method: 'POST',
        body: JSON.stringify({
          code: edgeCard,
          mode: 'register',
          username: 'ghostorphan',
          password: 'GhostPassword123',
          name: '幽灵账号',
        }),
      });
      assert.equal(failRedeem.status, 410);
    } finally {
      srv.service.consumeHumanInviteCard = origConsume;
    }
    assert.equal(srv.service.hub().findAccountByUsername('ghostorphan'), null, 'Failed redeem must not leave orphan account');
    assert.equal(srv.service.hub().listAccounts().length, accountsBeforeFail, 'Account count must roll back cleanly');
    assert.equal((await ownerApi(`/api/groups/${encodeURIComponent(gA)}`)).data.members.length, membersBeforeFail, 'Member count must roll back cleanly');
    assert.equal(fs.readFileSync(path.join(groupDirA, 'meta.json'), 'utf8'), metaBeforeFail, 'Failed redeem rollback must restore group meta.json');
    const sessionsAfterFail = fs.existsSync(sessionsDirA) ? fs.readdirSync(sessionsDirA).sort() : [];
    assert.deepEqual(sessionsAfterFail, sessionsBeforeFail, 'Failed redeem rollback must remove newly created session file');
    assert.equal(Object.keys(srv.service.state.accountCredentials).some((id) => !srv.service.hub().getAccount(id)), false, 'Credentials must not contain orphan entries');

    // 6. Verify public accounts.json contains ZERO password hashes or tokens
    const rawAccountsFile = fs.readFileSync(path.join(tmpDir, 'accounts.json'), 'utf8');
    assert.ok(!rawAccountsFile.includes('pbkdf2_sha256'), 'Public accounts.json must never store password hashes');
    assert.ok(!rawAccountsFile.includes('AlicePassword123'));
    assert.ok(!rawAccountsFile.includes('OwnerPassword#2026'));

    // 7. Disaster recovery simulation: new instance with ONLY public data (accounts.json + groups/), NO .hub-runtime.json
    const drDir = fs.mkdtempSync(path.join(os.tmpdir(), 'atelier-dr-'));
    fs.copyFileSync(path.join(tmpDir, 'accounts.json'), path.join(drDir, 'accounts.json'));
    fs.cpSync(path.join(tmpDir, 'groups'), path.join(drDir, 'groups'), { recursive: true });
    const drSrv = await startTestServer(drDir, 'dr-owner-pass-2026');
    try {
      const drAnon = createJsonClient(drSrv.baseUrl);
      // Recovered account without local password cannot log in (403) and cannot be hijacked via same-name register (409)
      const drAliceTry = await drAnon('/api/auth/login', {
        method: 'POST', body: JSON.stringify({ username: 'alice01', password: 'AlicePassword123' }),
      });
      assert.equal(drAliceTry.status, 403);

      // Owner recovers with deployment passcode, issues one-time reset code for alice01
      const drOwnerLogin = await drAnon('/api/auth/login', {
        method: 'POST', body: JSON.stringify({ passcode: 'dr-owner-pass-2026' }),
      });
      const drOwnerApi = createJsonClient(drSrv.baseUrl, { Authorization: `Bearer ${drOwnerLogin.data.token}` });

      const hijackCard = (await drOwnerApi(`/api/groups/${encodeURIComponent(gB)}/human-invite-cards`, {
        method: 'POST', body: JSON.stringify({ isGroupAdmin: false }),
      })).data.card.code;
      const hijackTry = await drAnon('/api/human-invites/redeem', {
        method: 'POST',
        body: JSON.stringify({ code: hijackCard, mode: 'register', username: 'alice01', password: 'EvilPassword123', name: '黑客' }),
      });
      assert.equal(hijackTry.status, 409, 'Same-name registration MUST NOT hijack recovered account');

      const resetIssue = await drOwnerApi(`/api/auth/accounts/${encodeURIComponent(aliceReg.data.account.accountId)}/reset-code`, {
        method: 'POST', body: '{}',
      });
      assert.equal(resetIssue.status, 201);
      const resetDone = await drAnon('/api/auth/reset-password', {
        method: 'POST', body: JSON.stringify({ code: resetIssue.data.code, newPassword: 'AliceNewPass#2026' }),
      });
      assert.equal(resetDone.status, 200);
      // One-time reset code cannot be reused
      assert.equal((await drAnon('/api/auth/reset-password', {
        method: 'POST', body: JSON.stringify({ code: resetIssue.data.code, newPassword: 'AnotherPass#2026' }),
      })).status, 410);
      // Alice accesses Group B again seamlessly!
      const drAliceApi = createJsonClient(drSrv.baseUrl, { Authorization: `Bearer ${resetDone.data.token}` });
      assert.equal((await drAliceApi(`/api/groups/${encodeURIComponent(gB)}`)).status, 200);
    } finally {
      await drSrv.close();
      fs.rmSync(drDir, { recursive: true, force: true });
    }
  } finally {
    await srv.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Local-only first-run browser bootstrap: loopback Host/port guard, sync-ready guard, rollback on write failure, and restart persistence', async () => {
  const http = require('node:http');
  function rawHttpRequest(port, { method = 'GET', reqPath = '/', headers = {}, body = null }) {
    return new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, method, path: reqPath, headers }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({
          status: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        }));
      });
      req.on('error', reject);
      if (body) req.write(body);
      req.end();
    });
  }

  // Part A: When GitHub private-repo restore is NOT ready / failed, wizard MUST be disabled!
  const unreadyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'atelier-boot-unready-'));
  const unreadySrv = await startTestServer(unreadyDir, 'unused-pass-123', {
    localBootstrap: true,
    env: {
      GITHUB_SYNC_REPO: 'tester/unready-repo',
      GITHUB_SYNC_BRANCH: 'main',
      GITHUB_TOKEN: 'bad-token-123',
      GITHUB_API_ORIGIN: 'http://127.0.0.1:1',
    },
    githubOptions: { retryDelayMs: 1, maxRetries: 0 },
  });
  try {
    const syncRes = await unreadySrv.service.startupSync();
    assert.ok(syncRes.error, 'Unreachable GitHub repo startupSync must report error');
    assert.equal(unreadySrv.service.canLocalBootstrap(), false, 'Wizard must stay disabled when remote restore is not ready');
    const idx = await fetch(`${unreadySrv.baseUrl}/`);
    const cookies = idx.headers.getSetCookie ? idx.headers.getSetCookie() : [idx.headers.get('set-cookie') || ''];
    await idx.body?.cancel();
    assert.equal(cookies.some((c) => c.startsWith('hub_local_bootstrap=')), false, 'No bootstrap cookie when remote restore is unready');
  } finally {
    await unreadySrv.close();
    fs.rmSync(unreadyDir, { recursive: true, force: true });
  }

  // Part B: Direct loopback Host/port guard, atomic rollback on password write failure, retry, and restart persistence
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'atelier-local-boot-'));
  let srv = await startTestServer(tmpDir, 'unused-bootstrap-pass-123', { localBootstrap: true });
  try {
    const port = Number(new URL(srv.baseUrl).port);

    // 1a. Spoofed Host header (DNS rebinding) or wrong port MUST NOT receive bootstrap cookie on GET /
    const spoofedGet = await rawHttpRequest(port, { method: 'GET', reqPath: '/', headers: { Host: `evil.example:${port}` } });
    assert.equal(spoofedGet.status, 200);
    assert.equal((spoofedGet.headers['set-cookie'] || []).some((c) => c.startsWith('hub_local_bootstrap=')), false,
      'Spoofed Host header must not receive bootstrap cookie');
    const wrongPortGet = await rawHttpRequest(port, { method: 'GET', reqPath: '/', headers: { Host: `127.0.0.1:${port + 1}` } });
    assert.equal((wrongPortGet.headers['set-cookie'] || []).some((c) => c.startsWith('hub_local_bootstrap=')), false,
      'Mismatched Host port must not receive bootstrap cookie');

    // 1b. Direct loopback GET / with matching Host:port sets HttpOnly SameSite=Strict bootstrap cookie
    const indexRes = await fetch(`${srv.baseUrl}/`);
    assert.equal(indexRes.status, 200);
    const setCookies = indexRes.headers.getSetCookie ? indexRes.headers.getSetCookie() : [indexRes.headers.get('set-cookie') || ''];
    await indexRes.body?.cancel();
    const bootCookieHeader = setCookies.find((c) => c.startsWith('hub_local_bootstrap='));
    assert.ok(bootCookieHeader, 'Fresh local loopback GET / must set HttpOnly hub_local_bootstrap cookie');
    assert.match(bootCookieHeader, /HttpOnly/i);
    assert.match(bootCookieHeader, /SameSite=Strict/i);
    const cookiePair = bootCookieHeader.split(';')[0];

    // 2a. Spoofed Host header on POST /api/auth/bootstrap-owner MUST be rejected with 403 even with valid cookie
    const spoofedPost = await rawHttpRequest(port, {
      method: 'POST',
      reqPath: '/api/auth/bootstrap-owner',
      headers: { Host: `evil.example:${port}`, 'Content-Type': 'application/json', Cookie: cookiePair },
      body: JSON.stringify({ username: 'attacker', password: 'EvilPassword123', name: '黑客' }),
    });
    assert.equal(spoofedPost.status, 403, 'Spoofed Host header on bootstrap POST must be rejected with 403');

    // 2b. Proxied request with X-Forwarded-For MUST NOT see localBootstrapAvailable and MUST be rejected on POST
    const proxiedMe = await (await fetch(`${srv.baseUrl}/api/auth/me`, {
      headers: { Cookie: cookiePair, 'X-Forwarded-For': '203.0.113.10' },
    })).json();
    assert.equal(proxiedMe.localBootstrapAvailable, false, 'Proxied request must never be eligible for local bootstrap');
    const proxiedPost = await fetch(`${srv.baseUrl}/api/auth/bootstrap-owner`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookiePair, 'X-Forwarded-For': '203.0.113.10' },
      body: JSON.stringify({ username: 'attacker', password: 'EvilPassword123', name: '黑客' }),
    });
    assert.equal(proxiedPost.status, 403, 'Proxied bootstrap attempt must be rejected with 403');

    // 3. Direct loopback /api/auth/me reports localBootstrapAvailable: true
    const directMe = await (await fetch(`${srv.baseUrl}/api/auth/me`, { headers: { Cookie: cookiePair } })).json();
    assert.equal(directMe.localBootstrapAvailable, true);

    // 4a. Fault injection: if second write (setAccountPasswordHash) fails, accounts.json MUST roll back cleanly
    //     with 0 accounts left behind AND bootstrap token MUST remain valid for retry!
    const origSetPwd = srv.service.setAccountPasswordHash.bind(srv.service);
    srv.service.setAccountPasswordHash = () => {
      throw new Error('simulated disk error on password persistence');
    };
    try {
      const failedBoot = await fetch(`${srv.baseUrl}/api/auth/bootstrap-owner`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookiePair },
        body: JSON.stringify({ username: 'localowner', password: 'LocalOwnerPass#2026', name: '本机群主' }),
      });
      assert.equal(failedBoot.status, 500, 'Simulated password write failure must return 500');
    } finally {
      srv.service.setAccountPasswordHash = origSetPwd;
    }
    assert.equal(srv.service.hub().listAccounts().length, 0, 'Failed bootstrap must roll back accounts.json to 0 accounts');
    assert.equal(fs.existsSync(path.join(tmpDir, 'accounts.json')), false, 'Rolled-back fresh instance must not keep partial accounts.json');
    assert.equal(srv.service.canLocalBootstrap(), true, 'Bootstrap token must stay valid for retry after rolled-back failure');

    // 4b. Retry succeeds atomically and consumes bootstrap token
    const bootRes = await fetch(`${srv.baseUrl}/api/auth/bootstrap-owner`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookiePair },
      body: JSON.stringify({
        username: 'localowner',
        password: 'LocalOwnerPass#2026',
        name: '本机群主',
        remark: '首次向导创建',
      }),
    });
    assert.equal(bootRes.status, 201);
    const bootData = await bootRes.json();
    assert.equal(bootData.isOwner, true);
    assert.equal(bootData.account.username, 'localowner');
    assert.match(bootData.token, /^acc\./);

    // 5. Second attempt with same cookie MUST fail with 403 (single-use consumed)
    const replayRes = await fetch(`${srv.baseUrl}/api/auth/bootstrap-owner`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookiePair },
      body: JSON.stringify({ username: 'secondowner', password: 'AnotherPass#2026' }),
    });
    assert.equal(replayRes.status, 403, 'Bootstrap token must be strictly single-use');

    // 6. Restart server on same dataDir: wizard stays disabled AND owner logs in with username + password
    await srv.close();
    srv = await startTestServer(tmpDir, 'unused-bootstrap-pass-123', { localBootstrap: true });
    assert.equal(srv.service.canLocalBootstrap(), false, 'Restarted initialized instance must not re-enable bootstrap wizard');
    const loginRes = await fetch(`${srv.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'localowner', password: 'LocalOwnerPass#2026' }),
    });
    assert.equal(loginRes.status, 200);

    // 7. Crash-recovery WAL across hard process kill:
    // 7a. Crash AFTER accounts.json written, BEFORE password hash written (.hub-bootstrap-tx.json exists, no credential):
    //     Restart MUST roll back partial accounts.json and re-arm localBootstrap cleanly!
    const crashPreDir = fs.mkdtempSync(path.join(os.tmpdir(), 'atelier-boot-crash-pre-'));
    try {
      const pendingAccountId = `acc_bootstrap_${'a'.repeat(32)}`;
      fs.writeFileSync(path.join(crashPreDir, '.hub-bootstrap-tx.json'), JSON.stringify({
        state: 'pending', accountId: pendingAccountId, username: 'crashedowner',
      }));
      fs.writeFileSync(path.join(crashPreDir, 'accounts.json'), JSON.stringify({
        accounts: [{ accountId: pendingAccountId, username: 'crashedowner', role: 'owner', profile: { name: '中断群主' } }],
      }));
      fs.writeFileSync(path.join(crashPreDir, '.hub-runtime.json'), JSON.stringify({
        accountCredentials: { acc_owner: { passwordHash: 'historical-credential' } },
      }));
      const crashPreSrv = await startTestServer(crashPreDir, 'unused-pass-123', { localBootstrap: true });
      try {
        assert.equal(crashPreSrv.service.hub().listAccounts().length, 0, 'Interrupted bootstrap before password write must roll back on restart');
        assert.equal(fs.existsSync(path.join(crashPreDir, 'accounts.json')), false);
        assert.equal(fs.existsSync(path.join(crashPreDir, '.hub-bootstrap-tx.json')), false);
        assert.equal(crashPreSrv.service.canLocalBootstrap(), true, 'Rolled-back interrupted bootstrap must re-arm wizard on restart');
      } finally {
        await crashPreSrv.close();
      }
    } finally {
      fs.rmSync(crashPreDir, { recursive: true, force: true });
    }

    // 7b. Crash right AFTER password hash committed, BEFORE .hub-bootstrap-tx.json deleted:
    //     Restart MUST preserve committed owner account and clean WAL marker!
    fs.writeFileSync(path.join(tmpDir, '.hub-bootstrap-tx.json'), JSON.stringify({
      state: 'pending', accountId: bootData.account.accountId, username: 'localowner',
    }));
    await srv.close();
    srv = await startTestServer(tmpDir, 'unused-bootstrap-pass-123', { localBootstrap: true });
    assert.equal(fs.existsSync(path.join(tmpDir, '.hub-bootstrap-tx.json')), false, 'Committed bootstrap WAL must be cleaned on restart');
    assert.equal(srv.service.hub().listAccounts().length, 1, 'Committed owner must be preserved on restart');
    assert.equal(srv.service.canLocalBootstrap(), false);

    // 7c. A legitimate restored owner must survive an unrelated or legacy bootstrap journal.
    const backupDir = fs.mkdtempSync(path.join(os.tmpdir(), 'atelier-boot-backup-'));
    try {
      fs.writeFileSync(path.join(backupDir, 'accounts.json'), JSON.stringify({
        accounts: [{ accountId: 'acc_backup_owner', username: 'recoveredowner', role: 'owner', profile: { name: '灾备恢复群主' } }],
      }));
      fs.writeFileSync(path.join(backupDir, '.hub-bootstrap-tx.json'), JSON.stringify({
        state: 'pending', accountId: `acc_bootstrap_${'b'.repeat(32)}`, username: 'someoneelse',
      }));
      const backupSrv = await startTestServer(backupDir, 'recovery-pass-123', { localBootstrap: true });
      try {
        assert.equal(backupSrv.service.hub().listAccounts().length, 1, 'Legitimate backup-restored passwordless owner must be preserved');
        assert.equal(backupSrv.service.hub().getOwnerAccount()?.accountId, 'acc_backup_owner');
        assert.equal(backupSrv.service.canLocalBootstrap(), false, 'Backup-restored instance must keep wizard disabled');
        assert.equal(fs.existsSync(path.join(backupDir, '.hub-bootstrap-tx.json')), false);
      } finally {
        await backupSrv.close();
      }
    } finally {
      fs.rmSync(backupDir, { recursive: true, force: true });
    }
  } finally {
    await srv.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
