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

// Retrying /wait after a lost claim response would only see "turn_active".
// Retry that exact claim, with a per-attempt-group ID and its own backoff.
async function claimAgentTurn(opts, token, sourceMessageId, signal) {
  const headers = { 'X-Bridge-Claim-Id': crypto.randomBytes(16).toString('hex') };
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

async function receiveAgentTurn(opts, token, runtime, wake, { onReady = null } = {}) {
  let warnedAboutOldHub = false;
  let initialFailures = 0;
  let fastEmptyStreak = 0;
  let errorStreak = 0;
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
      const wait = await lifecycleRequest(opts, token, query.path, null, {
        signal: ac.signal,
        timeoutMs: (query.timeout + 10) * 1000,
        headers: waitHeaders,
      });
      if (STOPPED_STATUSES.has(wait.status) || wait.data?.revoked || wait.data?.dissolved) return null;
      const quotaPause = quotaRetryMs(wait);
      if (quotaPause) {
        console.error(`[hub-bridge] Hub 免费配额暂达上限，暂停轮询 ${quotaPause / 1000}s 后重试。`);
        await sleepAbortable(quotaPause, ac.signal);
        continue;
      }
      if (!wait.ok) throw new Error('Hub 等待请求失败（HTTP ' + wait.status + '）');
      errorStreak = 0;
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
        if (typeof onReady === 'function') {
          try { onReady({ sinceId: runtime.sinceId, memberId: runtime.self?.memberId || null, version: BRIDGE_VERSION }); } catch { /* ignore */ }
        }
      }

      const bu = data.bridgeUpdate;
      if (!opts.oneShot && bu && typeof bu === 'object' && bu.action === 'reload') {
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
      if (runtime.agentContext?.canStart !== true || messages.length === 0) {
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

      const source = messages.reduce((oldest, message) => message.id < oldest.id ? message : oldest);
      const sourceMessageId = source.id;
      const claim = await claimAgentTurn(opts, token, sourceMessageId, ac.signal);
      if (!claim) return { controlInterrupt: true };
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
      if (!runtime.listening && (opts.handoverIpc || opts.workerInternal)) {
        initialFailures += 1;
        if (initialFailures >= 2) {
          throw new Error('交接后首轮 /wait 认证失败：' + error.message);
        }
      }
      errorStreak += 1;
      console.error('[hub-bridge] 等待回合重试：' + error.message);
      await sleepAbortable(computeBackoffMs(errorStreak, 2_000, 60_000), ac.signal);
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
