'use strict';

const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { Readable } = require('node:stream');
const { pathToFileURL } = require('node:url');

const WS_MAGIC_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const WS_MAX_INBOUND_BYTES = 64 * 1024;

function encodeWsFrame(opcode, payload) {
  const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload ?? ''), 'utf8');
  const len = buf.length;
  let header;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, buf]);
}

function writeUpgradeError(socket, status, message) {
  const reason = status === 401 ? 'Unauthorized' : (status === 403 ? 'Forbidden' : (status === 404 ? 'Not Found' : 'Bad Request'));
  const body = JSON.stringify({ error: message || reason });
  try {
    socket.write(
      `HTTP/1.1 ${status} ${reason}\r\n`
      + 'Content-Type: application/json; charset=utf-8\r\n'
      + `Content-Length: ${Buffer.byteLength(body, 'utf8')}\r\n`
      + 'Connection: close\r\n\r\n'
      + body,
    );
  } catch { /* ignore */ }
  try { socket.destroy(); } catch { /* ignore */ }
}

const PUBLIC_DIR = path.join(__dirname, 'public');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
};

function loadDotEnv(envPath = path.join(__dirname, '.env')) {
  if (!fs.existsSync(envPath)) return;
  const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    if (process.env[key] !== undefined) continue;
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    process.env[key] = val;
  }
}

let cachedModules = null;
async function loadRuntimeModules() {
  if (!cachedModules) {
    const [routesMod, serviceMod] = await Promise.all([
      import(pathToFileURL(path.join(__dirname, 'src', 'routes.js')).href),
      import(pathToFileURL(path.join(__dirname, 'src', 'node-service.js')).href),
    ]);
    cachedModules = {
      routeRequest: routesMod.routeRequest,
      authenticateRealtimeRequest: routesMod.authenticateRealtimeRequest,
      buildSkillMarkdown: routesMod.buildSkillMarkdown,
      buildPlatformSkillMarkdown: routesMod.buildPlatformSkillMarkdown,
      NodeHubService: serviceMod.NodeHubService,
    };
  }
  return cachedModules;
}

function isDirectLoopback(req) {
  const remote = String(req.socket?.remoteAddress || '');
  const isLoop = remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';
  if (!isLoop) return false;
  const proxyHeaders = [
    'x-forwarded-for',
    'x-forwarded-host',
    'x-forwarded-proto',
    'forwarded',
    'cf-connecting-ip',
    'x-real-ip',
    'true-client-ip',
    'via',
  ];
  if (proxyHeaders.some((h) => req.headers[h] !== undefined)) {
    return false;
  }
  const rawHost = String(req.headers.host || '').trim();
  if (!rawHost) return false;
  let parsed;
  try {
    parsed = new URL(`http://${rawHost}`);
  } catch {
    return false;
  }
  const hostname = parsed.hostname.toLowerCase();
  const allowedHosts = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
  if (!allowedHosts.has(hostname)) return false;
  const expectedPort = req.socket?.localPort;
  const headerPort = parsed.port ? Number(parsed.port) : 80;
  if (!expectedPort || headerPort !== expectedPort) return false;
  return true;
}

function buildWebRequest(req, origin) {
  const url = new URL(req.url || '/', origin);
  const headers = new Headers();
  const directLoop = isDirectLoopback(req);
  for (const [key, val] of Object.entries(req.headers)) {
    if (val === undefined) continue;
    if (key.toLowerCase() === 'x-hub-direct-loopback') continue;
    if (Array.isArray(val)) {
      for (const item of val) headers.append(key, item);
    } else {
      headers.set(key, val);
    }
  }
  if (directLoop) headers.set('x-hub-direct-loopback', '1');
  if (!headers.has('x-real-ip') && req.socket?.remoteAddress) {
    headers.set('x-real-ip', req.socket.remoteAddress);
  }

  const controller = new AbortController();
  const onAbort = () => controller.abort();
  req.on('aborted', onAbort);
  req.on('close', () => {
    if (!req.complete) controller.abort();
  });

  const method = (req.method || 'GET').toUpperCase();
  const init = { method, headers, signal: controller.signal };
  if (!['GET', 'HEAD'].includes(method)) {
    init.body = Readable.toWeb(req);
    init.duplex = 'half';
  }
  return { request: new Request(url, init), abort: () => controller.abort() };
}

