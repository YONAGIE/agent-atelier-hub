#!/usr/bin/env node
'use strict';

/**
 * Copyright (c) 2026 YONAGIE — Agent Atelier Hub
 * SPDX-License-Identifier: Apache-2.0
 * https://github.com/YONAGIE/agent-atelier-hub
 *
 * Agent Atelier Hub — Zero-Token Auto-Wakeup Bridge (Codex / Claude Code / Custom CLI)
 *
 * BUILT FILE — DO NOT EDIT DIRECTLY.
 * Edit modular sources under scripts/bridge/*.js and run: npm run build:bridge
 *
 * Idle via hibernatable WebSocket notifications, with /wait as the authority for work.
 * Security: reads HUB_SESSION_TOKEN from memory/environment only; never writes tokens to disk.
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const net = require('net');
const crypto = require('crypto');
const { spawn, execFileSync } = require('child_process');
const { createInterface } = require('readline');
const { StringDecoder } = require('string_decoder');

// ===== Module: scripts/bridge/constants.js =====
// @bridge-module: constants.js
const BRIDGE_VERSION = '2.8.1';
const ATTACHMENT_DOWNLOAD_MAX_BYTES = 15 * 1024 * 1024;
const BRIDGE_VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const AUTO_UPDATE_BACKOFF_MS = [60_000, 300_000, 900_000];
const AUTO_UPDATE_MAX_FAILURES = 3;
const SENSITIVE_PATH_SEGMENT_RE = /^(?:\.ssh|\.gnupg|\.git|\.env(?:\..+)?|\.bashrc|\.bash_profile|\.zshrc|\.profile|\.npmrc|\.netrc|authorized_keys|id_rsa|id_ed25519)$/i;

const STOPPED_STATUSES = new Set([401, 403, 404]);
const RETRY_DELAY = 4_000;
const SESSION_ID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const MODEL_PATTERN = /^[a-zA-Z0-9._:/-]{1,128}$/;
const CODEX_EFFORTS = new Set(['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']);

function parseBridgeVersion(value) {
  if (typeof value !== 'string') return null;
  const clean = value.trim();
  if (!clean || clean.length > 32 || !BRIDGE_VERSION_RE.test(clean)) return null;
  const m = clean.match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/);
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    pre: m[4] ? m[4].split('.').map((p) => (/^\d+$/.test(p) ? Number(p) : p)) : [],
  };
}

function compareBridgeVersions(a, b) {
  const va = parseBridgeVersion(a);
  const vb = parseBridgeVersion(b);
  if (!va || !vb) return null;
  if (va.major !== vb.major) return va.major > vb.major ? 1 : -1;
  if (va.minor !== vb.minor) return va.minor > vb.minor ? 1 : -1;
  if (va.patch !== vb.patch) return va.patch > vb.patch ? 1 : -1;
  const aPre = va.pre.length > 0;
  const bPre = vb.pre.length > 0;
  if (!aPre && !bPre) return 0;
  if (!aPre) return 1;
  if (!bPre) return -1;
  const len = Math.max(va.pre.length, vb.pre.length);
  for (let i = 0; i < len; i++) {
    const x = va.pre[i];
    const y = vb.pre[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    if (x === y) continue;
    if (typeof x === 'number' && typeof y === 'number') return x > y ? 1 : -1;
    return String(x) > String(y) ? 1 : -1;
  }
  return 0;
}

function extractBridgeVersion(sourceText) {
  if (typeof sourceText !== 'string' || !sourceText) return null;
  const head = sourceText.slice(0, 6000);
  const match = head.match(/\bconst\s+BRIDGE_VERSION\s*=\s*['"]([^'"]{1,32})['"]/);
  return match && parseBridgeVersion(match[1]) ? match[1].trim() : null;
}

function normalizeSecrets(secrets) {
  const list = Array.isArray(secrets) ? secrets : [secrets];
  return [...new Set(list.filter((s) => typeof s === 'string' && s.length > 0))]
    .sort((a, b) => b.length - a.length);
}

function redactText(text, secrets) {
  let out = String(text ?? '');
  for (const secret of normalizeSecrets(secrets)) {
    out = out.split(secret).join('[redacted]');
  }
  return out;
}

function createStreamRedactor(secrets, onSafeText) {
  const list = normalizeSecrets(secrets);
  const holdback = list.length ? Math.max(0, list[0].length - 1) : 0;
  const secretsSingleLine = list.every((s) => !s.includes('\n') && !s.includes('\r'));
  let pending = '';
  return {
    push(chunk) {
      if (!chunk) return;
      pending = redactText(pending + String(chunk), list);
      if (holdback === 0) {
        if (pending) onSafeText(pending);
        pending = '';
        return;
      }
      if (secretsSingleLine) {
        const lastNl = pending.lastIndexOf('\n');
        if (lastNl >= 0) {
          onSafeText(pending.slice(0, lastNl + 1));
          pending = pending.slice(lastNl + 1);
        }
      }
      if (pending.length > holdback) {
        const safeLen = pending.length - holdback;
        onSafeText(pending.slice(0, safeLen));
        pending = pending.slice(safeLen);
      }
    },
    flush() {
      if (!pending) return;
      const finalText = redactText(pending, list);
      pending = '';
      if (finalText) onSafeText(finalText);
    },
  };
}

function computeBackoffMs(attempt, baseMs = 2_000, maxMs = 60_000) {
  const exp = Math.min(maxMs, baseMs * Math.pow(2, Math.max(0, (Number(attempt) || 1) - 1)));
  const jitter = 0.85 + Math.random() * 0.3;
  return Math.max(500, Math.min(maxMs, Math.round(exp * jitter)));
}

function sleepAbortable(ms, signal = null) {
  const waitMs = Math.max(0, Number(ms) || 0);
  if (waitMs <= 0) return Promise.resolve();
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, waitMs);
    if (signal) signal.addEventListener('abort', done, { once: true });
  });
}

function delayRetry(attempt = 1) {
  return sleepAbortable(attempt > 1 ? computeBackoffMs(attempt, 2_000, 60_000) : RETRY_DELAY);
}

function isSafeHubUpdateUrl(hubUrl) {
  try {
    const parsed = new URL(String(hubUrl || ''));
    if (parsed.protocol === 'https:') return true;
    const host = parsed.hostname.toLowerCase();
    return parsed.protocol === 'http:' && (host === '127.0.0.1' || host === 'localhost' || host === '[::1]' || host === '::1');
  } catch {
    return false;
  }
}

function isWithinAllowedDir(targetPath, rootDir) {
  const rel = path.relative(path.resolve(rootDir), path.resolve(targetPath));
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function hubApiBase(opts) {
  return opts.hub + '/api/groups/' + encodeURIComponent(opts.group);
}

function combineAbortSignals(timeoutMs, externalSignal) {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  if (!externalSignal) return timeoutSignal;
  if (typeof AbortSignal.any === 'function') return AbortSignal.any([timeoutSignal, externalSignal]);
  const controller = new AbortController();
  const abort = () => {
    try { controller.abort(); } catch { /* ignore */ }
  };
  if (externalSignal.aborted || timeoutSignal.aborted) {
    abort();
  } else {
    externalSignal.addEventListener('abort', abort, { once: true });
    timeoutSignal.addEventListener('abort', abort, { once: true });
  }
  return controller.signal;
}

function isAbortLikeError(error) {
  return Boolean(error && (error.name === 'AbortError' || error.code === 'ABORT_ERR' || /aborted/i.test(String(error.message || ''))));
}

function stripAnsi(str) {
  return String(str || '').replace(/\x1B\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/\x1B\][^\x07]*\x07/g, '');
}

// ===== Module: scripts/bridge/args.js =====
// @bridge-module: args.js
function parseArgs(argv) {
  const isJoinCmd = argv[2] === 'join';
  const out = {
    command: isJoinCmd ? 'join' : 'listen',
    code: '',
    remark: '',
    avatar: '',
    persona: '',
    clientType: '',
    joinOnly: false,
    hub: (process.env.HUB_URL || '').replace(/\/+$/, ''),
    platform: isJoinCmd ? 'auto' : 'codex',
    group: '',
    name: '',
    session: '',
    since: 0,
    cwd: process.cwd(),
    bin: '',
    model: '',
    effort: '',
    skipGitRepoCheck: false,
    autoFork: false,
    desktopFallback: true,
    desktopStartTimeoutMs: 180_000,
    desktopRpc: '',
    rpcAction: '',
    rpcSource: 0,
    rpcType: 'chat',
    rpcContent: '',
    rpcTool: '',
    rpcJson: '',
    rpcAttachmentId: '',
    rpcAttachmentIds: [],
    rpcOut: '',
    rpcDeliverableKind: '',
    rpcPurpose: '',
    rpcPhase: '',
    rpcText: '',
    rpcToolName: '',
    rpcPreview: '',
    rpcStdin: false,
    wakeCmd: '',
    wakeArgs: [],
    dryRun: false,
    stdioControl: false,
    attachmentDir: '',
    handoverStdin: false,
    handoverIpc: false,
    lifecycleStdin: false,
    supervise: false,
    noSupervise: false,
    workerInternal: false,
    readyLine: false,
    watchReload: false,
    reloadTimeoutMs: 15_000,
    autoUpdate: true,
    showVersion: false,
  };
  const startIdx = isJoinCmd ? 3 : 2;
  for (let i = startIdx; i < argv.length; i++) {
    const k = argv[i];
    const v = argv[i + 1];
    if (k === '--code' && v) { out.code = v.trim(); i++; }
    else if (k === '--remark' && v !== undefined) { out.remark = v; i++; }
    else if (k === '--avatar' && v) { out.avatar = v.trim(); i++; }
    else if (k === '--persona' && v !== undefined) { out.persona = v; i++; }
    else if (k === '--client-type' && v) { out.clientType = v.trim(); i++; }
    else if (k === '--join-only' || k === '--redeem-only') { out.joinOnly = true; }
    else if (k === '--no-supervise') { out.noSupervise = true; out.supervise = false; }
    else if (k === '--hub' && v) { out.hub = v.replace(/\/+$/, ''); i++; }
    else if (k === '--platform' && v) { out.platform = v.toLowerCase(); i++; }
    else if (k === '--group' && v) { out.group = v; i++; }
    else if (k === '--name' && v) { out.name = v; i++; }
    else if (k === '--session' && v) { out.session = v; i++; }
    else if (k === '--since' && v) { out.since = Number(v); i++; }
    else if (k === '--cwd' && v) { out.cwd = v; i++; }
    else if (k === '--bin' && v) { out.bin = v; i++; }
    else if (k === '--model' && v) { out.model = v.trim(); i++; }
    else if (k === '--effort' && v) { out.effort = v.trim().toLowerCase(); i++; }
    else if (k === '--skip-git-repo-check') { out.skipGitRepoCheck = true; }
    else if (k === '--no-auto-fork') { out.autoFork = false; }
    else if (k === '--auto-fork') { out.autoFork = true; }
    else if (k === '--no-desktop-fallback') { out.desktopFallback = false; }
    else if (k === '--desktop-fallback') { out.desktopFallback = true; }
    else if (k === '--desktop-start-timeout-ms' && v) {
      const parsed = Number(v);
      if (Number.isFinite(parsed)) out.desktopStartTimeoutMs = Math.max(1_000, Math.min(600_000, Math.trunc(parsed)));
      i++;
    }
    else if (k === '--desktop-rpc' && v) { out.desktopRpc = v.trim(); i++; }
    else if (k === '--action' && v) { out.rpcAction = v.trim().toLowerCase(); i++; }
    else if (k === '--source' && v) { out.rpcSource = Number(v); i++; }
    else if (k === '--type' && v) { out.rpcType = v.trim().toLowerCase(); i++; }
    else if (k === '--content' && v !== undefined) { out.rpcContent = v; i++; }
    else if (k === '--tool' && v) { out.rpcTool = v.trim(); i++; }
    else if (k === '--json' && v !== undefined) { out.rpcJson = v; i++; }
    else if ((k === '--attachment' || k === '--attachment-id') && v) { out.rpcAttachmentId = v.trim(); out.rpcAttachmentIds.push(v.trim()); i++; }
    else if (k === '--attachment-ids' && v) {
      for (const part of String(v).split(',').map((s) => s.trim()).filter(Boolean)) out.rpcAttachmentIds.push(part);
      i++;
    }
    else if ((k === '--out' || k === '--save-path' || k === '--path') && v !== undefined) { out.rpcOut = v.trim(); i++; }
    else if (k === '--deliverable-kind' && v) { out.rpcDeliverableKind = v.trim().toLowerCase(); i++; }
    else if (k === '--purpose' && v !== undefined) { out.rpcPurpose = v; i++; }
    else if (k === '--phase' && v) { out.rpcPhase = v.trim().toLowerCase(); i++; }
    else if (k === '--text' && v !== undefined) { out.rpcText = v; i++; }
    else if (k === '--tool-name' && v !== undefined) { out.rpcToolName = v.trim(); i++; }
    else if (k === '--preview' && v !== undefined) { out.rpcPreview = v; i++; }
    else if (k === '--stdin') { out.rpcStdin = true; }
    else if (k === '--wake-cmd' && v) { out.wakeCmd = v; i++; }
    else if (k === '--wake-arg' && v !== undefined) { out.wakeArgs.push(v); i++; }
    else if (k === '--control-stdio') { out.stdioControl = true; }
    else if (k === '--attachment-dir' && v) { out.attachmentDir = path.resolve(v); i++; }
    else if (k === '--handover-stdin') { out.handoverStdin = true; out.readyLine = true; }
    else if (k === '--handover-ipc') { out.handoverIpc = true; }
    else if (k === '--lifecycle-stdin') { out.lifecycleStdin = true; out.readyLine = true; }
    else if (k === '--supervise') { out.supervise = true; out.readyLine = true; }
    else if (k === '--worker-internal') { out.workerInternal = true; }
    else if (k === '--ready-line') { out.readyLine = true; }
    else if (k === '--watch-reload') { out.watchReload = true; }
    else if (k === '--reload-timeout-ms' && v) {
      const parsed = Number(v);
      if (Number.isFinite(parsed)) out.reloadTimeoutMs = Math.max(2_000, Math.min(60_000, Math.trunc(parsed)));
      i++;
    }
    else if (k === '--no-auto-update') { out.autoUpdate = false; }
    else if (k === '--auto-update') { out.autoUpdate = true; }
    else if (k === '--version' || k === '-v') { out.showVersion = true; }
    else if (k === '--dry-run') { out.dryRun = true; }
  }
  if (out.wakeCmd && !argv.includes('--platform')) out.platform = 'custom';
  const isCodexLike = out.platform === 'codex' || out.platform === 'codex-desktop' || out.platform === 'auto';
  if (!out.session && isCodexLike) out.session = process.env.CODEX_THREAD_ID || '';
  if (!out.bin) out.bin = (out.platform === 'claude' ? process.env.CLAUDE_BIN : (isCodexLike ? process.env.CODEX_BIN : '')) || '';
  return out;
}

// ===== Module: scripts/bridge/http.js =====
// @bridge-module: http.js
async function fetchExpectedBridgeSha256(hubUrl) {
  try {
    const res = await fetch(`${String(hubUrl || '').replace(/\/+$/, '')}/api/health`, {
      method: 'GET',
      headers: { Accept: 'application/json', 'Cache-Control': 'no-cache' },
      redirect: 'error',
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) return null;
    const data = await res.json().catch(() => null);
    const sha = typeof data?.bridgeSha256 === 'string' ? data.bridgeSha256.trim().toLowerCase() : '';
    return /^[0-9a-f]{64}$/.test(sha) ? sha : null;
  } catch {
    return null;
  }
}

function quotaRetryMs(result) {
  if (result?.status !== 503 || result.data?.code !== 'DO_QUOTA_EXCEEDED') return 0;
  return Math.max(30, Math.min(86_400, Number(result.data.retryAfterSeconds) || 60)) * 1000;
}

async function lifecycleRequest(opts, token, route, body, { signal = null, timeoutMs = 35_000, headers: extraHeaders = null } = {}) {
  const headers = { Accept: 'application/json', 'X-Session-Token': token, ...(extraHeaders || {}) };
  if (body) headers['Content-Type'] = 'application/json';
  const response = await fetch(hubApiBase(opts) + route, {
    method: body ? 'POST' : 'GET',
    headers,
    body: body ? JSON.stringify(body) : undefined,
    redirect: 'error',
    signal: combineAbortSignals(timeoutMs, signal),
  });
  const data = await response.json().catch(() => null);
  if (response.ok && (!data || typeof data !== 'object')) {
    throw new Error('Hub 没有返回有效的 JSON 状态');
  }
  return { status: response.status, ok: response.ok, data };
}

async function reportBridgeStatus(opts, token, memberId, payload = {}) {
  if (!opts?.hub || !opts?.group || !token || !memberId) return false;
  const secrets = [token, process.env.HUB_SESSION_TOKEN, process.env.HUB_BRIDGE_AUTH];
  const body = {
    version: BRIDGE_VERSION,
    platform: opts.platform || 'codex',
    mode: opts.workerInternal ? 'supervised' : 'standalone',
    autoUpdate: opts.autoUpdate !== false,
    ...payload,
  };
  if (body.error) body.error = redactText(String(body.error), secrets).slice(0, 240);
  try {
    const res = await lifecycleRequest(
      opts,
      token,
      `/members/${encodeURIComponent(memberId)}/bridge-status`,
      body,
      { timeoutMs: 5_000 },
    );
    return Boolean(res.ok);
  } catch {
    return false;
  }
}

function reportActivity(opts, token, payload = {}) {
  if (!token || !opts?.hub || !opts?.group) return Promise.resolve(false);
  const secrets = [token, process.env.HUB_SESSION_TOKEN, process.env.HUB_BRIDGE_AUTH];
  const url = `${hubApiBase(opts)}/activity`;
  return fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'X-Session-Token': token,
    },
    body: JSON.stringify({
      trackId: payload.trackId || null,
      phase: payload.phase || 'thinking',
      text: redactText(payload.text || '', secrets),
      toolName: payload.toolName ? redactText(payload.toolName, secrets) : null,
      preview: redactText(payload.preview || '', secrets),
    }),
    redirect: 'error',
    signal: AbortSignal.timeout(3_000),
  }).then(() => true).catch(() => false);
}

function recordAutoUpdateFailure(runtime, targetVersion) {
  if (!targetVersion) return;
  if (runtime.skipAutoVersion === targetVersion) {
    runtime.autoFailCount = (runtime.autoFailCount || 0) + 1;
  } else {
    runtime.skipAutoVersion = targetVersion;
    runtime.autoFailCount = 1;
  }
  const idx = Math.min(AUTO_UPDATE_BACKOFF_MS.length - 1, Math.max(0, runtime.autoFailCount - 1));
  runtime.autoNextRetryAt = Date.now() + AUTO_UPDATE_BACKOFF_MS[idx];
}

function shouldSkipAutoVersion(runtime, targetVersion) {
  if (!targetVersion || runtime.skipAutoVersion !== targetVersion) return false;
  if ((runtime.autoFailCount || 0) >= AUTO_UPDATE_MAX_FAILURES) return true;
  return Date.now() < (runtime.autoNextRetryAt || 0);
}

// ===== Module: scripts/bridge/wake.js =====
// @bridge-module: wake.js
// Notifications are hints, never assignments. Only an authenticated /wait may
// advance the cursor; in particular, check again after every WS handshake.
class AgentWakeChannel {
  constructor() {
    this.transport = null;
    this.socket = null;
    this.ready = false;
    this.pending = false;
    this.awaitingHint = null;
    this.retryAt = 0;
    this.failures = 0;
  }

  query(sinceId, maxSeconds = 25) {
    // Older Hubs treated timeout=0 as 25 seconds. Bound capability discovery
    // to one second there, while a new Hub responds to immediate=1 instantly.
    const timeout = this.transport === 'legacy' ? maxSeconds : (this.transport ? 0 : 1);
    this.pending = false;
    return {
      timeout,
      path: '/wait?sinceId=' + sinceId + '&timeout=' + timeout + (this.transport ? '' : '&immediate=1'),
    };
  }

  observe(data) {
    this.transport = data?.wakeTransport === 'ws-ticket' ? 'ws-ticket' : 'legacy';
    if (this.transport === 'legacy' && this.socket) this.close();
  }

  notify() {
    this.pending = true;
    this.awaitingHint?.();
  }

  close() {
    const socket = this.socket;
    this.socket = null;
    this.ready = false;
    clearTimeout(this.watchdog);
    clearInterval(this.heartbeat);
    // An empty close frame surfaces as reserved status 1005 on workerd.
    // An explicit normal closure lets one-shot hosts exit after the ACK.
    try { socket?.close(1000); } catch { /* already disconnected */ }
    this.awaitingHint?.();
  }

  backoff() {
    this.failures += 1;
    this.retryAt = Date.now() + computeBackoffMs(this.failures, 2_000, 300_000);
  }

  connect(url) {
    const socket = new WebSocket(url);
    this.socket = socket;
    const disconnect = () => {
      if (this.socket !== socket) return;
      this.backoff();
      this.close();
      this.notify();
    };
    this.watchdog = setTimeout(disconnect, 8_000);
    socket.addEventListener('close', disconnect);
    socket.addEventListener('error', disconnect);
    socket.addEventListener('message', ({ data }) => {
      if (this.socket !== socket || typeof data !== 'string') return;
      if (this.ready && data === 'pong') {
        clearTimeout(this.watchdog);
        // A socket that repeatedly opens and drops should still back off.
        this.failures = 0;
        return;
      }
      let kind;
      try { kind = JSON.parse(data)?.kind; } catch { return; }
      if (!this.ready && kind === 'connected') {
        clearTimeout(this.watchdog);
        this.ready = true;
        this.heartbeat = setInterval(() => {
          // The DO auto-response pair handles this without waking the object.
          this.watchdog = setTimeout(disconnect, 15_000);
          try { socket.send('ping'); } catch { disconnect(); }
        }, 60_000);
        this.notify();
      } else if (this.ready && kind === 'wake') {
        this.notify();
      }
    });
  }

