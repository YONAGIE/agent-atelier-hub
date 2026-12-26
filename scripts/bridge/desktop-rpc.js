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
