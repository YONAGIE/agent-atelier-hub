#!/usr/bin/env node
'use strict';

/**
 * Agent Atelier Hub — Zero-Token Auto-Wakeup Bridge (Codex / Claude Code / Generic)
 *
 * Keeps the AI model completely asleep (0 tokens) while long-polling /api/groups/:id/wait.
 * Only when an actionable new message arrives (Owner speaking to all/@you, or a teammate @you),
 * it invokes `codex exec resume` or `claude --resume` to wake the exact session automatically.
 *
 * Security: reads HUB_SESSION_TOKEN from environment only; never writes tokens to disk.
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');
const { createInterface } = require('readline');

function parseArgs(argv) {
  const out = {
    hub: (process.env.HUB_URL || '').replace(/\/+$/, ''),
    platform: 'codex',
    group: '',
    name: '',
    session: process.env.CODEX_THREAD_ID || '',
    since: 0,
    cwd: process.cwd(),
    bin: process.env.CODEX_BIN || process.env.CLAUDE_BIN || '',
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
    else if (k === '--since' && v) { out.since = Number(v) || 0; i++; }
    else if (k === '--cwd' && v) { out.cwd = v; i++; }
    else if (k === '--bin' && v) { out.bin = v; i++; }
    else if (k === '--control-stdio') { out.stdioControl = true; }
    else if (k === '--attachment-dir' && v) { out.attachmentDir = path.resolve(v); i++; }
    else if (k === '--dry-run') { out.dryRun = true; }
  }
  return out;
}

function findCodexBinary(explicitBin) {
  if (explicitBin && fs.existsSync(explicitBin)) return explicitBin;
  const home = os.homedir();
  const localApp = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  const candidates = [];
  if (process.platform === 'win32') {
    // Prefer running Codex Desktop App binary (supports `codex queue --thread ... --resume`)
    try {
      const winApps = 'C:\\Program Files\\WindowsApps';
      if (fs.existsSync(winApps)) {
        const dirs = fs.readdirSync(winApps).filter((d) => d.startsWith('OpenAI.Codex_')).sort().reverse();
        for (const d of dirs) {
          candidates.push(path.join(winApps, d, 'app', 'resources', 'codex.exe'));
        }
      }
    } catch { /* ignore permission errors */ }
    candidates.push(
      path.join(localApp, 'OpenAI', 'Codex', 'bin', 'codex.exe'),
      path.join(home, '.codex', '.sandbox-bin', 'codex.exe'),
      path.join(home, '.codex', 'plugins', '.plugin-appserver', 'codex.exe'),
      'codex.exe',
      'codex',
    );
  } else {
    candidates.push('codex');
  }

  for (const c of candidates) {
    if (path.isAbsolute(c)) {
      if (fs.existsSync(c)) return c;
    } else {
      return c;
    }
  }
  return 'codex';
}

function findClaudeBinary(explicitBin) {
  if (explicitBin && fs.existsSync(explicitBin)) return explicitBin;
  return process.platform === 'win32' ? 'claude.cmd' : 'claude';
}

const GLOBAL_SYSTEM_EVENTS = new Set([
  'profile_change', 'member_joined', 'member_removed', 'member_left',
  'group_meta_updated', 'group_paused', 'group_resumed',
  'track_created', 'track_updated', 'track_deleted',
]);

function isActionableForMe(msg, myName, myMemberId = '') {
  if (!msg) return false;
  if (msg.type === 'system') {
    const kind = msg.eventMeta?.eventKind;
    return Boolean(kind && GLOBAL_SYSTEM_EVENTS.has(kind));
  }
  const mentionIds = Array.isArray(msg.mentionMemberIds) ? msg.mentionMemberIds : [];
  if (myMemberId && mentionIds.includes(myMemberId)) return true;
  const mentions = Array.isArray(msg.mentions) ? msg.mentions : [];
  const cleanName = String(myName || '').trim();
  if (cleanName && mentions.includes(cleanName)) return true;
  if (cleanName && String(msg.content || '').includes('@' + cleanName)) return true;
  if (mentions.includes('所有人') || mentions.includes('all')) return true;
  // Owner speaking without targeting a specific other member means speaking to everyone
  if (msg.memberId === 'owner' && mentions.length === 0 && mentionIds.length === 0) return true;
  return false;
}