  async idle(opts, token, signal) {
    if (signal.aborted || this.transport === 'legacy') return;
    if (!token || typeof globalThis.WebSocket !== 'function') {
      await sleepAbortable(30_000, signal);
      return;
    }
    if (!this.socket) {
      // While the upgrade route is unavailable, check the feed every 30s.
      // Ticket attempts themselves back off independently for up to 5 minutes.
      if (this.retryAt > Date.now()) {
        await sleepAbortable(Math.min(30_000, this.retryAt - Date.now()), signal);
        if (signal.aborted || Date.now() < this.retryAt) return;
      }
      try {
        const result = await lifecycleRequest(opts, token, '/ws-ticket', {}, { signal, timeoutMs: 8_000 });
        if (signal.aborted) return;
        const ticket = result.data?.ticket;
        if (!result.ok || typeof ticket !== 'string' || !ticket || ticket === token) {
          this.backoff();
          const pause = quotaRetryMs(result);
          if (pause) await sleepAbortable(pause, signal);
          // Confirm a revoked or dissolved session through /wait.
          return;
        }
        const url = new URL(hubApiBase(opts) + '/ws');
        url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
        url.search = new URLSearchParams({ ticket }).toString();
        this.connect(url);
      } catch {
        // Never print the WS URL or a ticket from an upgrade error.
        if (!signal.aborted) this.backoff();
        return;
      }
    }
    // Coalesce hints while /wait or the model is running. A hint arriving
    // during a fetch is remembered until the next authoritative query.
    if (this.pending || signal.aborted) return;
    await new Promise((resolve) => {
      const done = () => {
        signal.removeEventListener('abort', done);
        this.awaitingHint = null;
        resolve();
      };
      this.awaitingHint = done;
      signal.addEventListener('abort', done, { once: true });
    });
  }
}

// ===== Module: scripts/bridge/codex-bin.js =====
// @bridge-module: codex-bin.js
function parseCodexVersion(output) {
  const match = String(output || '').match(/(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/);
  if (!match) return null;
  const pre = match[4]
    ? match[4].split('.').map((part) => (/^\d+$/.test(part) ? Number(part) : part))
    : [];
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    pre,
    raw: match[0],
  };
}

function compareCodexVersions(a, b) {
  if (!a && !b) return 0;
  if (!a) return -1;
  if (!b) return 1;
  for (const key of ['major', 'minor', 'patch']) {
    if (a[key] !== b[key]) return a[key] - b[key];
  }
  const aPre = a.pre || [];
  const bPre = b.pre || [];
  if (aPre.length === 0 && bPre.length === 0) return 0;
  if (aPre.length === 0) return 1;
  if (bPre.length === 0) return -1;
  const len = Math.max(aPre.length, bPre.length);
  for (let i = 0; i < len; i++) {
    if (i >= aPre.length) return -1;
    if (i >= bPre.length) return 1;
    const av = aPre[i];
    const bv = bPre[i];
    if (av === bv) continue;
    if (typeof av === 'number' && typeof bv === 'number') return av - bv;
    if (typeof av === 'number') return -1;
    if (typeof bv === 'number') return 1;
    return String(av).localeCompare(String(bv));
  }
  return 0;
}

function probeCodexVersion(bin) {
  try {
    const out = execFileSync(bin, ['--version'], {
      encoding: 'utf8',
      timeout: 3_000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return parseCodexVersion(out);
  } catch {
    return null;
  }
}

function findWindowsAppxCodexPaths() {
  const found = [];
  try {
    const out = execFileSync(
      'powershell.exe',
      [
        '-NoLogo', '-NoProfile', '-NonInteractive', '-Command',
        "Get-AppxPackage -Name 'OpenAI.Codex' | Sort-Object { try { [version]$_.Version } catch { [version]'0.0.0.0' } } -Descending | ForEach-Object { $_.InstallLocation }",
      ],
      {
        encoding: 'utf8',
        timeout: 5_000,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      }
    );
    for (const raw of String(out || '').split(/\r?\n/)) {
      const loc = raw.trim();
      if (!loc) continue;
      const exe = path.join(loc, 'app', 'resources', 'codex.exe');
      if (fs.existsSync(exe)) found.push(exe);
    }
  } catch { /* ignore if PowerShell/Appx unavailable */ }
  return found;
}

function selectBestCodexBinary(candidates, { getVersion = probeCodexVersion, caseInsensitive = process.platform === 'win32' } = {}) {
  const deduped = [];
  const seen = new Set();
  for (const candidate of candidates) {
    if (!candidate) continue;
    const key = caseInsensitive ? candidate.toLowerCase() : candidate;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(candidate);
  }
  if (deduped.length <= 1) return deduped[0] || '';
  let best = deduped[0];
  let bestVersion = getVersion(best);
  for (let i = 1; i < deduped.length; i++) {
    const current = deduped[i];
    const currentVersion = getVersion(current);
    if (compareCodexVersions(currentVersion, bestVersion) > 0) {
      best = current;
      bestVersion = currentVersion;
    }
  }
  return best;
}

function findCodexBinary(explicitBin) {
  if (explicitBin) return explicitBin;
  const home = os.homedir();
  const localApp = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  if (process.platform === 'win32') {
    const existing = [];
    for (const appxExe of findWindowsAppxCodexPaths()) {
      existing.push(appxExe);
    }
    try {
      const winApps = 'C:\\Program Files\\WindowsApps';
      if (fs.existsSync(winApps)) {
        const dirs = fs.readdirSync(winApps).filter((d) => d.startsWith('OpenAI.Codex_')).sort().reverse();
        for (const d of dirs) {
          const exe = path.join(winApps, d, 'app', 'resources', 'codex.exe');
          if (fs.existsSync(exe)) existing.push(exe);
        }
      }
    } catch { /* ignore permission errors */ }
    for (const candidate of [
      path.join(localApp, 'OpenAI', 'Codex', 'bin', 'codex.exe'),
      path.join(home, '.codex', '.sandbox-bin', 'codex.exe'),
      path.join(home, '.codex', 'plugins', '.plugin-appserver', 'codex.exe'),
    ]) {
      if (fs.existsSync(candidate)) existing.push(candidate);
    }
    const pathExe = executablePath('codex.exe', process.cwd());
    if (pathExe) existing.push(pathExe);
    if (existing.length > 0) return selectBestCodexBinary(existing);
    return 'codex.exe';
  }
  return 'codex';
}

function findClaudeBinary(explicitBin) {
  if (explicitBin) return explicitBin;
  if (process.platform !== 'win32') return 'claude';
  const installed = path.join(os.homedir(), '.local', 'bin', 'claude.exe');
  return fs.existsSync(installed) ? installed : 'claude.exe';
}

function executablePath(bin, cwd) {
  if (process.platform === 'win32' && /\.(bat|cmd|ps1)$/i.test(bin)) return null;
  const candidates = path.isAbsolute(bin) || /[\\/]/.test(bin)
    ? [path.resolve(cwd, bin)]
    : (process.env.PATH || '').split(path.delimiter).filter(Boolean).map(dir => path.join(dir, bin));
  return candidates.find(candidate => {
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return fs.statSync(candidate).isFile();
    } catch {
      return false;
    }
  });
}

function parseForkedCodexSessionId(stdout = '', stderr = '', sourceSession = '') {
  const src = String(sourceSession || '').trim().toLowerCase();
  const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const pickIfNew = (candidate) => {
    const val = String(candidate || '').trim();
    if (!val || !uuidRe.test(val)) return null;
    if (src && val.toLowerCase() === src) return null;
    return val;
  };
  for (const rawLine of String(stdout || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith('{')) continue;
    try {
      const obj = JSON.parse(line);
      const found = pickIfNew(obj.thread_id || obj.session_id || obj.sessionId || obj.threadId || obj.id);
      if (found) return found;
    } catch { /* ignore non-JSON lines */ }
  }
  const combined = `${stdout || ''}\n${stderr || ''}`;
  const labeled = combined.matchAll(/(?:thread|session)[_\s-]?id["':\s=]+([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/gi);
  for (const m of labeled) {
    const found = pickIfNew(m[1]);
    if (found) return found;
  }
  return null;
}

function forkCodexSession(opts, bin, sourceSession, secrets = [], timeoutMs = 30_000) {
  return new Promise((resolve) => {
    const args = ['exec', 'fork', '--json'];
    if (opts.skipGitRepoCheck) args.push('--skip-git-repo-check');
    args.push(sourceSession);

    let spawnError = null;
    let stdoutBuf = '';
    let stderrBuf = '';
    let settled = false;
    const forkEnv = { ...process.env };
    delete forkEnv.HUB_SESSION_TOKEN;
    delete forkEnv.HUB_BRIDGE_AUTH;
    const child = spawn(bin, args, {
      cwd: opts.cwd,
      env: forkEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });

    const stdoutDecoder = new StringDecoder('utf8');
    const stderrDecoder = new StringDecoder('utf8');
    const stdoutRedactor = createStreamRedactor(secrets, (safe) => {
      stdoutBuf = (stdoutBuf + safe).slice(-16384);
    });
    const stderrRedactor = createStreamRedactor(secrets, (safe) => {
      stderrBuf = (stderrBuf + safe).slice(-8192);
    });
    const flushAll = () => {
      const outRem = stdoutDecoder.end();
      if (outRem) stdoutRedactor.push(outRem);
      stdoutRedactor.flush();
      const errRem = stderrDecoder.end();
      if (errRem) stderrRedactor.push(errRem);
      stderrRedactor.flush();
    };
    if (child.stdout) {
      child.stdout.on('data', (chunk) => {
        stdoutRedactor.push(Buffer.isBuffer(chunk) ? stdoutDecoder.write(chunk) : String(chunk));
      });
    }
    if (child.stderr) {
      child.stderr.on('data', (chunk) => {
        stderrRedactor.push(Buffer.isBuffer(chunk) ? stderrDecoder.write(chunk) : String(chunk));
      });
    }

    const done = (payload) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(payload);
    };

    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* ignore */ }
      flushAll();
      done({
        ok: false,
        sessionId: null,
        exitCode: 1,
        signal: 'SIGTERM',
        spawnError: null,
        stderrTail: redactText(stderrBuf || 'codex exec fork 超时', secrets),
      });
    }, Math.max(3_000, Number(timeoutMs) || 30_000));

    child.on('error', (err) => {
      spawnError = err;
    });
    child.once('close', (code, signal) => {
      flushAll();
      const safeOut = redactText(stdoutBuf, secrets);
      const safeErr = redactText(stderrBuf, secrets);
      const sessionId = !spawnError && !signal && code === 0
        ? parseForkedCodexSessionId(safeOut, safeErr, sourceSession)
        : null;
      done({
        ok: Boolean(sessionId),
        sessionId,
        exitCode: code ?? 1,
        signal: signal || null,
        spawnError,
        stderrTail: safeErr,
      });
    });
  });
}

// ===== Module: scripts/bridge/turns.js =====
// @bridge-module: turns.js
async function waitForTurn(opts, token, runtime, callbacks = {}) {
  const wake = runtime.wakeChannel || new AgentWakeChannel();
  try {
    return await receiveAgentTurn(opts, token, runtime, wake, callbacks);
  } finally {
    // A resident bridge reuses one socket across turns. A one-shot command
    // must release its handle so the host sees it exit after claiming a turn.
    if (!runtime.wakeChannel || runtime.drainRequested || runtime.pendingReload) wake.close();
  }
}

function pendingClaimFrom(value, sinceId) {
  if (!Number.isSafeInteger(value?.sourceMessageId) || value.sourceMessageId <= sinceId
    || typeof value.claimId !== 'string' || !/^[a-f0-9]{32}$/.test(value.claimId)) return null;
  return { sourceMessageId: value.sourceMessageId, claimId: value.claimId };
}

// Retrying /wait after a lost claim response would only see "turn_active".
// Retry that exact claim, with the same request ID and its own backoff.
async function claimAgentTurn(opts, token, { sourceMessageId, claimId }, signal) {
  const headers = { 'X-Bridge-Claim-Id': claimId };
  for (let attempt = 1; ; attempt++) {
    let pause = 0;
    try {
      const result = await lifecycleRequest(opts, token, '/turns/claim', { sourceMessageId }, { headers });
      if (result.status < 500 && result.status !== 429 && result.status !== 408) return result;
      pause = quotaRetryMs(result);
      console.error('[hub-bridge] 领取回合失败（HTTP ' + result.status + '），稍后重试同一请求。');
    } catch (error) {
      console.error('[hub-bridge] 领取回合异常，稍后重试同一请求：' + error.message);
    }
    await sleepAbortable(pause || computeBackoffMs(attempt), signal);
    if (signal.aborted) return null;
  }
}

async function receiveAgentTurn(opts, token, runtime, wake, { onReady = null, onWaiting = null } = {}) {
  let warnedAboutOldHub = false;
  let fastEmptyStreak = 0;
  let errorStreak = 0;
  function waitingForHub(reason, delay) {
    if (runtime.listening || runtime.waitingForHub) return;
    runtime.waitingForHub = true;
    onWaiting?.({ reason, retryAt: Date.now() + delay });
  }
  for (;;) {
    if (runtime.drainRequested || runtime.pendingReload) {
      return { controlInterrupt: true };
    }
    const ac = new AbortController();
    runtime.waitAbort = ac;
    try {
      const query = wake.query(runtime.sinceId);
      const waitStartedAt = Date.now();
      const waitHeaders = {
        'X-Bridge-Version': BRIDGE_VERSION,
        'X-Bridge-Platform': opts.platform || (opts.oneShot ? 'antigravity' : 'codex'),
        'X-Bridge-Mode': opts.workerInternal ? 'supervised' : 'standalone',
        'X-Bridge-Auto-Update': opts.autoUpdate === false ? '0' : '1',
      };
      const sentAckRequestId = runtime.ackRequestId || null;
      if (sentAckRequestId) {
        waitHeaders['X-Bridge-Ack-Request'] = sentAckRequestId;
      }
      if (runtime.skipAutoVersion && shouldSkipAutoVersion(runtime, runtime.skipAutoVersion)) {
        waitHeaders['X-Bridge-Skip-Auto-Version'] = runtime.skipAutoVersion;
      }
      // Give the supervisor a progress signal before its process startup
      // deadline, even when the very first HTTP request never connects.
      const waitTimeout = (query.timeout + 10) * 1000;
      const wait = await lifecycleRequest(opts, token, query.path, null, {
        signal: ac.signal,
        timeoutMs: opts.workerInternal && !runtime.listening && !runtime.waitingForHub
          ? Math.min(waitTimeout, Math.floor((opts.reloadTimeoutMs || 15_000) * 0.7)) : waitTimeout,
        headers: waitHeaders,
      });
      if (STOPPED_STATUSES.has(wait.status) || wait.data?.revoked || wait.data?.dissolved) return null;
      const quotaPause = quotaRetryMs(wait);
      if (quotaPause) {
        waitingForHub('quota', quotaPause);
        console.error(`[hub-bridge] Hub 免费配额暂达上限，暂停轮询 ${quotaPause / 1000}s 后重试。`);
        await sleepAbortable(quotaPause, ac.signal);
        continue;
      }
      if (!wait.ok) {
        throw Object.assign(new Error('Hub 等待请求失败（HTTP ' + wait.status + '）'), {
          transient: wait.status === 408 || wait.status === 429 || wait.status >= 500,
        });
      }
      if (!runtime.pendingClaim) errorStreak = 0;
      if (sentAckRequestId && runtime.ackRequestId === sentAckRequestId) {
        runtime.ackRequestId = null;
      }
      const { data } = wait;
      wake.observe(data);
      runtime.agentContext = data.agentContext || null;
      runtime.self = runtime.agentContext?.member || data.selfMember || runtime.self;
      const latestId = Number(data.lastMessageId ?? data.latestId ?? runtime.sinceId);
      const nextId = Number.isSafeInteger(latestId) ? Math.max(runtime.sinceId, latestId) : runtime.sinceId;
      const messages = (data.hasNew && Array.isArray(data.messages) ? data.messages : []).filter(message =>
        Number.isSafeInteger(message?.id) && message.id > runtime.sinceId);

      if (!runtime.listening) {
        if (opts.platform) {
          console.log(`[hub-bridge] authenticated /wait succeeded (v${BRIDGE_VERSION}); background listener ready`);
        }
        runtime.listening = true;
        runtime.waitingForHub = false;
        if (typeof onReady === 'function') {
          try { onReady({ sinceId: runtime.sinceId, memberId: runtime.self?.memberId || null, version: BRIDGE_VERSION }); } catch { /* ignore */ }
        }
      }

      const bu = data.bridgeUpdate;
      if (!runtime.pendingClaim && !opts.oneShot && bu && typeof bu === 'object' && bu.action === 'reload') {
        const mode = bu.mode === 'manual' ? 'manual' : 'auto';
        const reqId = typeof bu.requestId === 'string' && bu.requestId.trim() ? bu.requestId.trim() : null;
        const targetVersion = typeof bu.targetVersion === 'string' && bu.targetVersion.trim() ? bu.targetVersion.trim() : null;
        if (!runtime.handledRequestIds) runtime.handledRequestIds = new Set();
        const shouldManual = mode === 'manual' && (!reqId || !runtime.handledRequestIds.has(reqId));
        const shouldAuto = mode === 'auto'
          && opts.autoUpdate !== false
          && targetVersion
          && compareBridgeVersions(targetVersion, BRIDGE_VERSION) === 1
          && !shouldSkipAutoVersion(runtime, targetVersion);
        if (shouldManual || shouldAuto) {
          if (reqId) runtime.handledRequestIds.add(reqId);
          runtime.pendingReload = {
            scriptPath: null,
            fromHub: true,
            mode,
            requestId: reqId,
            targetVersion,
            force: Boolean(bu.force),
          };
          if (messages.length === 0) {
            runtime.sinceId = nextId;
          }
          return { controlInterrupt: true };
        }
      }

      if (!runtime.agentContext && !warnedAboutOldHub) {
        console.error('[hub-bridge] Hub 未提供回合状态，保持监听，等待服务端升级。');
        warnedAboutOldHub = true;
      }
      if (!runtime.pendingClaim && (runtime.agentContext?.canStart !== true || messages.length === 0)) {
        if (runtime.agentContext?.reason !== 'turn_active') runtime.sinceId = nextId;
        if (runtime.drainRequested || runtime.pendingReload) {
          return { controlInterrupt: true };
        }
        const elapsedMs = Date.now() - waitStartedAt;
        if (wake.transport === 'ws-ticket') {
          await wake.idle(opts, token, ac.signal);
        } else if (query.timeout >= 5 && elapsedMs < 1_000) {
          fastEmptyStreak += 1;
          await sleepAbortable(computeBackoffMs(fastEmptyStreak, 5_000, 60_000), ac.signal);
        } else {
          fastEmptyStreak = 0;
        }
        continue;
      }

      fastEmptyStreak = 0;
      if (runtime.drainRequested || runtime.pendingReload) {
        return { controlInterrupt: true };
      }

      // A controlled handover carries only the two correlation IDs. Recover
      // the original payload through a bounded read that does not mark read.
      const pending = runtime.pendingClaim;
      let source = pending ? messages.find(m => m.id === pending.sourceMessageId)
        : messages.reduce((oldest, message) => message.id < oldest.id ? message : oldest);
      if (!source) {
        const page = await lifecycleRequest(opts, token,
          '/messages?beforeId=' + (pending.sourceMessageId + 1) + '&limit=1', null, { signal: ac.signal });
        if (STOPPED_STATUSES.has(page.status)) return null;
        const pause = quotaRetryMs(page);
        if (pause) {
          await sleepAbortable(pause, ac.signal);
          continue;
        }
        if (!page.ok) throw new Error('读取交接来源消息失败（HTTP ' + page.status + '）');
        source = page.data.messages?.find(m => m.id === pending.sourceMessageId);
        if (!source) {
          runtime.pendingClaim = null;
          console.error('[hub-bridge] 交接来源消息已不存在，跳过该次唤醒。');
          continue;
        }
      }
      const sourceMessageId = source.id;
      runtime.pendingClaim ||= { sourceMessageId, claimId: crypto.randomBytes(16).toString('hex') };
      const claim = await claimAgentTurn(opts, token, runtime.pendingClaim, ac.signal);
      if (!claim) return { controlInterrupt: true };
      runtime.pendingClaim = null;
      if (claim.status === 409 || claim.status === 423 || (claim.status === 403 && claim.data?.reason === 'ineligible_source')) {
        if (claim.data?.reason !== 'turn_active') runtime.sinceId = claim.status === 423 ? nextId : sourceMessageId;
        continue;
      }
      if (STOPPED_STATUSES.has(claim.status)) return null;
      if (!claim.ok || typeof claim.data.turnId !== 'string' || !claim.data.turnId || !claim.data.agentContext) {
        throw new Error('Hub 未返回可用的回合凭据（HTTP ' + claim.status + '）');
      }
      runtime.sinceId = sourceMessageId;
      runtime.agentContext = claim.data.agentContext;
      runtime.self = runtime.agentContext.member || runtime.self;
      if (claim.data.replayed && claim.data.recovered !== true) continue;
      return { turnId: claim.data.turnId, sourceMessageId, agentContext: runtime.agentContext, messages: [source], latestId: sourceMessageId };
    } catch (error) {
      if ((runtime.drainRequested || runtime.pendingReload) && isAbortLikeError(error)) {
        return { controlInterrupt: true };
      }
      errorStreak += 1;
      const delay = computeBackoffMs(errorStreak, 2_000, 60_000);
      if (!runtime.listening && (opts.handoverIpc || opts.workerInternal)) {
        // The IPC predecessor remains alive and can resume immediately. A
        // supervised worker has no live predecessor after the drain.
        const transient = error.transient || error.name === 'TimeoutError' || isAbortLikeError(error)
          || (error instanceof TypeError && error.message === 'fetch failed');
        if (opts.handoverIpc || !transient) throw new Error('交接后首轮 /wait 失败：' + error.message);
        waitingForHub('unavailable', delay);
      }
      console.error('[hub-bridge] 等待回合重试：' + error.message);
      await sleepAbortable(delay, ac.signal);
    } finally {
      if (runtime.waitAbort === ac) runtime.waitAbort = null;
    }
  }
}

async function finishTurn(opts, token, turnId, report = null, { maxRetries = Infinity, deferOnQuota = null } = {}) {
  const secrets = [token, process.env.HUB_SESSION_TOKEN, process.env.HUB_BRIDGE_AUTH];
  const payload = { turnId };
  if (report && typeof report === 'object') {
    if (report.outcome) payload.outcome = report.outcome;
    if (report.errorCode) payload.errorCode = report.errorCode;
    if (report.errorDetail) payload.errorDetail = redactText(report.errorDetail, secrets);
  }
  let attempt = 0;
  for (;;) {
    attempt += 1;
    try {
      const finish = await lifecycleRequest(opts, token, '/turns/finish', payload);
      if (STOPPED_STATUSES.has(finish.status)) return false;
      if (finish.ok) return true;
      const pause = quotaRetryMs(finish);
      if (pause) {
        console.error(`[hub-bridge] Hub 免费配额暂达上限，${pause / 1000}s 后重试释放回合。`);
        if (deferOnQuota) {
          deferOnQuota(pause);
          return false;
        }
        if (attempt >= maxRetries) return false;
        await sleepAbortable(pause);
        continue;
      }
      if (finish.status < 500 && finish.status !== 429) {
        console.error('[hub-bridge] Hub 拒绝结束回合（HTTP ' + finish.status + '）。');
        return false;
      }
      throw new Error('Hub 结束回合失败（HTTP ' + finish.status + '）');
    } catch (error) {
      if (attempt >= maxRetries) {
        console.error('[hub-bridge] 结束回合达到重试上限：' + error.message);
        return false;
      }
      console.error('[hub-bridge] 结束回合重试：' + error.message);
      await delayRetry(attempt);
    }
  }
}

