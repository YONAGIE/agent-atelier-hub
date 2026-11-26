#!/usr/bin/env node
'use strict';

/**
 * Interactive Cloudflare Workers deployment wizard (`npm run deploy:cf:init`).
 * Checks Node >= 22.12 (Wrangler v4), verifies Cloudflare sign-in, generates/sets
 * OWNER_PASSCODE and optional private GitHub sync secrets via stdin (never in argv),
 * blocks public GitHub repos before binding, and deploys the Worker.
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const readline = require('node:readline/promises');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const WRANGLER_TOML = path.join(ROOT, 'wrangler.toml');
const NPX_CMD = process.platform === 'win32' ? 'npx.cmd' : 'npx';

function checkNodeForWrangler() {
  const [major, minor] = process.versions.node.split('.').map(Number);
  return major > 22 || (major === 22 && minor >= 12);
}

function generatePasscode() {
  const alphabet = '23456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  const bytes = crypto.randomBytes(18);
  return 'AAH-' + Array.from(bytes, (b) => alphabet[b % alphabet.length]).join('');
}

function runWrangler(args, opts = {}) {
  return spawnSync(NPX_CMD, ['wrangler', ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    stdio: opts.stdio || 'inherit',
    input: opts.input,
  });
}

async function verifyPrivateRepo(repo, token) {
  const clean = String(repo || '').trim();
  if (!/^[\w.-]+\/[\w.-]+$/.test(clean)) {
    throw new Error('仓库格式无效，应为 owner/repo');
  }
  const [owner, name] = clean.split('/');
  const res = await fetch(`https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'User-Agent': 'agent-atelier-hub',
    },
  });
  if (!res.ok) {
    throw new Error(`无法访问仓库 ${clean}（HTTP ${res.status}），请检查仓库名与 Fine-grained PAT 权限`);
  }
  const info = await res.json();
  if (info.private !== true) {
    throw new Error(`目标仓库 ${clean} 是公开仓库（Public），已拒绝绑定！请改用 Private 私有仓库`);
  }
  if (info.permissions && info.permissions.push === false) {
    throw new Error(`令牌对 ${clean} 缺少 Contents 写入权限`);
  }
  return info;
}

function updateWranglerVars(repo, branch) {
  let content = fs.readFileSync(WRANGLER_TOML, 'utf8');
  content = content.replace(/^GITHUB_SYNC_REPO\s*=\s*"[^"]*"/m, `GITHUB_SYNC_REPO = "${repo}"`);
  content = content.replace(/^GITHUB_SYNC_BRANCH\s*=\s*"[^"]*"/m, `GITHUB_SYNC_BRANCH = "${branch}"`);
  fs.writeFileSync(WRANGLER_TOML, content, 'utf8');
}

async function main() {
  console.log('==============================================================');
  console.log(' Agent Atelier Hub — Cloudflare Workers 部署向导');
  console.log('==============================================================');

  if (!checkNodeForWrangler()) {
    console.error(`[deploy:cf:init] 当前 Node.js ${process.versions.node}，Wrangler v4 要求 Node.js >= 22.12.0。`);
    process.exit(1);
  }

  console.log('\n[1/4] 检查 Cloudflare 账号登录状态...');
  const whoami = runWrangler(['whoami'], { stdio: 'pipe' });
  if (whoami.status !== 0) {
    console.log('未检测到 Cloudflare 登录态，正在打开浏览器授权 (`npx wrangler login`)...');
    const login = runWrangler(['login']);
    if (login.status !== 0) {
      console.error('Cloudflare 登录未完成，已中止部署。');
      process.exit(1);
    }
  } else {
    console.log('已检测到有效的 Cloudflare 账号登录态。');
  }

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    console.log('\n[2/4] 设置线上群主初始部署口令（OWNER_PASSCODE）');
    const customPass = (await rl.question('请输入群主部署口令（直接回车将自动生成强随机口令）: ')).trim();
    const ownerPasscode = customPass || generatePasscode();
    const putPass = runWrangler(['secret', 'put', 'OWNER_PASSCODE'], {
      stdio: ['pipe', 'inherit', 'inherit'],
      input: `${ownerPasscode}\n`,
    });
    if (putPass.status !== 0) {
      throw new Error('写入 OWNER_PASSCODE Secret 失败');
    }
    if (!customPass) {
      console.log('已生成并加密写入随机 OWNER_PASSCODE（请复制保存用于首次登录，登录网页后即可升级为账号密码）：');
      console.log(`  ${ownerPasscode}`);
    }

    console.log('\n[3/4] 可选：绑定你自己的 GitHub 私有仓库进行自动备份');
    const wantSync = (await rl.question('是否现在绑定 GitHub 私有仓库？(y/N): ')).trim().toLowerCase();
    if (wantSync === 'y' || wantSync === 'yes') {
      const repo = (await rl.question('私有仓库名（格式 owner/repo）: ')).trim();
      const branch = (await rl.question('分支名（默认 main）: ')).trim() || 'main';
      const token = (await rl.question('仅限该私库 Contents 读写权限的 Fine-grained PAT: ')).trim();
      if (!repo || !token) throw new Error('仓库名和 PAT 均不能为空');
      console.log('正在验证仓库为 Private 私有库且具备写入权限...');
      await verifyPrivateRepo(repo, token);
      updateWranglerVars(repo, branch);
      const putTok = runWrangler(['secret', 'put', 'GITHUB_TOKEN'], {
        stdio: ['pipe', 'inherit', 'inherit'],
        input: `${token}\n`,
      });
      if (putTok.status !== 0) throw new Error('写入 GITHUB_TOKEN Secret 失败');
      console.log(`已验证私有仓库 ${repo} (${branch}) 并加密写入 GITHUB_TOKEN Secret。`);
    } else {
      console.log('已跳过 GitHub 同步配置（稍后可随时按 docs/DEPLOY_CLOUDFLARE.md 补配）。');
    }

    console.log('\n[4/4] 正在部署 Cloudflare Worker (`npx wrangler deploy`)...');
    const dep = runWrangler(['deploy']);
    if (dep.status !== 0) {
      throw new Error('wrangler deploy 执行失败');
    }
    console.log('\n✅ Cloudflare Workers 部署完成！打开上方生成的 workers.dev 地址输入部署口令即可开始使用。');
  } finally {
    rl.close();
  }
}

main().catch((err) => {
  console.error('\n[deploy:cf:init] 失败:', err?.message || err);
  process.exit(1);
});
