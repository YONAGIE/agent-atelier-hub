import { webcrypto } from 'node:crypto';

export const cryptoApi = globalThis.crypto || webcrypto;
export const SECURE_OWNER_COOKIE = '__Host-hub_owner_token';
export const PLAIN_OWNER_COOKIE = 'hub_owner_token';
export const OWNER_SESSION_SECONDS = 90 * 24 * 60 * 60;
export const MAX_BODY_BYTES = 22 * 1024 * 1024;
export const TOKEN_PATTERN = /^[0-9a-f]{64}$/;
export const OWNER_TOKEN_PATTERN = /^[0-9a-f]{64}\.[0-9a-f]{64}$/;
export const HUMAN_TOKEN_PATTERN = /^human\.[0-9a-f]{64}$/;
export const ACCOUNT_TOKEN_PATTERN = /^acc\.[0-9a-f]{64}$/;
export const SAFE_ID = /^[a-zA-Z0-9_\-\u4e00-\u9fa5]{1,128}$/;
export const TRACK_FIELDS = new Set(['memberId', 'trackId', 'status', 'nextStep', 'note']);
export const PROFILE_FIELDS = new Set(['selfUpdate', 'actorName', 'name', 'avatar', 'remark', 'persona', 'status', 'replyMode', 'currentTask']);
const ENCODE = new TextEncoder();

export class RouteError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function json(status, data, headers = {}) {
  return Response.json(data, {
    status,
    headers: {
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'X-Powered-By': 'Agent-Atelier-Hub',
      ...headers,
    },
  });
}

