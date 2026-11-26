#!/usr/bin/env node
'use strict';

/**
 * Interactive Cloudflare Workers deployment wizard (`npm run deploy:cf:init`).
 *
 * Safety guarantees:
 *  - Windows-safe Wrangler invocation (never triggers Node CVE-2024-27980 `EINVAL` on `.cmd`).
 *  - Validates Node >= 22.12, Wrangler login, existing target Worker status, GitHub Private repo
 *    visibility, and token write permission BEFORE modifying `wrangler.toml` or writing any Secrets.
 *  - Prompts for `OWNER_PASSCODE` and `GITHUB_TOKEN` with hidden TTY input (no echo) and passes
 *    all secret values strictly via `stdin` (never argv, never printed back to terminal).
 */

const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline/promises');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const WRANGLER_TOML = path.join(ROOT, 'wrangler.toml');

function checkNodeForWrangler() {
  const [major, minor] = process.versions.node.split('.').map(Number);
  return major > 22 || (major === 22 && minor >= 12);
}

function resolveLocalWranglerEntry() {
  try {
    return require.resolve('wrangler/bin/wrangler.js', { paths: [ROOT] });
  } catch {
    return null;
  }
}

/**
 * Invokes Wrangler safely across Windows, macOS, and Linux without passing user secrets in argv.
 * On Windows, avoids `spawnSync('npx.cmd', ...)` without shell (which throws `EINVAL` on Node >= 20.12).
 */
function runWrangler(args, opts = {}) {
  const localEntry = resolveLocalWranglerEntry();
  const baseOpts = {
    cwd: ROOT,
    encoding: 'utf8',
    stdio: opts.stdio || 'inherit',
    input: opts.input,
    windowsHide: true,
  };
  if (localEntry) {
    return spawnSync(process.execPath, [localEntry, ...args], baseOpts);
  }
  if (process.platform === 'win32') {
    const comspec = process.env.ComSpec || 'cmd.exe';
    return spawnSync(comspec, ['/d', '/s', '/c', 'npx', '--yes', 'wrangler', ...args], baseOpts);
  }
  return spawnSync('npx', ['--yes', 'wrangler', ...args], baseOpts);
}

function parseWorkerName() {
  if (!fs.existsSync(WRANGLER_TOML)) {
    throw new Error(`未找到 ${WRANGLER_TOML}`);
  }
  const text = fs.readFileSync(WRANGLER_TOML, 'utf8');
  const m = text.match(/^\s*name\s*=\s*"([^"]+)"/m);
  return m ? m[1].trim() : '';
}

function detectExistingWorker() {
  // Read-only probe: `wrangler secret list --format json` succeeds only if the Worker already exists.
  const res = runWrangler(['secret', 'list', '--format', 'json'], { stdio: 'pipe' });
  if (res.error) throw res.error;
  if (res.status !== 0) {
    const combined = `${res.stderr || ''}\n${res.stdout || ''}`;
    if (/10007|not found|does not exist|could not find|no worker/i.test(combined)) {
      return { exists: false, secrets: [] };
    }
    throw new Error(`无法探测线上 Worker 状态，已中止以防误改现有配置：${combined.trim().slice(0, 240)}`);
  }
  let secrets = [];
  try {
    const parsed = JSON.parse(String(res.stdout || '[]').trim() || '[]');
    if (Array.isArray(parsed)) secrets = parsed.map((item) => item?.name).filter(Boolean);
  } catch {
    // Non-JSON output still indicates the Worker exists.
  }
  return { exists: true, secrets };
}

/**
 * Reads a secret line without echoing characters to the terminal.
 */
async function promptSecret(promptText, rl) {
  if (!process.stdin.isTTY) {
    const line = await rl.question(promptText);
    return String(line || '').trim();
  }
  // Temporarily pause readline so raw mode captures keystrokes cleanly without double-echo.
  rl.pause();
  return new Promise((resolve, reject) => {
    const stdin = process.stdin;
    const stdout = process.stdout;
    stdout.write(promptText);
    const wasRaw = Boolean(stdin.isRaw);
    stdin.setRawMode(true);
    stdin.resume();
    let value = '';
    const cleanup = () => {
      stdin.removeListener('data', onData);
      try { stdin.setRawMode(wasRaw); } catch { /* ignore */ }
      rl.resume();
    };
    const onData = (buf) => {
      const str = buf.toString('utf8');
      for (const ch of str) {
        if (ch === '\u0003') { // Ctrl+C
          cleanup();
          stdout.write('\n');
          reject(new Error('用户取消操作'));
          return;
        }
        if (ch === '\r' || ch === '\n') {
          cleanup();
          stdout.write('\n');
          resolve(value.trim());
          return;
        }
        if (ch === '\u007f' || ch === '\b') {
          if (value.length > 0) value = value.slice(0, -1);
          continue;
        }
        if (ch >= ' ') {
          value += ch;
        }
      }
    };
    stdin.on('data', onData);
  });
}

