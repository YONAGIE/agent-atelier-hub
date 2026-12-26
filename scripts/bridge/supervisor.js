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