export function hex(bytes) {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export function newToken() {
  return hex(cryptoApi.getRandomValues(new Uint8Array(32)));
}

export async function digest(value) {
  return new Uint8Array(await cryptoApi.subtle.digest('SHA-256', ENCODE.encode(value)));
}

export async function sameSecret(provided, actual) {
  if (typeof provided !== 'string' || !provided || typeof actual !== 'string' || !actual) return false;
  const [candidate, expected] = await Promise.all([digest(provided), digest(actual)]);
  let difference = 0;
  for (let i = 0; i < expected.length; i++) difference |= candidate[i] ^ expected[i];
  return difference === 0;
}

export function cookie(request, name) {
  const parts = (request.headers.get('Cookie') || '').split(';');
  const pair = parts.map((part) => part.trim()).find((part) => part.startsWith(name + '='));
  return pair?.slice(name.length + 1);
}

export function isSecureRequest(request, url) {
  if (url.protocol === 'https:') return true;
  const forwarded = (request.headers.get('X-Forwarded-Proto') || '').split(',')[0].trim().toLowerCase();
  return forwarded === 'https';
}

export function ownerCookie(token, secure, maxAge = OWNER_SESSION_SECONDS) {
  const name = secure ? SECURE_OWNER_COOKIE : PLAIN_OWNER_COOKIE;
  const attrs = ['Path=/', 'HttpOnly', 'SameSite=Lax', `Max-Age=${maxAge}`];
  if (secure) attrs.splice(2, 0, 'Secure');
  return `${name}=${token}; ${attrs.join('; ')}`;
}

export function ownerTokens(request) {
  const bearer = /^Bearer\s+([^\s]+)$/i.exec(request.headers.get('Authorization') || '')?.[1];
  return [...new Set([
    cookie(request, SECURE_OWNER_COOKIE),
    cookie(request, PLAIN_OWNER_COOKIE),
    bearer,
  ].filter((token) => OWNER_TOKEN_PATTERN.test(token || '')))];
}

export function humanTokens(request) {
  const bearer = /^Bearer\s+([^\s]+)$/i.exec(request.headers.get('Authorization') || '')?.[1];
  return [...new Set([
    cookie(request, SECURE_OWNER_COOKIE),
    cookie(request, PLAIN_OWNER_COOKIE),
    bearer,
  ].filter((token) => HUMAN_TOKEN_PATTERN.test(token || '')))];
}

export function accountTokens(request) {
  const bearer = /^Bearer\s+([^\s]+)$/i.exec(request.headers.get('Authorization') || '')?.[1];
  return [...new Set([
    cookie(request, SECURE_OWNER_COOKIE),
    cookie(request, PLAIN_OWNER_COOKIE),
    bearer,
  ].filter((token) => ACCOUNT_TOKEN_PATTERN.test(token || '')))];
}

export function clientAddress(request, env = null) {
  const cfIp = (request.headers.get('CF-Connecting-IP') || '').trim();
  if (cfIp) return cfIp;
  if (env?.TRUST_PROXY_HEADERS === '1') {
    return (request.headers.get('X-Real-IP') || '').trim()
      || (request.headers.get('X-Forwarded-For') || '').split(',')[0].trim()
      || 'unknown';
  }
  return 'unknown';
}

export function sessionTokenFrom(request) {
  const headerToken = request.headers.get('X-Session-Token') || request.headers.get('X-Agent-Member-Token');
  if (TOKEN_PATTERN.test(headerToken || '')) return headerToken;
  const bearer = /^Bearer\s+([^\s]+)$/i.exec(request.headers.get('Authorization') || '')?.[1];
  if (TOKEN_PATTERN.test(bearer || '')) return bearer;
  return null;
}

export async function signOwnerId(id, passcode) {
  const secret = await cryptoApi.subtle.importKey(
    'raw', ENCODE.encode(passcode), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
  );
  return hex(new Uint8Array(await cryptoApi.subtle.sign('HMAC', secret, ENCODE.encode('hub-owner-session:' + id))));
}

let ephemeralLocalRoomSecret = null;

function internalRoomSecret(env) {
  const configured = String(env?.ROOM_AUTH_SECRET || env?.OWNER_PASSCODE || env?.AGENT_API_KEY || '').trim();
  if (configured) return configured;
  if (env?.HUB_LOCAL_TEST === '1') {
    if (!ephemeralLocalRoomSecret) ephemeralLocalRoomSecret = newToken();
    return ephemeralLocalRoomSecret;
  }
  throw new RouteError(503, '内部房间签名密钥尚未配置（请设置 OWNER_PASSCODE 或 ROOM_AUTH_SECRET）');
}

function encodeBase64Url(text) {
  const bytes = ENCODE.encode(String(text));
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function decodeBase64Url(input) {
  const padded = String(input || '').replace(/-/g, '+').replace(/_/g, '/');
  const padLen = (4 - (padded.length % 4)) % 4;
  const binary = atob(padded + '='.repeat(padLen));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

export async function signRoomAuth(payload, env) {
  const body = encodeBase64Url(JSON.stringify(payload));
  const key = await cryptoApi.subtle.importKey(
    'raw', ENCODE.encode(internalRoomSecret(env)), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
  );
  const sig = hex(new Uint8Array(await cryptoApi.subtle.sign('HMAC', key, ENCODE.encode('room-ws-auth:' + body))));
  return `${body}.${sig}`;
}

export async function verifyRoomAuth(headerValue, env) {
  if (typeof headerValue !== 'string' || !headerValue.includes('.')) return null;
  const dot = headerValue.lastIndexOf('.');
  const body = headerValue.slice(0, dot);
  const sig = headerValue.slice(dot + 1);
  if (!body || !sig) return null;
  let secret;
  try {
    secret = internalRoomSecret(env);
  } catch {
    return null;
  }
  const key = await cryptoApi.subtle.importKey(
    'raw', ENCODE.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
  );
  const expected = hex(new Uint8Array(await cryptoApi.subtle.sign('HMAC', key, ENCODE.encode('room-ws-auth:' + body))));
  if (!await sameSecret(sig, expected)) return null;
  try {
    const parsed = JSON.parse(decodeBase64Url(body));
    if (!parsed || typeof parsed !== 'object') return null;
    if (parsed.exp && Date.now() > parsed.exp) return null;
    return parsed;
  } catch {
    return null;
  }
}

export async function findHumanSession(request, service) {
  for (const token of humanTokens(request)) {
    const tokenHash = hex(await digest(token));
    const session = await service.lookupHumanSession(tokenHash);
    if (session) return { ...session, tokenHash };
  }
  return null;
}

export async function findAccountSession(request, service) {
  for (const token of accountTokens(request)) {
    const tokenHash = hex(await digest(token));
    const session = await service.lookupAccountSession(tokenHash);
    if (session) return { ...session, tokenHash };
  }
  return null;
}

export async function findOwnerSessionHash(request, passcode, service) {
  if (!passcode) return null;
  for (const token of ownerTokens(request)) {
    const [id, signature] = token.split('.');
    const tokenHash = hex(await digest(token));
    if (await sameSecret(signature, await signOwnerId(id, passcode)) && await service.hasSession(tokenHash)) {
      return tokenHash;
    }
  }
  return null;
}

export function resolveEffectiveMethod(request) {
  const rawMethod = request.method.toUpperCase();
  const override = rawMethod === 'POST'
    ? (request.headers.get('X-HTTP-Method-Override') || '').trim().toUpperCase()
    : '';
  return (override === 'PATCH' || override === 'DELETE') ? override : rawMethod;
}

export function checkOrigin(request, url, effectiveMethod = request.method.toUpperCase()) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(effectiveMethod)) return;
  const origin = request.headers.get('Origin');
  if ((origin && origin !== url.origin) || request.headers.get('Sec-Fetch-Site') === 'cross-site') {
    throw new RouteError(403, '请求来源不受信任');
  }
}

export function checkRealtimeOrigin(request, url) {
  const originHeader = request.headers.get('Origin');
  if ((originHeader && originHeader !== url.origin) || request.headers.get('Sec-Fetch-Site') === 'cross-site') {
    throw new RouteError(403, '请求来源不受信任');
  }
}

export async function readJson(request, maxBytes = MAX_BODY_BYTES) {
  if (Number(request.headers.get('Content-Length')) > maxBytes) {
    throw new RouteError(413, '请求体过大');
  }
  if (!request.body) return {};
  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  const chunks = [];
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > maxBytes) {
      await reader.cancel();
      throw new RouteError(413, '请求体过大');
    }
    chunks.push(decoder.decode(value, { stream: true }));
  }
  chunks.push(decoder.decode());
  const text = chunks.join('').trim();
  if (!text) return {};
  try {
    const body = JSON.parse(text);
    if (body && !Array.isArray(body) && typeof body === 'object') return body;
  } catch {
    // A JSON object is required by the routes below.
  }
  throw new RouteError(400, 'JSON 格式错误');
}

