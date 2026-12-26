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
