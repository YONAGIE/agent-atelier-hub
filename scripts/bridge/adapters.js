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