export function readId(raw) {
  let id;
  try {
    id = decodeURIComponent(raw);
  } catch {
    throw new RouteError(400, '标识格式错误');
  }
  if (!SAFE_ID.test(id)) throw new RouteError(400, '标识格式错误');
  return id;
}

export function requireOwner(owner, operation) {
  if (!owner) throw new RouteError(403, `仅群主可${operation}`);
}

export function requireGroup(hub, groupId) {
  const group = hub.getGroupCoreReadOnly ? hub.getGroupCoreReadOnly(groupId) : hub.getGroup(groupId);
  if (!group) throw new RouteError(404, '群组不存在');
  return group;
}

export function requireGroupWithMessages(hub, groupId) {
  const group = hub.getGroup(groupId);
  if (!group) throw new RouteError(404, '群组不存在');
  return group;
}

export function memberFrom(group, memberId) {
  const member = group.members.find((entry) => entry.memberId === memberId);
  if (!member) throw new RouteError(404, '成员不存在');
  return member;
}

export async function requireMember(request, service, groupId, memberId, scopedSession = null) {
  if (scopedSession) {
    if (scopedSession.groupId !== groupId) {
      throw new RouteError(403, '单会话凭证仅限访问受邀加入的群组');
    }
    if (memberId && memberId !== scopedSession.memberId) {
      throw new RouteError(403, '不能冒用其他成员身份');
    }
    return scopedSession.memberId;
  }
  if (typeof memberId !== 'string' || !SAFE_ID.test(memberId) || memberId === 'owner' || memberId === 'system') {
    throw new RouteError(403, '代理请求必须使用自己的成员身份');
  }
  const token = sessionTokenFrom(request);
  if (!TOKEN_PATTERN.test(token || '') || !await service.hasMember(groupId, memberId, hex(await digest(token)))) {
    throw new RouteError(403, '成员身份验证失败，请使用入群返回的成员凭证');
  }
  return memberId;
}

export function rejectFields(body, allowed, message) {
  if (Object.keys(body).some((key) => !allowed.has(key))) throw new RouteError(403, message);
}

export function enforceTrack(hub, member, trackId, body) {
  if (!member.trackId || member.trackId !== trackId) {
    throw new RouteError(403, '主线互斥拦截：只能操作自己所属的主线');
  }
  const { canModifyFiles, canReview } = hub.computePermissions(member.roles);
  if (!canModifyFiles && !canReview) throw new RouteError(403, '权限拒绝：观察员不能修改主线进度');
  if (body.status === 'done') throw new RouteError(403, '仅群主可将主线最终标记为已完成');
  rejectFields(body, TRACK_FIELDS, '仅群主可修改主线配置与固定规则');
}