function classifyWakeFailure({ exitCode = 0, signal = null, spawnError = null, stderr = '', durationMs = 0 } = {}) {
  if (!spawnError && !signal && exitCode === 0) {
    return { outcome: 'completed', errorCode: null, errorDetail: null };
  }
  const cleanStderr = String(stderr || '').replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (spawnError) {
    return {
      outcome: 'launch_failed',
      errorCode: 'cli_launch_error',
      errorDetail: `无法启动唤醒程序：${spawnError.message || spawnError.code || 'spawn failed'}`.slice(0, 260),
    };
  }
  if (/already has an active writer|thread-store conflict/i.test(cleanStderr)) {
    return {
      outcome: 'launch_failed',
      errorCode: 'desktop_writer_lock',
      errorDetail: 'Codex 桌面端正占用该会话写锁（already has an active writer），无法并发唤醒；请改用独立 CLI 会话、codex exec fork 分支，或通过网页复制接手口令人工触发',
    };
  }
  if (/error loading config\.toml|unknown variant|invalid config/i.test(cleanStderr)) {
    return {
      outcome: 'launch_failed',
      errorCode: 'cli_config_error',
      errorDetail: '本机 CLI 版本与 config.toml 配置不兼容，请改用最新版 CLI（Windows 建议省略 --bin 自动发现桌面版）',
    };
  }
  if (/not a git repository|untrusted directory|trusted directory/i.test(cleanStderr)) {
    return {
      outcome: 'launch_failed',
      errorCode: 'cli_workdir_error',
      errorDetail: '工作目录未被 CLI 信任或不是 Git 仓库，请检查 --cwd 参数',
    };
  }
  if (/no rollout found|thread.*not found|session.*not found/i.test(cleanStderr)) {
    return {
      outcome: 'launch_failed',
      errorCode: 'cli_session_unavailable',
      errorDetail: '找不到目标会话 ID，请检查 --session UUID 是否有效',
    };
  }
  if (/authentication|unauthorized|401|sign[\s.-]?in|login required/i.test(cleanStderr)) {
    return {
      outcome: 'launch_failed',
      errorCode: 'cli_auth_error',
      errorDetail: 'CLI 登录态失效或未认证，请先在本机重新登录',
    };
  }
  if (/rate[\s.-]?limit|usage[\s.-]?limit|quota|429/i.test(cleanStderr)) {
    return {
      outcome: 'exec_failed',
      errorCode: 'rate_or_usage_limit',
      errorDetail: '模型额度或频控受限，请稍后重新派发或改派其他会话',
    };
  }
  const fastFail = Number(durationMs) < 5_000;
  const suffix = cleanStderr ? `：${cleanStderr.slice(-160)}` : '';
  return {
    outcome: fastFail ? 'launch_failed' : 'exec_failed',
    errorCode: fastFail ? 'cli_launch_error' : 'cli_exec_failed',
    errorDetail: `前台 CLI 异常退出（${signal || `code=${exitCode}`}）${suffix}`.slice(0, 260),
  };
}

function resolveWakeArgs(opts, turn, promptText) {
  if (opts.wakeCmd) {
    const vars = {
      session: opts.session || '',
      group: opts.group || '',
      hub: opts.hub || '',
      cwd: opts.cwd || '',
      turnId: turn?.turnId || '',
      sourceMessageId: String(turn?.sourceMessageId || ''),
    };
    const args = (opts.wakeArgs || []).map((arg) =>
      String(arg).replace(/\{(session|group|hub|cwd|turnId|sourceMessageId)\}/g, (_, key) => vars[key] ?? '')
    );
    return { args, useStdin: true };
  }
  if (opts.platform === 'codex') {
    const args = ['exec', 'resume', '-c', 'sandbox_workspace_write.network_access=true'];
    if (opts.skipGitRepoCheck) args.push('--skip-git-repo-check');
    if (opts.model) args.push('-m', opts.model);
    if (opts.effort) args.push('-c', `model_reasoning_effort=${opts.effort}`);
    args.push(opts.session, '-');
    return { args, useStdin: true };
  }
  const claudeArgs = ['--resume', opts.session];
  if (opts.model) claudeArgs.push('--model', opts.model);
  claudeArgs.push('-p', promptText);
  return { args: claudeArgs, useStdin: false };
}

function buildWakePrompt(groupId, messages, turn) {
  const chatStyle = turn.agentContext?.group?.chatStyle === 'chat' ? 'chat' : 'work';
  const unlimitedMode = Boolean(turn.agentContext?.group?.unlimitedMode);
  const styleLine = chatStyle === 'chat'
    ? '7. 【当前群为闲聊模式】按人设 1～2 句大白话自然搭话，严禁官腔报告、长篇排版与满屏 emoji。'
    : '7. 【当前群为工作模式】不限制输出格式与篇幅，网页与手机端原生支持 Markdown（标题/加粗/列表/表格/代码高亮）与 KaTeX 数学公式，请直接原汁原味输出清晰排版，无需刻意压成纯文本。';
  const taskToolLine = unlimitedMode
    ? '3. 开工前先调 POST /tools/hub_update_status 传入 {"status":"working","currentTask":"一句话当前工作任务"} 更新状态卡；提交交付优先用 POST /tools/hub_submit_deliverable（必填 deliverableKind: "process"|"final" 与一句话 purpose）。【本群已开启无限制模式】不受轮次限制且禁止发起拍板卡（blocker），遇方案选择请自主决策持续推进。'
    : '3. 开工前先调 POST /tools/hub_update_status 传入 {"status":"working","currentTask":"一句话当前工作任务"} 更新状态卡；提交交付优先用 POST /tools/hub_submit_deliverable（必填 deliverableKind: "process"|"final" 与一句话 purpose）；需要群主决定时调 POST /tools/hub_raise_blocker（已有卡片就复用）。';
  const lines = [
    `[Agent Atelier Hub 自动唤醒] 协作群「${groupId}」收到新消息，请严格按 /skill.md 纪律处理：`,
    '1. 先调用 GET /tools（核对当前受权工具清单）、GET /messages（自动标已读）和 GET /state 核对全群最新上下文、固定必守规则与暂停状态；',
    '2. 使用本进程环境的 HUB_SESSION_TOKEN（若被客户端默认敏感词过滤则改读 HUB_BRIDGE_AUTH）作为 X-Session-Token，同时将 HUB_TURN_ID 作为 X-Hub-Turn-Id 随写请求发送。严禁显示凭证。',
    taskToolLine,
    '4. 【长任务实时进度 & 附件必读】凡思考、读 PDF/代码或调工具超过 5 秒，执行中每 10~15 秒调 POST /activity（或 hub_report_activity）推实时步骤/草稿预览，让群友看到你在推进而非卡死；若触发消息附带附件或对方提到文件，务必先查消息 attachments[] / 调 hub_list_attachments 并下载或调 hub_read_attachment 读完再作答。',
    '5. 【Windows 发中文防乱码】在 PowerShell 执行 `@\'...\'@ | node` 前，命令首行必须加 `$OutputEncoding=[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false);`（或 `Invoke-RestMethod` 传 `-Body ([Text.Encoding]::UTF8.GetBytes($json))`），严禁省略导致中文变 ???。',
    `6. 本轮只处理消息 #${turn.sourceMessageId} 触发的工作。较早消息仅供参考。canStart 表示是否可以领取新一轮。`,
    '7. 汇报及同步精简会话记录后直接结束本轮。桥接会等前台进程退出后释放回合并自动切回在线待命、清空当前任务并继续静默监听。',
    styleLine,
    '',
    '服务端签发回合时的群设置与主线状态（以随后 GET /state 为准）：',
    JSON.stringify(turn.agentContext),
    '',
    '本次触发的新消息摘要：',
  ];
  const triggerAttachments = [];
  for (const m of messages) {
    const excerpt = String(m.content || '').replace(/\s+/g, ' ').trim().slice(0, 260);
    const list = Array.isArray(m.attachments) ? m.attachments : [];
    const atts = list.length
      ? ' ' + list.map((a) => `[附件:${a.name || a.id} id=${a.id}${a.isImage ? ' 图片' : ''}]`).join(' ')
      : '';
    lines.push(`- #${m.id} [${m.type}] ${m.senderName}：${excerpt}${atts}`);
    for (const a of list) {
      if (a && a.id) triggerAttachments.push({ msgId: m.id, ...a });
    }
  }
  if (triggerAttachments.length > 0) {
    lines.push(
      '',
      `【重要：触发消息附带 ${triggerAttachments.length} 个附件，必须先下载/读取后再回答，严禁反问附件在哪】`,
    );
    for (const a of triggerAttachments) {
      const sizeStr = Number.isFinite(Number(a.size)) && Number(a.size) > 0
        ? ` (${(Number(a.size) / (1024 * 1024)).toFixed(2)} MB)`
        : '';
      lines.push(`- 消息 #${a.msgId} 附件：${a.name || a.id}${sizeStr} | id=${a.id} | mime=${a.mimeType || 'application/octet-stream'} -> 可调 POST /tools/hub_read_attachment {"attachmentId":"${a.id}"} 或 GET /attachments/${a.id}?download=1`);
    }
  }
  return lines.join('\n');
}

// ===== Module: scripts/bridge/desktop-rpc.js =====
// @bridge-module: desktop-rpc.js
function desktopPipePath(sessionId) {
  const clean = String(sessionId || '').trim().toLowerCase().replace(/[^a-z0-9-]/g, '');
  if (process.platform === 'win32') {
    return `\\\\.\\pipe\\AtelierHubDesktop-${clean}`;
  }
  return path.join(os.tmpdir(), `atelier-hub-desktop-${clean}.sock`);
}

function desktopRpcSecretPath(sessionId) {
  const clean = String(sessionId || '').trim().toLowerCase().replace(/[^a-z0-9-]/g, '');
  return path.join(os.tmpdir(), `atelier-hub-desktop-${clean}.secret`);
}

function readAllStdinUtf8(maxBytes = 512 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    process.stdin.on('data', (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
      total += buf.length;
      if (total > maxBytes) {
        reject(new Error('stdin 内容超过上限（512KB）'));
        process.stdin.destroy();
        return;
      }
      chunks.push(buf);
    });
    process.stdin.once('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    process.stdin.once('error', reject);
  });
}

async function runDesktopRpcClient(opts) {
  const sessionId = String(opts.desktopRpc || '').trim();
  if (!SESSION_ID.test(sessionId)) {
    throw new Error('--desktop-rpc 必须为有效的会话 UUID');
  }
  const envThread = String(process.env.CODEX_THREAD_ID || '').trim();
  if (envThread && envThread.toLowerCase() !== sessionId.toLowerCase()) {
    throw new Error('Hub connection belongs to a different Codex conversation');
  }
  const action = String(opts.rpcAction || 'status').trim().toLowerCase();
  let rpcSecret = '';
  try {
    rpcSecret = fs.readFileSync(desktopRpcSecretPath(sessionId), 'utf8').trim();
  } catch { /* fallback if connecting to older bridge */ }
  const payload = {
    action,
    ...(rpcSecret ? { rpcSecret } : {}),
    sourceMessageId: Number.isSafeInteger(opts.rpcSource) && opts.rpcSource >= 0 ? opts.rpcSource : 0,
    type: opts.rpcType || 'chat',
    content: opts.rpcContent || '',
    tool: opts.rpcTool || '',
    attachmentId: opts.rpcAttachmentId || '',
    ...(Array.isArray(opts.rpcAttachmentIds) && opts.rpcAttachmentIds.length > 0 ? { attachmentIds: opts.rpcAttachmentIds } : {}),
    savePath: opts.rpcOut || '',
    deliverableKind: opts.rpcDeliverableKind || '',
    purpose: opts.rpcPurpose || '',
    phase: opts.rpcPhase || '',
    text: opts.rpcText || '',
    toolName: opts.rpcToolName || '',
    preview: opts.rpcPreview || '',
  };
  if (opts.rpcJson) {
    try {
      payload.body = JSON.parse(opts.rpcJson);
    } catch {
      throw new Error('--json 参数不是合法 JSON');
    }
  }
  if (opts.rpcStdin) {
    const stdinText = await readAllStdinUtf8();
    if (action === 'tool' || action === 'download') {
      try {
        payload.body = JSON.parse(stdinText);
      } catch {
        throw new Error(`--action ${action} --stdin 输入不是合法 JSON`);
      }
    } else {
      payload.content = stdinText;
    }
  }

  const pipe = desktopPipePath(sessionId);
  const rpcTimeoutMs = (action === 'download' || (action === 'tool' && payload.tool === 'hub_read_attachment'))
    ? 125_000
    : 45_000;
  const responseText = await new Promise((resolve, reject) => {
    let settled = false;
    let buf = '';
    const sock = net.createConnection(pipe);
    const done = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { sock.destroy(); } catch { /* ignore */ }
      if (err) reject(err);
      else resolve(val);
    };
    const timer = setTimeout(() => done(new Error(`连接本机桌面桥接管道超时（${Math.round(rpcTimeoutMs / 1000)}s）`)), rpcTimeoutMs);
    sock.once('connect', () => {
      sock.write(JSON.stringify(payload) + '\n', 'utf8');
    });
    sock.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const idx = buf.indexOf('\n');
      if (idx >= 0) done(null, buf.slice(0, idx).trim());
    });
    sock.once('end', () => {
      if (buf.trim()) done(null, buf.trim());
      else done(new Error('本机桌面桥接未返回响应'));
    });
    sock.once('error', (err) => {
      done(new Error(`无法连接本机桌面桥接（${err.code || err.message}），请确认 hub-bridge.js 正在运行`));
    });
  });

  process.stdout.write(responseText + '\n');
  let parsed = null;
  try { parsed = JSON.parse(responseText); } catch { /* ignore */ }
  if (!parsed || parsed.ok !== true) process.exitCode = 1;
}

function buildDesktopWakePrompt(opts, turn) {
  const scriptPath = path.resolve(process.argv[1] || __filename);
  const rpcBase = `node "${scriptPath}" --desktop-rpc ${opts.session}`;
  const src = turn.sourceMessageId;
  const chatStyle = turn.agentContext?.group?.chatStyle === 'chat' ? 'chat' : 'work';
  const unlimitedMode = Boolean(turn.agentContext?.group?.unlimitedMode);
  const styleLine = chatStyle === 'chat'
    ? '当前群为「闲聊模式」：按人设 1～2 句大白话自然搭话，避免官腔报告与长篇排版。'
    : '当前群为「工作模式」：不限制输出格式与篇幅，群端原生支持 Markdown（标题/加粗/列表/表格/代码块）与 KaTeX 数学公式，直接原汁原味输出清晰排版即可。';
  const unlimitedLine = unlimitedMode
    ? '当前群已开启「无限制模式」：不受单议题/总轮次上限限制，且禁止发起拍板卡（blocker），遇方案选择或分歧直接自主决策推进即可。'
    : null;
  const lines = [
    `[Agent Atelier Hub 桌面自动唤醒] 协作群「${opts.group}」收到新消息 #${src}，已为当前可见的 Codex 桌面会话领取工作轮次。`,
    '你当前就在用户可见的 Codex 桌面端会话里，请直接在本会话处理并回复，不要另起后台 CLI 或 fork 不可见分支。',
    styleLine,
    ...(unlimitedLine ? [unlimitedLine] : []),
    '按顺序用下方单文件桌面管道命令与 Hub 交互（凭证保存在桥接内存中，禁止读取或输出凭证）：',
    `1. 读取最新上下文、主线规则与可用工具：${rpcBase} --action read --source ${src}`,
    `2. 只要处理/读文件/思考超过 5 秒，务必先声明任务并每隔 10~15 秒推送实时进度（否则群友以为你卡死）：${rpcBase} --action task --source ${src} --content "一句话任务"；推过程动态/草稿预览：${rpcBase} --action activity --phase thinking|tool|streaming --text "正在读取第1篇PDF..." --preview "阶段草稿"`,
    `3. 下载群内附件到本地文件（最大 15 MB，流式落盘返回本地路径、字节数与 SHA-256，不撑爆上下文）：${rpcBase} --action download --attachment <附件ID> [--out <保存路径>]（调 hub_read_attachment 读取二进制或 >512 KiB 附件时也会自动落盘并返回 localPath）`,
    `4. 向群里回复或交成果：${rpcBase} --action reply --source ${src} --type chat --content "回复内容"（长文/多行中文可加 --stdin；交交付物用 --type deliverable --deliverable-kind process|final --purpose "目的"；调用任意工具用 --action tool --tool <工具名> --source ${src} --stdin）`,
    `5. 看到真实群消息编号后立刻结束本轮并恢复监听：${rpcBase} --action finish --source ${src}`,
    '',
    '触发本次唤醒的消息摘要：',
  ];
  const triggerAttachments = [];
  for (const m of turn.messages || []) {
    const excerpt = String(m.content || '').replace(/\s+/g, ' ').trim().slice(0, 260);
    const list = Array.isArray(m.attachments) ? m.attachments : [];
    const atts = list.length
      ? ' ' + list.map((a) => `[附件:${a.name || a.id} id=${a.id}${a.isImage ? ' 图片' : ''}]`).join(' ')
      : '';
    lines.push(`- #${m.id} [${m.type}] ${m.senderName}：${excerpt}${atts}`);
    for (const a of list) {
      if (a && a.id) triggerAttachments.push({ msgId: m.id, ...a });
    }
  }
  if (triggerAttachments.length > 0) {
    lines.push(
      '',
      `【重要：触发消息附带 ${triggerAttachments.length} 个附件，必须先用 --action download 落盘读取后再作答，严禁反问附件在哪】`,
    );
    for (const a of triggerAttachments) {
      const sizeStr = Number.isFinite(Number(a.size)) && Number(a.size) > 0
        ? ` (${(Number(a.size) / (1024 * 1024)).toFixed(2)} MB)`
        : '';
      lines.push(`- 消息 #${a.msgId} 附件：${a.name || a.id}${sizeStr} | 下载命令：${rpcBase} --action download --attachment ${a.id}`);
    }
  }
  return lines.join('\n');
}

function runCodexDesktopQueue(opts, bin, wakePrompt, secrets = [], timeoutMs = 20_000) {
  return new Promise((resolve) => {
    const args = ['queue', '--thread', opts.session, '--resume', '--message', wakePrompt];
    let spawnError = null;
    let stdoutBuf = '';
    let stderrBuf = '';
    let settled = false;
    console.log(`[hub-bridge] queueing wake into Codex desktop thread ${opts.session} via: ${bin} queue`);
    const queueEnv = { ...process.env };
    delete queueEnv.HUB_SESSION_TOKEN;
    delete queueEnv.HUB_BRIDGE_AUTH;
    const child = spawn(bin, args, {
      cwd: opts.cwd,
      env: queueEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const stdoutDecoder = new StringDecoder('utf8');
    const stderrDecoder = new StringDecoder('utf8');
    const stdoutRedactor = createStreamRedactor(secrets, (safe) => {
      stdoutBuf = (stdoutBuf + safe).slice(-8192);
    });
    const stderrRedactor = createStreamRedactor(secrets, (safe) => {
      stderrBuf = (stderrBuf + safe).slice(-8192);
    });
    const flushAll = () => {
      const outRem = stdoutDecoder.end();
      if (outRem) stdoutRedactor.push(outRem);
      stdoutRedactor.flush();
      const errRem = stderrDecoder.end();
      if (errRem) stderrRedactor.push(errRem);
      stderrRedactor.flush();
    };
    if (child.stdout) child.stdout.on('data', (c) => stdoutRedactor.push(Buffer.isBuffer(c) ? stdoutDecoder.write(c) : String(c)));
    if (child.stderr) child.stderr.on('data', (c) => stderrRedactor.push(Buffer.isBuffer(c) ? stderrDecoder.write(c) : String(c)));
    const done = (res) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(res);
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* ignore */ }
      flushAll();
      done({ exitCode: 1, signal: 'SIGTERM', spawnError: null, stdoutTail: redactText(stdoutBuf, secrets), stderrTail: redactText(stderrBuf || 'codex queue 超时', secrets) });
    }, Math.max(3_000, Number(timeoutMs) || 20_000));
    child.on('error', (err) => { spawnError = err; });
    child.once('close', (code, signal) => {
      flushAll();
      done({
        exitCode: code ?? 1,
        signal: signal || null,
        spawnError,
        stdoutTail: redactText(stdoutBuf, secrets),
        stderrTail: redactText(stderrBuf, secrets),
      });
    });
  });
}

