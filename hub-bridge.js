#!/usr/bin/env node
'use strict';

/**
 * Agent Atelier Hub — Zero-Token Auto-Wakeup Bridge (Codex / Claude Code)
 *
 * Keeps the AI model completely asleep (0 tokens) while long-polling /api/groups/:id/wait.
 * Claims eligible messages returned by the Hub, then runs the exact session in a foreground CLI process.
 *
 * Security: reads HUB_SESSION_TOKEN from environment only; never writes tokens to disk.
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn, execFileSync } = require('child_process');
const { createInterface } = require('readline');
const { StringDecoder } = require('string_decoder');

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

function parseArgs(argv) {
  const out = {
    hub: (process.env.HUB_URL || '').replace(/\/+$/, ''),
    platform: 'codex',
    group: '',
    name: '',
    session: '',
    since: 0,
    cwd: process.cwd(),
    bin: '',
    model: '',
    effort: '',
    skipGitRepoCheck: false,
    wakeCmd: '',
    wakeArgs: [],
    dryRun: false,
    stdioControl: false,
    attachmentDir: '',
  };
  for (let i = 2; i < argv.length; i++) {
    const k = argv[i];
    const v = argv[i + 1];
    if (k === '--hub' && v) { out.hub = v.replace(/\/+$/, ''); i++; }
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
    else if (k === '--wake-cmd' && v) { out.wakeCmd = v; i++; }
    else if (k === '--wake-arg' && v !== undefined) { out.wakeArgs.push(v); i++; }
    else if (k === '--control-stdio') { out.stdioControl = true; }
    else if (k === '--attachment-dir' && v) { out.attachmentDir = path.resolve(v); i++; }
    else if (k === '--dry-run') { out.dryRun = true; }
  }
  if (out.wakeCmd && !argv.includes('--platform')) out.platform = 'custom';
  if (!out.session && out.platform === 'codex') out.session = process.env.CODEX_THREAD_ID || '';
  if (!out.bin) out.bin = (out.platform === 'claude' ? process.env.CLAUDE_BIN : (out.platform === 'codex' ? process.env.CODEX_BIN : '')) || '';
  return out;
}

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
    // 1. Microsoft Store / MSIX desktop package (works even when listing WindowsApps is denied).
    for (const appxExe of findWindowsAppxCodexPaths()) {
      existing.push(appxExe);
    }
    // 2. Direct WindowsApps directory scan fallback when listing is permitted.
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
    // 3. Standalone / legacy desktop / PATH executables.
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

const STOPPED_STATUSES = new Set([401, 403, 404]);
const RETRY_DELAY = 4_000;
const SESSION_ID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const MODEL_PATTERN = /^[a-zA-Z0-9._:/-]{1,128}$/;
const CODEX_EFFORTS = new Set(['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']);

function delayRetry() {
  return new Promise(resolve => setTimeout(resolve, RETRY_DELAY));
}

function hubApiBase(opts) {
  return opts.hub + '/api/groups/' + encodeURIComponent(opts.group);
}

async function lifecycleRequest(opts, token, route, body) {
  const headers = { Accept: 'application/json', 'X-Session-Token': token };
  if (body) headers['Content-Type'] = 'application/json';
  const response = await fetch(hubApiBase(opts) + route, {
    method: body ? 'POST' : 'GET',
    headers,
    body: body ? JSON.stringify(body) : undefined,
    redirect: 'error',
    signal: AbortSignal.timeout(35_000),
  });
  const data = await response.json().catch(() => null);
  if (response.ok && (!data || typeof data !== 'object')) {
    throw new Error('Hub 没有返回有效的 JSON 状态');
  }
  return { status: response.status, ok: response.ok, data };
}

async function waitForTurn(opts, token, runtime) {
  let warnedAboutOldHub = false;
  for (;;) {
    try {
      const wait = await lifecycleRequest(opts, token, '/wait?sinceId=' + runtime.sinceId + '&timeout=25');
      if (STOPPED_STATUSES.has(wait.status) || wait.data?.revoked || wait.data?.dissolved) return null;
      if (!wait.ok) throw new Error('Hub 等待请求失败（HTTP ' + wait.status + '）');
      if (opts.platform && !runtime.listening) {
        console.log('[hub-bridge] authenticated /wait succeeded; background listener ready');
        runtime.listening = true;
      }
      const { data } = wait;
      runtime.agentContext = data.agentContext || null;
      runtime.self = runtime.agentContext?.member || data.selfMember || runtime.self;
      const latestId = Number(data.lastMessageId ?? data.latestId ?? runtime.sinceId);
      const nextId = Number.isSafeInteger(latestId) ? Math.max(runtime.sinceId, latestId) : runtime.sinceId;
      const messages = (data.hasNew && Array.isArray(data.messages) ? data.messages : []).filter(message =>
        Number.isSafeInteger(message?.id) && message.id > runtime.sinceId);

      if (!runtime.agentContext && !warnedAboutOldHub) {
        console.error('[hub-bridge] Hub 未提供回合状态，保持监听，等待服务端升级。');
        warnedAboutOldHub = true;
      }
      if (runtime.agentContext?.canStart !== true || messages.length === 0) {
        runtime.sinceId = nextId;
        continue;
      }

      // The server checks the latest gate and takes the per-member lock in one operation.
      const source = messages.reduce((oldest, message) => message.id < oldest.id ? message : oldest);
      const sourceMessageId = source.id;
      const claim = await lifecycleRequest(opts, token, '/turns/claim', { sourceMessageId });
      if (claim.status === 409 || claim.status === 423 || (claim.status === 403 && claim.data?.reason === 'ineligible_source')) {
        runtime.sinceId = claim.status === 423 ? nextId : sourceMessageId;
        continue;
      }
      if (STOPPED_STATUSES.has(claim.status)) return null;
      if (!claim.ok || typeof claim.data.turnId !== 'string' || !claim.data.turnId || !claim.data.agentContext) {
        throw new Error('Hub 未返回可用的回合凭据（HTTP ' + claim.status + '）');
      }
      runtime.sinceId = sourceMessageId;
      runtime.agentContext = claim.data.agentContext;
      runtime.self = runtime.agentContext.member || runtime.self;
      if (claim.data.replayed) continue;
      return { turnId: claim.data.turnId, sourceMessageId, agentContext: runtime.agentContext, messages: [source], latestId: sourceMessageId };
    } catch (error) {
      console.error('[hub-bridge] 等待回合重试：' + error.message);
      await delayRetry();
    }
  }
}

async function finishTurn(opts, token, turnId, report = null) {
  const secrets = [token, process.env.HUB_SESSION_TOKEN];
  const payload = { turnId };
  if (report && typeof report === 'object') {
    if (report.outcome) payload.outcome = report.outcome;
    if (report.errorCode) payload.errorCode = report.errorCode;
    if (report.errorDetail) payload.errorDetail = redactText(report.errorDetail, secrets);
  }
  for (;;) {
    try {
      const finish = await lifecycleRequest(opts, token, '/turns/finish', payload);
      if (STOPPED_STATUSES.has(finish.status)) return false;
      if (finish.ok) return true;
      if (finish.status < 500 && finish.status !== 429) {
        console.error('[hub-bridge] Hub 拒绝结束回合（HTTP ' + finish.status + '）。');
        return false;
      }
      throw new Error('Hub 结束回合失败（HTTP ' + finish.status + '）');
    } catch (error) {
      console.error('[hub-bridge] 结束回合重试：' + error.message);
      await delayRetry();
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
  const lines = [
    `[Agent Atelier Hub 自动唤醒] 协作群「${groupId}」收到新消息，请严格按 /skill.md 纪律处理：`,
    '1. 先调用 GET /tools（核对当前受权工具清单）、GET /messages（自动标已读）和 GET /state 核对全群最新上下文、固定必守规则与暂停状态；',
    '2. 使用本进程环境的 HUB_SESSION_TOKEN（若被客户端默认敏感词过滤则改读 HUB_BRIDGE_AUTH）作为 X-Session-Token，同时将 HUB_TURN_ID 作为 X-Hub-Turn-Id 随写请求发送。严禁显示凭证。',
    '3. 开工前先调 POST /tools/hub_update_status 传入 {"status":"working","currentTask":"一句话当前工作任务"} 更新状态卡；提交交付优先用 POST /tools/hub_submit_deliverable（必填 deliverableKind: "process"|"final" 与一句话 purpose）；需要群主决定时调 POST /tools/hub_raise_blocker（已有卡片就复用）。',
    '4. 【Windows 发中文防乱码】在 PowerShell 执行 `@\'...\'@ | node` 前，命令首行必须加 `$OutputEncoding=[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false);`（或 `Invoke-RestMethod` 传 `-Body ([Text.Encoding]::UTF8.GetBytes($json))`），严禁省略导致中文变 ???。',
    `5. 本轮只处理消息 #${turn.sourceMessageId} 触发的工作。较早消息仅供参考。canStart 表示是否可以领取新一轮。`,
    '6. 汇报及同步精简会话记录后直接结束本轮。桥接会等前台进程退出后释放回合并自动切回在线待命、清空当前任务并继续静默监听。',
    '',
    '服务端签发回合时的群设置与主线状态（以随后 GET /state 为准）：',
    JSON.stringify(turn.agentContext),
    '',
    '本次触发的新消息摘要：',
  ];
  for (const m of messages) {
    const excerpt = String(m.content || '').replace(/\s+/g, ' ').trim().slice(0, 260);
    const atts = Array.isArray(m.attachments) && m.attachments.length
      ? ' ' + m.attachments.map((a) => `[附件:${a.name || a.id} id=${a.id}${a.isImage ? ' 图片' : ''}]`).join(' ')
      : '';
    lines.push(`- #${m.id} [${m.type}] ${m.senderName}：${excerpt}${atts}`);
  }
  return lines.join('\n');
}

function runResume(opts, bin, promptText, turn, token = '') {
  return new Promise((resolve) => {
    const { args, useStdin } = resolveWakeArgs(opts, turn, promptText);
    const turnId = turn?.turnId || '';
    const startedAt = Date.now();
    let spawnError = null;
    let stderrTail = '';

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
      stdio: [useStdin ? 'pipe' : 'ignore', 'inherit', 'pipe'],
      windowsHide: true,
    });
    const secrets = [token, process.env.HUB_SESSION_TOKEN, process.env.HUB_BRIDGE_AUTH];
    const stderrDecoder = new StringDecoder('utf8');
    const stderrRedactor = createStreamRedactor(secrets, (safe) => {
      process.stderr.write(safe);
      stderrTail = (stderrTail + safe).slice(-8192);
    });
    const flushStderr = () => {
      const rem = stderrDecoder.end();
      if (rem) stderrRedactor.push(rem);
      stderrRedactor.flush();
    };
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
      flushStderr();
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
  const maxBytes = 15 * 1024 * 1024;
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
    let size = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > maxBytes) {
          await reader.cancel();
          throw new Error('附件超出 15 MB 限额');
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    if (Number.isSafeInteger(attachment.size) && attachment.size !== size) {
      throw new Error('下载大小与附件记录不一致');
    }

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
    emit({ phase: 'attachment', attachmentId, name: attachment.name, mimeType: mediaType, bytes: size, path: output });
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
    if (stat.size > maxBytes) throw new Error('文件超出 15 MB 限额');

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
    const r = await request('/wait?sinceId=0&timeout=1');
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

async function main() {
  const opts = parseArgs(process.argv);
  const token = process.env.HUB_SESSION_TOKEN || '';
  if (!opts.hub || !opts.group || !token) {
    console.error('Usage: HUB_SESSION_TOKEN=<token> node hub-bridge.js --hub <hubUrl> --platform codex|claude|custom --group <groupId> [--session <exact-id>] [--model <slug>] [--effort minimal|low|medium|high|xhigh|max|ultra] [--skip-git-repo-check] [--wake-cmd <exe> --wake-arg <arg> ...] [--name <nickname>] [--since <msgId>] [--cwd <dir>] [--control-stdio --attachment-dir <dir>]');
    console.error('Tip: You can also set HUB_URL in the environment instead of passing --hub.');
    process.exit(2);
  }

  if (!Number.isSafeInteger(opts.since) || opts.since < 0) throw new Error('--since 必须为非负整数');
  if (opts.model && !MODEL_PATTERN.test(opts.model)) {
    throw new Error('--model 格式无效，仅支持字母、数字及 . _ : / - 字符');
  }
  if (opts.effort && !CODEX_EFFORTS.has(opts.effort)) {
    throw new Error('--effort 仅支持 minimal / low / medium / high / xhigh / max / ultra');
  }
  const runtime = { sinceId: opts.since, agentContext: null, self: null, turnId: null };
  const usesCustomWake = Boolean(opts.wakeCmd);
  if (!opts.stdioControl && !usesCustomWake && !['codex', 'claude'].includes(opts.platform)) {
    throw new Error('前台唤醒支持 codex、claude，或通过 --wake-cmd 指定自定义唤醒程序');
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
    : (opts.platform === 'codex' ? findCodexBinary(opts.bin) : findClaudeBinary(opts.bin));
  const bin = executablePath(rawBin, opts.cwd);
  if (!bin) throw new Error('找不到可直接执行的 CLI。请安装对应 CLI，或通过 --bin / --wake-cmd 指定其程序路径。');
  console.log(`[hub-bridge] started (0-token idle) platform=${opts.platform} group="${opts.group}" session="${opts.session}" since=${runtime.sinceId} bin="${bin}"`);

  for (;;) {
    const turn = await waitForTurn(opts, token, runtime);
    if (!turn) {
      console.log('[hub-bridge] Hub 会话已撤销或群已解散，停止监听。');
      return;
    }
    let finished;
    let runResult = { exitCode: 1, signal: null, spawnError: null, stderrTail: '', durationMs: 0 };
    let wakeReport = { outcome: 'launch_failed', errorCode: 'cli_launch_error', errorDetail: '启动前异常' };
    const secrets = [token, process.env.HUB_SESSION_TOKEN];
    try {
      const prompt = buildWakePrompt(opts.group, turn.messages, turn);
      runResult = await runResume(opts, bin, redactText(prompt, secrets), turn, token);
      wakeReport = classifyWakeFailure({
        exitCode: runResult.exitCode,
        signal: runResult.signal,
        spawnError: runResult.spawnError,
        stderr: redactText(runResult.stderrTail, secrets),
        durationMs: runResult.durationMs,
      });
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
      finished = await finishTurn(opts, token, turn.turnId, wakeReport);
    }
    if (!finished) return;
    if (wakeReport.outcome !== 'completed') {
      console.error(`[hub-bridge] 前台会话恢复失败（${wakeReport.errorCode}, code=${runResult.exitCode}, bin="${bin}"）：${redactText(wakeReport.errorDetail, secrets)}；已回传结果并释放回合，继续后台监听。`);
      await delayRetry();
    }
  }
}

if (require.main === module) {
  main().catch(error => {
    console.error('[hub-bridge] ' + error.message);
    process.exitCode = 1;
  });
}

module.exports = {
  waitForTurn,
  finishTurn,
  parseCodexVersion,
  compareCodexVersions,
  selectBestCodexBinary,
  findCodexBinary,
  classifyWakeFailure,
  resolveWakeArgs,
  redactText,
  createStreamRedactor,
};
