import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

const REMOTES_FILENAME = '.hub-remotes.json';

const ALLOWED_REMOTE_ROUTES = [
  { methods: ['GET'], pattern: /^\/api\/auth\/me$/ },
  { methods: ['PATCH'], pattern: /^\/api\/auth\/profile$/ },
  { methods: ['GET'], pattern: /^\/api\/groups$/ },
  { methods: ['GET', 'PATCH'], pattern: /^\/api\/groups\/[^/]+$/ },
  { methods: ['GET'], pattern: /^\/api\/groups\/[^/]+\/state$/ },
  { methods: ['GET', 'POST'], pattern: /^\/api\/groups\/[^/]+\/messages$/ },
  { methods: ['POST'], pattern: /^\/api\/groups\/[^/]+\/read$/ },
  { methods: ['GET', 'POST'], pattern: /^\/api\/groups\/[^/]+\/attachments$/ },
  { methods: ['GET'], pattern: /^\/api\/groups\/[^/]+\/attachments\/[^/]+$/ },
  { methods: ['GET', 'POST'], pattern: /^\/api\/groups\/[^/]+\/invites$/ },
  { methods: ['DELETE'], pattern: /^\/api\/groups\/[^/]+\/invites\/[^/]+$/ },
  { methods: ['GET', 'POST'], pattern: /^\/api\/groups\/[^/]+\/human-invite-cards$/ },
  { methods: ['DELETE'], pattern: /^\/api\/groups\/[^/]+\/human-invite-cards\/[^/]+$/ },
  { methods: ['POST'], pattern: /^\/api\/groups\/[^/]+\/tracks$/ },
  { methods: ['PATCH', 'DELETE'], pattern: /^\/api\/groups\/[^/]+\/tracks\/[^/]+$/ },
  { methods: ['POST'], pattern: /^\/api\/groups\/[^/]+\/blockers\/\d+\/resolve$/ },
  { methods: ['PATCH', 'DELETE'], pattern: /^\/api\/groups\/[^/]+\/members\/[^/]+$/ },
  { methods: ['GET', 'POST'], pattern: /^\/api\/groups\/[^/]+\/members\/[^/]+\/session$/ },
  { methods: ['POST'], pattern: /^\/api\/groups\/[^/]+\/members\/[^/]+\/leave$/ },
];

function writeJsonSecure(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${randomBytes(3).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, filePath);
  try { fs.chmodSync(filePath, 0o600); } catch { /* ignore on Windows */ }
}

function isBlockedRemoteHost(hostname) {
  const host = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return true;
  if (host === '0.0.0.0' || host === '::' || host === 'metadata.google.internal') return true;
  if (/^169\.254\./.test(host) || /^fe80:/i.test(host) || /^fc00:/i.test(host) || /^fd[0-9a-f]{2}:/i.test(host)) return true;
  return false;
}

export function normalizeRemoteOrigin(rawUrl, selfOrigin = null) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || '').trim());
  } catch {
    throw Object.assign(new Error('远程 Hub 地址格式无效，请输入完整 http:// 或 https:// 地址'), { status: 400 });
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw Object.assign(new Error('远程 Hub 地址仅支持 http:// 或 https:// 协议'), { status: 400 });
  }
  if (parsed.username || parsed.password) {
    throw Object.assign(new Error('远程 Hub 地址中禁止嵌入用户名或密码'), { status: 400 });
  }
  if (isBlockedRemoteHost(parsed.hostname)) {
    throw Object.assign(new Error('远程 Hub 地址指向受限制的链路本地或元数据地址，已拒绝连接'), { status: 400 });
  }
  if (selfOrigin && parsed.origin === selfOrigin) {
    throw Object.assign(new Error('不能把当前本地 Hub 自身添加为远程连接'), { status: 400 });
  }
  return parsed.origin;
}

export function isAllowedRemotePath(method, apiPath) {
  const cleanMethod = String(method || '').toUpperCase();
  const raw = String(apiPath || '');
  if (!raw.startsWith('/api/') || raw.includes('\\') || raw.includes('\0')) return false;
  let decoded;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return false;
  }
  if (decoded.split('/').some((seg) => seg === '..' || seg === '.')) return false;
  return ALLOWED_REMOTE_ROUTES.some((rule) => rule.methods.includes(cleanMethod) && rule.pattern.test(raw));
}

export class RemoteHubManager {
  constructor(dataDir) {
    this.filePath = path.join(path.resolve(dataDir), REMOTES_FILENAME);
    this.remotes = this.#load();
  }