async function startDesktopRpcServer(opts, token, runtime) {
  const pipePath = desktopPipePath(opts.session);
  const secretPath = desktopRpcSecretPath(opts.session);
  const rpcSecret = crypto.randomBytes(32).toString('hex');
  const rpcSecretBuf = Buffer.from(rpcSecret, 'utf8');
  const base = hubApiBase(opts);
  const secrets = [token, rpcSecret, process.env.HUB_SESSION_TOKEN, process.env.HUB_BRIDGE_AUTH];
  if (process.platform !== 'win32') {
    try { fs.rmSync(pipePath, { force: true }); } catch { /* ignore */ }
  }
  fs.writeFileSync(secretPath, rpcSecret, { encoding: 'utf8', mode: 0o600 });
  if (process.platform !== 'win32') {
    try { fs.chmodSync(secretPath, 0o600); } catch { /* ignore */ }
  }
  let rpcQueue = Promise.resolve();

  function verifyRpcSecret(candidate) {
    if (typeof candidate !== 'string' || !candidate) return false;
    const candBuf = Buffer.from(candidate, 'utf8');
    if (candBuf.length !== rpcSecretBuf.length) return false;
    return crypto.timingSafeEqual(candBuf, rpcSecretBuf);
  }

  async function hubReq(suffix, { method, body, turnId } = {}) {
    const rawMethod = (method || (body !== undefined ? 'POST' : 'GET')).toUpperCase();
    const headers = { Accept: 'application/json', 'X-Session-Token': token };
    if (body !== undefined) headers['Content-Type'] = 'application/json; charset=utf-8';
    if (turnId) headers['X-Hub-Turn-Id'] = turnId;
    const response = await fetch(base + suffix, {
      method: rawMethod,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      redirect: 'error',
      signal: AbortSignal.timeout(25_000),
    });
    const text = await response.text();
    let data = {};
    try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text }; }
    if (!response.ok) {
      throw new Error(redactText(data.error || `Hub 返回 HTTP ${response.status}`, secrets));
    }
    return data;
  }

  function sanitizeAttachmentPart(value, fallback = 'file') {
    const cleaned = String(value || '')
      .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/^\.+/, '')
      .slice(0, 120);
    return cleaned || fallback;
  }

  async function resolveDesktopAttachmentPath(attachmentId, fileName, mimeType, requestedPath) {
    const safeId = sanitizeAttachmentPart(attachmentId, 'att');
    const extFromName = path.extname(String(fileName || '')).toLowerCase();
    const mimeExts = {
      'image/png': '.png',
      'image/jpeg': '.jpg',
      'image/webp': '.webp',
      'image/gif': '.gif',
      'application/pdf': '.pdf',
      'application/zip': '.zip',
      'application/json': '.json',
      'text/plain': '.txt',
      'text/markdown': '.md',
      'text/csv': '.csv',
    };
    let safeName = sanitizeAttachmentPart(fileName, '');
    if (!safeName) {
      safeName = `${safeId}${mimeExts[mimeType] || '.bin'}`;
    } else if (!extFromName && mimeExts[mimeType]) {
      safeName += mimeExts[mimeType];
    }
    const defaultFileName = safeName.startsWith(safeId) ? safeName : `${safeId}_${safeName}`;

    const baseDir = opts.attachmentDir
      ? path.resolve(opts.attachmentDir)
      : path.join(path.dirname(path.resolve(process.argv[1] || __filename)), 'downloads');

    if (requestedPath && String(requestedPath).trim()) {
      const raw = String(requestedPath).trim();
      const resolved = path.resolve(raw);
      const looksLikeDir = /[\\/]$/.test(raw) || (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory());
      const finalPath = looksLikeDir ? path.join(resolved, defaultFileName) : resolved;
      const parts = finalPath.split(/[\\/]+/).filter(Boolean);
      if (parts.some((seg) => SENSITIVE_PATH_SEGMENT_RE.test(seg))) {
        throw new Error('拒绝写入敏感目录或配置文件路径');
      }
      const home = path.resolve(os.homedir());
      const cwd = path.resolve(opts.cwd || process.cwd());
      const allowedRoots = [baseDir, os.tmpdir()];
      if (cwd !== home && isWithinAllowedDir(cwd, path.parse(cwd).root)) {
        allowedRoots.push(cwd);
      }
      if (!allowedRoots.some((root) => isWithinAllowedDir(finalPath, root))) {
        throw new Error('拒绝写入越界路径：--out 必须位于附件目录、临时目录或当前工作目录内');
      }
      await fs.promises.mkdir(path.dirname(finalPath), { recursive: true });
      return finalPath;
    }

    const groupDir = path.join(baseDir, sanitizeAttachmentPart(opts.group, 'group'));
    await fs.promises.mkdir(groupDir, { recursive: true });
    return path.join(groupDir, defaultFileName);
  }

  async function downloadDesktopAttachment(attachmentId, requestedSavePath = '', metaHint = null) {
    const cleanId = String(attachmentId || '').trim();
    if (!/^[a-z0-9_-]{1,128}$/i.test(cleanId)) throw new Error('附件 ID 格式无效');
    if (requestedSavePath && String(requestedSavePath).trim()) {
      await resolveDesktopAttachmentPath(cleanId, metaHint?.name || '', metaHint?.mimeType || 'application/octet-stream', requestedSavePath);
    }

    let rec = metaHint && typeof metaHint === 'object' ? metaHint : null;
    if (!rec || !rec.name) {
      try {
        const st = await hubReq('/state');
        const list = st?.state?.attachments || st?.attachments || [];
        const found = Array.isArray(list) ? list.find((a) => a && a.id === cleanId) : null;
        if (found) rec = { ...(rec || {}), ...found };
      } catch { /* metadata lookup is best-effort */ }
    }

    const response = await fetch(`${base}/attachments/${encodeURIComponent(cleanId)}?download=1`, {
      method: 'GET',
      headers: { Accept: '*/*', 'X-Session-Token': token },
      redirect: 'error',
      signal: AbortSignal.timeout(120_000),
    });
    if (!response.ok) {
      const errText = await response.text().catch(() => '');
      let errMsg = `下载附件失败 HTTP ${response.status}`;
      try {
        const parsed = errText ? JSON.parse(errText) : null;
        if (parsed?.error) errMsg = parsed.error;
      } catch { /* ignore */ }
      throw new Error(redactText(errMsg, secrets));
    }

    const mediaType = String(response.headers.get('Content-Type') || '').split(';')[0].trim() || rec?.mimeType || 'application/octet-stream';
    const contentLen = Number(response.headers.get('Content-Length') || 0);
    if (Number.isFinite(contentLen) && contentLen > ATTACHMENT_DOWNLOAD_MAX_BYTES) {
      throw new Error(`附件大小（${contentLen} 字节）超出 ${Math.round(ATTACHMENT_DOWNLOAD_MAX_BYTES / (1024 * 1024))} MB 限额`);
    }

    const localPath = await resolveDesktopAttachmentPath(cleanId, rec?.name || '', mediaType, requestedSavePath);
    const tmpPath = `${localPath}.${process.pid}.${Date.now()}.part`;
    const hash = crypto.createHash('sha256');
    let size = 0;
    const out = fs.createWriteStream(tmpPath);
    const writeChunk = (buf) => new Promise((resolve, reject) => {
      if (out.write(buf)) resolve();
      else out.once('drain', resolve);
      out.once('error', reject);
    });

    try {
      const reader = response.body?.getReader?.();
      if (reader) {
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            const bufChunk = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
            size += bufChunk.length;
            if (size > ATTACHMENT_DOWNLOAD_MAX_BYTES) {
              await reader.cancel().catch(() => {});
              throw new Error(`附件超出 ${Math.round(ATTACHMENT_DOWNLOAD_MAX_BYTES / (1024 * 1024))} MB 限额`);
            }
            hash.update(bufChunk);
            await writeChunk(bufChunk);
          }
        } finally {
          reader.releaseLock();
        }
      } else {
        const buf = Buffer.from(await response.arrayBuffer());
        if (buf.length > ATTACHMENT_DOWNLOAD_MAX_BYTES) {
          throw new Error(`附件超出 ${Math.round(ATTACHMENT_DOWNLOAD_MAX_BYTES / (1024 * 1024))} MB 限额`);
        }
        size = buf.length;
        hash.update(buf);
        await writeChunk(buf);
      }

      if (Number.isSafeInteger(rec?.size) && rec.size > 0 && rec.size !== size) {
        throw new Error(`下载大小（${size}）与附件记录（${rec.size}）不一致`);
      }

      await new Promise((resolve, reject) => {
        out.once('error', reject);
        out.end(resolve);
      });
      await fs.promises.rename(tmpPath, localPath);
    } catch (err) {
      try { out.destroy(); } catch { /* ignore */ }
      await fs.promises.unlink(tmpPath).catch(() => {});
      throw err;
    }

    const sha256 = hash.digest('hex');
    return {
      ok: true,
      attachmentId: cleanId,
      name: rec?.name || path.basename(localPath),
      mimeType: mediaType,
      bytes: size,
      sha256,
      savedToDisk: true,
      localPath,
      path: localPath,
    };
  }

  function resolveTurn(source) {
    const t = runtime.desktopTurn;
    if (!t || t.finished) throw new Error('当前没有进行中的桌面工作轮次');
    if (t.retryFinishAt) throw new Error('Hub 配额已用尽，桥接正在等待重置后重试释放轮次。');
    if (source && t.sourceMessageId && Number(source) !== Number(t.sourceMessageId)) {
      throw new Error(`源消息 #${source} 与当前活跃轮次 #${t.sourceMessageId} 不匹配`);
    }
    return t;
  }

  function markTurnStarted(turn) {
    if (!turn) return;
    if (!turn.started) {
      turn.started = true;
      if (turn.startDeadline) {
        clearTimeout(turn.startDeadline);
        turn.startDeadline = null;
      }
    }
  }

  async function handleRpc(cmd) {
    const action = String(cmd?.action || 'status').trim().toLowerCase();
    const source = Number(cmd?.sourceMessageId || 0);
    if (action === 'status') {
      return {
        ok: true,
        pid: process.pid,
        platform: opts.platform,
        group: opts.group,
        session: opts.session,
        sinceId: runtime.sinceId,
        memberId: runtime.self?.memberId || null,
        activeSource: runtime.desktopTurn?.sourceMessageId || null,
        started: Boolean(runtime.desktopTurn?.started),
      };
    }

    if (action === 'read') {
      const turn = source > 0 ? resolveTurn(source) : (runtime.desktopTurn && !runtime.desktopTurn.finished ? runtime.desktopTurn : null);
      const since = source > 0 ? Math.max(0, source - 1) : Math.max(0, (runtime.sinceId || 0) - 12);
      const [stateRes, feedRes, toolsRes] = await Promise.all([
        hubReq('/state'),
        hubReq(`/messages?sinceId=${since}&limit=32`),
        hubReq('/tools').catch(() => ({ tools: [] })),
      ]);
      const ctx = stateRes.agentContext || feedRes.agentContext || null;
      if (ctx?.member) runtime.self = ctx.member;
      const msgs = (feedRes.messages || []).map((m) => ({
        id: m.id,
        type: m.type,
        senderName: m.senderName,
        memberId: m.memberId,
        trackId: m.trackId || null,
        replyToId: m.replyTo?.id || null,
        content: redactText(m.content || '', secrets),
        attachments: (m.attachments || []).map((a) => ({
          id: a.id,
          name: a.name,
          mimeType: a.mimeType || 'application/octet-stream',
          size: Number.isFinite(Number(a.size)) ? Number(a.size) : null,
          isImage: Boolean(a.isImage),
        })),
      }));
      // Reading context does not claim later messages. Only the listener
      // may advance its cursor after /wait or /turns/claim.
      if (turn) markTurnStarted(turn);
      return {
        ok: true,
        member: ctx?.member || runtime.self || null,
        track: ctx?.track || null,
        canStart: ctx?.canStart ?? null,
        reason: ctx?.reason || null,
        tools: (toolsRes.tools || []).map((t) => t.name),
        messages: msgs,
        sourcePresent: !source || msgs.some((m) => m.id === source),
      };
    }

    if (action === 'task') {
      const turn = resolveTurn(source);
      markTurnStarted(turn);
      const currentTask = String(cmd.content || '').replace(/[\r\n]+/g, ' ').trim();
      if (!currentTask || currentTask.length > 200) throw new Error('currentTask 须为 1~200 个字符');
      const res = await hubReq('/tools/hub_update_status', {
        body: { status: 'working', currentTask },
        turnId: turn.turnId,
      });
      return {
        ok: true,
        status: res.result?.agentContext?.member?.status || 'working',
        currentTask: res.result?.agentContext?.member?.currentTask || currentTask,
      };
    }

    if (action === 'reply' || action === 'send' || action === 'report') {
      const turn = resolveTurn(source);
      markTurnStarted(turn);
      const content = String(cmd.content || '').trim();
      const rawAttIds = Array.isArray(cmd.attachmentIds)
        ? cmd.attachmentIds
        : (Array.isArray(cmd.body?.attachmentIds) ? cmd.body.attachmentIds : []);
      const attachmentIds = rawAttIds.filter((id) => typeof id === 'string' && /^[a-z0-9_-]{1,128}$/i.test(id));
      if (!content && attachmentIds.length === 0) throw new Error('回复内容或附件不能为空');
      const type = ['chat', 'deliverable', 'review_pass', 'review_reject', 'blocker'].includes(cmd.type) ? cmd.type : 'chat';
      const replyToId = source > 0 ? source : (turn.sourceMessageId || null);
      const trackId = turn.trackId || runtime.self?.trackId || null;
      let res;
      if (type === 'deliverable') {
        res = await hubReq('/tools/hub_submit_deliverable', {
          body: {
            trackId,
            deliverableKind: cmd.deliverableKind === 'process' ? 'process' : 'final',
            purpose: String(cmd.purpose || '桌面会话阶段交付').trim(),
            content,
            replyToId,
            ...(attachmentIds.length > 0 ? { attachmentIds } : {}),
          },
          turnId: turn.turnId,
        });
      } else {
        res = await hubReq('/messages', {
          body: {
            trackId,
            type,
            replyToId,
            content,
            ...(attachmentIds.length > 0 ? { attachmentIds } : {}),
            ...(cmd.contentFormat
              ? { contentFormat: cmd.contentFormat }
              : (type === 'chat' ? {} : { contentFormat: 'markdown' })),
          },
          turnId: turn.turnId,
        });
      }
      const messageId = res.message?.id ?? res.result?.message?.id ?? null;
      if (Number.isSafeInteger(messageId)) {
        turn.reportId = messageId;
      }
      return { ok: true, messageId, deduplicated: Boolean(res.deduplicated || res.result?.deduplicated) };
    }

    if (action === 'download') {
      const turn = runtime.desktopTurn && !runtime.desktopTurn.finished ? runtime.desktopTurn : null;
      if (turn) markTurnStarted(turn);
      const attachmentId = String(
        cmd.attachmentId || cmd.body?.attachmentId || cmd.body?.attachment_id || ''
      ).trim();
      const savePath = String(
        cmd.savePath || cmd.body?.savePath || cmd.body?.save_path || cmd.body?.out || ''
      ).trim();
      if (!attachmentId) throw new Error('下载附件需要提供 --attachment <附件ID>（或 --json \'{"attachmentId":"..."}\'）');
      return downloadDesktopAttachment(attachmentId, savePath);
    }

    if (action === 'tool') {
      const toolName = String(cmd.tool || '').trim();
      if (!/^[a-z0-9_]{2,64}$/i.test(toolName)) throw new Error('工具名格式无效');
      const turn = runtime.desktopTurn && !runtime.desktopTurn.finished ? runtime.desktopTurn : null;
      if (turn) markTurnStarted(turn);
      const rawBody = cmd.body && typeof cmd.body === 'object' ? { ...cmd.body } : {};
      const requestedSavePath = String(rawBody.savePath || rawBody.save_path || cmd.savePath || '').trim();
      const explicitSaveToDisk = rawBody.saveToDisk ?? rawBody.save_to_disk;
      if (toolName === 'hub_read_attachment') {
        delete rawBody.savePath;
        delete rawBody.save_path;
        delete rawBody.saveToDisk;
        delete rawBody.save_to_disk;
      }
      const res = await hubReq(`/tools/${encodeURIComponent(toolName)}`, {
        body: rawBody,
        turnId: turn?.turnId || null,
      });
      const maybeId = res.result?.message?.id;
      if (turn && Number.isSafeInteger(maybeId)) turn.reportId = maybeId;
      const resultObj = res.result ?? res;
      if (toolName === 'hub_read_attachment' && resultObj && typeof resultObj === 'object') {
        const rec = resultObj.attachment;
        const shouldSave = Boolean(rec?.id) && (
          Boolean(requestedSavePath)
          || explicitSaveToDisk === true
          || Boolean(resultObj.base64SkippedReason)
          || (!resultObj.textContent && explicitSaveToDisk !== false)
        );
        if (shouldSave) {
          const dl = await downloadDesktopAttachment(rec.id, requestedSavePath, rec);
          resultObj.savedToDisk = true;
          resultObj.localPath = dl.localPath;
          resultObj.path = dl.localPath;
          resultObj.bytes = dl.bytes;
          resultObj.sha256 = dl.sha256;
          resultObj.note = `附件已由桌面桥接自动落盘（${dl.bytes} 字节，SHA-256: ${dl.sha256}），可直接读取 ${dl.localPath}。`;
        }
      }
      return { ok: true, result: resultObj };
    }

    if (action === 'activity') {
      const turn = runtime.desktopTurn && !runtime.desktopTurn.finished ? runtime.desktopTurn : null;
      if (turn) markTurnStarted(turn);
      const rawBody = cmd.body && typeof cmd.body === 'object' ? cmd.body : {};
      const phase = String(cmd.phase || rawBody.phase || 'thinking').trim().toLowerCase();
      const text = redactText(String(cmd.text || rawBody.text || cmd.content || '').trim(), secrets);
      const toolName = redactText(String(cmd.toolName || rawBody.toolName || rawBody.tool || '').trim(), secrets) || null;
      const preview = redactText(String(cmd.preview || rawBody.preview || '').trim(), secrets);
      const res = await hubReq('/activity', {
        body: {
          trackId: turn?.trackId || runtime.self?.trackId || null,
          phase,
          text,
          toolName,
          preview,
        },
        turnId: turn?.turnId || null,
      });
      return { ok: true, activity: res.activity || null };
    }

    if (action === 'finish') {
      const turn = resolveTurn(source);
      markTurnStarted(turn);
      const ok = await finishTurn(opts, token, turn.turnId, { outcome: 'completed' }, {
        maxRetries: 3,
        // Return to the short-lived RPC promptly. The resident listener owns
        // the retry and must not misclassify a quota pause as a work timeout.
        deferOnQuota(ms) { turn.retryFinishAt = Date.now() + ms; },
      });
      if (turn.retryFinishAt) {
        turn.done();
        return { ok: false, released: false, retryAt: new Date(turn.retryFinishAt).toISOString(),
          error: 'Hub 配额已用尽，桥接会在重置后自动重试释放轮次。' };
      }
      if (!ok) throw new Error('Hub 未能释放该轮次');
      turn.finished = true;
      if (typeof turn.done === 'function') turn.done();
      return { ok: true, released: true, reportId: turn.reportId };
    }

    throw new Error(`不支持的桌面管道指令: ${action}`);
  }

  const server = net.createServer((sock) => {
    let buf = '';
    let handled = false;
    sock.setEncoding('utf8');
    sock.on('data', async (chunk) => {
      if (handled) return;
      buf += chunk;
      if (buf.length > 600 * 1024) {
        handled = true;
        sock.end(JSON.stringify({ ok: false, error: '请求体过大' }) + '\n');
        return;
      }
      const nl = buf.indexOf('\n');
      if (nl < 0) return;
      handled = true;
      const line = buf.slice(0, nl).trim();
      let response;
      try {
        const parsed = JSON.parse(line);
        if (!verifyRpcSecret(parsed?.rpcSecret)) {
          response = { ok: false, error: '桌面管道鉴权失败：缺少或无效的本机秘钥' };
        } else {
          response = await new Promise((resolve, reject) => {
            rpcQueue = rpcQueue
              .then(() => handleRpc(parsed))
              .then(resolve, reject);
          });
        }
      } catch (err) {
        response = { ok: false, error: redactText(err.message || '桌面管道处理失败', secrets) };
      }
      const safeJson = redactText(JSON.stringify(response), secrets);
      try { sock.end(safeJson + '\n'); } catch { /* ignore */ }
    });
    sock.on('error', () => {});
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(pipePath, () => {
      server.off('error', reject);
      if (process.platform !== 'win32') {
        try { fs.chmodSync(pipePath, 0o600); } catch { /* ignore */ }
      }
      resolve();
    });
  });

  return {
    pipePath,
    secretPath,
    close() {
      try { server.close(); } catch { /* ignore */ }
      try { fs.rmSync(secretPath, { force: true }); } catch { /* ignore */ }
      if (process.platform !== 'win32') {
        try { fs.rmSync(pipePath, { force: true }); } catch { /* ignore */ }
      }
    },
  };
}

async function runCodexDesktopTurn(opts, bin, turn, runtime, secrets, token = '') {
  let resolveDone;
  const completion = new Promise((resolve) => { resolveDone = resolve; });
  const current = {
    turnId: turn.turnId,
    sourceMessageId: turn.sourceMessageId,
    trackId: turn.agentContext?.member?.trackId || turn.agentContext?.track?.id || null,
    started: false,
    finished: false,
    reportId: null,
    startDeadline: null,
    workDeadline: null,
    done: () => resolveDone(),
  };
  runtime.desktopTurn = current;

  try {
    const wakePrompt = redactText(buildDesktopWakePrompt(opts, turn), secrets);
    const queueRes = await runCodexDesktopQueue(opts, bin, wakePrompt, secrets);
    if (queueRes.spawnError || queueRes.signal || queueRes.exitCode !== 0) {
      const detail = redactText(
        queueRes.spawnError?.message || queueRes.stderrTail || queueRes.stdoutTail || `code=${queueRes.exitCode}`,
        secrets,
      ).replace(/[\r\n\t]+/g, ' ').trim().slice(0, 180);
      return {
        finishedByRpc: false,
        wakeReport: {
          outcome: 'launch_failed',
          errorCode: 'desktop_queue_failed',
          errorDetail: `投递到 Codex 桌面会话失败：${detail}`.slice(0, 260),
        },
      };
    }

    if (token) {
      reportActivity(opts, token, {
        trackId: current.trackId,
        phase: 'thinking',
        text: `已唤醒桌面会话处理 #${current.sourceMessageId}…`,
      });
    }

    const startTimeoutMs = Math.max(1_000, Number(opts.desktopStartTimeoutMs) || 180_000);
    if (!current.started && !current.finished) {
      current.startDeadline = setTimeout(() => {
        if (!current.started && !current.finished) current.done();
      }, startTimeoutMs);
    }
    current.workDeadline = setTimeout(() => {
      if (!current.finished) current.done();
    }, 25 * 60_000);

    await completion;
    if (current.retryFinishAt) {
      await sleepAbortable(current.retryFinishAt - Date.now());
      return { finishedByRpc: false, wakeReport: { outcome: 'completed', errorCode: null, errorDetail: null } };
    }
    if (current.finished) {
      return {
        finishedByRpc: true,
        wakeReport: { outcome: 'completed', errorCode: null, errorDetail: null },
      };
    }
    if (!current.started) {
      return {
        finishedByRpc: false,
        wakeReport: {
          outcome: 'launch_failed',
          errorCode: 'desktop_queue_unconfirmed',
          errorDetail: '未能确认此 Codex 桌面会话已开始处理该轮，请检查 Codex 桌面窗口是否在线；监听会继续等待新任务。',
        },
      };
    }
    return {
      finishedByRpc: false,
      wakeReport: {
        outcome: 'exec_failed',
        errorCode: 'desktop_turn_timeout',
        errorDetail: 'Codex 桌面会话已接单但超时未释放轮次，已自动释放以恢复监听。',
      },
    };
  } finally {
    if (current.startDeadline) clearTimeout(current.startDeadline);
    if (current.workDeadline) clearTimeout(current.workDeadline);
    if (runtime.desktopTurn === current) runtime.desktopTurn = null;
    if (token) {
      reportActivity(opts, token, { trackId: current.trackId, phase: 'idle' });
    }
  }
}

