#!/usr/bin/env node
'use strict';

/**
 * Unified idempotent local launcher for Agent Atelier Hub.
 * Combines Node version check, first-run `.env` bootstrap (preserving existing config & data),
 * port availability check, loopback-only first-run web wizard arming, and `/api/health` self-check.
 * Never prints plaintext secrets or bootstrap tokens to stdout.
 */

const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { createHubServer, loadDotEnv } = require('../server.js');

const ROOT = path.resolve(__dirname, '..');

function parseArgs(argv) {
  const opts = {
    port: null,
    host: null,
    dataDir: null,
    open: true,
    checkOnly: false,
    help: false,
  };
  for (let i = 2; i < argv.length; i++) {
    const k = argv[i];
    const v = argv[i + 1];
    if (k === '--help' || k === '-h') opts.help = true;
    else if (k === '--no-open') opts.open = false;
    else if (k === '--check') opts.checkOnly = true;
    else if (k === '--port' && v) { opts.port = Number(v); i++; }
    else if (k === '--host' && v) { opts.host = String(v).trim(); i++; }
    else if (k === '--data-dir' && v) { opts.dataDir = path.resolve(v); i++; }
  }
  return opts;
}

function generatePasscode() {
  const alphabet = '23456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  const bytes = crypto.randomBytes(18);
  return 'AAH-' + Array.from(bytes, (b) => alphabet[b % alphabet.length]).join('');
}

function ensureEnvFile(envPath, host, port) {
  if (fs.existsSync(envPath)) return { created: false };
  const passcode = generatePasscode();
  const content = [
    '# Generated automatically by Agent Atelier Hub — DO NOT COMMIT THIS FILE',
    `HOST=${host}`,
    `PORT=${port}`,
    `OWNER_PASSCODE=${passcode}`,
    '',
    '# Optional: Personal GitHub private data repository sync',
    'GITHUB_SYNC_REPO=',
    'GITHUB_SYNC_BRANCH=main',
    'GITHUB_TOKEN=',
    '',
  ].join('\n');
  fs.writeFileSync(envPath, content, { encoding: 'utf8', mode: 0o600 });
  try { fs.chmodSync(envPath, 0o600); } catch { /* ignore on Windows */ }
  return { created: true };
}

function checkPortAvailable(host, port) {
  return new Promise((resolve) => {
    const probe = net.createServer();
    probe.unref();
    probe.once('error', (err) => resolve({ ok: false, code: err.code || 'IN_USE' }));
    probe.once('listening', () => {
      probe.close(() => resolve({ ok: true }));
    });
    probe.listen(port, host);
  });
}

function openBrowser(url) {
  try {
    if (process.platform === 'win32') {
      spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore' }).unref();
    } else if (process.platform === 'darwin') {
      spawn('open', [url], { detached: true, stdio: 'ignore' }).unref();
    } else {
      spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
    }
  } catch {
    // Non-fatal if headless or browser launcher is unavailable
  }
}

async function main() {
  const opts = parseArgs(process.argv);
  if (opts.help) {
    console.log('Agent Atelier Hub — 统一本地启动器');
    console.log('');
    console.log('用法: agent-atelier-hub [--port 3899] [--host 127.0.0.1] [--data-dir ./data] [--no-open] [--check]');
    return;
  }

  const major = Number(process.versions.node.split('.')[0]);
  if (major < 20) {
    console.error(`[Agent Atelier Hub] 当前 Node.js 版本为 ${process.versions.node}，要求 Node.js >= 20.0.0。`);
    process.exit(1);
  }

  const envPath = path.join(ROOT, '.env');
  const envExistsBefore = fs.existsSync(envPath);
  if (envExistsBefore) {
    loadDotEnv(envPath);
  }

  const host = opts.host || process.env.HOST || '127.0.0.1';
  const port = Number(opts.port || process.env.PORT || 3899);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    console.error(`[Agent Atelier Hub] 端口配置无效: ${port}`);
    process.exit(1);
  }

  const isLoopback = host === '127.0.0.1' || host === '::1' || host === 'localhost';
  if (opts.checkOnly) {
    const portState = await checkPortAvailable(host, port);
    console.log(JSON.stringify({
      ok: true,
      node: process.versions.node,
      envPath,
      envExists: envExistsBefore,
      willCreateEnv: !envExistsBefore,
      host,
      port,
      portAvailable: portState.ok,
      localBootstrapEligible: isLoopback,
    }, null, 2));
    return;
  }

  const envInit = ensureEnvFile(envPath, host, port);
  if (envInit.created) {
    loadDotEnv(envPath);
  }

  const portState = await checkPortAvailable(host, port);
  if (!portState.ok) {
    console.error(`[Agent Atelier Hub] 端口 ${host}:${port} 已被占用 (${portState.code})。`);
    console.error(`  请改用其他端口启动，例如：npm start -- --port ${port + 1}`);
    console.error('  或检查是否已有一个 Agent Atelier Hub 实例正在运行。');
    process.exit(1);
  }

  const { server, service } = await createHubServer({
    dataDir: opts.dataDir || undefined,
    localBootstrap: isLoopback,
  });

  const pullRes = await service.startupSync();
  if (pullRes && !pullRes.skipped) {
    if (pullRes.error) {
      console.error('[Agent Atelier Hub] GitHub 私库初始化检查失败:', pullRes.error);
    } else if (pullRes.emptyRemote) {
      console.log('[Agent Atelier Hub] 已连接空白 GitHub 私库，创建首个群组或账号后将自动初始化同步。');
    } else {
      console.log(`[Agent Atelier Hub] 已从 GitHub 私库恢复 ${pullRes.pulled || 0} 个文件。`);
    }
  }

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });

  const displayHost = host === '0.0.0.0' ? '127.0.0.1' : host;
  const localUrl = `http://${displayHost}:${port}`;
  let healthOk = false;
  try {
    const res = await fetch(`${localUrl}/api/health`);
    const data = await res.json();
    healthOk = Boolean(res.ok && data?.ok);
  } catch { /* ignore */ }

  const status = await service.status();
  const wizardReady = service.canLocalBootstrap();

  console.log('==============================================================');
  console.log(' Agent Atelier Hub 已启动');
  console.log('==============================================================');
  console.log(` 访问地址: ${localUrl}${healthOk ? '  (健康检查通过)' : ''}`);
  console.log(` 数据目录: ${service.dataDir}`);
  if (envInit.created) {
    console.log(` 首次配置: 已自动生成本机 ${envPath}（口令不打印到终端日志）`);
  }
  if (wizardReady) {
    console.log(' 首次建号: 直接在浏览器打开上方地址即可创建群主账号密码（仅限本机首次空白启动，15 分钟内有效）');
  } else {
    console.log(' 登录方式: 使用已设置的群主账号密码，或本机 .env 中的 OWNER_PASSCODE 登录');
  }
  if (status.enabled) {
    console.log(` 私库同步: ${status.repo} (${status.branch}) · 自动重试 ${status.maxRetries} 次`);
  } else {
    console.log(' 存储模式: 本地文件存储（可选：随时按 docs/BACKUP_AND_RECOVERY.md 绑定你的 GitHub 私库）');
  }
  console.log(' 停止服务: 按 Ctrl+C 安全退出');
  console.log('==============================================================');

  if (opts.open && isLoopback && process.stdout.isTTY && !process.env.CI) {
    openBrowser(localUrl);
  }
}

main().catch((err) => {
  console.error('[Agent Atelier Hub] 启动失败:', err?.message || err);
  process.exit(1);
});