export function responseAttachment(found, contents, download) {
  const mime = typeof found.record.mimeType === 'string'
    ? found.record.mimeType.split(';')[0].trim().toLowerCase()
    : '';
  const rasterImage = /^image\/(?:png|jpeg|jpg|gif|webp|bmp|avif|x-icon|vnd\.microsoft\.icon)$/.test(mime);
  const sandboxed = ['text/html', 'image/svg+xml'].includes(mime);
  const previewable = rasterImage || sandboxed || mime === 'application/pdf' || mime === 'text/plain';
  const rawName = String(found.record.name || 'file');
  const safeName = encodeURIComponent(typeof rawName.toWellFormed === 'function' ? rawName.toWellFormed() : rawName)
    .replace(/['()*]/g, (character) => '%' + character.charCodeAt(0).toString(16).toUpperCase());
  const sandbox = mime === 'text/html'
    ? "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; form-action 'none'"
    : "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data: blob:";
  const isImmutableId = typeof found.record?.id === 'string' && found.record.id.startsWith('att_');
  const headers = {
    'Content-Type': previewable ? mime : 'application/octet-stream',
    'Content-Disposition': `${download || !previewable ? 'attachment' : 'inline'}; filename*=UTF-8''${safeName}`,
    'Content-Security-Policy': sandbox,
    'Cache-Control': isImmutableId ? 'private, max-age=86400, immutable' : 'private, no-store',
    'X-Content-Type-Options': 'nosniff',
  };
  return new Response(contents, { headers });
}

/**
 * Resolves full caller authentication state against either `HubRoomDO`/`NodeHubService` directly
 * OR via `GroupRoomDO.resolveRequestAuth(request)` (60s RAM cache backed by `HubRoomDO` RPC).
 */
export async function resolveAuthContext(request, env, service, { requireAuth = true, touchPresence = true } = {}) {
  if (typeof service.resolveRequestAuth === 'function') {
    const auth = await service.resolveRequestAuth(request, env);
    if (requireAuth && !auth.owner && !auth.isHumanAuthed && !auth.hasAgentKey && !auth.scopedSession) {
      throw new RouteError(401, '未认证，请使用账号密码登录、输入口令或使用邀请码换取会话凭证');
    }
    if (touchPresence) {
      if (auth.owner) service.touchHumanPresence?.('*', 'owner');
      else if (auth.memberAccount) service.touchHumanPresence?.('*', auth.memberAccount.accountId);
      else if (auth.humanSession) service.touchHumanPresence?.(auth.humanSession.groupId, auth.humanSession.memberId);
    }
    return auth;
  }

  const legacyOwnerTokenHash = await findOwnerSessionHash(request, env.OWNER_PASSCODE, service);
  const legacyOwner = Boolean(legacyOwnerTokenHash);
  const rawAccountSession = legacyOwner ? null : await findAccountSession(request, service);
  let accountObj = null;
  if (rawAccountSession) {
    accountObj = await service.run((hub) => hub.getAccount(rawAccountSession.accountId));
  }
  const owner = legacyOwner || Boolean(accountObj && accountObj.role === 'owner');
  const memberAccount = (!owner && accountObj) ? accountObj : null;
  let humanSession = (!owner && !memberAccount) ? await findHumanSession(request, service) : null;
  if (humanSession) {
    const legacyStillValid = await service.run((hub) => {
      const g = hub.getGroupMetaAndMembers ? hub.getGroupMetaAndMembers(humanSession.groupId) : hub.getGroup(humanSession.groupId);
      const mem = g?.members?.find((m) => m.memberId === humanSession.memberId);
      return Boolean(mem && !mem.accountId);
    });
    if (!legacyStillValid) {
      await service.deleteHumanSession(humanSession.tokenHash);
      humanSession = null;
    }
  }
  const isHumanAuthed = Boolean(memberAccount || humanSession);
  let scopedSession = null;
  if (!owner && !isHumanAuthed) {
    const rawSessionToken = sessionTokenFrom(request);
    if (rawSessionToken) {
      scopedSession = await service.lookupMemberToken(hex(await digest(rawSessionToken)));
    }
  }
  const hasAgentKey = !owner && !isHumanAuthed && !scopedSession && await sameSecret(request.headers.get('X-Agent-Key'), env.AGENT_API_KEY);
  if (requireAuth && !owner && !isHumanAuthed && !hasAgentKey && !scopedSession) {
    throw new RouteError(401, '未认证，请使用账号密码登录、输入口令或使用邀请码换取会话凭证');
  }
  if (touchPresence) {
    if (owner) service.touchHumanPresence?.('*', 'owner');
    else if (memberAccount) service.touchHumanPresence?.('*', memberAccount.accountId);
    else if (humanSession) service.touchHumanPresence?.(humanSession.groupId, humanSession.memberId);
  }
  const sessionType = legacyOwnerTokenHash
    ? 'owner'
    : (rawAccountSession ? 'account' : (humanSession ? 'human' : 'agent'));
  const sessionTokenHash = legacyOwnerTokenHash
    || rawAccountSession?.tokenHash
    || humanSession?.tokenHash
    || null;

  return {
    legacyOwnerTokenHash,
    legacyOwner,
    rawAccountSession,
    accountObj,
    owner,
    memberAccount,
    humanSession,
    isHumanAuthed,
    hasAgentKey,
    scopedSession,
    sessionType,
    sessionTokenHash,
  };
}

/**
 * Resolves group-level RBAC membership and ownership flags for an authenticated caller.
 */
export async function resolveGroupAccess(auth, service, groupId) {
  const { legacyOwner, accountObj, owner, humanSession, scopedSession } = auth;
  if (scopedSession && !owner && scopedSession.groupId !== groupId) {
    throw new RouteError(403, '单会话凭证仅限访问受邀加入的群组');
  }
  if (humanSession && !owner && humanSession.groupId !== groupId) {
    throw new RouteError(403, '无权访问其他群组');
  }

  const isInstanceOwner = owner;
  let isGroupOwner = legacyOwner;
  let groupViewerMember = null;
  let myAccountId = accountObj?.accountId || null;

  if (legacyOwner) {
    const legacyInfo = await service.run((hub) => {
      const g = hub.getGroupMetaAndMembers ? hub.getGroupMetaAndMembers(groupId) : hub.getGroup(groupId);
      const ownerAcc = hub.getOwnerAccount();
      return {
        member: g?.members?.find((m) => m.memberId === 'owner') || null,
        ownerAccountId: ownerAcc?.accountId || 'acc_owner',
      };
    });
    groupViewerMember = legacyInfo.member;
    myAccountId = legacyInfo.ownerAccountId;
    isGroupOwner = true;
  } else if (accountObj) {
    const membership = await service.run((hub) => {
      const g = hub.getGroupMetaAndMembers ? hub.getGroupMetaAndMembers(groupId) : hub.getGroup(groupId);
      if (!g) return { missingGroup: true, member: null, isGroupOwner: false };
      const grpOwner = hub.isGroupOwnerAccount(g, accountObj.accountId);
      const mem = grpOwner
        ? (g.members.find((m) => m.memberId === 'owner')
          || g.members.find((m) => m.accountId === accountObj.accountId && (m.isHuman || m.clientType === 'human'))
          || null)
        : (g.members.find((m) => m.accountId === accountObj.accountId && (m.isHuman || m.clientType === 'human')) || null);
      return { missingGroup: false, member: mem, isGroupOwner: grpOwner };
    });
    if (!membership.missingGroup && !membership.member) {
      throw new RouteError(403, '无权访问该群组（你未加入或已被移出）');
    }
    groupViewerMember = membership.member;
    isGroupOwner = Boolean(membership.isGroupOwner);
  } else if (humanSession) {
    groupViewerMember = await service.run((hub) => {
      const g = hub.getGroupMetaAndMembers ? hub.getGroupMetaAndMembers(groupId) : hub.getGroup(groupId);
      return g?.members?.find((m) => m.memberId === humanSession.memberId) || null;
    });
    if (!groupViewerMember) throw new RouteError(403, '无权访问该群组（你已被移出）');
    isGroupOwner = false;
  }

  const isGroupHuman = Boolean(legacyOwner || accountObj || humanSession);
  const myHumanMemberId = isGroupOwner ? 'owner' : (groupViewerMember?.memberId || null);
  const myHumanDisplayName = groupViewerMember?.name || accountObj?.profile?.name || (isGroupOwner ? '群主' : '');
  const isGroupAdmin = Boolean(!isGroupOwner && groupViewerMember && groupViewerMember.isGroupAdmin === true);
  const canManageGroup = isGroupOwner || isGroupAdmin;
  const isMyOwnedAi = (target) => Boolean(
    target
    && target.memberId !== 'owner'
    && !target.isHuman
    && target.clientType !== 'human'
    && ((myAccountId && target.ownerAccountId && target.ownerAccountId === myAccountId)
      || (myHumanMemberId && target.invitedBy === myHumanMemberId)),
  );
  const requireGroupManager = (action) => {
    if (!canManageGroup) throw new RouteError(403, `仅群主或本群管理员可${action}`);
  };

  return {
    isInstanceOwner,
    isGroupOwner,
    groupViewerMember,
    myAccountId,
    isGroupHuman,
    myHumanMemberId,
    myHumanDisplayName,
    isGroupAdmin,
    canManageGroup,
    isMyOwnedAi,
    requireGroupManager,
  };
}

export async function authenticateRealtimeRequest(request, env, service, { groupId = null } = {}) {
  const url = new URL(request.url);
  checkRealtimeOrigin(request, url);
  const auth = await resolveAuthContext(request, env, service, { requireAuth: false, touchPresence: false });
  if (!auth.owner && !auth.isHumanAuthed && !auth.hasAgentKey && !auth.scopedSession) {
    throw new RouteError(401, '未认证，请先登录');
  }
  if (auth.scopedSession && !auth.owner && !auth.isHumanAuthed) {
    throw new RouteError(403, '单会话凭证请直接轮询所属群的 /messages 与 /state 接口');
  }
  if (auth.hasAgentKey && !auth.owner && !auth.isHumanAuthed) {
    throw new RouteError(403, '实时推送流仅对已登录真人会话开放，AI 成员请使用 /wait 长轮询');
  }
  if (groupId) {
    await resolveGroupAccess(auth, service, groupId);
  }
  return {
    isOwner: Boolean(auth.owner),
    accountId: auth.memberAccount ? auth.memberAccount.accountId : (auth.accountObj?.accountId || null),
    memberId: auth.owner ? 'owner' : (auth.memberAccount ? auth.memberAccount.accountId : (auth.humanSession ? auth.humanSession.memberId : null)),
    groupId: groupId || (auth.humanSession ? auth.humanSession.groupId : '*'),
    sessionType: auth.sessionType,
    sessionTokenHash: auth.sessionTokenHash,
  };
}

// SQLite errors can originate inside Hono or before a DO finishes constructing.
// Return the same machine-readable signal from both paths.
export function quotaResponse(error) {
  const message = [error?.message || error, error?.cause?.message, error?.cause?.cause?.message].join(' ');
  if (!/Exceeded allowed rows read or written|free tier limit.*rows_(?:read|written)|DO_QUOTA_EXCEEDED|exceeded.*(?:daily|free).*limit.*(?:rows|durable objects)/i.test(message)) return null;
  const resetAt = (Math.floor(Date.now() / 86400000) + 1) * 86400000;
  const retryAfterSeconds = Math.max(1, Math.ceil((resetAt - Date.now()) / 1000));
  return json(503, {
    error: 'Cloudflare Durable Objects 今日免费配额已达上限，将于次日 00:00 UTC（北京时间 08:00）自动重置',
    code: 'DO_QUOTA_EXCEEDED',
    retryAfterSeconds,
    resetAt: new Date(resetAt).toISOString(),
  }, { 'Retry-After': String(retryAfterSeconds) });
}

export function formatRouteError(error) {
  const quota = quotaResponse(error);
  if (quota) return quota;
  if (error instanceof RouteError) return json(error.status, { error: error.message });
  const message = String(error?.message || '');
  if (Number.isInteger(error?.status) && error.status >= 400 && error.status < 600) {
    return json(error.status, {
      error: message || '请求失败',
      ...(error.reason && { reason: error.reason, agentContext: error.agentContext }),
      ...(error.code && { code: error.code }),
      ...(error.conflict && { conflict: error.conflict }),
    });
  }
  if (/权限拒绝|主线互斥/.test(message)) return json(403, { error: message });
  if (/不存在|未加入/.test(message)) return json(404, { error: message });
  if (/^[\u4e00-\u9fa5]/.test(message)) return json(400, { error: message });
  console.error('[Hub 500]', error?.stack || error?.message || error);
  return json(500, { error: '服务器暂时无法处理请求' });
}