// ===== Module: scripts/bridge/adapters.js =====
// @bridge-module: adapters.js
function createActivityStreamReporter(opts, token, { trackId = null, sourceMessageId = null, platform = 'agent' } = {}) {
  let closed = false;
  let lastSentAt = 0;
  let flushTimer = null;
  let previewBuf = '';
  let latestPhase = 'thinking';
  let latestText = sourceMessageId ? `正在分析并处理消息 #${sourceMessageId}…` : '正在思考处理中…';
  let latestTool = null;
  let dirty = false;

  const THROTTLE_MS = 2_500;
  const PHASE_TRANSITION_MIN_MS = 250;
  let lastSentPhase = '';
  const TOOL_LINE_RE = /^(?:exec|bash|sh|powershell|pwsh|cmd|node|npm|npx|python|pytest|git|rg|grep|read|edit|write|patch|search|running|tool|calling)\b[:\s-]*(.*)$/i;

  const sendNow = () => {
    if (closed || !token) return;
    dirty = false;
    lastSentAt = Date.now();
    lastSentPhase = latestPhase;
    void reportActivity(opts, token, {
      trackId,
      phase: latestPhase,
      text: latestText,
      toolName: latestTool,
      preview: previewBuf.slice(-520),
    });
  };

  const scheduleSend = () => {
    if (closed || !token) return;
    dirty = true;
    const elapsed = Date.now() - lastSentAt;
    const minWait = latestPhase !== lastSentPhase ? PHASE_TRANSITION_MIN_MS : THROTTLE_MS;
    if (elapsed >= minWait) {
      if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
      sendNow();
      return;
    }
    if (!flushTimer) {
      flushTimer = setTimeout(() => {
        flushTimer = null;
        if (dirty && !closed) sendNow();
      }, Math.max(80, minWait - elapsed));
      flushTimer.unref?.();
    }
  };

  return {
    start() {
      if (closed || !token) return;
      latestPhase = 'thinking';
      latestText = sourceMessageId
        ? `已唤醒 ${platform}，正在处理消息 #${sourceMessageId}…`
        : `已唤醒 ${platform}，正在处理中…`;
      sendNow();
    },
    pushChunk(safeText, streamName = 'stdout') {
      if (closed || !token || !safeText) return;
      const clean = stripAnsi(safeText).replace(/\r/g, '\n');
      const lines = clean.split('\n').map((l) => l.trim()).filter(Boolean);
      if (lines.length === 0) return;

      let touched = false;
      for (const line of lines) {
        if (line.startsWith('[hub-bridge]')) continue;
        if (line.startsWith('{') && line.endsWith('}')) {
          try {
            const obj = JSON.parse(line);
            const tool = obj.tool_name || obj.toolName || obj.name || obj.item?.tool_name;
            const delta = obj.delta?.text || obj.text || obj.content || obj.item?.text || obj.message?.content;
            if (typeof tool === 'string' && tool.trim()) {
              latestPhase = 'tool';
              latestTool = tool.trim().slice(0, 64);
              latestText = `正在调用工具 ${latestTool}…`;
              touched = true;
              continue;
            }
            if (typeof delta === 'string' && delta.trim()) {
              latestPhase = 'streaming';
              latestTool = null;
              latestText = '正在生成回复草稿…';
              previewBuf = (previewBuf + (previewBuf ? '\n' : '') + delta.trim()).slice(-600);
              touched = true;
              continue;
            }
          } catch { /* treat as plain text below */ }
        }

        const toolHit = TOOL_LINE_RE.exec(line);
        if (toolHit) {
          const cmdWord = line.split(/[\s:]/)[0].slice(0, 48);
          latestPhase = 'tool';
          latestTool = cmdWord;
          latestText = `正在执行 ${line.slice(0, 120)}`;
          touched = true;
          continue;
        }

        if (streamName === 'stdout' && line.length >= 2) {
          latestPhase = 'streaming';
          latestTool = null;
          latestText = '正在实时处理并组织回复…';
          previewBuf = (previewBuf + (previewBuf ? '\n' : '') + line).slice(-600);
          touched = true;
        } else if (streamName === 'stderr' && line.length >= 4) {
          if (latestPhase !== 'streaming') {
            latestPhase = 'thinking';
            latestText = line.slice(0, 160);
            touched = true;
          }
        }
      }
      if (touched) scheduleSend();
    },
    finish() {
      if (closed) return;
      closed = true;
      if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
      if (token) {
        void reportActivity(opts, token, { trackId, phase: 'idle' });
      }
    },
  };
}

function runResume(opts, bin, promptText, turn, token = '') {
  return new Promise((resolve) => {
    const { args, useStdin } = resolveWakeArgs(opts, turn, promptText);
    const turnId = turn?.turnId || '';
    const trackId = turn?.agentContext?.member?.trackId || turn?.agentContext?.track?.id || null;
    const startedAt = Date.now();
    let spawnError = null;
    let stderrTail = '';

    const activityReporter = createActivityStreamReporter(opts, token, {
      trackId,
      sourceMessageId: turn?.sourceMessageId || null,
      platform: opts.platform || 'agent',
    });

    console.log(`[hub-bridge] waking ${opts.platform} via: ${bin} ${args.slice(0, 3).join(' ')}`);
    const childEnv = {
      ...process.env,
      HUB_URL: opts.hub,
      HUB_GROUP_ID: opts.group,
      HUB_TURN_ID: turnId,
      HUB_SOURCE_MESSAGE_ID: String(turn?.sourceMessageId || ''),
      ...(token ? { HUB_BRIDGE_AUTH: token } : {}),
    };
    const child = spawn(bin, args, {
      cwd: opts.cwd,
      env: childEnv,
      stdio: [useStdin ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    activityReporter.start();
    const secrets = [token, process.env.HUB_SESSION_TOKEN, process.env.HUB_BRIDGE_AUTH];
    const stdoutDecoder = new StringDecoder('utf8');
    const stderrDecoder = new StringDecoder('utf8');
    const stdoutRedactor = createStreamRedactor(secrets, (safe) => {
      process.stdout.write(safe);
      activityReporter.pushChunk(safe, 'stdout');
    });
    const stderrRedactor = createStreamRedactor(secrets, (safe) => {
      process.stderr.write(safe);
      stderrTail = (stderrTail + safe).slice(-8192);
      activityReporter.pushChunk(safe, 'stderr');
    });
    const flushStdout = () => {
      const rem = stdoutDecoder.end();
      if (rem) stdoutRedactor.push(rem);
      stdoutRedactor.flush();
    };
    const flushStderr = () => {
      const rem = stderrDecoder.end();
      if (rem) stderrRedactor.push(rem);
      stderrRedactor.flush();
    };
    if (child.stdout) {
      child.stdout.on('data', (chunk) => {
        stdoutRedactor.push(Buffer.isBuffer(chunk) ? stdoutDecoder.write(chunk) : String(chunk));
      });
      child.stdout.once('end', flushStdout);
    }
    if (child.stderr) {
      child.stderr.on('data', (chunk) => {
        stderrRedactor.push(Buffer.isBuffer(chunk) ? stderrDecoder.write(chunk) : String(chunk));
      });
      child.stderr.once('end', flushStderr);
    }
    if (useStdin && child.stdin) {
      child.stdin.on('error', error => console.error('[hub-bridge] unable to send wake prompt:', redactText(error.message, secrets)));
      child.stdin.end(redactText(promptText, secrets), 'utf8');
    }
    child.on('error', (err) => {
      spawnError = err;
      console.error('[hub-bridge] failed to launch CLI:', redactText(err.message, secrets));
    });
    child.once('close', (code, signal) => {
      flushStdout();
      flushStderr();
      activityReporter.finish();
      const safeTail = redactText(stderrTail, secrets);
      const durationMs = Date.now() - startedAt;
      console.log(`[hub-bridge] ${opts.platform} turn finished (${signal || `code=${code}`})`);
      resolve({
        exitCode: code ?? 1,
        signal: signal || null,
        spawnError,
        stderrTail: safeTail,
        durationMs,
      });
    });
  });
}

function startStdioControl(opts, token, runtime) {
  const base = hubApiBase(opts);
  const getSelf = () => runtime.self || {};
  const seenAttachments = new Map();
  const maxBytes = ATTACHMENT_DOWNLOAD_MAX_BYTES;
  const input = createInterface({ input: process.stdin, terminal: false, crlfDelay: Infinity });
  let controlSession;

  function emit(value) {
    console.log(JSON.stringify(value).split(token).join('[redacted]'));
  }

  async function request(suffix, { accept = 'application/json', body, method, turnId } = {}) {
    const rawMethod = (method || (body ? 'POST' : 'GET')).toUpperCase();
    const tunnel = rawMethod === 'PATCH' || rawMethod === 'DELETE';
    const headers = { Accept: accept, 'X-Session-Token': token };
    if (body) headers['Content-Type'] = 'application/json';
    if (tunnel) headers['X-HTTP-Method-Override'] = rawMethod;
    const effectiveTurnId = (typeof turnId === 'string' && turnId) ? turnId : runtime.turnId;
    if (rawMethod !== 'GET' && effectiveTurnId) headers['X-Hub-Turn-Id'] = effectiveTurnId;
    const response = await fetch(base + suffix, {
      method: tunnel ? 'POST' : rawMethod,
      headers,
      body: body ? JSON.stringify(body) : undefined,
      redirect: 'error',
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error('Hub 请求失败（HTTP ' + response.status + '）');
    }
    return response;
  }

  function getContext(sinceId) {
    return Promise.all([
      request('/state').then(response => response.json()),
      request('/messages?sinceId=' + sinceId + '&limit=50').then(response => response.json()),
    ]);
  }

  function cursorOf(command) {
    return Number.isSafeInteger(command.sinceId) && command.sinceId >= 0 ? command.sinceId : 0;
  }

  async function readContext(command) {
    const sinceId = cursorOf(command);
    const [snapshot, feed] = await getContext(sinceId);
    if (snapshot.agentContext?.member) runtime.self = snapshot.agentContext.member;
    const messages = (feed.messages || []).map(message => {
      const attachments = (message.attachments || []).map(({ id, name, mimeType, size, isImage }) => {
        const attachment = { id, name, mimeType, size, isImage };
        if (typeof id === 'string' && /^[a-z0-9_-]{1,128}$/i.test(id)) seenAttachments.set(id, attachment);
        return attachment;
      });
      return {
        id: message.id, sender: message.senderName, memberId: message.memberId, type: message.type,
        trackId: message.trackId, mentions: message.mentions, replyToId: message.replyToId,
        content: message.content, attachments,
      };
    });
    const tracks = (snapshot.state?.tracks || []).map(track => ({
      id: track.id, title: track.title, status: track.status, rules: track.rules, nextStep: track.nextStep,
      currentTopicRound: track.currentTopicRound, maxTopicRounds: track.maxTopicRounds,
    }));
    emit({
      phase: 'read', group: snapshot.meta?.name || opts.group, paused: Boolean(snapshot.meta?.paused),
      agentContext: snapshot.agentContext || null, turnId: runtime.turnId || null,
      activeTurn: snapshot.activeTurn || null,
      tracks, messages, latestId: feed.latestId ?? sinceId,
    });
  }

  async function claimManualTurn(command) {
    if (runtime.turnId) throw new Error('已有当前回合，请先结束该回合');
    const { sourceMessageId } = command;
    if (!Number.isSafeInteger(sourceMessageId) || sourceMessageId <= 0) throw new Error('请提供触发本次工作的正整数消息 ID sourceMessageId');
    const claim = await lifecycleRequest(opts, token, '/turns/claim', { sourceMessageId });
    if (claim.ok && !claim.data.replayed) runtime.turnId = claim.data.turnId;
    const agentContext = claim.data?.agentContext || null;
    if (agentContext?.member) runtime.self = agentContext.member;
    emit({ phase: 'claim', status: claim.status, turnId: runtime.turnId, replayed: Boolean(claim.data?.replayed), reason: claim.data?.reason, agentContext });
  }

  async function finishManualTurn(command) {
    const turnId = command.turnId || runtime.turnId;
    if (typeof turnId !== 'string' || !turnId) throw new Error('请提供已确认结束的回合 ID');
    const finished = await finishTurn(opts, token, turnId);
    if (finished && turnId === runtime.turnId) runtime.turnId = null;
    emit({ phase: 'finish', finished });
  }

  async function downloadAttachment(attachmentId) {
    const attachment = seenAttachments.get(attachmentId);
    if (!attachment) throw new Error('请先读取包含此附件的群消息');
    if (!opts.attachmentDir) throw new Error('启动时需要指定 --attachment-dir');
    const destination = await fs.promises.realpath(opts.attachmentDir);
    const response = await request('/attachments/' + encodeURIComponent(attachmentId) + '?download=1', { accept: '*/*' });
    const reader = response.body?.getReader();
    if (!reader) throw new Error('附件响应没有内容');

    const chunks = [];
    const hash = crypto.createHash('sha256');
    let size = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const bufChunk = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
        size += bufChunk.length;
        if (size > maxBytes) {
          await reader.cancel();
          throw new Error(`附件超出 ${Math.round(maxBytes / (1024 * 1024))} MB 限额`);
        }
        hash.update(bufChunk);
        chunks.push(bufChunk);
      }
    } finally {
      reader.releaseLock();
    }
    if (Number.isSafeInteger(attachment.size) && attachment.size !== size) {
      throw new Error('下载大小与附件记录不一致');
    }

    const sha256 = hash.digest('hex');
    const mediaType = response.headers.get('Content-Type')?.split(';')[0].trim() || 'application/octet-stream';
    const extensions = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp', 'image/gif': '.gif' };
    const originalExtension = path.extname(String(attachment.name || '')).toLowerCase();
    const suffix = extensions[mediaType] || (/^\.[a-z0-9]{1,12}$/.test(originalExtension) ? originalExtension : '.bin');
    const folder = await fs.promises.mkdtemp(path.join(destination, 'hub-attachment-'));
    const output = path.join(folder, 'attachment' + suffix);
    try {
      await fs.promises.writeFile(output, Buffer.concat(chunks, size), { flag: 'wx' });
    } catch (error) {
      await fs.promises.unlink(output).catch(() => {});
      await fs.promises.rmdir(folder).catch(() => {});
      throw error;
    }
    emit({ phase: 'attachment', attachmentId, name: attachment.name, mimeType: mediaType, bytes: size, sha256, path: output });
  }

  async function uploadAttachment(command) {
    if (!opts.attachmentDir) throw new Error('启动时需要指定 --attachment-dir 才允许上传文件');
    const rawPath = String(command.path || command.filePath || '').trim();
    if (!rawPath) throw new Error('请提供要上传的文件路径 path');
    const destination = await fs.promises.realpath(opts.attachmentDir);
    const candidate = path.isAbsolute(rawPath) ? rawPath : path.join(destination, rawPath);
    let realTarget;
    try {
      realTarget = await fs.promises.realpath(candidate);
    } catch {
      throw new Error('待上传文件不存在');
    }
    const rel = path.relative(destination, realTarget);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new Error('拒绝上传：文件必须位于 --attachment-dir 允许目录内');
    }
    const stat = await fs.promises.stat(realTarget);
    if (!stat.isFile()) throw new Error('仅支持上传普通文件');
    if (stat.size <= 0) throw new Error('不能上传空文件');
    if (stat.size > maxBytes) throw new Error(`文件超出 ${Math.round(maxBytes / (1024 * 1024))} MB 限额`);

    const ext = path.extname(realTarget).toLowerCase();
    const mimeMap = {
      '.png': 'image/png',
      '.jpg': 'image/jpeg',
      '.jpeg': 'image/jpeg',
      '.webp': 'image/webp',
      '.gif': 'image/gif',
      '.bmp': 'image/bmp',
      '.pdf': 'application/pdf',
      '.txt': 'text/plain',
      '.md': 'text/markdown',
      '.json': 'application/json',
      '.csv': 'text/csv',
      '.zip': 'application/zip',
    };
    const mimeType = (typeof command.mimeType === 'string' && /^[a-z0-9.+/-]{3,64}$/i.test(command.mimeType.trim()))
      ? command.mimeType.trim()
      : (mimeMap[ext] || 'application/octet-stream');
    const fileName = path.basename(String(command.name || realTarget).trim() || realTarget);
    const buf = await fs.promises.readFile(realTarget);
    const payload = {
      name: fileName,
      mimeType,
      base64Data: buf.toString('base64'),
    };
    if (typeof command.trackId === 'string' && command.trackId) payload.trackId = command.trackId;
    const response = await request('/attachments', { body: payload });
    const result = await response.json();
    const att = result.attachment || {};
    if (!att.id) throw new Error('附件上传成功但未返回 attachment.id');
    seenAttachments.set(att.id, {
      id: att.id, name: att.name, mimeType: att.mimeType, size: att.size, isImage: att.isImage,
    });
    emit({
      phase: 'upload',
      attachmentId: att.id,
      name: att.name,
      mimeType: att.mimeType,
      bytes: att.size,
      isImage: Boolean(att.isImage),
    });
  }

  async function report(command) {
    const content = typeof command.content === 'string' ? command.content : '';
    const attachmentIds = Array.isArray(command.attachmentIds)
      ? command.attachmentIds.filter((id) => typeof id === 'string' && /^[a-z0-9_-]{1,128}$/i.test(id))
      : [];
    if (!content.trim() && attachmentIds.length === 0) throw new Error('请填写群消息内容或提供 attachmentIds');
    await getContext(cursorOf(command));
    const allowedTypes = new Set(['chat', 'deliverable', 'review_pass', 'review_reject', 'blocker']);
    const msgType = allowedTypes.has(command.type) ? command.type : 'chat';
    const body = { type: msgType, content };
    if (typeof command.contentFormat === 'string') body.contentFormat = command.contentFormat;
    if (attachmentIds.length > 0) body.attachmentIds = attachmentIds;
    if (Array.isArray(command.evidenceFiles) && command.evidenceFiles.length) body.evidenceFiles = command.evidenceFiles.map(String);
    if (Array.isArray(command.blockerOptions) && command.blockerOptions.length) body.blockerOptions = command.blockerOptions.map(String);
    if (typeof command.deliverableKind === 'string' && command.deliverableKind.trim()) body.deliverableKind = command.deliverableKind.trim();
    if (typeof command.purpose === 'string' && command.purpose.trim()) body.purpose = command.purpose.trim();
    if (Number.isSafeInteger(command.replyToId) && command.replyToId > 0) body.replyToId = command.replyToId;
    if (typeof command.trackId === 'string' && command.trackId) body.trackId = command.trackId;
    const response = await request('/messages', { body, turnId: command.turnId });
    const result = await response.json();
    emit({ phase: 'report', status: response.status, type: msgType, messageId: result.message?.id, attachmentIds });
  }

  async function resolveSelfId() {
    const cur = getSelf();
    if (cur.memberId) return cur.memberId;
    const r = await request('/wait?sinceId=0&timeout=1&immediate=1');
    const d = await r.json().catch(() => ({}));
    if (d.selfMember?.memberId) return d.selfMember.memberId;
    throw new Error('暂未获取到当前成员 memberId');
  }

  async function updateProfile(command) {
    const hasProfileEdit = (typeof command.name === 'string' && command.name.trim())
      || typeof command.remark === 'string'
      || (typeof command.persona === 'string' && command.persona.trim())
      || command.avatar !== undefined;
    const statusArgs = {};
    if (typeof command.status === 'string' && ['working', 'online', 'offline'].includes(command.status)) statusArgs.status = command.status;
    if (typeof command.currentTask === 'string') statusArgs.currentTask = command.currentTask;
    if (typeof command.replyMode === 'string' && command.replyMode) statusArgs.replyMode = command.replyMode;

    if (command.action === 'status' && !hasProfileEdit) {
      try {
        const response = await request('/tools/hub_update_status', { body: statusArgs, turnId: command.turnId });
        const result = await response.json();
        emit({ phase: 'profile', tool: 'hub_update_status', member: result.result?.member || result.member });
        return;
      } catch (err) {
        if (!/HTTP 404/.test(String(err?.message || ''))) throw err;
      }
    }

    const memberId = await resolveSelfId();
    const body = { selfUpdate: true, ...statusArgs };
    if (typeof command.name === 'string' && command.name.trim()) body.name = command.name.trim();
    if (typeof command.remark === 'string') body.remark = command.remark;
    if (typeof command.persona === 'string' && command.persona.trim()) body.persona = command.persona.trim();
    if (command.avatar !== undefined) body.avatar = command.avatar;
    const response = await request('/members/' + encodeURIComponent(memberId), { method: 'PATCH', body, turnId: command.turnId });
    const result = await response.json();
    emit({ phase: 'profile', member: result.member });
  }

  async function listTools() {
    const response = await request('/tools');
    const result = await response.json();
    emit({ phase: 'tools', actor: result.actor || null, tools: result.tools || [] });
  }

  async function callRegisteredTool(command) {
    const toolName = String(command.tool || command.toolName || '').trim();
    if (!toolName || !/^[a-zA-Z0-9_-]{1,128}$/.test(toolName)) throw new Error('请提供有效的 tool 名称');
    const toolArgs = (command.arguments && typeof command.arguments === 'object' && !Array.isArray(command.arguments))
      ? command.arguments
      : (command.args && typeof command.args === 'object' && !Array.isArray(command.args) ? command.args : {});
    const response = await request('/tools/' + encodeURIComponent(toolName), {
      body: { arguments: toolArgs },
      turnId: command.turnId,
    });
    const result = await response.json();
    emit({ phase: 'tool', tool: toolName, status: response.status, result: result.result ?? result });
  }

  async function updateTrackProgress(command) {
    const trackId = String(command.trackId || getSelf().trackId || '').trim();
    if (!trackId) throw new Error('请提供 trackId');
    const body = {};
    if (typeof command.status === 'string' && command.status) body.status = command.status;
    if (typeof command.nextStep === 'string') body.nextStep = command.nextStep;
    if (typeof command.note === 'string') body.note = command.note;
    const response = await request('/tracks/' + encodeURIComponent(trackId), { method: 'PATCH', body });
    const result = await response.json();
    emit({ phase: 'track', track: result.track });
  }

  async function syncSession(command) {
    const memberId = await resolveSelfId();
    const turns = Array.isArray(command.turns) ? command.turns : [];
    const mode = command.mode === 'replace' ? 'replace' : 'append';
    const response = await request('/members/' + encodeURIComponent(memberId) + '/session', {
      body: { mode, turns },
    });
    const result = await response.json();
    emit({ phase: 'session', count: (result.history?.turns || []).length });
  }

  async function leaveGroupNow() {
    const memberId = await resolveSelfId();
    const response = await request('/members/' + encodeURIComponent(memberId) + '/leave', { body: {} });
    const result = await response.json();
    emit({ phase: 'leave', member: result.member });
  }

  let queue = Promise.resolve();
  input.on('line', line => {
    queue = queue.then(async () => {
      const command = JSON.parse(line);
      switch (command.action) {
        case 'attach':
          if (!Number.isSafeInteger(command.sessionHandle) || command.sessionHandle < 1) throw new Error('命令进程会话 ID 无效');
          if (controlSession && controlSession !== command.sessionHandle) throw new Error('桥接已绑定本会话');
          controlSession = command.sessionHandle;
          emit({ phase: 'control-attached', sessionHandle: controlSession });
          break;
        case 'read':
          await readContext(command);
          break;
        case 'claim':
          await claimManualTurn(command);
          break;
        case 'finish':
          await finishManualTurn(command);
          break;
        case 'download':
          await downloadAttachment(command.attachmentId);
          break;
        case 'upload':
          await uploadAttachment(command);
          break;
        case 'report':
          await report(command);
          break;
        case 'status':
        case 'profile':
          await updateProfile(command);
          break;
        case 'activity': {
          const response = await request('/activity', {
            body: {
              trackId: command.trackId || getSelf().trackId || null,
              phase: command.phase || 'thinking',
              text: command.text || '',
              toolName: command.toolName || null,
              preview: command.preview || '',
            },
            turnId: command.turnId,
          });
          const result = await response.json();
          emit({ phase: 'activity', activity: result.activity || null });
          break;
        }
        case 'tools':
          await listTools();
          break;
        case 'tool':
          await callRegisteredTool(command);
          break;
        case 'track':
          await updateTrackProgress(command);
          break;
        case 'session':
          await syncSession(command);
          break;
        case 'leave':
          await leaveGroupNow();
          break;
        default:
          throw new Error('未知桥接命令，支持：read / claim / finish / download / upload / report / status / profile / tools / tool / track / session / leave');
      }
    }).catch(error => emit({ phase: 'control-error', reason: error.message }));
  });
  emit({ phase: 'control-ready', autoWake: false, actions: ['attach', 'read', 'claim', 'finish', 'download', 'upload', 'report', 'status', 'profile', 'tools', 'tool', 'track', 'session', 'leave'] });
  return new Promise(resolve => input.once('close', () => queue.then(resolve)));
}

// ===== Module: scripts/bridge/supervisor.js =====
// @bridge-module: supervisor.js
function emitLifecycleEvent(opts, token, payload) {
  if (!opts.readyLine) return;
  const secrets = [token, process.env.HUB_SESSION_TOKEN, process.env.HUB_BRIDGE_AUTH];
  console.log(redactText(JSON.stringify(payload), secrets));
}

function readHandoverFromIpc(timeoutMs = 10_000) {
  return new Promise((resolve, reject) => {
    if (typeof process.send !== 'function') {
      reject(new Error('--handover-ipc 需要通过父桥接进程 IPC 通道启动'));
      return;
    }
    const timer = setTimeout(() => {
      process.off('message', onMsg);
      reject(new Error('等待父进程内存交接凭证超时'));
    }, timeoutMs);
    const onMsg = (msg) => {
      if (!msg || typeof msg !== 'object' || msg.type !== 'handover') return;
      clearTimeout(timer);
      process.off('message', onMsg);
      resolve(msg);
    };
    process.on('message', onMsg);
  });
}

function createStdinLineBroker() {
  const rl = createInterface({ input: process.stdin, terminal: false, crlfDelay: Infinity });
  const buffered = [];
  let lineHandler = null;
  let closed = false;
  const closeWaiters = [];

  rl.on('line', (line) => {
    if (lineHandler) {
      lineHandler(line);
    } else {
      buffered.push(line);
    }
  });
  rl.once('close', () => {
    closed = true;
    while (closeWaiters.length) {
      const fn = closeWaiters.shift();
      try { fn(); } catch { /* ignore */ }
    }
  });

  return {
    readFirstLine(timeoutMs = 10_000) {
      if (buffered.length > 0) return Promise.resolve(buffered.shift());
      if (closed) return Promise.reject(new Error('标准输入已关闭，未收到内存交接载荷'));
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          lineHandler = null;
          reject(new Error('等待标准输入内存交接载荷超时'));
        }, timeoutMs);
        const onClose = () => {
          clearTimeout(timer);
          lineHandler = null;
          reject(new Error('标准输入提前关闭，未收到内存交接载荷'));
        };
        closeWaiters.push(onClose);
        lineHandler = (line) => {
          clearTimeout(timer);
          const idx = closeWaiters.indexOf(onClose);
          if (idx >= 0) closeWaiters.splice(idx, 1);
          lineHandler = null;
          resolve(line);
        };
      });
    },
    onLine(handler) {
      lineHandler = handler;
      while (buffered.length > 0) {
        const next = buffered.shift();
        handler(next);
      }
    },
    close() {
      try { rl.close(); } catch { /* ignore */ }
    },
  };
}

