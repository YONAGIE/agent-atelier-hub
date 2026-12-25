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