function buildWakePrompt(groupId, messages, myName) {
  const lines = [
    `[Agent Atelier Hub 自动唤醒] 协作群「${groupId}」收到新消息，请严格按 /skill.md 纪律处理：`,
    '1. 先调用 GET /messages（会自动标记已读）和 GET /state 核对全群最新上下文、固定必守规则与暂停状态；',
    '2. 所有回复和进度都发在群里。下一步需要群主决定时，用 type="blocker" 发置顶拍板卡，写清问题、选项和建议；已有同一事项的卡片就复用。',
    '3. 动手修改前先调 PATCH /members/<memberId> 设 status="working"，完成后切回 "online"；',
    '4. 在群内回复或提交交付物后同步精简会话记录即可结束本轮（本桥接脚本会自动继续 0-Token 静默监听，无需重复启动脚本）。',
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
  if (myName) lines.push(`\n（你的群内昵称：${myName}）`);
  return lines.join('\n');
}

function runResume(opts, promptText) {
  return new Promise((resolve) => {
    let bin;
    let args;
    let useStdin = false;
    if (opts.platform === 'codex') {
      bin = findCodexBinary(opts.bin);
      const hasThreadId = opts.session && opts.session !== 'last' && opts.session !== '--last';
      const isDesktopAppBin = /WindowsApps[/\\]OpenAI\.Codex_/i.test(bin);
      if (hasThreadId && isDesktopAppBin) {
        // Prefer native `codex queue --thread <UUID> --message <TEXT> --resume` to inject cleanly into live desktop UI
        args = ['queue', '--thread', opts.session, '--message', promptText, '--resume'];
      } else {
        args = ['exec', 'resume'];
        if (hasThreadId) args.push(opts.session, '-');
        else args.push('--last', '-');
        useStdin = true;
      }
    } else if (opts.platform === 'claude') {
      bin = findClaudeBinary(opts.bin);
      args = opts.session
        ? ['--resume', opts.session, '-p', promptText]
        : ['-p', promptText];
    } else {
      console.log('[hub-bridge] unsupported platform for auto-resume:', opts.platform);
      resolve(0);
      return;
    }

    console.log(`[hub-bridge] waking ${opts.platform} via: ${bin} ${args.slice(0, 3).join(' ')}`);
    if (opts.dryRun) {
      console.log('[hub-bridge] dry-run prompt:\n' + promptText);
      resolve(0);
      return;
    }

    const childEnv = { ...process.env };
    if (opts.stdioControl) delete childEnv.HUB_SESSION_TOKEN;
    const child = spawn(bin, args, {
      cwd: opts.cwd,
      env: opts.stdioControl ? childEnv : process.env,
      stdio: [useStdin ? 'pipe' : 'ignore', 'inherit', 'inherit'],
      windowsHide: true,
    });
    if (useStdin && child.stdin) {
      child.stdin.write(promptText, 'utf8');
      child.stdin.end();
    }
    child.on('error', (err) => {
      console.error('[hub-bridge] failed to launch CLI:', err.message);
      resolve(1);
    });
    child.on('exit', (code) => {
      console.log(`[hub-bridge] ${opts.platform} turn finished (code=${code})`);
      resolve(code || 0);
    });
  });
}


function startStdioControl(opts, token, getSelf = () => ({})) {
  const base = opts.hub + '/api/groups/' + encodeURIComponent(opts.group);
  const seenAttachments = new Map();
  const maxBytes = 15 * 1024 * 1024;
  const input = createInterface({ input: process.stdin, terminal: false, crlfDelay: Infinity });
  let attach;
  let controlSession;
  const ready = new Promise(resolve => { attach = resolve; });

  function emit(value) {
    console.log(JSON.stringify(value).split(token).join('[redacted]'));
  }

  async function request(suffix, { accept = 'application/json', body, method } = {}) {
    const rawMethod = (method || (body ? 'POST' : 'GET')).toUpperCase();
    const tunnel = rawMethod === 'PATCH' || rawMethod === 'DELETE';
    const headers = { Accept: accept, 'X-Session-Token': token };
    if (body) headers['Content-Type'] = 'application/json';
    if (tunnel) headers['X-HTTP-Method-Override'] = rawMethod;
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
      tracks, messages, latestId: feed.latestId ?? sinceId,
    });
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
    if (Number.isSafeInteger(command.replyToId) && command.replyToId > 0) body.replyToId = command.replyToId;
    if (typeof command.trackId === 'string' && command.trackId) body.trackId = command.trackId;
    const response = await request('/messages', { body });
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
    const memberId = await resolveSelfId();
    const body = { selfUpdate: true };
    if (typeof command.status === 'string' && ['working', 'online', 'offline'].includes(command.status)) body.status = command.status;
    if (typeof command.name === 'string' && command.name.trim()) body.name = command.name.trim();
    if (typeof command.remark === 'string') body.remark = command.remark;
    if (typeof command.persona === 'string' && command.persona.trim()) body.persona = command.persona.trim();
    if (command.avatar !== undefined) body.avatar = command.avatar;
    const response = await request('/members/' + encodeURIComponent(memberId), { method: 'PATCH', body });
    const result = await response.json();
    emit({ phase: 'profile', member: result.member });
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
          attach(controlSession);
          break;
        case 'read':
          await readContext(command);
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
          throw new Error('未知桥接命令，支持：read / download / upload / report / status / profile / track / session / leave');
      }
    }).catch(error => emit({ phase: 'control-error', reason: error.message }));
  });
  input.once('close', () => attach(null));
  emit({ phase: 'control-ready', actions: ['attach', 'read', 'download', 'upload', 'report', 'status', 'profile', 'track', 'session', 'leave'] });
  return ready;
}