function validateGitBranchName(branch) {
  const raw = String(branch ?? '').trim();
  if (!raw || raw.length > 255) {
    throw new Error('分支名不能为空且长度不能超过 255 字符');
  }
  if (raw === '@' || raw.startsWith('/') || raw.endsWith('/') || raw.includes('//')) {
    throw new Error(`分支名 "${raw}" 不符合 Git 分支命名规范`);
  }
  if (raw.includes('..') || raw.includes('@{')) {
    throw new Error(`分支名 "${raw}" 不能包含 ".." 或 "@{"`);
  }
  // Disallow ASCII control chars, whitespace, and git-check-ref-format forbidden characters (plus quotes)
  if (/[\x00-\x20\x7f~^:?*[\\\]"']/.test(raw)) {
    throw new Error(`分支名 "${raw}" 包含 Git 禁止字符、空格或控制字符`);
  }
  const parts = raw.split('/');
  for (const part of parts) {
    if (!part || part === '.' || part === '..' || part.startsWith('.') || part.endsWith('.') || part.endsWith('.lock')) {
      throw new Error(`分支名 "${raw}" 包含非法路径段 "${part}"`);
    }
  }
  return raw;
}

function serializeTomlString(value) {
  const str = String(value ?? '');
  if (/[\r\n\0]/.test(str)) {
    throw new Error('TOML 配置值不能包含换行或空字符');
  }
  return JSON.stringify(str);
}

async function verifyPrivateRepo(repo, token, branch = 'main', options = {}) {
  const clean = String(repo || '').trim();
  if (!/^[\w.-]+\/[\w.-]+$/.test(clean)) {
    throw new Error('仓库格式无效，应为 owner/repo');
  }
  const cleanBranch = validateGitBranchName(branch);
  const apiOrigin = String(options.apiOrigin || 'https://api.github.com').replace(/\/+$/, '');
  const fetchFn = options.fetch || globalThis.fetch;
  const [owner, name] = clean.split('/');
  const repoBase = `${apiOrigin}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
  const reqHeaders = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'User-Agent': 'agent-atelier-hub',
    'X-GitHub-Api-Version': '2022-11-28',
  };

  const res = await fetchFn(repoBase, { headers: reqHeaders });
  if (!res.ok) {
    throw new Error(`无法访问仓库 ${clean}（HTTP ${res.status}），请检查仓库名与 Fine-grained PAT 权限`);
  }
  const info = await res.json();
  const visibility = typeof info?.visibility === 'string' ? info.visibility.trim().toLowerCase() : null;
  if (visibility && visibility !== 'private') {
    throw new Error(`目标仓库 ${clean} 可见性为 ${info.visibility}（非 Private 私有库），已拒绝绑定！请改用 Private 私有仓库`);
  }
  if (!info || info.private !== true) {
    throw new Error(`目标仓库 ${clean} 不是私有仓库（Private），已拒绝绑定！请改用 Private 私有仓库`);
  }
  if (info.permissions && info.permissions.push === false) {
    throw new Error(`令牌对 ${clean} 缺少 Contents 写入权限`);
  }

  // Validate branch compatibility BEFORE mutating wrangler.toml or writing Secrets:
  // - 0-commit empty repo (HTTP 409 or 0 branches): any valid branch name is allowed.
  // - Non-empty repo: target branch MUST exist on remote (prevents misspelled branch).
  const encodedBranch = cleanBranch.split('/').map(encodeURIComponent).join('/');
  const refRes = await fetchFn(`${repoBase}/git/ref/heads/${encodedBranch}`, { headers: reqHeaders });
  if (!refRes.ok) {
    if (refRes.status === 409) {
      return { info, branch: cleanBranch, emptyRepo: true };
    }
    if (refRes.status === 404) {
      const brRes = await fetchFn(`${repoBase}/branches?per_page=1`, { headers: reqHeaders });
      if (brRes.ok) {
        const branches = await brRes.json();
        if (Array.isArray(branches) && branches.length === 0) {
          return { info, branch: cleanBranch, emptyRepo: true };
        }
      }
      const defBr = info.default_branch || 'main';
      throw new Error(`分支 "${cleanBranch}" 在仓库 ${clean} 中不存在（仓库默认分支为 "${defBr}"），已中止且未写入任何配置或 Secret`);
    }
    throw new Error(`校验同步分支 "${cleanBranch}" 失败（HTTP ${refRes.status}），已中止且未写入任何配置或 Secret`);
  }
  return { info, branch: cleanBranch, emptyRepo: false };
}

function updateWranglerVars(repo, branch, tomlPath = WRANGLER_TOML) {
  const cleanRepo = String(repo || '').trim();
  if (!/^[\w.-]+\/[\w.-]+$/.test(cleanRepo)) {
    throw new Error('仓库格式无效，应为 owner/repo');
  }
  const cleanBranch = validateGitBranchName(branch);
  const current = fs.readFileSync(tomlPath, 'utf8');
  const repoLine = /^GITHUB_SYNC_REPO[ \t]*=[ \t]*"[^"\r\n]*"/m;
  const branchLine = /^GITHUB_SYNC_BRANCH[ \t]*=[ \t]*"[^"\r\n]*"/m;
  if (!repoLine.test(current) || !branchLine.test(current)) {
    throw new Error('wrangler.toml 缺少可更新的 GITHUB_SYNC_REPO 或 GITHUB_SYNC_BRANCH');
  }
  const content = current
    .replace(repoLine, () => `GITHUB_SYNC_REPO = ${serializeTomlString(cleanRepo)}`)
    .replace(branchLine, () => `GITHUB_SYNC_BRANCH = ${serializeTomlString(cleanBranch)}`);
  fs.writeFileSync(tomlPath, content, 'utf8');
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) {
    console.log('Agent Atelier Hub — Cloudflare Workers 部署向导');
    console.log('用法: node scripts/deploy-cf.js [--check]');
    return;
  }
  const checkOnly = args.includes('--check');

  if (!checkNodeForWrangler()) {
    console.error(`[deploy:cf:init] 当前 Node.js ${process.versions.node}，Wrangler v4 要求 Node.js >= 22.12.0。`);
    process.exit(1);
  }

  const workerName = parseWorkerName();
  const ver = runWrangler(['--version'], { stdio: 'pipe' });
  if (ver.error || ver.status !== 0) {
    const errMsg = ver.error ? ver.error.message : String(ver.stderr || ver.stdout || '').trim();
    throw new Error(`无法启动 Wrangler CLI: ${errMsg || 'unknown error'}`);
  }

  if (checkOnly) {
    const whoami = runWrangler(['whoami'], { stdio: 'pipe' });
    console.log(JSON.stringify({
      ok: true,
      node: process.versions.node,
      workerName,
      wranglerInvocation: resolveLocalWranglerEntry() ? 'node-local-entry' : (process.platform === 'win32' ? 'cmd-npx' : 'npx'),
      wranglerVersion: String(ver.stdout || '').trim().split(/\r?\n/)[0],
      loggedIn: whoami.status === 0,
    }, null, 2));
    return;
  }

  console.log('==============================================================');
  console.log(' Agent Atelier Hub — Cloudflare Workers 部署向导');
  console.log('==============================================================');

  console.log('\n[1/4] 检查 Cloudflare 账号登录状态与目标 Worker...');
  const whoami = runWrangler(['whoami'], { stdio: 'pipe' });
  if (whoami.error) throw whoami.error;
  if (whoami.status !== 0) {
    console.log('未检测到 Cloudflare 登录态，正在打开浏览器授权 (`wrangler login`)...');
    const login = runWrangler(['login']);
    if (login.error || login.status !== 0) {
      console.error('Cloudflare 登录未完成，已中止部署。');
      process.exit(1);
    }
  } else {
    console.log('已检测到有效的 Cloudflare 账号登录态。');
  }

  const existing = detectExistingWorker();
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    if (existing.exists) {
      console.log(`\n⚠️  检测到目标 Worker「${workerName || 'agent-atelier-hub'}」已存在（已有 Secrets: ${existing.secrets.length} 个）。`);
      const proceed = (await rl.question('确认要更新该已有 Worker 的配置并重新部署吗？(y/N): ')).trim().toLowerCase();
      if (proceed !== 'y' && proceed !== 'yes') {
        console.log('已取消操作，未修改任何配置或 Secret。');
        return;
      }
    }

    // === PHASE 1: Collect & validate ALL inputs BEFORE mutating wrangler.toml or writing any Secrets ===
    console.log('\n[2/4] 收集并校验部署配置（所有口令与令牌均隐藏回显，全部校验通过后才写入）');
    let nextOwnerPasscode = '';
    const hasExistingPasscode = existing.exists && existing.secrets.includes('OWNER_PASSCODE');
    if (hasExistingPasscode) {
      const rotate = (await rl.question('检测到已配置 OWNER_PASSCODE，是否需要轮换群主口令？(y/N): ')).trim().toLowerCase();
      if (rotate === 'y' || rotate === 'yes') {
        nextOwnerPasscode = await promptSecret('请输入新的群主口令（至少 8 位，输入不回显）: ', rl);
        const confirmPass = await promptSecret('请再次确认新的群主口令（输入不回显）: ', rl);
        if (nextOwnerPasscode.length < 8) throw new Error('群主口令长度至少 8 位');
        if (nextOwnerPasscode !== confirmPass) throw new Error('两次输入的群主口令不一致，已中止且未做任何修改');
      }
    } else {
      nextOwnerPasscode = await promptSecret('请设置线上群主初始部署口令（至少 8 位，输入不回显）: ', rl);
      const confirmPass = await promptSecret('请再次确认群主部署口令（输入不回显）: ', rl);
      if (nextOwnerPasscode.length < 8) throw new Error('群主口令长度至少 8 位');
      if (nextOwnerPasscode !== confirmPass) throw new Error('两次输入的群主口令不一致，已中止且未做任何修改');
    }

    let syncConfig = null;
    const wantSync = (await rl.question('是否绑定/更新你自己的 GitHub 私有仓库备份？(y/N): ')).trim().toLowerCase();
    if (wantSync === 'y' || wantSync === 'yes') {
      const repo = (await rl.question('私有仓库名（格式 owner/repo）: ')).trim();
      const branch = validateGitBranchName((await rl.question('分支名（默认 main）: ')).trim() || 'main');
      const token = await promptSecret('仅限该私库 Contents 读写权限的 Fine-grained PAT（输入不回显）: ', rl);
      if (!repo || !token) throw new Error('仓库名和 PAT 均不能为空');
      console.log('正在验证仓库为 Private 私有库、分支有效且具备写入权限...');
      await verifyPrivateRepo(repo, token, branch);
      syncConfig = { repo, branch, token };
      console.log(`已校验私有仓库 ${repo} (${branch}) 权限与分支通过。`);
    }

    // === PHASE 2: Apply validated changes & write Secrets strictly via stdin ===
    console.log('\n[3/4] 校验全部通过，开始写入配置与加密 Secrets...');
    if (syncConfig) {
      updateWranglerVars(syncConfig.repo, syncConfig.branch);
    }
    if (nextOwnerPasscode) {
      const putPass = runWrangler(['secret', 'put', 'OWNER_PASSCODE'], {
        stdio: ['pipe', 'inherit', 'inherit'],
        input: `${nextOwnerPasscode}\n`,
      });
      if (putPass.error || putPass.status !== 0) {
        throw new Error('写入 OWNER_PASSCODE Secret 失败');
      }
    }
    if (syncConfig) {
      const putTok = runWrangler(['secret', 'put', 'GITHUB_TOKEN'], {
        stdio: ['pipe', 'inherit', 'inherit'],
        input: `${syncConfig.token}\n`,
      });
      if (putTok.error || putTok.status !== 0) {
        throw new Error('写入 GITHUB_TOKEN Secret 失败');
      }
    }

    console.log('\n[4/4] 正在部署 Cloudflare Worker (`wrangler deploy`)...');
    const dep = runWrangler(['deploy']);
    if (dep.error || dep.status !== 0) {
      throw new Error('wrangler deploy 执行失败');
    }
    console.log('\n✅ Cloudflare Workers 部署完成！打开上方生成的 workers.dev 地址登录即可开始使用。');
  } finally {
    rl.close();
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error('\n[deploy:cf:init] 失败:', err?.message || err);
    process.exit(1);
  });
}

module.exports = {
  checkNodeForWrangler,
  runWrangler,
  validateGitBranchName,
  serializeTomlString,
  verifyPrivateRepo,
  updateWranglerVars,
};