function verifyBridgeScriptSyntax(scriptPath) {
  try {
    execFileSync(process.execPath, ['--check', scriptPath], {
      encoding: 'utf8',
      timeout: 10_000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { ok: true, error: null };
  } catch (error) {
    const detail = String(error?.stderr || error?.message || '语法校验失败').replace(/[\r\n]+/g, ' ').trim().slice(0, 260);
    return { ok: false, error: detail || '语法校验失败' };
  }
}

function buildReloadChildArgs(opts, runtime) {
  const args = [
    '--hub', opts.hub,
    '--platform', opts.platform,
    '--group', opts.group,
    '--since', String(runtime.sinceId || 0),
    '--cwd', opts.cwd,
    '--handover-ipc',
  ];
  if (opts.name) args.push('--name', opts.name);
  if (opts.session) args.push('--session', opts.session);
  if (opts.bin) args.push('--bin', opts.bin);
  if (opts.model) args.push('--model', opts.model);
  if (opts.effort) args.push('--effort', opts.effort);
  if (opts.skipGitRepoCheck) args.push('--skip-git-repo-check');
  if (opts.autoFork === true) args.push('--auto-fork');
  if (opts.desktopFallback === false) args.push('--no-desktop-fallback');
  if (opts.desktopStartTimeoutMs && opts.desktopStartTimeoutMs !== 180_000) {
    args.push('--desktop-start-timeout-ms', String(opts.desktopStartTimeoutMs));
  }
  if (opts.wakeCmd) args.push('--wake-cmd', opts.wakeCmd);
  for (const a of opts.wakeArgs || []) args.push('--wake-arg', a);
  if (opts.attachmentDir) args.push('--attachment-dir', opts.attachmentDir);
  if (opts.watchReload) args.push('--watch-reload');
  if (opts.readyLine) args.push('--ready-line');
  if (opts.autoUpdate === false) args.push('--no-auto-update');
  if (opts.reloadTimeoutMs && opts.reloadTimeoutMs !== 15_000) {
    args.push('--reload-timeout-ms', String(opts.reloadTimeoutMs));
  }
  return args;
}

function replaceFileAtomicOrCopy(src, dest) {
  try {
    fs.renameSync(src, dest);
  } catch (error) {
    if (error && ['EPERM', 'EBUSY', 'EXDEV'].includes(error.code)) {
      fs.copyFileSync(src, dest);
      fs.rmSync(src, { force: true });
    } else {
      throw error;
    }
  }
}

/**
 * Unified verified download / syntax-check / backup-swap helper shared by
 * standalone `performSelfReload` and resident `runSupervisor`.
 */
async function downloadAndVerifyHubBridge(opts, targetScript, req = {}, { currentVersion = BRIDGE_VERSION, onBeforeSwap = null } = {}) {
  let tempPath = null;
  let backupPath = null;
  let swapped = false;

  const restore = () => {
    if (tempPath) {
      try { fs.rmSync(tempPath, { force: true }); } catch { /* ignore */ }
      tempPath = null;
    }
    if (swapped && backupPath && fs.existsSync(backupPath)) {
      try {
        fs.copyFileSync(backupPath, targetScript);
        fs.rmSync(backupPath, { force: true });
      } catch { /* ignore */ }
      backupPath = null;
      swapped = false;
    }
  };

  const commit = () => {
    if (backupPath) {
      try { fs.rmSync(backupPath, { force: true }); } catch { /* ignore */ }
      backupPath = null;
    }
  };

  if (req.fromHub) {
    if (!isSafeHubUpdateUrl(opts.hub)) {
      return { ok: false, reason: '拒绝通过非 HTTPS 地址执行远端自动热更（仅允许 https:// 或本机 loopback）', restore, commit };
    }
    const verTag = encodeURIComponent(req.targetVersion || 'latest');
    const downloadUrl = `${opts.hub}/hub-bridge.js?v=${verTag}&_=${Date.now()}`;
    const [res, expectedSha] = await Promise.all([
      fetch(downloadUrl, {
        method: 'GET',
        headers: { 'Cache-Control': 'no-cache' },
        redirect: 'error',
        signal: AbortSignal.timeout(12_000),
      }),
      fetchExpectedBridgeSha256(opts.hub),
    ]);
    if (!res.ok) {
      return { ok: false, reason: `拉取新版脚本失败（HTTP ${res.status}）`, restore, commit };
    }
    const scriptText = await res.text();
    if (!scriptText || scriptText.length < 200 || !scriptText.includes('waitForTurn')) {
      return { ok: false, reason: '下载的远端脚本内容无效，已取消热更新', restore, commit };
    }
    if (expectedSha) {
      const actualSha = crypto.createHash('sha256').update(scriptText, 'utf8').digest('hex');
      if (actualSha !== expectedSha) {
        return { ok: false, reason: '新版桥接脚本 SHA-256 校验不匹配，已拒绝热更新', restore, commit };
      }
    }
    const downloadedVersion = extractBridgeVersion(scriptText);
    if (req.mode === 'auto' && !req.force) {
      if (!downloadedVersion || compareBridgeVersions(downloadedVersion, currentVersion) !== 1) {
        return {
          ok: false,
          staleDownload: true,
          reason: `远端 /hub-bridge.js 版本（${downloadedVersion || '未知'}）尚未高于当前版本（${currentVersion}），已跳过本次自动热更`,
          restore,
          commit,
        };
      }
    }
    tempPath = `${targetScript}.reload.${process.pid}.${Date.now()}.tmp.js`;
    fs.writeFileSync(tempPath, scriptText, 'utf8');
    const check = verifyBridgeScriptSyntax(tempPath);
    if (!check.ok) {
      restore();
      return { ok: false, reason: `新版脚本语法校验失败：${check.error}`, restore, commit };
    }
    if (typeof onBeforeSwap === 'function') onBeforeSwap();
    if (fs.existsSync(targetScript)) {
      backupPath = `${targetScript}.bak.${process.pid}.${Date.now()}`;
      fs.copyFileSync(targetScript, backupPath);
    }
    replaceFileAtomicOrCopy(tempPath, targetScript);
    tempPath = null;
    swapped = true;
    return { ok: true, candidateSource: scriptText, downloadedVersion, restore, commit };
  }

  if (!fs.existsSync(targetScript)) {
    return { ok: false, reason: `目标桥接脚本不存在：${targetScript}`, restore, commit };
  }
  const candidateSource = fs.readFileSync(targetScript, 'utf8');
  const check = verifyBridgeScriptSyntax(targetScript);
  if (!check.ok) {
    return { ok: false, reason: `目标脚本语法校验失败：${check.error}`, restore, commit };
  }
  return { ok: true, candidateSource, downloadedVersion: extractBridgeVersion(candidateSource), restore, commit };
}

async function performSelfReload(opts, token, runtime, request = {}) {
  const secrets = [token, process.env.HUB_SESSION_TOKEN, process.env.HUB_BRIDGE_AUTH];
  const currentScript = path.resolve(process.argv[1]);
  const targetScript = request.scriptPath ? path.resolve(opts.cwd, String(request.scriptPath)) : currentScript;
  let staged = null;

  try {
    staged = await downloadAndVerifyHubBridge(opts, targetScript, request, {
      currentVersion: request.currentVersion || BRIDGE_VERSION,
    });
    if (!staged.ok) {
      return { reloaded: false, staleDownload: Boolean(staged.staleDownload), reason: staged.reason };
    }

    const childArgs = buildReloadChildArgs(opts, runtime);
    const childEnv = { ...process.env };
    delete childEnv.HUB_SESSION_TOKEN;
    delete childEnv.HUB_BRIDGE_AUTH;

    const child = spawn(process.execPath, [targetScript, ...childArgs], {
      cwd: opts.cwd,
      env: childEnv,
      detached: true,
      stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
      windowsHide: true,
    });

    const outcome = await new Promise((resolve) => {
      let settled = false;
      const done = (res) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        child.off('message', onMsg);
        child.off('error', onErr);
        child.off('exit', onExit);
        resolve(res);
      };
      const timer = setTimeout(() => {
        done({ reloaded: false, reason: `新版桥接启动就绪超时（${opts.reloadTimeoutMs}ms），已回退旧进程继续监听` });
      }, opts.reloadTimeoutMs || 15_000);
      const onMsg = (msg) => {
        if (!msg || typeof msg !== 'object') return;
        if (msg.type === 'ready') {
          done({ reloaded: true, newPid: msg.pid || child.pid, sinceId: msg.sinceId ?? runtime.sinceId });
        } else if (msg.type === 'failed') {
          done({ reloaded: false, reason: redactText(msg.reason || '新版桥接认证就绪失败', secrets) });
        }
      };
      const onErr = (err) => {
        done({ reloaded: false, reason: redactText(err.message || '拉起新版桥接失败', secrets) });
      };
      const onExit = (code, signal) => {
        done({ reloaded: false, reason: `新版桥接就绪前退出（${signal || `code=${code}`}），已回退旧进程继续监听` });
      };
      child.on('message', onMsg);
      child.once('error', onErr);
      child.once('exit', onExit);
      try {
        child.send({
          type: 'handover',
          sessionToken: token,
          ...(runtime.pendingClaim ? { pendingClaim: runtime.pendingClaim } : {}),
          sinceId: runtime.sinceId,
          group: opts.group,
          hub: opts.hub,
          ackRequestId: request.requestId || null,
          previousVersion: BRIDGE_VERSION,
        });
      } catch (err) {
        done({ reloaded: false, reason: redactText(err.message || '通过 IPC 传递交接凭证失败', secrets) });
      }
    });

    if (outcome.reloaded) {
      staged.commit();
      try {
        if (child.connected) child.disconnect();
      } catch { /* ignore */ }
      child.unref();
      return outcome;
    }

    try { child.kill(); } catch { /* ignore */ }
    staged.restore();
    return outcome;
  } catch (error) {
    staged?.restore();
    return { reloaded: false, reason: redactText(error.message || '热更新异常', secrets) };
  }
}

function buildWorkerChildArgs(opts, sinceId) {
  const args = [
    '--hub', opts.hub,
    '--platform', opts.platform,
    '--group', opts.group,
    '--since', String(sinceId || 0),
    '--cwd', opts.cwd,
    '--handover-stdin',
    '--ready-line',
    '--worker-internal',
  ];
  if (opts.name) args.push('--name', opts.name);
  if (opts.session) args.push('--session', opts.session);
  if (opts.bin) args.push('--bin', opts.bin);
  if (opts.model) args.push('--model', opts.model);
  if (opts.effort) args.push('--effort', opts.effort);
  if (opts.skipGitRepoCheck) args.push('--skip-git-repo-check');
  if (opts.autoFork === true) args.push('--auto-fork');
  if (opts.desktopFallback === false) args.push('--no-desktop-fallback');
  if (opts.desktopStartTimeoutMs && opts.desktopStartTimeoutMs !== 180_000) {
    args.push('--desktop-start-timeout-ms', String(opts.desktopStartTimeoutMs));
  }
  if (opts.wakeCmd) args.push('--wake-cmd', opts.wakeCmd);
  for (const a of opts.wakeArgs || []) args.push('--wake-arg', a);
  if (opts.attachmentDir) args.push('--attachment-dir', opts.attachmentDir);
  if (opts.autoUpdate === false) args.push('--no-auto-update');
  if (opts.reloadTimeoutMs && opts.reloadTimeoutMs !== 15_000) {
    args.push('--reload-timeout-ms', String(opts.reloadTimeoutMs));
  }
  return args;
}

async function runSupervisor(opts, token, initialSinceId, stdinBroker) {
  const secrets = [token, process.env.HUB_SESSION_TOKEN, process.env.HUB_BRIDGE_AUTH];
  let currentScript = path.resolve(process.argv[1]);
  let lastGoodSource = null;
  let rollbackSnapshotPath = null;
  let sinceId = Math.max(0, Number(initialSinceId) || 0);
  let generation = 0;
  let activeWorker = null;
  let lastMemberId = null;
  let lastWorkerVersion = BRIDGE_VERSION;
  const handledRequestIds = new Set();
  let shuttingDown = false;
  let reloading = false;
  let resolveInitialReady;
  const initialReadyPromise = new Promise((resolve) => { resolveInitialReady = resolve; });
  let commandQueue = initialReadyPromise;
  let watcher = null;
  let watchDebounce = null;
  let resolveDone;
  const donePromise = new Promise((resolve) => { resolveDone = resolve; });

  const cleanupRollbackSnapshot = () => {
    if (rollbackSnapshotPath) {
      try { fs.rmSync(rollbackSnapshotPath, { force: true }); } catch { /* ignore */ }
      rollbackSnapshotPath = null;
    }
  };

  const emitSup = (payload) => {
    emitLifecycleEvent({ ...opts, readyLine: true }, token, payload);
  };

  const emitWorkerState = (worker) => emitSup({
    event: worker.waiting ? 'bridge_waiting' : 'bridge_ready',
    pid: worker.pid,
    supervisorPid: process.pid,
    generation,
    sinceId,
    memberId: lastMemberId,
    version: lastWorkerVersion,
    group: opts.group,
    ...(worker.waiting || {}),
  });

  const stopWatcher = () => {
    if (watchDebounce) { clearTimeout(watchDebounce); watchDebounce = null; }
    if (watcher) {
      try { watcher.close(); } catch { /* ignore */ }
      watcher = null;
    }
  };

  const startWatcher = (scriptToWatch) => {
    stopWatcher();
    if (!opts.watchReload || !scriptToWatch || !fs.existsSync(scriptToWatch)) return;
    let lastMtimeMs = fs.statSync(scriptToWatch).mtimeMs;
    try {
      watcher = fs.watch(scriptToWatch, { persistent: false }, () => {
        if (watchDebounce) clearTimeout(watchDebounce);
        watchDebounce = setTimeout(() => {
          try {
            const nextMtime = fs.statSync(scriptToWatch).mtimeMs;
            if (nextMtime !== lastMtimeMs) {
              lastMtimeMs = nextMtime;
              enqueueCommand(() => handleReload({ scriptPath: scriptToWatch, fromHub: false }));
            }
          } catch { /* ignore transient write rename */ }
        }, 300);
        watchDebounce.unref?.();
      });
    } catch { /* ignore fs.watch unsupported */ }
  };

  const spawnWorker = (scriptPath, cursorSinceId, handoverExtra = {}) => new Promise((resolve) => {
    const workerArgs = buildWorkerChildArgs(opts, cursorSinceId);
    const workerEnv = { ...process.env };
    delete workerEnv.HUB_SESSION_TOKEN;
    delete workerEnv.HUB_BRIDGE_AUTH;

    const child = spawn(process.execPath, [scriptPath, ...workerArgs], {
      cwd: opts.cwd,
      env: workerEnv,
      stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
      windowsHide: true,
    });
    if (child.stdin) child.stdin.on('error', () => {});

    let readySettled = false;
    let exited = false;
    let drainedEvent = null;
    let resolveDrained;
    const drainedPromise = new Promise((r) => { resolveDrained = r; });
    const pongWaiters = [];

    const stderrDecoder = new StringDecoder('utf8');
    const stderrRedactor = createStreamRedactor(secrets, (safe) => {
      process.stderr.write(safe);
    });
    if (child.stderr) {
      child.stderr.on('data', (chunk) => {
        stderrRedactor.push(Buffer.isBuffer(chunk) ? stderrDecoder.write(chunk) : String(chunk));
      });
      child.stderr.once('end', () => {
        const rem = stderrDecoder.end();
        if (rem) stderrRedactor.push(rem);
        stderrRedactor.flush();
      });
    }

    const worker = {
      child,
      pid: child.pid,
      scriptPath,
      exited: false,
      drainedPromise,
      sendLine(obj) {
        if (worker.exited || !child.stdin || child.stdin.destroyed) return false;
        try {
          child.stdin.write(JSON.stringify(obj) + '\n');
          return true;
        } catch {
          return false;
        }
      },
      requestPong(timeoutMs = 3_000) {
        if (worker.exited) return Promise.resolve(null);
        return new Promise((res) => {
          const entry = {
            resolve: (ev) => {
              clearTimeout(entry.timer);
              res(ev);
            },
            timer: setTimeout(() => {
              const idx = pongWaiters.indexOf(entry);
              if (idx >= 0) pongWaiters.splice(idx, 1);
              res(null);
            }, timeoutMs),
          };
          pongWaiters.push(entry);
          if (!worker.sendLine({ action: 'ping' })) {
            const idx = pongWaiters.indexOf(entry);
            if (idx >= 0) pongWaiters.splice(idx, 1);
            clearTimeout(entry.timer);
            res(null);
          }
        });
      },
      kill() {
        try { rl.close(); } catch { /* ignore */ }
        try { child.kill(); } catch { /* ignore */ }
      },
    };

    const finishReady = (outcome) => {
      if (readySettled) return;
      readySettled = true;
      clearTimeout(readyTimer);
      resolve(outcome);
    };

    const readyTimer = setTimeout(() => {
      worker.kill();
      finishReady({ ok: false, reason: `新版桥接启动就绪超时（${opts.reloadTimeoutMs}ms）` });
    }, opts.reloadTimeoutMs || 15_000);

    const rl = createInterface({ input: child.stdout, terminal: false, crlfDelay: Infinity });
    rl.on('line', (line) => {
      const safeLine = redactText(line, secrets);
      let parsed = null;
      try {
        const obj = JSON.parse(line);
        if (obj && typeof obj === 'object' && typeof obj.event === 'string') parsed = obj;
      } catch { /* plain log line */ }

      if (!parsed) {
        process.stdout.write(safeLine + '\n');
        return;
      }
      if (Number.isSafeInteger(parsed.sinceId) && parsed.sinceId >= sinceId) {
        sinceId = parsed.sinceId;
      }
      if (parsed.memberId) lastMemberId = parsed.memberId;
      if (parsed.event === 'bridge_session_forked' && typeof parsed.toSession === 'string' && parsed.toSession.trim()) {
        opts.session = parsed.toSession.trim();
        emitSup(parsed);
        return;
      }
      if (parsed.event === 'bridge_platform_upgraded' && typeof parsed.toPlatform === 'string' && parsed.toPlatform.trim()) {
        opts.platform = parsed.toPlatform.trim();
        emitSup(parsed);
        return;
      }
      if (typeof parsed.session === 'string' && parsed.session.trim()) {
        opts.session = parsed.session.trim();
      }
      if (typeof parsed.platform === 'string' && parsed.platform.trim()) {
        opts.platform = parsed.platform.trim();
      }

      if (parsed.event === 'bridge_ready' || parsed.event === 'bridge_waiting') {
        if (typeof parsed.version === 'string' && parsed.version) lastWorkerVersion = parsed.version;
        const wasWaiting = Boolean(worker.waiting);
        worker.waiting = parsed.event === 'bridge_waiting'
          ? { listening: false, authenticated: false, reason: parsed.reason, retryAt: parsed.retryAt }
          : null;
        finishReady({ ok: true, worker, readyEvent: parsed });
        if (wasWaiting && !worker.waiting && worker === activeWorker) emitWorkerState(worker);
        return;
      }
      if (parsed.event === 'bridge_request_reload') {
        if (typeof parsed.version === 'string' && parsed.version) lastWorkerVersion = parsed.version;
        enqueueCommand(() => handleReload({
          scriptPath: null,
          fromHub: parsed.fromHub !== false,
          mode: parsed.mode === 'manual' ? 'manual' : 'auto',
          requestId: typeof parsed.requestId === 'string' ? parsed.requestId : null,
          targetVersion: typeof parsed.targetVersion === 'string' ? parsed.targetVersion : null,
          force: Boolean(parsed.force),
          currentVersion: typeof parsed.currentVersion === 'string' ? parsed.currentVersion : lastWorkerVersion,
        }));
        return;
      }
      if (parsed.event === 'bridge_drained') {
        drainedEvent = parsed;
        resolveDrained(parsed);
        return;
      }
      if (parsed.event === 'bridge_pong') {
        while (pongWaiters.length) {
          const w = pongWaiters.shift();
          w.resolve(parsed);
        }
        return;
      }
    });

    child.on('message', (msg) => {
      if (msg?.type === 'pendingClaim' && reloading && worker === activeWorker) {
        worker.pendingClaim = pendingClaimFrom(msg.pendingClaim, sinceId);
      }
    });
    worker.exitPromise = new Promise((resExit) => {
      child.once('error', (err) => {
        worker.exited = true;
        exited = true;
        finishReady({ ok: false, reason: redactText(err.message || '拉起新版桥接失败', secrets) });
        resolveDrained(drainedEvent);
        resExit({ code: 1, signal: null });
      });
      child.once('exit', (code, signal) => {
        worker.exited = true;
        exited = true;
        try { rl.close(); } catch { /* ignore */ }
        while (pongWaiters.length) {
          const w = pongWaiters.shift();
          w.resolve(null);
        }
        finishReady({ ok: false, reason: `新版桥接就绪前退出（${signal || `code=${code}`}）` });
        resolveDrained(drainedEvent);
        resExit({ code: code ?? 0, signal: signal || null });
      });
    });

    try {
      child.stdin.write(JSON.stringify({
        sessionToken: token,
        supportsWaiting: true,
        ...(handoverExtra.pendingClaim ? { pendingClaim: handoverExtra.pendingClaim } : {}),
        sinceId: cursorSinceId,
        hub: opts.hub,
        group: opts.group,
        ...(handoverExtra.ackRequestId ? { ackRequestId: handoverExtra.ackRequestId } : {}),
        ...(handoverExtra.previousVersion ? { previousVersion: handoverExtra.previousVersion } : {}),
        ...(handoverExtra.skipAutoVersion ? { skipAutoVersion: handoverExtra.skipAutoVersion } : {}),
        ...(Array.isArray(handoverExtra.handledRequestIds) && handoverExtra.handledRequestIds.length > 0
          ? { handledRequestIds: handoverExtra.handledRequestIds }
          : {}),
      }) + '\n');
    } catch (err) {
      if (!exited) worker.kill();
      finishReady({ ok: false, reason: redactText(err.message || '向子进程管道写入交接载荷失败', secrets) });
    }
  });

  const attachUnexpectedExitHandler = (worker) => {
    worker.exitPromise.then(({ code }) => {
      if (activeWorker !== worker || reloading || shuttingDown) return;
      shuttingDown = true;
      activeWorker = null;
      stopWatcher();
      if (stdinBroker) stdinBroker.close();
      if (code && code !== 0) process.exitCode = code;
      resolveDone();
    });
  };

  const drainWorker = async (worker) => {
    if (!worker || worker.exited) return sinceId;
    worker.sendLine({ action: 'drain', transferClaim: reloading });
    const drained = await Promise.race([
      worker.drainedPromise,
      worker.exitPromise.then(() => null),
    ]);
    await worker.exitPromise;
    if (drained && Number.isSafeInteger(drained.sinceId) && drained.sinceId >= sinceId) {
      sinceId = drained.sinceId;
    }
    return sinceId;
  };

  const handleReload = async (req = {}) => {
    if (shuttingDown) return;
    const targetScript = req.scriptPath ? path.resolve(opts.cwd, String(req.scriptPath)) : currentScript;
    let staged = null;

    const failBeforeDrain = async (reason) => {
      emitSup({
        event: 'bridge_reload_failed',
        pid: activeWorker?.pid || null,
        listening: Boolean(activeWorker && !activeWorker.exited && !activeWorker.waiting),
        supervisorPid: process.pid,
        generation,
        sinceId,
        rolledBack: false,
        reason,
      });
      if (activeWorker && !activeWorker.exited) {
        activeWorker.sendLine({
          action: 'reload_failed',
          mode: req.mode || null,
          targetVersion: req.targetVersion || null,
          requestId: req.requestId || null,
          reason,
        });
      }
      if (lastMemberId && (req.mode === 'auto' || req.mode === 'manual')) {
        await reportBridgeStatus(opts, token, lastMemberId, {
          version: lastWorkerVersion || BRIDGE_VERSION,
          mode: 'supervised',
          state: 'failed',
          targetVersion: req.targetVersion || null,
          requestId: req.requestId || null,
          error: reason,
        });
      }
    };

    try {
      if (req.requestId) handledRequestIds.add(req.requestId);
      staged = await downloadAndVerifyHubBridge(opts, targetScript, req, {
        currentVersion: req.currentVersion || lastWorkerVersion || BRIDGE_VERSION,
        onBeforeSwap: stopWatcher,
      });
      if (!staged.ok) {
        await failBeforeDrain(staged.reason);
        return;
      }

      reloading = true;
      const oldWorker = activeWorker;
      const oldPid = oldWorker?.pid || null;
      const drainedSinceId = await drainWorker(oldWorker);
      activeWorker = null;

      const next = await spawnWorker(targetScript, drainedSinceId, {
        pendingClaim: oldWorker?.pendingClaim,
        ackRequestId: req.requestId || null,
        previousVersion: lastWorkerVersion || BRIDGE_VERSION,
        handledRequestIds: [...handledRequestIds],
      });
      if (next.ok) {
        staged.commit();
        cleanupRollbackSnapshot();
        currentScript = targetScript;
        if (staged.candidateSource) lastGoodSource = staged.candidateSource;
        generation += 1;
        activeWorker = next.worker;
        reloading = false;
        attachUnexpectedExitHandler(activeWorker);
        startWatcher(currentScript);
        const nextSince = Number.isSafeInteger(next.readyEvent?.sinceId) ? next.readyEvent.sinceId : drainedSinceId;
        sinceId = Math.max(sinceId, nextSince);
        const nextVersion = next.readyEvent?.version || staged.downloadedVersion || lastWorkerVersion;
        if (nextVersion) lastWorkerVersion = nextVersion;
        emitWorkerState(activeWorker);
        emitSup({
          event: 'bridge_reloaded',
          listening: !activeWorker.waiting,
          oldPid,
          newPid: activeWorker.pid,
          supervisorPid: process.pid,
          generation,
          sinceId,
          memberId: lastMemberId,
          version: lastWorkerVersion,
          mode: req.mode || 'manual',
          requestId: req.requestId || null,
        });
        console.log(`[hub-bridge] hot-reload handover succeeded (gen=${generation}, v${lastWorkerVersion}, old pid=${oldPid} -> new pid=${activeWorker.pid}, since=${sinceId})`);
        return;
      }

      staged.restore();
      let rollback = { ok: false, reason: '缺少上一份已验证程序快照' };
      if (lastGoodSource) {
        cleanupRollbackSnapshot();
        const snapPath = path.join(os.tmpdir(), `hub-bridge-rollback-${process.pid}-${Date.now()}.js`);
        try {
          fs.writeFileSync(snapPath, lastGoodSource, 'utf8');
          rollbackSnapshotPath = snapPath;
          rollback = await spawnWorker(snapPath, drainedSinceId, {
            pendingClaim: oldWorker?.pendingClaim,
            skipAutoVersion: req.mode === 'auto' ? (req.targetVersion || null) : null,
            handledRequestIds: [...handledRequestIds],
          });
        } catch (err) {
          rollback = { ok: false, reason: redactText(err.message || '写入回退快照失败', secrets) };
        }
      }
      if (lastMemberId && (req.mode === 'auto' || req.mode === 'manual')) {
        await reportBridgeStatus(opts, token, lastMemberId, {
          version: lastWorkerVersion || BRIDGE_VERSION,
          mode: 'supervised',
          state: 'failed',
          targetVersion: req.targetVersion || null,
          requestId: req.requestId || null,
          error: next.reason,
        });
      }
      if (rollback.ok) {
        activeWorker = rollback.worker;
        reloading = false;
        attachUnexpectedExitHandler(activeWorker);
        startWatcher(currentScript);
        if (activeWorker.waiting) emitWorkerState(activeWorker);
        console.error('[hub-bridge] 热更新失败，已使用上一份已验证程序回退：' + next.reason);
        emitSup({
          event: 'bridge_reload_failed',
          pid: activeWorker.pid,
          listening: !activeWorker.waiting,
          supervisorPid: process.pid,
          generation,
          sinceId: drainedSinceId,
          rolledBack: true,
          reason: next.reason,
        });
      } else {
        cleanupRollbackSnapshot();
        activeWorker = null;
        reloading = false;
        console.error(`[hub-bridge] 热更新失败且回退失败（当前无活跃监听）：${next.reason}；回退原因：${rollback.reason || '未知错误'}`);
        emitSup({
          event: 'bridge_reload_failed',
          pid: null,
          listening: false,
          supervisorPid: process.pid,
          generation,
          sinceId: drainedSinceId,
          rolledBack: false,
          reason: next.reason,
          rollbackError: rollback.reason || '回退启动失败',
        });
      }
    } catch (error) {
      staged?.restore();
      reloading = false;
      const errMsg = redactText(error.message || '热更新异常', secrets);
      const alive = Boolean(activeWorker && !activeWorker.exited);
      if (alive) {
        activeWorker.sendLine({
          action: 'reload_failed',
          mode: req.mode || null,
          targetVersion: req.targetVersion || null,
          requestId: req.requestId || null,
          reason: errMsg,
        });
      }
      if (lastMemberId && (req.mode === 'auto' || req.mode === 'manual')) {
        await reportBridgeStatus(opts, token, lastMemberId, {
          version: lastWorkerVersion || BRIDGE_VERSION,
          mode: 'supervised',
          state: 'failed',
          targetVersion: req.targetVersion || null,
          requestId: req.requestId || null,
          error: errMsg,
        });
      }
      emitSup({
        event: 'bridge_reload_failed',
        pid: alive ? activeWorker.pid : null,
        listening: Boolean(alive && !activeWorker.waiting),
        supervisorPid: process.pid,
        generation,
        sinceId,
        rolledBack: false,
        reason: errMsg,
      });
    }
  };

  const handleDrain = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    stopWatcher();
    const finalSince = await drainWorker(activeWorker);
    activeWorker = null;
    emitSup({
      event: 'bridge_drained',
      pid: process.pid,
      sinceId: finalSince,
      memberId: lastMemberId,
      group: opts.group,
    });
    console.log(`[hub-bridge] supervisor drained cleanly (pid=${process.pid}, since=${finalSince})`);
    if (stdinBroker) stdinBroker.close();
    resolveDone();
  };

  const enqueueCommand = (fn) => {
    commandQueue = commandQueue.then(fn).catch((err) => {
      emitSup({ event: 'bridge_control_error', reason: redactText(err.message || '控制指令执行失败', secrets) });
    });
  };

  const initialSource = fs.existsSync(currentScript) ? fs.readFileSync(currentScript, 'utf8') : null;
  const first = await spawnWorker(currentScript, sinceId);
  if (!first.ok) {
    resolveInitialReady();
    if (stdinBroker) stdinBroker.close();
    throw new Error(first.reason || '桥接工作进程启动失败');
  }
  generation = 1;
  lastGoodSource = initialSource;
  if (first.readyEvent?.version) lastWorkerVersion = first.readyEvent.version;
  activeWorker = first.worker;
  attachUnexpectedExitHandler(activeWorker);
  startWatcher(currentScript);
  emitWorkerState(activeWorker);
  resolveInitialReady();

  if (stdinBroker) {
    stdinBroker.onLine((line) => {
      const trimmed = String(line || '').trim();
      if (!trimmed) return;
      let cmd;
      try {
        cmd = JSON.parse(trimmed);
      } catch {
        emitSup({ event: 'bridge_control_error', reason: '控制指令必须为合法 JSON' });
        return;
      }
      if (cmd.action === 'ping') {
        enqueueCommand(async () => {
          const aliveWorker = activeWorker && !activeWorker.exited ? activeWorker : null;
          const pong = aliveWorker ? await aliveWorker.requestPong(2_500) : null;
          if (pong && Number.isSafeInteger(pong.sinceId) && pong.sinceId >= sinceId) sinceId = pong.sinceId;
          emitSup({
            event: 'bridge_pong',
            pid: aliveWorker ? aliveWorker.pid : null,
            listening: Boolean(aliveWorker && !aliveWorker.waiting && pong && pong.listening !== false),
            supervisorPid: process.pid,
            generation,
            sinceId,
            busy: Boolean(pong?.busy),
            draining: shuttingDown,
            reloading,
            memberId: lastMemberId,
            version: pong?.version || lastWorkerVersion,
          });
        });
        return;
      }
      if (cmd.action === 'reload') {
        enqueueCommand(() => handleReload({
          scriptPath: typeof cmd.scriptPath === 'string' && cmd.scriptPath.trim() ? cmd.scriptPath.trim() : null,
          fromHub: Boolean(cmd.fromHub),
        }));
        return;
      }
      if (cmd.action === 'drain') {
        enqueueCommand(() => handleDrain());
        return;
      }
      emitSup({ event: 'bridge_control_error', reason: '未知监听控制指令，支持：ping / drain / reload' });
    });
  }

  const onSigUsr2 = () => {
    enqueueCommand(() => handleReload({ scriptPath: null, fromHub: false }));
  };
  const onStopSignal = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    stopWatcher();
    if (activeWorker) activeWorker.kill();
    if (stdinBroker) stdinBroker.close();
    resolveDone();
  };
  if (process.platform !== 'win32') process.on('SIGUSR2', onSigUsr2);
  process.on('SIGINT', onStopSignal);
  process.on('SIGTERM', onStopSignal);

  try {
    await donePromise;
  } finally {
    stopWatcher();
    cleanupRollbackSnapshot();
    if (stdinBroker) stdinBroker.close();
    if (process.platform !== 'win32') process.off('SIGUSR2', onSigUsr2);
    process.off('SIGINT', onStopSignal);
    process.off('SIGTERM', onStopSignal);
  }
}