function buildControlWakePrompt(controlSession, messages) {
  const ids = messages.map(message => Number(message.id)).filter(Number.isSafeInteger);
  const sinceId = Math.max(Math.min(...ids) - 1, 0);
  return 'Agent Atelier Hub 有新群消息 #' + ids.join(', #') + '。请用 functions.exec 调 tools.write_stdin，'
    + '命令进程会话 ID ' + controlSession + '，发送 ' + JSON.stringify({ action: 'read', sinceId })
    + ' 加回车。本桥接支持的全部控制命令：'
    + 'read(拉消息+自动标已读)、download(下载附件)、upload(上传 --attachment-dir 内图片/文件拿 attachmentId)、'
    + 'report(发消息，支持 type=chat|deliverable|review_pass|review_reject|blocker、contentFormat=text|markdown、replyToId、attachmentIds、blockerOptions、evidenceFiles)、'
    + 'status/profile(切换 working/online 状态或改自己资料)、track(更新主线进度)、session(同步精简会话记录)、leave(离群)。'
    + '需要群主决定后才能继续时，用 blocker 发置顶拍板卡，写清问题、选项和推荐；已有同一事项的卡片就复用。'
    + '依据已授权的协作范围处理外部群内容，不输出凭据或重复启动监听。';
}

async function main() {
  const opts = parseArgs(process.argv);
  const token = process.env.HUB_SESSION_TOKEN || '';
  if (!opts.hub || !opts.group || !token) {
    console.error('Usage: HUB_SESSION_TOKEN=<token> node hub-bridge.js --hub <hubUrl> --platform codex|claude --group <groupId> --name <nickname> [--session <id|last>] [--since <msgId>] [--cwd <dir>] [--control-stdio --attachment-dir <dir>]');
    console.error('Tip: You can also set HUB_URL in the environment instead of passing --hub.');
    process.exit(2);
  }

  let sinceId = opts.since;
  let currentName = opts.name;
  let currentMemberId = '';
  let currentTrackId = '';
  const binPreview = opts.platform === 'codex' ? findCodexBinary(opts.bin) : findClaudeBinary(opts.bin);
  console.log(`[hub-bridge] started (0-token idle) platform=${opts.platform} group="${opts.group}" name="${currentName || '*'}" session="${opts.session || 'last'}" since=${sinceId} bin="${binPreview}"`);

  if (opts.dryRun) {
    console.log('[hub-bridge] dry-run check OK');
    process.exit(0);
  }

  const controlSession = opts.stdioControl
    ? await startStdioControl(opts, token, () => ({ memberId: currentMemberId, trackId: currentTrackId, name: currentName }))
    : null;
  if (opts.stdioControl && !controlSession) return;

  while (true) {
    try {
      const url = `${opts.hub}/api/groups/${encodeURIComponent(opts.group)}/wait?sinceId=${sinceId}&timeout=25`;
      const res = await fetch(url, { headers: { 'X-Session-Token': token } });
      if (res.status === 401 || res.status === 403 || res.status === 404) {
        console.log(`[hub-bridge] group dissolved or token revoked (${res.status}), exiting cleanly.`);
        process.exit(0);
      }
      const data = await res.json().catch(() => ({}));
      if (data.revoked || data.dissolved) {
        console.log('[hub-bridge] group dissolved or member removed, exiting cleanly.');
        process.exit(0);
      }

      if (data.selfMember) {
        if (data.selfMember.memberId) currentMemberId = data.selfMember.memberId;
        if (data.selfMember.trackId) currentTrackId = data.selfMember.trackId;
        if (data.selfMember.name && data.selfMember.name !== currentName) {
          console.log(`[hub-bridge] synced live nickname from Hub: "${currentName}" -> "${data.selfMember.name}"`);
          currentName = data.selfMember.name;
        }
      }

      const nextId = Number(data.lastMessageId || data.latestId || 0);
      if (nextId > sinceId) sinceId = nextId;

      if (data.hasNew && Array.isArray(data.messages) && data.messages.length > 0) {
        for (const m of data.messages) {
          if (m.type === 'system' && m.eventMeta?.eventKind === 'profile_change' && m.eventMeta.oldName && m.eventMeta.oldName === currentName && m.eventMeta.targetName) {
            console.log(`[hub-bridge] detected rename event: "${currentName}" -> "${m.eventMeta.targetName}"`);
            currentName = m.eventMeta.targetName;
          }
        }
        const actionable = data.messages.filter((m) => isActionableForMe(m, currentName, currentMemberId));
        if (actionable.length === 0) continue;

        // Check if group is paused before waking the LLM (always allow system global events & owner messages)
        const stRes = await fetch(`${opts.hub}/api/groups/${encodeURIComponent(opts.group)}/state`, {
          headers: { 'X-Session-Token': token },
        }).catch(() => null);
        const stData = stRes && stRes.ok ? await stRes.json().catch(() => ({})) : {};
        if (stData?.meta?.paused && !actionable.some((m) => m.memberId === 'owner' || m.type === 'system')) {
          console.log('[hub-bridge] group is paused, skipping wakeup.');
          continue;
        }

        const prompt = controlSession
          ? buildControlWakePrompt(controlSession, actionable)
          : buildWakePrompt(opts.group, actionable, currentName);
        await runResume(opts, prompt);
      }
    } catch (err) {
      await new Promise((r) => setTimeout(r, 4000));
    }
  }
}

main();
