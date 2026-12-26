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