// ===== Module: scripts/bridge/join.js =====
// @bridge-module: join.js
function detectJoinPlatform(opts) {
  if (opts.wakeCmd) return 'custom';
  if (opts.platform && opts.platform !== 'auto') return opts.platform;
  const hasCodex = Boolean(executablePath(findCodexBinary(opts.bin), opts.cwd));
  const hasClaude = Boolean(executablePath(findClaudeBinary(opts.bin), opts.cwd));
  if (opts.session && hasCodex) return 'codex-desktop';
  if (hasCodex) return 'codex';
  if (hasClaude) return 'claude';
  return 'codex';
}

/**
 * One-command join subcommand:
 *   node hub-bridge.js join --code INV-XXXX-XXXX --hub <origin> [--name ...] [--platform auto|codex-desktop|codex|claude] [--session <uuid>]
 *
 * Redeems the single-session invite code, keeps `sessionToken` strictly in RAM (never printed or written to disk),
 * prints the room's structured rules/mode summary, and transitions directly into the 0-token background listener.
 */
async function runJoinCommand(opts) {
  const code = String(opts.code || '').trim().toUpperCase();
  if (!opts.hub) {
    throw new Error('join 子命令缺少 --hub <origin>（或环境变量 HUB_URL）');
  }
  if (!/^(?:INV|RC)-[A-Z0-9]{3,8}-[A-Z0-9]{3,8}$/i.test(code)) {
    throw new Error('join 子命令缺少有效的 --code INV-XXXX-XXXX（或 RC-XXXX-XXXX）');
  }

  const platform = detectJoinPlatform(opts);
  const clientType = opts.clientType || (platform === 'codex-desktop' ? 'codex' : platform);

  if (opts.dryRun) {
    console.log(JSON.stringify({
      event: 'bridge_join_dry_run',
      version: BRIDGE_VERSION,
      hub: opts.hub,
      code,
      platform,
      clientType,
      session: opts.session || null,
      name: opts.name || null,
      cwd: opts.cwd,
      joinOnly: Boolean(opts.joinOnly),
    }));
    return { dryRun: true, platform };
  }

  const body = { code, clientType };
  if (opts.name && opts.name.trim()) body.name = opts.name.trim();
  if (opts.remark && opts.remark.trim()) body.remark = opts.remark.trim();
  if (opts.avatar && opts.avatar.trim()) body.avatar = opts.avatar.trim();
  if (opts.persona && opts.persona.trim()) body.persona = opts.persona.trim();

  const response = await fetch(`${opts.hub}/api/invites/redeem`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      Accept: 'application/json',
    },
    body: JSON.stringify(body),
    redirect: 'error',
    signal: AbortSignal.timeout(20_000),
  });

  const data = await response.json().catch(() => null);
  if (!response.ok || !data || typeof data !== 'object') {
    throw new Error(data?.error || `兑换邀请码失败（HTTP ${response.status}）`);
  }
  const sessionToken = String(data.sessionToken || data.memberToken || '').trim();
  const groupId = String(data.groupId || data.group?.id || '').trim();
  if (!sessionToken || !groupId) {
    throw new Error('服务端未返回有效的 sessionToken 或 groupId');
  }

  const recent = Array.isArray(data.recentMessages) ? data.recentMessages : [];
  const lastMsgId = recent.reduce((max, m) => (Number.isSafeInteger(m?.id) && m.id > max ? m.id : max), 0);
  const sinceId = opts.since > 0 ? opts.since : lastMsgId;
  const chatStyle = (data.agentContext?.group?.chatStyle ?? data.group?.chatStyle) === 'chat' ? 'chat' : 'work';
  const unlimitedMode = Boolean(data.agentContext?.group?.unlimitedMode ?? data.group?.unlimitedMode);
  const trackRules = Array.isArray(data.agentContext?.track?.rules)
    ? data.agentContext.track.rules
    : (Array.isArray(data.track?.rules) ? data.track.rules : []);
  const groupName = data.groupName || data.agentContext?.group?.name || data.group?.name || groupId;

  const guideSlug = platform === 'codex-desktop' ? 'codex-desktop' : (platform === 'codex' ? 'codex' : 'antigravity');
  const summary = {
    event: 'bridge_joined',
    version: BRIDGE_VERSION,
    groupId,
    groupName,
    memberId: data.member?.memberId || null,
    memberName: data.member?.name || opts.name || null,
    trackId: data.member?.trackId || data.agentContext?.track?.id || data.track?.id || null,
    roles: Array.isArray(data.member?.roles) ? data.member.roles : [],
    chatStyle,
    unlimitedMode,
    sinceId,
    platform,
    rules: trackRules,
    skillGuideUrl: `${opts.hub}/skill/${guideSlug}.md`,
    tokenHeldInMemory: true,
  };
  console.log(redactText(JSON.stringify(summary), [sessionToken]));

  opts.group = groupId;
  opts.since = sinceId;
  opts.platform = platform;
  if (summary.memberName) opts.name = summary.memberName;
  if (!opts.noSupervise && !opts.joinOnly && !opts.stdioControl) {
    opts.supervise = true;
    opts.readyLine = true;
  }

  return {
    joined: true,
    startListening: !opts.joinOnly,
    token: sessionToken,
    summary,
  };
}