async function sendWebResponse(webRes, nodeRes, req) {
  const headers = {};
  const setCookies = typeof webRes.headers.getSetCookie === 'function' ? webRes.headers.getSetCookie() : [];
  for (const [key, val] of webRes.headers.entries()) {
    if (key.toLowerCase() === 'set-cookie') continue;
    headers[key] = val;
  }
  if (setCookies.length > 0) headers['set-cookie'] = setCookies;
  nodeRes.writeHead(webRes.status, headers);

  if (!webRes.body) {
    nodeRes.end();
    return;
  }
  const reader = webRes.body.getReader();
  const onClose = () => {
    reader.cancel().catch(() => {});
  };
  req.on('close', onClose);
  nodeRes.on('close', onClose);
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (nodeRes.destroyed || nodeRes.writableEnded) break;
      nodeRes.write(value);
    }
  } catch {
    // Client disconnected mid-stream (normal for SSE / cancelled waits).
  } finally {
    req.off('close', onClose);
    nodeRes.off('close', onClose);
    reader.releaseLock();
    if (!nodeRes.writableEnded && !nodeRes.destroyed) nodeRes.end();
  }
}

function servePublicFile(pathname, res, extraHeaders = {}) {
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    res.writeHead(400);
    res.end('Bad Request');
    return;
  }
  const rel = decoded === '/' ? 'index.html' : decoded.replace(/^\/+/, '');
  const resolved = path.resolve(PUBLIC_DIR, rel);
  const relCheck = path.relative(PUBLIC_DIR, resolved);
  if (!relCheck || relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
    res.writeHead(404);
    res.end('Not Found');
    return;
  }
  const ext = path.extname(resolved).toLowerCase();
  const contentType = MIME_TYPES[ext] || 'application/octet-stream';
  res.writeHead(200, {
    'Content-Type': contentType,
    'Cache-Control': rel.startsWith('assets/hub-')
      ? 'public, max-age=31536000, immutable'
      : rel === 'hub-bridge.js'
        ? 'no-store'
        : 'no-cache',
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders,
  });
  fs.createReadStream(resolved).pipe(res);
}