  #load() {
    try {
      if (fs.existsSync(this.filePath)) {
        const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
        if (parsed && Array.isArray(parsed.remotes)) return parsed.remotes;
      }
    } catch {
      // ignore corrupt file
    }
    return [];
  }

  #save() {
    writeJsonSecure(this.filePath, { version: 1, remotes: this.remotes });
  }

  listPublic() {
    return this.remotes.map((r) => ({
      id: r.id,
      label: r.label,
      origin: r.origin,
      username: r.username,
      accountName: r.accountName,
      connectedAt: r.connectedAt,
    }));
  }

  get(remoteId) {
    return this.remotes.find((r) => r.id === remoteId) || null;
  }

  async connect({ origin, username, password, label = '', selfOrigin = null }) {
    const cleanOrigin = normalizeRemoteOrigin(origin, selfOrigin);
    const cleanUser = String(username || '').trim().toLowerCase();
    const cleanPass = String(password || '');
    if (!cleanUser || !cleanPass) {
      throw Object.assign(new Error('请输入远程 Hub 的账号和密码'), { status: 400 });
    }

    let res;
    try {
      res = await fetch(`${cleanOrigin}/api/auth/login`, {
        method: 'POST',
        redirect: 'manual',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: cleanUser, password: cleanPass }),
      });
    } catch (err) {
      throw Object.assign(new Error(`无法连接到远程 Hub（${cleanOrigin}）：${err.message}`), { status: 502 });
    }
    if (res.status >= 300 && res.status < 400) {
      throw Object.assign(new Error('远程 Hub 返回了重定向响应，已为保护凭证自动拦截'), { status: 502 });
    }
    const text = await res.text();
    let data = {};
    try { data = text ? JSON.parse(text) : {}; } catch { /* non-JSON */ }
    if (!res.ok || !data.token) {
      throw Object.assign(new Error(data.error || `远程登录失败 (HTTP ${res.status})`), { status: res.status === 401 || res.status === 403 ? res.status : 502 });
    }

    const hostLabel = String(label || '').trim() || new URL(cleanOrigin).host;
    const now = new Date().toISOString();
    // Password is discarded immediately; only revocable session token is persisted locally with 0600 mode.
    const existingIdx = this.remotes.findIndex((r) => r.origin === cleanOrigin && r.username === cleanUser);
    const record = {
      id: existingIdx >= 0 ? this.remotes[existingIdx].id : `rem_${Date.now().toString(36)}_${randomBytes(3).toString('hex')}`,
      label: hostLabel,
      origin: cleanOrigin,
      username: cleanUser,
      accountName: data.account?.profile?.name || cleanUser,
      token: data.token,
      connectedAt: now,
    };
    if (existingIdx >= 0) this.remotes[existingIdx] = record;
    else this.remotes.push(record);
    this.#save();
    return {
      id: record.id,
      label: record.label,
      origin: record.origin,
      username: record.username,
      accountName: record.accountName,
      connectedAt: record.connectedAt,
    };
  }

  async disconnect(remoteId) {
    const idx = this.remotes.findIndex((r) => r.id === remoteId);
    if (idx === -1) throw Object.assign(new Error('远程 Hub 连接不存在'), { status: 404 });
    const [removed] = this.remotes.splice(idx, 1);
    this.#save();
    try {
      await fetch(`${removed.origin}/api/auth/logout`, {
        method: 'POST',
        redirect: 'manual',
        headers: { Authorization: `Bearer ${removed.token}` },
      });
    } catch {
      // Best-effort remote session revocation
    }
    return { ok: true, id: removed.id };
  }

  async proxy(remoteId, method, apiPath, search, request) {
    const remote = this.get(remoteId);
    if (!remote) throw Object.assign(new Error('未找到对应的已连接远程 Hub'), { status: 404 });
    const cleanMethod = String(method || 'GET').toUpperCase();
    if (!isAllowedRemotePath(cleanMethod, apiPath)) {
      throw Object.assign(new Error('远程转发拦截：仅允许访问白名单协作接口'), { status: 403 });
    }

    const targetUrl = `${remote.origin}${apiPath}${search || ''}`;
    const headers = {
      Authorization: `Bearer ${remote.token}`,
    };
    const ct = request.headers.get('Content-Type');
    if (ct) headers['Content-Type'] = ct;

    const init = { method: cleanMethod, redirect: 'manual', headers };
    if (!['GET', 'HEAD'].includes(cleanMethod) && request.body) {
      init.body = await request.arrayBuffer();
    }

    let upstream;
    try {
      upstream = await fetch(targetUrl, init);
    } catch (err) {
      throw Object.assign(new Error(`远程 Hub 请求失败：${err.message}`), { status: 502 });
    }
    if (upstream.status >= 300 && upstream.status < 400) {
      throw Object.assign(new Error('远程 Hub 返回了重定向响应，已为保护凭证自动拦截'), { status: 502 });
    }

    const outHeaders = new Headers({
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    for (const h of ['Content-Type', 'Content-Disposition']) {
      const v = upstream.headers.get(h);
      if (v) outHeaders.set(h, v);
    }
    const buf = await upstream.arrayBuffer();
    return new Response(buf, { status: upstream.status, headers: outHeaders });
  }
}
