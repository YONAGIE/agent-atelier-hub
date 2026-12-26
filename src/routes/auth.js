import { Hono } from 'hono';
import { hashPassword, verifyPassword, normalizeUsername, validatePassword, randomCode } from '../auth-crypto.js';
import {
  OWNER_SESSION_SECONDS,
  RouteError,
  accountTokens,
  clientAddress,
  digest,
  findAccountSession,
  findHumanSession,
  hex,
  humanTokens,
  isSecureRequest,
  json,
  memberFrom,
  newToken,
  ownerCookie,
  ownerTokens,
  readId,
  readJson,
  requireGroup,
  requireOwner,
  resolveAuthContext,
  responseAttachment,
  sameSecret,
  signOwnerId,
} from '../http/helpers.js';

export function createAuthRoutes() {
  const app = new Hono();

  app.post('/api/auth/login', async (c) => {
    const request = c.req.raw;
    const { env, service } = c.env;
    const url = new URL(request.url);
    const secure = isSecureRequest(request, url);

    const address = clientAddress(request, env);
    if (!await service.allowLogin(address)) throw new RouteError(429, '登录尝试太多，请稍后重试');
    const body = await readJson(request, 64 * 1024);

    // 1. Primary path: username + password login (owner or member account)
    if (body.username !== undefined && String(body.username).trim()) {
      const username = normalizeUsername(body.username);
      const password = String(body.password || '');
      if (!password) throw new RouteError(400, '请输入密码');
      const acc = await service.run((hub) => hub.findAccountByUsername(username));
      if (!acc) throw new RouteError(401, '账号或密码错误');
      const storedHash = await service.getAccountPasswordHash(acc.accountId);
      if (!storedHash) {
        throw new RouteError(403, acc.role === 'owner'
          ? '群主账号尚未在当前实例设置密码，请使用部署口令登录后重设密码'
          : '该账号尚未在当前实例设置密码（可能是备份恢复），请联系群主获取一次性重设链接');
      }
      if (!await verifyPassword(password, storedHash)) throw new RouteError(401, '账号或密码错误');
      const token = 'acc.' + newToken();
      await service.createAccountSession(hex(await digest(token)), acc.accountId, acc.role, Date.now() + OWNER_SESSION_SECONDS * 1000);
      return json(200, {
        ok: true,
        role: acc.role,
        isOwner: acc.role === 'owner',
        memberId: acc.role === 'owner' ? 'owner' : null,
        account: acc,
        token,
      }, { 'Set-Cookie': ownerCookie(token, secure) });
    }

    // 2. Fallback path: deployment OWNER_PASSCODE or legacy HM- member passcode
    if (!env.OWNER_PASSCODE && !body.passcode) throw new RouteError(503, '登录口令尚未配置，请先设置 OWNER_PASSCODE');
    if (env.OWNER_PASSCODE && await sameSecret(body.passcode, env.OWNER_PASSCODE)) {
      const id = newToken();
      const token = id + '.' + await signOwnerId(id, env.OWNER_PASSCODE);
      await service.createSession(hex(await digest(token)), Date.now() + OWNER_SESSION_SECONDS * 1000);
      return json(200, { ok: true, role: 'owner', isOwner: true, memberId: 'owner', token }, { 'Set-Cookie': ownerCookie(token, secure) });
    }
    const cleanCode = String(body.passcode || '').trim().toUpperCase();
    if (cleanCode) {
      const passcodeHash = hex(await digest(cleanCode));
      const token = 'human.' + newToken();
      const tokenHash = hex(await digest(token));
      const issued = await service.issueLegacyHumanSessionIfValid(
        passcodeHash,
        tokenHash,
        Date.now() + OWNER_SESSION_SECONDS * 1000,
      );
      if (issued) {
        return json(200, {
          ok: true,
          role: 'member',
          groupId: issued.groupId,
          memberId: issued.memberId,
          token,
        }, { 'Set-Cookie': ownerCookie(token, secure) });
      }
    }
    throw new RouteError(401, '账号、密码或口令错误');
  });

  app.post('/api/auth/logout', async (c) => {
    const request = c.req.raw;
    const { service } = c.env;
    const url = new URL(request.url);
    const secure = isSecureRequest(request, url);

    const wasOwner = ownerTokens(request).length > 0;
    const prevAccount = await findAccountSession(request, service);
    const prevHuman = await findHumanSession(request, service);
    for (const token of ownerTokens(request)) await service.deleteSession(hex(await digest(token)));
    for (const token of accountTokens(request)) await service.deleteAccountSession(hex(await digest(token)));
    for (const token of humanTokens(request)) await service.deleteHumanSession(hex(await digest(token)));
    if (wasOwner || prevAccount?.role === 'owner') service.clearHumanPresence('*', 'owner');
    if (prevAccount && prevAccount.role !== 'owner') service.clearHumanPresence('*', prevAccount.accountId);
    if (prevHuman) service.clearHumanPresence(prevHuman.groupId, prevHuman.memberId);

    const headers = new Headers({
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    headers.append('Set-Cookie', ownerCookie('', secure, 0));
    if (secure) headers.append('Set-Cookie', ownerCookie('', false, 0));
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers });
  });

  // Public human invite card lookup (minimal info only)
  app.get('/api/human-invites/:code', async (c) => {
    const request = c.req.raw;
    const { env, service } = c.env;
    const address = clientAddress(request, env);
    if (!await service.allowLogin(`hinv-peek:${address}`)) {
      throw new RouteError(429, '邀请卡片查询过于频繁，请稍后重试');
    }
    const code = decodeURIComponent(c.req.param('code')).trim().toUpperCase();
    const card = service.getHumanInviteCard(code);
    if (!card) throw new RouteError(404, '邀请卡片无效、已过期或已用完');
    const info = await service.run((hub) => {
      const g = hub.getGroupCoreReadOnly ? hub.getGroupCoreReadOnly(card.groupId) : hub.getGroup(card.groupId);
      if (!g) throw new RouteError(404, '目标群组不存在或已解散');
      return {
        groupName: g.meta.name,
        groupDescription: g.meta.description || '',
        avatarPresets: hub.AVATAR_PRESETS.map((p) => ({ id: p.id, label: p.label })),
      };
    });
    return json(200, {
      valid: true,
      code: card.code,
      groupId: card.groupId,
      groupName: info.groupName,
      groupDescription: info.groupDescription,
      isGroupAdmin: card.isGroupAdmin,
      expiresAt: card.expiresAt,
      avatarPresets: info.avatarPresets,
    });
  });

  // Public human invite card redeem
  app.post('/api/human-invites/redeem', async (c) => {
    const request = c.req.raw;
    const { env, service } = c.env;
    const url = new URL(request.url);
    const secure = isSecureRequest(request, url);

    const address = clientAddress(request, env);
    if (!await service.allowLogin(`hinv:${address}`)) {
      throw new RouteError(429, '邀请卡片尝试次数过多，请稍后重试');
    }
    const body = await readJson(request, 384 * 1024);
    const code = String(body.code || '').trim().toUpperCase();
    if (!code) throw new RouteError(400, '缺少邀请码');
    const mode = body.mode === 'login' ? 'login' : 'register';
    const username = normalizeUsername(body.username);
    const password = String(body.password || '');

    if (mode === 'register') {
      validatePassword(password);
      const displayName = String(body.name || '').trim();
      if (!displayName) throw new RouteError(400, '请填写你的昵称');
      if (!service.getHumanInviteCard(code)) throw new RouteError(410, '邀请卡片无效、已过期或已用完');
      const passwordHash = await hashPassword(password);
      const out = await service.redeemHumanInviteCard(code, {
        mode: 'register',
        username,
        passwordHash,
        displayName,
        avatar: body.avatar || null,
        remark: String(body.remark || '').trim(),
      });
      const groupInfo = await service.run((hub) => {
        const g = hub.getGroupCoreReadOnly ? hub.getGroupCoreReadOnly(out.groupId) : hub.getGroup(out.groupId);
        return {
          groupName: g?.meta?.name || out.groupId,
          tracks: (g?.state?.tracks || []).map((t) => ({ id: t.id, title: t.title })),
        };
      });
      const token = 'acc.' + newToken();
      await service.createAccountSession(hex(await digest(token)), out.account.accountId, out.account.role, Date.now() + OWNER_SESSION_SECONDS * 1000);
      return json(201, {
        ok: true,
        groupId: out.groupId,
        groupName: groupInfo.groupName,
        tracks: groupInfo.tracks,
        account: out.account,
        member: out.member,
        token,
      }, { 'Set-Cookie': ownerCookie(token, secure) });
    }

    if (!password) throw new RouteError(400, '请输入密码');
    const acc = await service.run((hub) => hub.findAccountByUsername(username));
    if (!acc) throw new RouteError(401, '账号或密码错误');
    const storedHash = await service.getAccountPasswordHash(acc.accountId);
    if (!storedHash) {
      throw new RouteError(403, '该账号尚未在当前实例设置密码，请联系群主获取重设链接');
    }
    if (!await verifyPassword(password, storedHash)) throw new RouteError(401, '账号或密码错误');
    const out = await service.redeemHumanInviteCard(code, {
      mode: 'login',
      existingAccountId: acc.accountId,
    });
    const groupInfo = await service.run((hub) => {
      const g = hub.getGroupCoreReadOnly(out.groupId);
      return {
        groupName: g?.meta?.name || out.groupId,
        tracks: (g?.state?.tracks || []).map((t) => ({ id: t.id, title: t.title })),
      };
    });
    const token = 'acc.' + newToken();
    await service.createAccountSession(hex(await digest(token)), out.account.accountId, out.account.role, Date.now() + OWNER_SESSION_SECONDS * 1000);
    return json(200, {
      ok: true,
      groupId: out.groupId,
      groupName: groupInfo.groupName,
      tracks: groupInfo.tracks,
      account: out.account,
      member: out.member,
      token,
    }, { 'Set-Cookie': ownerCookie(token, secure) });
  });

  // Public one-time password reset
  app.post('/api/auth/reset-password', async (c) => {
    const request = c.req.raw;
    const { env, service } = c.env;
    const url = new URL(request.url);
    const secure = isSecureRequest(request, url);

    const address = clientAddress(request, env);
    if (!await service.allowLogin(`reset:${address}`)) {
      throw new RouteError(429, '重设密码尝试过于频繁，请稍后重试');
    }
    const body = await readJson(request, 64 * 1024);
    const code = String(body.code || '').trim().toUpperCase();
    if (!code) throw new RouteError(400, '缺少重设码');
    const newPassword = validatePassword(body.newPassword);
    const consumed = service.consumeAccountResetCode(hex(await digest(code)));
    if (!consumed) throw new RouteError(410, '重设链接无效或已过期，请联系群主重新生成');
    const acc = await service.run((hub) => hub.getAccount(consumed.accountId));
    if (!acc) throw new RouteError(404, '目标账号不存在');
    const nextHash = await hashPassword(newPassword);
    await service.setAccountPasswordHash(acc.accountId, nextHash);
    await service.revokeAccountSessions(acc.accountId);
    const token = 'acc.' + newToken();
    await service.createAccountSession(hex(await digest(token)), acc.accountId, acc.role, Date.now() + OWNER_SESSION_SECONDS * 1000);
    return json(200, { ok: true, account: acc, token }, { 'Set-Cookie': ownerCookie(token, secure) });
  });

  // Public AI single-session invite / reconnect code redeem
  app.post('/api/invites/redeem', async (c) => {
    const request = c.req.raw;
    const { env, service } = c.env;
    const url = new URL(request.url);

    const address = clientAddress(request, env);
    if (!await service.allowLogin(`invite:${address}`)) {
      throw new RouteError(429, '邀请码验证尝试过多，请稍后重试');
    }
    const body = await readJson(request, 64 * 1024);
    const code = String(body.code || '').trim();
    if (!code) throw new RouteError(400, '请提供邀请码 code');
    const memberToken = newToken();
    const tokenHash = hex(await digest(memberToken));
    const redeemed = await service.redeemInvite(code, body, tokenHash);
    return json(201, {
      ...redeemed,
      memberToken,
      sessionToken: memberToken,
      hubUrl: url.origin,
      skillUrl: `${url.origin}/skill.md`,
    });
  });

  app.get('/api/auth/me', async (c) => {
    const request = c.req.raw;
    const { env, service } = c.env;
    const auth = await resolveAuthContext(request, env, service, { requireAuth: false, touchPresence: false });
    const metaInfo = await service.run((hub) => {
      const ownerAcc = hub.getOwnerAccount();
      return {
        ownerAccount: ownerAcc,
        avatarPresets: hub.AVATAR_PRESETS.map((p) => ({ id: p.id, label: p.label })),
      };
    });
    const hasOwnerAccount = Boolean(metaInfo.ownerAccount && service.hasAccountPassword(metaInfo.ownerAccount.accountId));
    const currentAccount = auth.owner ? metaInfo.ownerAccount : auth.memberAccount;
    return json(200, {
      authenticated: auth.owner || auth.isHumanAuthed,
      isOwner: auth.owner,
      isInstanceOwner: auth.owner,
      canCreateGroup: auth.owner,
      role: auth.owner ? 'owner' : (auth.isHumanAuthed ? 'member' : null),
      memberId: auth.owner ? 'owner' : (auth.humanSession?.memberId || null),
      allowedGroupId: auth.humanSession ? auth.humanSession.groupId : null,
      account: currentAccount || null,
      legacyMemberUpgrade: Boolean(auth.humanSession && !auth.memberAccount),
      needsOwnerAccountSetup: Boolean(auth.owner && !hasOwnerAccount),
      localBootstrapAvailable: false,
      hasOwnerAccount,
      legacyPasscodeEnabled: Boolean(env.OWNER_PASSCODE),
      configured: Boolean(env.OWNER_PASSCODE) || hasOwnerAccount,
      avatarPresets: metaInfo.avatarPresets,
      ...service.authInfo(),
    });
  });

  app.post('/api/auth/setup-owner', async (c) => {
    const request = c.req.raw;
    const { env, service } = c.env;
    const url = new URL(request.url);
    const secure = isSecureRequest(request, url);
    const auth = await resolveAuthContext(request, env, service);
    requireOwner(auth.owner, '设置群主账号密码');

    const body = await readJson(request, 384 * 1024);
    const username = normalizeUsername(body.username);
    const passwordHash = await hashPassword(body.password);
    const acc = await service.run((hub) => {
      const existing = hub.getOwnerAccount();
      if (existing) {
        return hub.updateAccountProfile(existing.accountId, {
          username,
          name: body.name !== undefined ? body.name : existing.profile?.name,
          avatar: body.avatar !== undefined ? body.avatar : existing.profile?.avatar,
          remark: body.remark !== undefined ? body.remark : existing.profile?.remark,
        });
      }
      return hub.createAccount({
        role: 'owner',
        username,
        profile: {
          name: String(body.name || '').trim() || '群主',
          avatar: body.avatar || null,
          remark: String(body.remark || '').trim() || '统筹多条主线与最终拍板',
        },
      });
    }, { changed: { groupId: '*', kind: 'member_updated' } });
    await service.setAccountPasswordHash(acc.accountId, passwordHash);
    await service.revokeAccountSessions(acc.accountId);
    await service.syncRoomsAfterAccountUpdate?.(acc.accountId);
    const token = 'acc.' + newToken();
    await service.createAccountSession(hex(await digest(token)), acc.accountId, 'owner', Date.now() + OWNER_SESSION_SECONDS * 1000);
    return json(200, { ok: true, account: acc, token }, { 'Set-Cookie': ownerCookie(token, secure) });
  });

  app.post('/api/auth/upgrade-legacy-member', async (c) => {
    const request = c.req.raw;
    const { env, service } = c.env;
    const url = new URL(request.url);
    const secure = isSecureRequest(request, url);
    const auth = await resolveAuthContext(request, env, service);
    if (!auth.humanSession) throw new RouteError(403, '仅旧口令登录成员可执行账号绑定升级');

    const body = await readJson(request, 384 * 1024);
    const username = normalizeUsername(body.username);
    const passwordHash = await hashPassword(body.password);
    const out = await service.run((hub) => {
      const g = requireGroup(hub, auth.humanSession.groupId);
      const curMem = memberFrom(g, auth.humanSession.memberId);
      if (curMem.accountId) throw new RouteError(409, '该成员已绑定正式账号，请直接用账号密码登录');
      const acc = hub.createAccount({
        username,
        role: 'member',
        profile: {
          name: String(body.name || '').trim() || curMem.name,
          avatar: body.avatar !== undefined ? body.avatar : curMem.avatar,
          remark: body.remark !== undefined ? String(body.remark).trim() : (curMem.remark || ''),
        },
      });
      const updated = hub.bindMemberToAccount(auth.humanSession.groupId, auth.humanSession.memberId, acc.accountId);
      return { account: acc, member: updated };
    }, { changed: { groupId: auth.humanSession.groupId, kind: 'member_updated' } });
    await service.setAccountPasswordHash(out.account.accountId, passwordHash);
    await service.revokeLegacyHumanPasscodeAndSessions(auth.humanSession.groupId, auth.humanSession.memberId);
    await service.syncRoomMembersFromGlobal?.(auth.humanSession.groupId, { groupId: auth.humanSession.groupId, kind: 'member_updated' });
    const token = 'acc.' + newToken();
    await service.createAccountSession(hex(await digest(token)), out.account.accountId, 'member', Date.now() + OWNER_SESSION_SECONDS * 1000);
    return json(200, { ok: true, account: out.account, member: out.member, token }, { 'Set-Cookie': ownerCookie(token, secure) });
  });

  app.get('/api/auth/avatar/:id', async (c) => {
    const request = c.req.raw;
    const { env, service } = c.env;
    const auth = await resolveAuthContext(request, env, service);
    const attachmentId = readId(c.req.param('id'));
    const targetAccId = auth.memberAccount?.accountId
      || (auth.owner ? (await service.run((hub) => hub.getOwnerAccount()))?.accountId : null);
    if (!targetAccId) throw new RouteError(404, '头像不存在');
    const found = await service.run((hub) => hub.getAccountAvatarAttachment(targetAccId, attachmentId));
    if (!found) throw new RouteError(404, '头像不存在');
    const contents = await service.readAttachment(found);
    if (contents == null) throw new RouteError(404, '头像不存在');
    return responseAttachment(found, contents, false);
  });

  app.patch('/api/auth/profile', async (c) => {
    const request = c.req.raw;
    const { env, service } = c.env;
    const url = new URL(request.url);
    const secure = isSecureRequest(request, url);
    const auth = await resolveAuthContext(request, env, service);
    const body = await readJson(request, 384 * 1024);
    const targetAccount = auth.owner
      ? await service.run((hub) => hub.getOwnerAccount())
      : auth.memberAccount;
    if (!targetAccount) throw new RouteError(400, '尚未绑定账号，请先初始化账号密码');
    let rotatedToken = null;
    if (body.newPassword !== undefined && String(body.newPassword).length > 0) {
      const nextPassword = validatePassword(body.newPassword);
      const currentHash = await service.getAccountPasswordHash(targetAccount.accountId);
      if (currentHash && !await verifyPassword(String(body.currentPassword || ''), currentHash)) {
        throw new RouteError(403, '当前密码不正确');
      }
      const nextHash = await hashPassword(nextPassword);
      await service.setAccountPasswordHash(targetAccount.accountId, nextHash);
      await service.revokeAccountSessions(targetAccount.accountId);
      rotatedToken = 'acc.' + newToken();
      await service.createAccountSession(
        hex(await digest(rotatedToken)),
        targetAccount.accountId,
        targetAccount.role || (auth.owner ? 'owner' : 'member'),
        Date.now() + OWNER_SESSION_SECONDS * 1000,
      );
    }
    const updated = await service.run((hub) => hub.updateAccountProfile(targetAccount.accountId, {
      ...(body.username !== undefined ? { username: body.username } : {}),
      ...(body.name !== undefined ? { name: body.name } : {}),
      ...(body.avatar !== undefined ? { avatar: body.avatar } : {}),
      ...(body.remark !== undefined ? { remark: body.remark } : {}),
    }), { changed: { groupId: '*', kind: 'member_updated' } });
    await service.syncRoomsAfterAccountUpdate?.(targetAccount.accountId);
    if (rotatedToken) {
      return json(200, { ok: true, account: updated, token: rotatedToken }, { 'Set-Cookie': ownerCookie(rotatedToken, secure) });
    }
    return json(200, { ok: true, account: updated });
  });

  app.post('/api/auth/accounts/:id/reset-code', async (c) => {
    const request = c.req.raw;
    const { env, service } = c.env;
    const url = new URL(request.url);
    const auth = await resolveAuthContext(request, env, service);
    requireOwner(auth.owner, '生成账号重设链接');
    const targetAccId = readId(c.req.param('id'));
    const targetAcc = await service.run((hub) => hub.getAccount(targetAccId));
    if (!targetAcc) throw new RouteError(404, '目标账号不存在');
    const code = randomCode('HRST', 2, 4);
    const rec = service.createAccountResetCode(targetAccId, hex(await digest(code)), { createdBy: 'owner' });
    return json(201, {
      ok: true,
      code,
      accountId: targetAccId,
      username: targetAcc.username,
      expiresAt: rec.expiresAt,
      resetUrl: `${url.origin}/?reset=${encodeURIComponent(code)}`,
    });
  });

  return app;
}