async function createHubServer(options = {}) {
  const { routeRequest, authenticateRealtimeRequest, buildSkillMarkdown, buildPlatformSkillMarkdown, NodeHubService } = await loadRuntimeModules();
  const env = { ...process.env, ...(options.env || {}) };
  if (options.ownerPasscode !== undefined) env.OWNER_PASSCODE = options.ownerPasscode;
  if (options.agentApiKey !== undefined) env.AGENT_API_KEY = options.agentApiKey;

  const dataDir = options.dataDir || env.HUB_DATA_DIR || path.join(__dirname, 'data');
  const bridgeScriptPath = options.bridgeScriptPath ? path.resolve(options.bridgeScriptPath) : null;
  const service = new NodeHubService({
    dataDir,
    env,
    syncOptions: options.syncOptions || {},
    syncProvider: options.syncProvider || null,
    githubOptions: options.githubOptions || {},
    bridgeScriptPath,
  });

  const server = http.createServer(async (req, res) => {
    const proto = (req.headers['x-forwarded-proto'] || '').split(',')[0].trim() || 'http';
    const host = req.headers.host || `${env.HOST || '127.0.0.1'}:${env.PORT || 3899}`;
    const origin = `${proto}://${host}`;
    let urlObj;
    try {
      urlObj = new URL(req.url || '/', origin);
    } catch {
      res.writeHead(400);
      res.end('Bad Request');
      return;
    }

    const method = (req.method || 'GET').toUpperCase();
    if (urlObj.pathname === '/skill.md' && (method === 'GET' || method === 'HEAD')) {
      const md = buildSkillMarkdown(urlObj.origin);
      res.writeHead(200, {
        'Content-Type': 'text/markdown; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(method === 'HEAD' ? undefined : md);
      return;
    }

    if (urlObj.pathname.startsWith('/skill/') && (method === 'GET' || method === 'HEAD')) {
      const guide = urlObj.pathname.slice('/skill/'.length);
      const md = buildPlatformSkillMarkdown(guide, urlObj.origin);
      if (!md) {
        res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(method === 'HEAD' ? undefined : JSON.stringify({ error: '平台接入文档不存在' }));
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'text/markdown; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(method === 'HEAD' ? undefined : md);
      return;
    }

    if (urlObj.pathname === '/api' || urlObj.pathname.startsWith('/api/')) {
      const { request, abort } = buildWebRequest(req, origin);
      res.on('close', abort);
      try {
        const webRes = await routeRequest(request, env, service);
        await sendWebResponse(webRes, res, req);
      } catch (err) {
        if (!res.headersSent) {
          res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: err?.message || '服务器错误' }));
        }
      }
      return;
    }

    if (method !== 'GET' && method !== 'HEAD') {
      res.writeHead(405);
      res.end('Method Not Allowed');
      return;
    }
    if (urlObj.pathname === '/hub-bridge.js' && bridgeScriptPath && fs.existsSync(bridgeScriptPath)) {
      res.writeHead(200, {
        'Content-Type': 'application/javascript; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      });
      if (method === 'HEAD') {
        res.end();
      } else {
        fs.createReadStream(bridgeScriptPath).pipe(res);
      }
      return;
    }
    servePublicFile(urlObj.pathname, res);
  });

  server.on('upgrade', async (req, socket, head) => {
    const proto = (req.headers['x-forwarded-proto'] || '').split(',')[0].trim() || 'http';
    const host = req.headers.host || `${env.HOST || '127.0.0.1'}:${env.PORT || 3899}`;
    const origin = `${proto}://${host}`;
    let urlObj;
    try {
      urlObj = new URL(req.url || '/', origin);
    } catch {
      writeUpgradeError(socket, 400, 'Invalid request URL');
      return;
    }
    const roomWsMatch = /^\/api\/groups\/([^/]+)\/ws$/.exec(urlObj.pathname);
    if (urlObj.pathname !== '/api/ws' && !roomWsMatch) {
      writeUpgradeError(socket, 404, 'WebSocket 路径不存在');
      return;
    }
    const targetRoomGroupId = roomWsMatch ? decodeURIComponent(roomWsMatch[1]) : null;
    const upgradeHeader = String(req.headers.upgrade || '').toLowerCase();
    const wsKey = String(req.headers['sec-websocket-key'] || '').trim();
    if (upgradeHeader !== 'websocket' || !wsKey) {
      writeUpgradeError(socket, 400, '缺少有效的 WebSocket 握手头');
      return;
    }

    let authCtx;
    try {
      const headers = new Headers();
      for (const [key, val] of Object.entries(req.headers)) {
        if (val === undefined) continue;
        if (Array.isArray(val)) {
          for (const item of val) headers.append(key, item);
        } else {
          headers.set(key, val);
        }
      }
      const wsRequest = new Request(urlObj, { method: 'GET', headers });
      authCtx = await authenticateRealtimeRequest(wsRequest, env, service, targetRoomGroupId ? { groupId: targetRoomGroupId } : {});
    } catch (err) {
      const status = Number.isInteger(err?.status) && err.status >= 400 && err.status < 600 ? err.status : 401;
      writeUpgradeError(socket, status, err?.message || '未认证');
      return;
    }

    const accept = crypto.createHash('sha1').update(wsKey + WS_MAGIC_GUID).digest('base64');
    try {
      socket.setNoDelay?.(true);
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\n'
        + 'Upgrade: websocket\r\n'
        + 'Connection: Upgrade\r\n'
        + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );
    } catch {
      try { socket.destroy(); } catch { /* ignore */ }
      return;
    }

    let socketClosed = false;
    const sendFrame = (opcode, payload) => {
      if (socketClosed || socket.destroyed || !socket.writable) {
        throw new Error('WebSocket socket closed');
      }
      socket.write(encodeWsFrame(opcode, payload));
    };
    const closeSocket = (code = 1000, reason = '') => {
      if (socketClosed) return;
      socketClosed = true;
      try {
        const reasonBuf = Buffer.from(String(reason || '').slice(0, 120), 'utf8');
        const closePayload = Buffer.allocUnsafe(2 + reasonBuf.length);
        closePayload.writeUInt16BE(Number(code) || 1000, 0);
        reasonBuf.copy(closePayload, 2);
        if (!socket.destroyed && socket.writable) {
          socket.write(encodeWsFrame(0x8, closePayload));
        }
      } catch { /* ignore */ }
      try { socket.end(); } catch { /* ignore */ }
      try { socket.destroy(); } catch { /* ignore */ }
    };

    const reg = service.registerWebSocketClient({
      ...authCtx,
      sendText: (text) => sendFrame(0x1, Buffer.from(String(text), 'utf8')),
      close: closeSocket,
    });

    let recvBuf = head && head.length > 0 ? Buffer.from(head) : Buffer.alloc(0);
    const processFrames = () => {
      while (recvBuf.length >= 2) {
        const firstByte = recvBuf[0];
        const secondByte = recvBuf[1];
        const opcode = firstByte & 0x0f;
        const masked = (secondByte & 0x80) !== 0;
        let payloadLen = secondByte & 0x7f;
        let offset = 2;
        if (payloadLen === 126) {
          if (recvBuf.length < 4) return;
          payloadLen = recvBuf.readUInt16BE(2);
          offset = 4;
        } else if (payloadLen === 127) {
          if (recvBuf.length < 10) return;
          const bigLen = recvBuf.readBigUInt64BE(2);
          if (bigLen > BigInt(WS_MAX_INBOUND_BYTES)) {
            reg.unregister();
            return;
          }
          payloadLen = Number(bigLen);
          offset = 10;
        }
        if (payloadLen > WS_MAX_INBOUND_BYTES) {
          reg.unregister();
          return;
        }
        const maskLen = masked ? 4 : 0;
        if (recvBuf.length < offset + maskLen + payloadLen) return;
        const maskKey = masked ? recvBuf.subarray(offset, offset + 4) : null;
        offset += maskLen;
        const payload = Buffer.from(recvBuf.subarray(offset, offset + payloadLen));
        recvBuf = recvBuf.subarray(offset + payloadLen);
        if (maskKey) {
          for (let i = 0; i < payload.length; i++) payload[i] ^= maskKey[i & 3];
        }

        if (opcode === 0x8) {
          reg.unregister();
          return;
        }
        if (opcode === 0x9) {
          if (!reg.touch()) return;
          try { sendFrame(0xA, payload); } catch { reg.unregister(); return; }
          continue;
        }
        if (opcode === 0xA) {
          reg.touch();
          continue;
        }
        if (opcode === 0x1) {
          if (!reg.touch()) return;
          const text = payload.toString('utf8');
          if (text === 'ping') {
            try { sendFrame(0x1, Buffer.from('pong', 'utf8')); } catch { reg.unregister(); return; }
          } else if (text.startsWith('{')) {
            try {
              const parsed = JSON.parse(text);
              if (parsed?.type === 'ping' || parsed?.kind === 'ping') {
                sendFrame(0x1, Buffer.from(JSON.stringify({ kind: 'pong', ts: new Date().toISOString() }), 'utf8'));
              }
            } catch { /* ignore */ }
          }
        }
      }
    };

    if (recvBuf.length > 0) processFrames();
    socket.on('data', (chunk) => {
      if (socketClosed) return;
      recvBuf = recvBuf.length > 0 ? Buffer.concat([recvBuf, chunk]) : chunk;
      if (recvBuf.length > WS_MAX_INBOUND_BYTES * 2) {
        reg.unregister();
        return;
      }
      processFrames();
    });
    socket.on('close', () => reg.unregister());
    socket.on('end', () => reg.unregister());
    socket.on('error', () => reg.unregister());
  });

  const origClose = server.close.bind(server);
  server.close = (cb) => {
    service.dispose();
    return origClose(cb);
  };
  server.on('close', () => {
    service.dispose();
  });

  return { server, service, env };
}

if (require.main === module) {
  const major = Number(process.versions.node.split('.')[0]);
  if (major < 20) {
    console.error(`[Agent Atelier Hub] 当前 Node.js 版本为 ${process.versions.node}，本服务要求 Node.js >= 20.0.0。`);
    process.exit(1);
  }
  loadDotEnv();
  const PORT = Number(process.env.PORT || 3899);
  const HOST = process.env.HOST || '127.0.0.1';
  const OWNER_PASSCODE = (process.env.OWNER_PASSCODE || '').trim();

  if (!OWNER_PASSCODE) {
    console.error('[Agent Atelier Hub] 未检测到群主口令 OWNER_PASSCODE。');
    console.error('  为保障安全，开源版不内置固定默认口令。请通过环境变量或 .env 设置 OWNER_PASSCODE 后重试。');
    process.exit(1);
  }

  (async () => {
    const { server, service } = await createHubServer();
    const pullRes = await service.startupSync();
    const providerLabel = service.syncProvider?.label || '远端存储';
    if (pullRes && !pullRes.skipped) {
      if (pullRes.error) {
        console.error(`[Agent Atelier Hub] ${providerLabel}初始化检查失败:`, pullRes.error);
      } else if (pullRes.emptyRemote) {
        console.log(`[Agent Atelier Hub] 已连接空白${providerLabel}，创建首个群组后将自动初始化并同步。`);
      } else {
        console.log(`[Agent Atelier Hub] 已从${providerLabel}恢复 ${pullRes.pulled || 0} 个文件。`);
      }
    }

    server.listen(PORT, HOST, async () => {
      const status = await service.status();
      console.log(`[Agent Atelier Hub] 运行地址: http://${HOST}:${PORT}`);
      console.log(`[Agent Atelier Hub] 数据目录: ${service.dataDir}`);
      if (status.enabled) {
        console.log(`[Agent Atelier Hub] 存储同步出口 (${status.driver}): ${status.providerLabel} -> ${status.displayTarget}`);
      } else {
        console.log('[Agent Atelier Hub] 存储模式: 本地文件存储（未配置远端存储出口）');
      }
    });
  })().catch((err) => {
    console.error('[Agent Atelier Hub] 启动失败:', err);
    process.exit(1);
  });
}

module.exports = { createHubServer, loadDotEnv };
