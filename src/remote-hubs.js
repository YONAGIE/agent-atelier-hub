import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import dns from 'node:dns/promises';
import { randomBytes } from 'node:crypto';

const REMOTES_FILENAME = '.hub-remotes.json';
const REMOTE_TIMEOUT_MS = 15_000;
const MAX_REMOTE_RESPONSE_BYTES = 30 * 1024 * 1024;
const ATTACHMENT_GET_PATTERN = /^\/api\/groups\/[^/]+\/attachments\/[^/]+$/;
const SAFE_INLINE_ATTACHMENT_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/gif',
  'image/webp',
  'image/bmp',
  'image/avif',
  'text/plain',
]);

const ALLOWED_REMOTE_ROUTES = [
  { methods: ['GET'], pattern: /^\/api\/auth\/me$/ },
  { methods: ['PATCH'], pattern: /^\/api\/auth\/profile$/ },
  { methods: ['GET'], pattern: /^\/api\/groups$/ },
  { methods: ['GET', 'PATCH'], pattern: /^\/api\/groups\/[^/]+$/ },
  { methods: ['GET'], pattern: /^\/api\/groups\/[^/]+\/state$/ },
  { methods: ['GET', 'POST'], pattern: /^\/api\/groups\/[^/]+\/messages$/ },
  { methods: ['POST'], pattern: /^\/api\/groups\/[^/]+\/read$/ },
  { methods: ['GET', 'POST'], pattern: /^\/api\/groups\/[^/]+\/attachments$/ },
  { methods: ['GET'], pattern: ATTACHMENT_GET_PATTERN },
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

function stripBrackets(hostname) {
  return String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
}

function isExplicitLoopbackHost(hostname) {
  const host = stripBrackets(hostname);
  return host === 'localhost' || host === '127.0.0.1' || host === '::1';
}

function extractMappedIpv4(ip) {
  const lower = stripBrackets(ip);
  const dotted = /^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(lower);
  if (dotted && net.isIP(dotted[1]) === 4) return dotted[1];
  const hexPair = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(lower);
  if (hexPair) {
    const hi = parseInt(hexPair[1], 16);
    const lo = parseInt(hexPair[2], 16);
    if (!Number.isNaN(hi) && !Number.isNaN(lo)) {
      return `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`;
    }
  }
  return null;
}

export function isBlockedIpAddress(rawIp, { allowLoopback = false } = {}) {
  const ip = stripBrackets(rawIp);
  if (!ip) return true;
  const mappedV4 = extractMappedIpv4(ip);
  if (mappedV4) return isBlockedIpAddress(mappedV4, { allowLoopback });

  const family = net.isIP(ip);
  if (family === 4) {
    const parts = ip.split('.').map(Number);
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
    const [a, b] = parts;
    if (a === 0) return true; // 0.0.0.0/8 unspecified
    if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local & cloud metadata
    if (a >= 224) return true; // multicast & reserved
    if (a === 127) return !allowLoopback; // 127.0.0.0/8 loopback
    return false;
  }
  if (family === 6) {
    if (ip === '::' || /^0{1,4}(:0{1,4}){0,7}$/.test(ip)) return true; // unspecified
    if (ip === '::1' || /^0{0,4}(:0{0,4}){6}:0*1$/.test(ip)) return !allowLoopback; // loopback
    if (/^fe[89ab][0-9a-f]:/i.test(ip)) return true; // fe80::/10 link-local
    if (/^f[cd][0-9a-f]{2}:/i.test(ip)) return true; // fc00::/7 unique local
    if (/^ff[0-9a-f]{2}:/i.test(ip)) return true; // ff00::/8 multicast
    return false;
  }
  return true;
}

function isBlockedRemoteHost(hostname) {
  const host = stripBrackets(hostname);
  if (!host) return true;
  if (host === 'metadata.google.internal' || host.endsWith('.metadata.google.internal')) return true;
  if (net.isIP(host)) {
    return isBlockedIpAddress(host, { allowLoopback: isExplicitLoopbackHost(host) });
  }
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

function parseBaseMime(headerValue) {
  return String(headerValue || '').split(';')[0].trim().toLowerCase();
}

function isJsonContentType(headerValue) {
  const mime = parseBaseMime(headerValue);
  return /^application\/(?:[a-z0-9.+-]+\+)?json$/i.test(mime);
}

function sanitizeDispositionFilename(headerValue) {
  const raw = String(headerValue || '');
  const utf8Match = /filename\*\s*=\s*UTF-8''([^;\r\n]+)/i.exec(raw);
  if (utf8Match && utf8Match[1]) {
    try {
      const decoded = decodeURIComponent(utf8Match[1]).replace(/[\r\n"/\\]/g, '_').trim();
      if (decoded) return decoded;
    } catch { /* fallback */ }
  }
  const plainMatch = /filename\s*=\s*"?([^";\r\n]+)"?/i.exec(raw);
  if (plainMatch && plainMatch[1]) {
    const clean = plainMatch[1].replace(/[\r\n"/\\]/g, '_').trim();
    if (clean) return clean;
  }
  return 'attachment.bin';
}

function encodeRfc5987(name) {
  const safe = typeof name.toWellFormed === 'function' ? name.toWellFormed() : name;
  return encodeURIComponent(safe).replace(/['()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
}

async function resolveAndPinTarget(targetUrl, lookupFn) {
  const parsed = new URL(targetUrl);
  const host = stripBrackets(parsed.hostname);
  if (isBlockedRemoteHost(host)) {
    throw Object.assign(new Error('远程 Hub 目标地址指向受限制的网段或元数据地址，已拒绝连接'), { status: 400 });
  }
  const allowLoopback = isExplicitLoopbackHost(host);
  const directFamily = net.isIP(host);
  if (directFamily) {
    if (isBlockedIpAddress(host, { allowLoopback })) {
      throw Object.assign(new Error('远程 Hub 目标 IP 不在允许连接范围内，已拒绝连接'), { status: 400 });
    }
    return { parsed, address: host, family: directFamily };
  }

  let resolved;
  try {
    resolved = await lookupFn(host, { all: true, verbatim: true });
  } catch (err) {
    throw Object.assign(new Error(`无法解析远程 Hub 域名（${host}）：${err.message}`), { status: 502 });
  }
  const records = Array.isArray(resolved) ? resolved : (resolved ? [resolved] : []);
  if (!records.length) {
    throw Object.assign(new Error(`无法解析远程 Hub 域名（${host}）`), { status: 502 });
  }
  for (const rec of records) {
    if (!rec?.address || isBlockedIpAddress(rec.address, { allowLoopback })) {
      throw Object.assign(new Error('远程 Hub 域名解析到受限制的内网回环或元数据地址，已拒绝连接'), { status: 403 });
    }
  }
  const picked = records[0];
  return {
    parsed,
    address: picked.address,
    family: picked.family || net.isIP(picked.address) || 4,
  };
}

function sendPinnedRequest(target, { method = 'GET', headers = {}, body = null, timeoutMs = REMOTE_TIMEOUT_MS } = {}) {
  const { parsed, address, family } = target;
  const isHttps = parsed.protocol === 'https:';
  const transport = isHttps ? https : http;
  const port = parsed.port ? Number(parsed.port) : (isHttps ? 443 : 80);
  const effectiveTimeout = Math.max(50, Number(timeoutMs) || REMOTE_TIMEOUT_MS);

  return new Promise((resolve, reject) => {
    let settled = false;
    let resEnded = false;
    const finishResolve = (val) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadlineTimer);
      resolve(val);
    };
    const finishReject = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadlineTimer);
      reject(err);
    };

    const req = transport.request(
      {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        host: parsed.hostname,
        port,
        path: `${parsed.pathname}${parsed.search}`,
        method,
        headers: {
          Host: parsed.host,
          ...headers,
        },
        servername: isHttps && !net.isIP(stripBrackets(parsed.hostname)) ? parsed.hostname : undefined,
        lookup: (_hostname, opts, cb) => {
          const callback = typeof opts === 'function' ? opts : cb;
          if (opts && typeof opts === 'object' && opts.all) {
            callback(null, [{ address, family }]);
          } else {
            callback(null, address, family);
          }
        },
        timeout: effectiveTimeout,
      },
      (res) => {
        const chunks = [];
        let total = 0;
        res.on('data', (chunk) => {
          total += chunk.length;
          if (total > MAX_REMOTE_RESPONSE_BYTES) {
            const err = Object.assign(new Error('远程 Hub 响应体积超过限制'), { status: 502 });
            res.destroy(err);
            req.destroy();
            finishReject(err);
            return;
          }
          chunks.push(chunk);
        });
        res.on('error', (err) => {
          finishReject(Object.assign(new Error(`远程 Hub 响应读取错误：${err.message}`), { status: 502 }));
        });
        res.on('aborted', () => {
          finishReject(Object.assign(new Error('远程 Hub 响应中途断开'), { status: 502 }));
        });
        res.on('close', () => {
          if (!resEnded && !res.complete) {
            finishReject(Object.assign(new Error('远程 Hub 响应提前关闭'), { status: 502 }));
          }
        });
        res.on('end', () => {
          resEnded = true;
          if (res.aborted || !res.complete) {
            finishReject(Object.assign(new Error('远程 Hub 响应不完整'), { status: 502 }));
            return;
          }
          const outHeaders = new Headers();
          for (const [k, v] of Object.entries(res.headers || {})) {
            if (Array.isArray(v)) outHeaders.set(k, v.join(', '));
            else if (v !== undefined) outHeaders.set(k, String(v));
          }
          finishResolve({
            status: res.statusCode || 502,
            headers: outHeaders,
            body: Buffer.concat(chunks),
          });
        });
      },
    );

    const deadlineTimer = setTimeout(() => {
      const err = Object.assign(new Error('远程 Hub 请求超时'), { status: 504 });
      req.destroy(err);
      finishReject(err);
    }, effectiveTimeout);
    deadlineTimer.unref?.();

    req.on('timeout', () => {
      const err = Object.assign(new Error('远程 Hub 请求超时'), { status: 504 });
      req.destroy(err);
      finishReject(err);
    });
    req.on('error', (err) => finishReject(err));
    if (body && body.byteLength > 0) {
      req.write(Buffer.isBuffer(body) ? body : Buffer.from(body));
    }
    req.end();
  });
}

export class RemoteHubManager {
  constructor(dataDir, { lookup = null, timeoutMs = REMOTE_TIMEOUT_MS } = {}) {
    this.filePath = path.join(path.resolve(dataDir), REMOTES_FILENAME);
    this.lookupFn = typeof lookup === 'function' ? lookup : ((host, opts) => dns.lookup(host, opts));
    this.timeoutMs = Math.max(50, Number(timeoutMs) || REMOTE_TIMEOUT_MS);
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

    const target = await resolveAndPinTarget(`${cleanOrigin}/api/auth/login`, this.lookupFn);
    const payload = Buffer.from(JSON.stringify({ username: cleanUser, password: cleanPass }), 'utf8');
    let res;
    try {
      res = await sendPinnedRequest(target, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': String(payload.byteLength),
        },
        body: payload,
        timeoutMs: this.timeoutMs,
      });
    } catch (err) {
      if (err.status) throw err;
      throw Object.assign(new Error(`无法连接到远程 Hub（${cleanOrigin}）：${err.message}`), { status: 502 });
    }
    if (res.status >= 300 && res.status < 400) {
      throw Object.assign(new Error('远程 Hub 返回了重定向响应，已为保护凭证自动拦截'), { status: 502 });
    }
    if (!isJsonContentType(res.headers.get('content-type'))) {
      throw Object.assign(new Error('远程 Hub 登录接口返回了非 JSON 响应，已拒绝连接'), { status: 502 });
    }
    const text = res.body.toString('utf8');
    let data = {};
    try { data = text ? JSON.parse(text) : {}; } catch {
      throw Object.assign(new Error('远程 Hub 登录响应 JSON 解析失败'), { status: 502 });
    }
    if (res.status < 200 || res.status >= 300 || !data.token) {
      throw Object.assign(
        new Error(data.error || `远程登录失败 (HTTP ${res.status})`),
        { status: res.status === 401 || res.status === 403 ? res.status : 502 },
      );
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
      const target = await resolveAndPinTarget(`${removed.origin}/api/auth/logout`, this.lookupFn);
      await sendPinnedRequest(target, {
        method: 'POST',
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
    const target = await resolveAndPinTarget(targetUrl, this.lookupFn);

    const headers = {
      Authorization: `Bearer ${remote.token}`,
    };
    const ct = request.headers.get('Content-Type');
    if (ct) headers['Content-Type'] = ct;

    let reqBody = null;
    if (!['GET', 'HEAD'].includes(cleanMethod) && request.body) {
      reqBody = Buffer.from(await request.arrayBuffer());
      headers['Content-Length'] = String(reqBody.byteLength);
    }

    let upstream;
    try {
      upstream = await sendPinnedRequest(target, { method: cleanMethod, headers, body: reqBody, timeoutMs: this.timeoutMs });
    } catch (err) {
      if (err.status) throw err;
      throw Object.assign(new Error(`远程 Hub 请求失败：${err.message}`), { status: 502 });
    }
    if (upstream.status >= 300 && upstream.status < 400) {
      throw Object.assign(new Error('远程 Hub 返回了重定向响应，已为保护凭证自动拦截'), { status: 502 });
    }

    const isAttachmentDownload = cleanMethod === 'GET' && ATTACHMENT_GET_PATTERN.test(apiPath);
    const upstreamCt = upstream.headers.get('content-type') || '';

    if (isAttachmentDownload) {
      // Non-2xx attachment errors must never pass through remote HTML to the local Hub origin.
      if (upstream.status < 200 || upstream.status >= 300) {
        if (isJsonContentType(upstreamCt)) {
          return new Response(upstream.body, {
            status: upstream.status,
            headers: {
              'Content-Type': 'application/json; charset=utf-8',
              'Cache-Control': 'no-store',
              'X-Content-Type-Options': 'nosniff',
            },
          });
        }
        return Response.json(
          { error: `远程附件获取失败 (HTTP ${upstream.status})` },
          {
            status: upstream.status === 401 || upstream.status === 403 || upstream.status === 404 ? upstream.status : 502,
            headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
          },
        );
      }

      const mime = parseBaseMime(upstreamCt);
      const forceDownload = new URLSearchParams(search || '').get('download') === '1';
      const safeInline = !forceDownload && SAFE_INLINE_ATTACHMENT_MIMES.has(mime);
      const fileName = sanitizeDispositionFilename(upstream.headers.get('content-disposition'));
      const outHeaders = new Headers({
        'Content-Type': safeInline ? mime : 'application/octet-stream',
        'Content-Disposition': `${safeInline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeRfc5987(fileName)}`,
        'Content-Security-Policy': "sandbox; default-src 'none'; form-action 'none'",
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
      });
      return new Response(upstream.body, { status: upstream.status, headers: outHeaders });
    }

    // All non-attachment API routes MUST return JSON (never forward HTML/SVG/JS into local Hub origin).
    if (upstream.status !== 204 && !isJsonContentType(upstreamCt)) {
      throw Object.assign(new Error('远程 Hub 返回了非 JSON 响应类型，已为保护本地工作台安全拦截'), { status: 502 });
    }
    return new Response(upstream.status === 204 ? null : upstream.body, {
      status: upstream.status,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  }
}
