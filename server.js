'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { Readable } = require('node:stream');
const { pathToFileURL } = require('node:url');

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
      buildSkillMarkdown: routesMod.buildSkillMarkdown,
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
      : rel.startsWith('vendor/')
        ? 'public, max-age=86400'
        : rel === 'hub-bridge.js'
          ? 'no-store'
          : 'no-cache',
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders,
  });
  fs.createReadStream(resolved).pipe(res);
}

async function createHubServer(options = {}) {
  const { routeRequest, buildSkillMarkdown, NodeHubService } = await loadRuntimeModules();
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
    localBootstrap: Boolean(options.localBootstrap),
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
    if (urlObj.pathname === '/skill.md' && method === 'GET') {
      const md = buildSkillMarkdown(urlObj.origin);
      res.writeHead(200, {
        'Content-Type': 'text/markdown; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(md);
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
    const extraHeaders = {};
    if ((urlObj.pathname === '/' || urlObj.pathname === '/index.html') && isDirectLoopback(req)) {
      const bootTok = service.getLocalBootstrapToken?.();
      if (bootTok) {
        extraHeaders['Set-Cookie'] = `hub_local_bootstrap=${bootTok}; Path=/; HttpOnly; SameSite=Strict; Max-Age=900`;
        extraHeaders['Cache-Control'] = 'no-store';
      }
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
    servePublicFile(urlObj.pathname, res, extraHeaders);
  });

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
    console.error('  为保障安全，开源版不内置固定默认口令。请先运行：');
    console.error('    npm run setup');
    console.error('  或在环境变量 / .env 中设置 OWNER_PASSCODE 后重试。');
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