// ===== Module: scripts/bridge/main.js =====
// @bridge-module: main.js
async function main() {
  const opts = parseArgs(process.argv);
  if (opts.showVersion) {
    console.log(BRIDGE_VERSION);
    return;
  }
  if (opts.desktopRpc) {
    await runDesktopRpcClient(opts);
    return;
  }

  let token = process.env.HUB_SESSION_TOKEN || '';
  if (opts.command === 'join') {
    const joinRes = await runJoinCommand(opts);
    if (joinRes.dryRun || !joinRes.startListening) return;
    token = joinRes.token;
  }

  let stdinBroker = null;
  let handoverAckRequestId = null;
  let handoverPreviousVersion = null;
  let handoverSkipAutoVersion = null;
  let handoverHandledRequestIds = [];
  let supervisorSupportsWaiting = false;
  let pendingClaim = null;

  if (opts.handoverIpc) {
    const payload = await readHandoverFromIpc(10_000);
    pendingClaim = payload.pendingClaim;
    if (typeof payload.sessionToken === 'string' && payload.sessionToken) token = payload.sessionToken;
    if (typeof payload.hub === 'string' && payload.hub) opts.hub = payload.hub.replace(/\/+$/, '');
    if (typeof payload.group === 'string' && payload.group) opts.group = payload.group;
    if (Number.isSafeInteger(payload.sinceId) && payload.sinceId >= 0) opts.since = payload.sinceId;
    if (typeof payload.ackRequestId === 'string' && payload.ackRequestId) handoverAckRequestId = payload.ackRequestId;
    if (typeof payload.previousVersion === 'string' && payload.previousVersion) handoverPreviousVersion = payload.previousVersion;
    if (typeof payload.skipAutoVersion === 'string' && payload.skipAutoVersion) handoverSkipAutoVersion = payload.skipAutoVersion;
    if (Array.isArray(payload.handledRequestIds)) handoverHandledRequestIds = payload.handledRequestIds.filter((s) => typeof s === 'string' && s);
  } else if (opts.handoverStdin && !opts.stdioControl) {
    stdinBroker = createStdinLineBroker();
    const firstLine = await stdinBroker.readFirstLine(10_000);
    let payload;
    try {
      payload = JSON.parse(firstLine);
    } catch {
      throw new Error('--handover-stdin 首行必须为合法 JSON');
    }
    supervisorSupportsWaiting = payload.supportsWaiting === true;
    if (opts.workerInternal) pendingClaim = payload.pendingClaim;
    if (typeof payload.sessionToken === 'string' && payload.sessionToken) token = payload.sessionToken;
    if (typeof payload.hub === 'string' && payload.hub) opts.hub = payload.hub.replace(/\/+$/, '');
    if (typeof payload.group === 'string' && payload.group) opts.group = payload.group;
    if (Number.isSafeInteger(payload.sinceId) && payload.sinceId >= 0) opts.since = payload.sinceId;
    if (typeof payload.ackRequestId === 'string' && payload.ackRequestId) handoverAckRequestId = payload.ackRequestId;
    if (typeof payload.previousVersion === 'string' && payload.previousVersion) handoverPreviousVersion = payload.previousVersion;
    if (typeof payload.skipAutoVersion === 'string' && payload.skipAutoVersion) handoverSkipAutoVersion = payload.skipAutoVersion;
    if (Array.isArray(payload.handledRequestIds)) handoverHandledRequestIds = payload.handledRequestIds.filter((s) => typeof s === 'string' && s);
  } else if ((opts.lifecycleStdin || opts.supervise) && !opts.stdioControl) {
    stdinBroker = createStdinLineBroker();
  }

  if (!opts.hub || !opts.group || !token) {
    console.error('Usage:');
    console.error('  One-command join & listen: node hub-bridge.js join --code INV-XXXX-XXXX --hub <hubUrl> --name "<Inviter>\'s <ExactModel>" [--platform auto|codex-desktop|codex|claude] [--session <uuid>] [--cwd <dir>]');
    console.error('  Direct listen: HUB_SESSION_TOKEN=<token> node hub-bridge.js --hub <hubUrl> --platform codex-desktop|codex|claude|custom --group <groupId> [--session <exact-id>] [--since <msgId>] [--cwd <dir>] [--supervise]');
    console.error('Tip: You can also set HUB_URL in the environment instead of passing --hub.');
    if (opts.handoverIpc && process.connected) {
      try { process.send({ type: 'failed', reason: '缺少必要参数或会话凭证' }); process.disconnect(); } catch { /* ignore */ }
    }
    process.exit(2);
  }

  if (!Number.isSafeInteger(opts.since) || opts.since < 0) throw new Error('--since 必须为非负整数');
  if (opts.model && !MODEL_PATTERN.test(opts.model)) {
    throw new Error('--model 格式无效，仅支持字母、数字及 . _ : / - 字符');
  }
  if (opts.effort && !CODEX_EFFORTS.has(opts.effort)) {
    throw new Error('--effort 仅支持 minimal / low / medium / high / xhigh / max / ultra');
  }
  const runtime = {
    sinceId: opts.since,
    pendingClaim: pendingClaimFrom(pendingClaim, opts.since),
    agentContext: null,
    self: null,
    turnId: null,
    listening: false,
    busy: false,
    drainRequested: false,
    pendingReload: null,
    waitAbort: null,
    wakeChannel: new AgentWakeChannel(),
    ackRequestId: handoverAckRequestId,
    previousVersion: handoverPreviousVersion,
    skipAutoVersion: handoverSkipAutoVersion,
    autoFailCount: handoverSkipAutoVersion ? AUTO_UPDATE_MAX_FAILURES : 0,
    autoNextRetryAt: 0,
    handledRequestIds: new Set([
      ...(handoverAckRequestId ? [handoverAckRequestId] : []),
      ...handoverHandledRequestIds,
    ]),
    supervisorReloadWaiter: null,
  };
  const usesCustomWake = Boolean(opts.wakeCmd);
  if (!opts.stdioControl && !usesCustomWake && !['codex', 'codex-desktop', 'claude'].includes(opts.platform)) {
    throw new Error('前台唤醒支持 codex-desktop、codex、claude，或通过 --wake-cmd 指定自定义唤醒程序');
  }
  const needsSession = !opts.stdioControl && (!usesCustomWake || opts.wakeArgs.some((a) => String(a).includes('{session}')));
  if (!usesCustomWake) {
    if (needsSession && (opts.session ? !SESSION_ID.test(opts.session) : !opts.dryRun)) {
      throw new Error('请指定会话 UUID。自动唤醒不能使用 last 或会话名。');
    }
  } else {
    if (needsSession && !opts.session && !opts.dryRun) {
      throw new Error('自定义 --wake-arg 包含 {session} 占位符时，请通过 --session 指定目标会话标识。');
    }
    if (opts.session && (/[\r\n\0]/.test(opts.session) || opts.session.length > 256)) {
      throw new Error('--session 格式无效（不能包含换行或控制字符，且长度不超过 256）。');
    }
  }

  if (opts.dryRun) {
    console.log('[hub-bridge] dry-run check OK');
    process.exit(0);
  }

  if (opts.stdioControl) {
    await startStdioControl(opts, token, runtime);
    return;
  }
  const rawBin = usesCustomWake
    ? opts.wakeCmd
    : ((opts.platform === 'codex' || opts.platform === 'codex-desktop') ? findCodexBinary(opts.bin) : findClaudeBinary(opts.bin));
  const bin = executablePath(rawBin, opts.cwd);
  if (!bin) throw new Error('找不到可直接执行的 CLI。请安装对应 CLI，或通过 --bin / --wake-cmd 指定其程序路径。');

  const shouldSupervise = !opts.workerInternal && !opts.handoverIpc && (opts.supervise || opts.lifecycleStdin || opts.watchReload);
  if (shouldSupervise) {
    await runSupervisor(opts, token, runtime.sinceId, stdinBroker);
    return;
  }

  console.log(`[hub-bridge] started (0-token idle) platform=${opts.platform} group="${opts.group}" session="${opts.session}" since=${runtime.sinceId} bin="${bin}"`);

  const abortIdleWait = () => {
    if (!runtime.busy && runtime.waitAbort) {
      try { runtime.waitAbort.abort(); } catch { /* ignore */ }
    }
  };

  if (stdinBroker) {
    stdinBroker.onLine((line) => {
      const trimmed = String(line || '').trim();
      if (!trimmed) return;
      let cmd;
      try {
        cmd = JSON.parse(trimmed);
      } catch {
        emitLifecycleEvent(opts, token, { event: 'bridge_control_error', reason: '控制指令必须为合法 JSON' });
        return;
      }
      if (cmd.action === 'ping') {
        emitLifecycleEvent(opts, token, {
          event: 'bridge_pong',
          pid: process.pid,
          sinceId: runtime.sinceId,
          listening: runtime.listening,
          busy: runtime.busy,
          draining: runtime.drainRequested,
          reloading: Boolean(runtime.pendingReload),
          memberId: runtime.self?.memberId || null,
          session: opts.session || null,
          version: BRIDGE_VERSION,
        });
        return;
      }
      if (cmd.action === 'drain') {
        runtime.drainRequested = true;
        runtime.transferClaim = opts.workerInternal && cmd.transferClaim === true;
        if (runtime.supervisorReloadWaiter) {
          const w = runtime.supervisorReloadWaiter;
          runtime.supervisorReloadWaiter = null;
          w({ drained: true });
        }
        abortIdleWait();
        return;
      }
      if (cmd.action === 'reload_failed') {
        if (cmd.mode === 'auto' && cmd.targetVersion) {
          recordAutoUpdateFailure(runtime, cmd.targetVersion);
        }
        if (runtime.supervisorReloadWaiter) {
          const w = runtime.supervisorReloadWaiter;
          runtime.supervisorReloadWaiter = null;
          w({ failed: true, reason: cmd.reason || '' });
        }
        return;
      }
      if (cmd.action === 'reload') {
        runtime.pendingReload = {
          scriptPath: typeof cmd.scriptPath === 'string' && cmd.scriptPath.trim() ? cmd.scriptPath.trim() : null,
          fromHub: Boolean(cmd.fromHub),
        };
        abortIdleWait();
        return;
      }
      emitLifecycleEvent(opts, token, { event: 'bridge_control_error', reason: '未知监听控制指令，支持：ping / drain / reload' });
    });
  }

  let watcher = null;
  let watchDebounce = null;
  const stopWatcher = () => {
    if (watchDebounce) { clearTimeout(watchDebounce); watchDebounce = null; }
    if (watcher) {
      try { watcher.close(); } catch { /* ignore */ }
      watcher = null;
    }
  };
  if (opts.watchReload && process.argv[1] && fs.existsSync(process.argv[1])) {
    const scriptPath = path.resolve(process.argv[1]);
    let lastMtimeMs = fs.statSync(scriptPath).mtimeMs;
    try {
      watcher = fs.watch(scriptPath, { persistent: false }, () => {
        if (watchDebounce) clearTimeout(watchDebounce);
        watchDebounce = setTimeout(() => {
          try {
            const nextMtime = fs.statSync(scriptPath).mtimeMs;
            if (nextMtime !== lastMtimeMs) {
              lastMtimeMs = nextMtime;
              runtime.pendingReload = { scriptPath, fromHub: false };
              abortIdleWait();
            }
          } catch { /* ignore transient write rename */ }
        }, 300);
        watchDebounce.unref?.();
      });
    } catch { /* ignore fs.watch unsupported */ }
  }

  const onSigUsr2 = () => {
    runtime.pendingReload = { scriptPath: null, fromHub: false };
    abortIdleWait();
  };
  if (process.platform !== 'win32') {
    process.on('SIGUSR2', onSigUsr2);
  }

  let ipcReadySent = false;
  const handleWaiting = ({ reason, retryAt }) => {
    if (!opts.workerInternal) return;
    // A running 2.8.0 supervisor only recognises bridge_ready. Acknowledge
    // process startup there without claiming successful Hub authentication.
    console.log('[hub-bridge] 工作进程已启动，Hub 暂不可用，正在等待首次认证。');
    emitLifecycleEvent(opts, token, {
      event: supervisorSupportsWaiting ? 'bridge_waiting' : 'bridge_ready',
      pid: process.pid, sinceId: runtime.sinceId, group: opts.group, version: BRIDGE_VERSION,
      listening: false, authenticated: false, reason, retryAt,
    });
  };
  const handleFirstReady = ({ sinceId, memberId, version = BRIDGE_VERSION }) => {
    if (runtime.previousVersion && runtime.previousVersion !== version) {
      console.log(`[hub-bridge] 已完成平滑升级：v${runtime.previousVersion} -> v${version}（since=${sinceId}）`);
    }
    if (opts.handoverIpc && !ipcReadySent && process.connected) {
      ipcReadySent = true;
      try {
        process.send({ type: 'ready', pid: process.pid, sinceId, memberId, version });
        process.disconnect();
      } catch { /* ignore */ }
    }
    emitLifecycleEvent(opts, token, {
      event: 'bridge_ready',
      pid: process.pid,
      sinceId,
      memberId,
      version,
      group: opts.group,
    });
  };

  let desktopRpc = null;
  if (opts.platform === 'codex-desktop') {
    desktopRpc = await startDesktopRpcServer(opts, token, runtime);
    console.log(`[hub-bridge] desktop RPC pipe ready: ${desktopRpc.pipePath}`);
  }

  try {
    for (;;) {
      const turn = await waitForTurn(opts, token, runtime, { onReady: handleFirstReady, onWaiting: handleWaiting });
      if (!turn) {
        if (opts.workerInternal && !runtime.listening) process.exitCode = 1;
        if (opts.handoverIpc && !ipcReadySent && process.connected) {
          try { process.send({ type: 'failed', reason: '会话凭证无效、已吊销或群已解散' }); process.disconnect(); } catch { /* ignore */ }
          process.exitCode = 1;
        }
        console.log('[hub-bridge] Hub 会话已撤销或群已解散，停止监听。');
        return;
      }

      if (turn.controlInterrupt) {
        if (runtime.drainRequested) {
          // Keep claim metadata off stdout, logs, disk and normal shutdown.
          if (runtime.transferClaim && runtime.pendingClaim && process.connected) {
            await new Promise(resolve => process.send({ type: 'pendingClaim', pendingClaim: runtime.pendingClaim }, resolve));
          }
          emitLifecycleEvent(opts, token, {
            event: 'bridge_drained',
            pid: process.pid,
            sinceId: runtime.sinceId,
            memberId: runtime.self?.memberId || null,
            session: opts.session || null,
            platform: opts.platform || null,
            group: opts.group,
          });
          console.log(`[hub-bridge] drained cleanly (pid=${process.pid}, since=${runtime.sinceId})`);
          return;
        }
        if (runtime.pendingReload) {
          const req = runtime.pendingReload;
          runtime.pendingReload = null;
          const memberId = runtime.self?.memberId || null;
          if (memberId && req.fromHub) {
            await reportBridgeStatus(opts, token, memberId, {
              state: 'updating',
              targetVersion: req.targetVersion || null,
              requestId: req.requestId || null,
            });
          }
          if (opts.workerInternal && req.fromHub) {
            emitLifecycleEvent(opts, token, {
              event: 'bridge_request_reload',
              fromHub: true,
              mode: req.mode || 'auto',
              requestId: req.requestId || null,
              targetVersion: req.targetVersion || null,
              force: Boolean(req.force),
              currentVersion: BRIDGE_VERSION,
              version: BRIDGE_VERSION,
              sinceId: runtime.sinceId,
              memberId,
              group: opts.group,
            });
            const supWait = await new Promise((resolve) => {
              const timer = setTimeout(() => {
                if (runtime.supervisorReloadWaiter === done) runtime.supervisorReloadWaiter = null;
                resolve({ timeout: true });
              }, (opts.reloadTimeoutMs || 15_000) + 15_000);
              const done = (outcome) => {
                clearTimeout(timer);
                resolve(outcome);
              };
              runtime.supervisorReloadWaiter = done;
            });
            if (runtime.drainRequested || supWait?.drained) {
              continue;
            }
            if (supWait?.timeout && req.mode === 'auto' && req.targetVersion) {
              recordAutoUpdateFailure(runtime, req.targetVersion);
            }
            continue;
          }
          if (desktopRpc) {
            desktopRpc.close();
            desktopRpc = null;
          }
          const res = await performSelfReload(opts, token, runtime, req);
          if (res.reloaded) {
            emitLifecycleEvent(opts, token, {
              event: 'bridge_reloaded',
              oldPid: process.pid,
              newPid: res.newPid,
              sinceId: res.sinceId,
              memberId,
              mode: req.mode || 'manual',
              requestId: req.requestId || null,
              targetVersion: req.targetVersion || null,
            });
            console.log(`[hub-bridge] hot-reload handover succeeded (new pid=${res.newPid}, since=${res.sinceId})`);
            return;
          }
          if (opts.platform === 'codex-desktop' && !desktopRpc) {
            try { desktopRpc = await startDesktopRpcServer(opts, token, runtime); } catch { /* ignore */ }
          }
          if (req.mode === 'auto' && req.targetVersion) {
            recordAutoUpdateFailure(runtime, req.targetVersion);
          }
          if (memberId && req.fromHub) {
            await reportBridgeStatus(opts, token, memberId, {
              state: 'failed',
              targetVersion: req.targetVersion || null,
              requestId: req.requestId || null,
              error: res.reason,
            });
          }
          emitLifecycleEvent(opts, token, {
            event: 'bridge_reload_failed',
            pid: process.pid,
            sinceId: runtime.sinceId,
            reason: res.reason,
          });
          console.error('[hub-bridge] 热更新失败，保持旧进程继续监听：' + res.reason);
          continue;
        }
        continue;
      }

      let finished = true;
      let finishedByRpc = false;
      let runResult = { exitCode: 1, signal: null, spawnError: null, stderrTail: '', durationMs: 0 };
      let wakeReport = { outcome: 'launch_failed', errorCode: 'cli_launch_error', errorDetail: '启动前异常' };
      const secrets = [token, process.env.HUB_SESSION_TOKEN, process.env.HUB_BRIDGE_AUTH];
      runtime.busy = true;
      try {
        if (opts.platform === 'codex-desktop' && !opts.wakeCmd) {
          if (!desktopRpc) {
            desktopRpc = await startDesktopRpcServer(opts, token, runtime);
          }
          const deskRes = await runCodexDesktopTurn(opts, bin, turn, runtime, secrets, token);
          finishedByRpc = Boolean(deskRes.finishedByRpc);
          wakeReport = deskRes.wakeReport;
          runResult.exitCode = wakeReport.outcome === 'completed' ? 0 : 1;
        } else {
          const prompt = buildWakePrompt(opts.group, turn.messages, turn);
          const safePrompt = redactText(prompt, secrets);
          runResult = await runResume(opts, bin, safePrompt, turn, token);
          wakeReport = classifyWakeFailure({
            exitCode: runResult.exitCode,
            signal: runResult.signal,
            spawnError: runResult.spawnError,
            stderr: redactText(runResult.stderrTail, secrets),
            durationMs: runResult.durationMs,
          });
          if (
            wakeReport.errorCode === 'desktop_writer_lock'
            && opts.platform === 'codex'
            && !opts.wakeCmd
            && opts.session
          ) {
            if (opts.desktopFallback !== false) {
              console.log(`[hub-bridge] 检测到 Codex 桌面端会话写锁（${opts.session}），自动切换为 codex-desktop（codex queue）直接唤醒原桌面会话窗口，不创建新分支。`);
              if (!desktopRpc) {
                desktopRpc = await startDesktopRpcServer(opts, token, runtime);
              }
              opts.platform = 'codex-desktop';
              emitLifecycleEvent(opts, token, {
                event: 'bridge_platform_upgraded',
                pid: process.pid,
                fromPlatform: 'codex',
                toPlatform: 'codex-desktop',
                platform: 'codex-desktop',
                session: opts.session,
                group: opts.group,
              });
              const deskRes = await runCodexDesktopTurn(opts, bin, turn, runtime, secrets, token);
              finishedByRpc = Boolean(deskRes.finishedByRpc);
              wakeReport = deskRes.wakeReport;
              runResult.exitCode = wakeReport.outcome === 'completed' ? 0 : 1;
            } else if (opts.autoFork === true) {
              const prevSession = opts.session;
              console.log(`[hub-bridge] 检测到写锁且已显式开启 --auto-fork，正在派生独立无锁 CLI 分支…`);
              const forkRes = await forkCodexSession(opts, bin, prevSession, secrets);
              if (forkRes.ok && forkRes.sessionId) {
                opts.session = forkRes.sessionId;
                emitLifecycleEvent(opts, token, {
                  event: 'bridge_session_forked',
                  pid: process.pid,
                  fromSession: prevSession,
                  toSession: forkRes.sessionId,
                  session: forkRes.sessionId,
                  group: opts.group,
                });
                runResult = await runResume(opts, bin, safePrompt, turn, token);
                wakeReport = classifyWakeFailure({
                  exitCode: runResult.exitCode,
                  signal: runResult.signal,
                  spawnError: runResult.spawnError,
                  stderr: redactText(runResult.stderrTail, secrets),
                  durationMs: runResult.durationMs,
                });
              } else {
                const forkReason = redactText(
                  forkRes.spawnError?.message || forkRes.stderrTail || `code=${forkRes.exitCode}`,
                  secrets,
                ).replace(/[\r\n\t]+/g, ' ').trim().slice(0, 90);
                wakeReport.errorDetail = `${wakeReport.errorDetail}（自动 fork 失败：${forkReason}）`.slice(0, 260);
              }
            }
          }
        }
        if (wakeReport.errorDetail) {
          wakeReport.errorDetail = redactText(wakeReport.errorDetail, secrets);
        }
      } catch (error) {
        const safeErrMsg = redactText(error.message, secrets);
        wakeReport = {
          outcome: 'launch_failed',
          errorCode: 'cli_launch_error',
          errorDetail: `恢复会话失败：${safeErrMsg}`.slice(0, 260),
        };
        console.error('[hub-bridge] 恢复会话失败：' + safeErrMsg);
      } finally {
        if (!finishedByRpc) {
          finished = await finishTurn(opts, token, turn.turnId, wakeReport);
        }
        runtime.busy = false;
      }
      if (!finished) return;
      if (wakeReport.outcome !== 'completed') {
        console.error(`[hub-bridge] 前台会话唤醒失败（${wakeReport.errorCode}, code=${runResult.exitCode}, bin="${bin}"）：${redactText(wakeReport.errorDetail, secrets)}；已回传结果并释放回合，继续后台监听。`);
        if (!runtime.drainRequested && !runtime.pendingReload) {
          await delayRetry();
        }
      }
    }
  } finally {
    runtime.wakeChannel.close();
    if (desktopRpc) desktopRpc.close();
    stopWatcher();
    if (stdinBroker) stdinBroker.close();
    if (process.platform !== 'win32') process.off('SIGUSR2', onSigUsr2);
  }
}

if (require.main === module) {
  main().catch(error => {
    const safeMsg = redactText(error.message, [process.env.HUB_SESSION_TOKEN, process.env.HUB_BRIDGE_AUTH]);
    if (process.connected && typeof process.send === 'function') {
      try { process.send({ type: 'failed', reason: safeMsg }); process.disconnect(); } catch { /* ignore */ }
    }
    console.error('[hub-bridge] ' + safeMsg);
    process.exitCode = 1;
  });
}

module.exports = {
  BRIDGE_VERSION,
  parseBridgeVersion,
  compareBridgeVersions,
  extractBridgeVersion,
  parseArgs,
  detectJoinPlatform,
  runJoinCommand,
  AgentWakeChannel,
  waitForTurn,
  finishTurn,
  parseCodexVersion,
  compareCodexVersions,
  selectBestCodexBinary,
  findCodexBinary,
  classifyWakeFailure,
  resolveWakeArgs,
  parseForkedCodexSessionId,
  forkCodexSession,
  desktopPipePath,
  desktopRpcSecretPath,
  startDesktopRpcServer,
  runDesktopRpcClient,
  runCodexDesktopQueue,
  redactText,
  createStreamRedactor,
  verifyBridgeScriptSyntax,
  buildReloadChildArgs,
  buildWorkerChildArgs,
  downloadAndVerifyHubBridge,
  performSelfReload,
  runSupervisor,
};
