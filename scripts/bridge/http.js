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
