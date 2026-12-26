#!/usr/bin/env node
'use strict';

/**
 * Release hygiene & security scanner for Agent Atelier Hub.
 * Uses strictly generic detection rules (no hardcoded legacy secrets/identities)
 * and scans ALL publishable files including this script itself.
 */

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');

const IGNORED_DIRS = new Set(['.git', 'node_modules', '.wrangler', 'data', 'dist']);

const REQUIRED_FILES = [
  'LICENSE',
  'NOTICE',
  'THIRD_PARTY_NOTICES.md',
  'README.md',
  'README.zh-CN.md',
  'CONTRIBUTING.md',
  'CODE_OF_CONDUCT.md',
  'SECURITY.md',
  'CHANGELOG.md',
  'package.json',
  'wrangler.toml',
  '.env.example',
  '.gitignore',
  'scripts/deploy-cf.js',
  'scripts/build-release-zip.js',
  'scripts/build-bridge.js',
  'scripts/bridge/constants.js',
  'scripts/bridge/args.js',
  'scripts/bridge/http.js',
  'scripts/bridge/codex-bin.js',
  'scripts/bridge/turns.js',
  'scripts/bridge/wake.js',
  'scripts/bridge/desktop-rpc.js',
  'scripts/bridge/adapters.js',
  'scripts/bridge/supervisor.js',
  'scripts/bridge/join.js',
  'scripts/bridge/main.js',
  'server.js',
  'hub-core.js',
  'hub-bridge.js',
  'public/hub-bridge.js',
  'public/wait-message.js',
  'public/index.html',
  'src/worker.js',
  'src/group-room-do.js',
  'src/app.js',
  'src/routes.js',
  'src/http/helpers.js',
  'src/http/skill-doc.js',
  'src/routes/auth.js',
  'src/routes/groups.js',
  'src/routes/realtime.js',
  'src/routes/sync.js',
  'src/db/room-schema.js',
  'src/db/message-pages.js',
  'src/storage/message-days.js',
  'src/storage/backup-parts.js',
  'src/storage/node-parts.js',
  'src/storage/restore-parts.js',
  'src/db/drizzle-room-fs.js',
  'src/storage/attachments.js',
  'src/runtime/room-runtime.js',
  'src/core/bridge-registry.cjs',
  'src/core/presets.cjs',
  'src/core/mentions.cjs',
  'src/core/projections.cjs',
  'src/core/turns.cjs',
  'src/tool-registry.js',
  'src/storage.js',
  'src/auth-crypto.js',
  'src/github-sync.js',
  'src/sync-provider.js',
  'src/node-service.js',
  'skill/SKILL.md',
  'docs/AI_INSTALL_GUIDE.md',
  'docs/DEPLOY_CLOUDFLARE.md',
  'docs/BACKUP_AND_RECOVERY.md',
  'docs/AGENT_PROTOCOL.md',
  'docs/openapi.yaml',
  'docs/assets/hero-banner.png',
  'docs/assets/demo-preview.gif',
  'docs/assets/demo-desktop.png',
  'docs/assets/demo-mobile.png',
  '.github/ci.example.yml',
  '.github/PULL_REQUEST_TEMPLATE.md',
  '.github/ISSUE_TEMPLATE/bug_report.yml',
  '.github/ISSUE_TEMPLATE/feature_request.yml',
  '.github/ISSUE_TEMPLATE/config.yml',
];

const PLACEHOLDER_WORKERS_URL = /https:\/\/(?:<[a-z0-9_-]+>|your-[a-z0-9-]+)(?:\.(?:<[a-z0-9_-]+>|your-[a-z0-9-]+))*\.workers\.dev/i;

const GENERIC_RULES = [
  {
    name: 'Hardcoded workers.dev URL',
    test(line) {
      const m = line.match(/https:\/\/[^\s"'`)]+\.workers\.dev/gi);
      if (!m) return false;
      return m.some((url) => !PLACEHOLDER_WORKERS_URL.test(url));
    },
  },
  {
    name: 'GitHub token pattern',
    test(line) {
      return /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b/.test(line);
    },
  },
  {
    name: 'Personal home directory path',
    test(line) {
      return /(?:[A-Za-z]:\\Users\\(?!<)[A-Za-z0-9._-]+|\/Users\/(?!<)[A-Za-z0-9._-]+)/.test(line);
    },
  },
  {
    name: 'Personal Windows drive workspace path',
    test(line) {
      return /[A-Za-z]:\\(?:antigravity|Claude)\\/i.test(line);
    },
  },
  {
    name: 'Unbundled static avatar image reference',
    test(line) {
      return /\/avatars\/[a-z0-9_-]+\.(?:jpg|jpeg|png|webp)/i.test(line);
    },
  },
];

const FORBIDDEN_FILES = ['.env', 'hub-config.json', '.dev.vars'];

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (IGNORED_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    const rel = path.relative(ROOT, full);
    if (entry.isDirectory()) {
      walk(full, out);
    } else if (entry.isFile()) {
      out.push({ full, rel });
    }
  }
  return out;
}

function main() {
  const errors = [];

  for (const rel of REQUIRED_FILES) {
    if (!fs.existsSync(path.join(ROOT, rel))) {
      errors.push(`缺少必需文件: ${rel}`);
    }
  }

  for (const forbidden of FORBIDDEN_FILES) {
    if (fs.existsSync(path.join(ROOT, forbidden))) {
      errors.push(`发现不应提交的本地配置文件: ${forbidden}`);
    }
  }

  // Ensure wrangler.toml keeps GITHUB_SYNC_REPO empty (placeholder) in the publishable package.
  const wranglerPath = path.join(ROOT, 'wrangler.toml');
  if (fs.existsSync(wranglerPath)) {
    const wranglerText = fs.readFileSync(wranglerPath, 'utf8');
    const repoMatch = wranglerText.match(/^\s*GITHUB_SYNC_REPO\s*=\s*"([^"]*)"/m);
    if (!repoMatch || repoMatch[1].trim() !== '') {
      errors.push('wrangler.toml 中的 GITHUB_SYNC_REPO 必须保持空字符串占位符');
    }
  }

  for (const script of ['hub-bridge.js', 'wait-message.js']) {
    const source = path.join(ROOT, script);
    const asset = path.join(ROOT, 'public', script);
    if (fs.existsSync(source) && fs.existsSync(asset) && !fs.readFileSync(source).equals(fs.readFileSync(asset))) {
      errors.push(`${script} 与 public/${script} 内容不一致`);
    }
  }
  {
    const { buildBridge } = require(path.join(ROOT, 'scripts', 'build-bridge.js'));
    const expected = buildBridge({ write: false }).output;
    const actual = fs.readFileSync(path.join(ROOT, 'hub-bridge.js'), 'utf8');
    if (expected !== actual) {
      errors.push('hub-bridge.js 与 scripts/bridge/*.js 构建产物不一致，请先运行 npm run build:bridge');
    }
  }
  {
    const registryPath = path.join(ROOT, 'src', 'core', 'bridge-registry.cjs');
    const coreSource = fs.existsSync(registryPath) ? fs.readFileSync(registryPath, 'utf8') : fs.readFileSync(path.join(ROOT, 'hub-core.js'), 'utf8');
    const coreVer = coreSource.match(/\bconst\s+BRIDGE_VERSION\s*=\s*['"]([^'"]+)['"]/)?.[1] || '';
    const bridgeVer = fs.readFileSync(path.join(ROOT, 'hub-bridge.js'), 'utf8').match(/\bconst\s+BRIDGE_VERSION\s*=\s*['"]([^'"]+)['"]/)?.[1] || '';
    if (!coreVer || !bridgeVer || coreVer !== bridgeVer) {
      errors.push(`src/core/bridge-registry.cjs (${coreVer || 'missing'}) 与 hub-bridge.js (${bridgeVer || 'missing'}) 的 BRIDGE_VERSION 不一致`);
    }
  }

  const files = walk(ROOT);
  for (const { full, rel } of files) {
    if (/\.gif$/i.test(rel)) {
      const buf = fs.readFileSync(full);
      const hdr = buf.subarray(0, 6).toString('ascii');
      if (buf.length < 16 || (hdr !== 'GIF89a' && hdr !== 'GIF87a')) {
        errors.push(`GIF 文件头无效: ${rel}`);
      } else if (buf.length > 10 * 1024 * 1024) {
        errors.push(`GIF 超过 GitHub README 10 MB 渲染上限 (${(buf.length / (1024 * 1024)).toFixed(2)} MB): ${rel}`);
      }
      continue;
    }
    if (/\.png$/i.test(rel)) {
      const buf = fs.readFileSync(full);
      const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
      if (buf.length < 24 || !buf.subarray(0, 8).equals(sig)) {
        errors.push(`PNG 文件头无效: ${rel}`);
        continue;
      }
      const demo = /^docs[\\/]assets[\\/]demo-(desktop|mobile)\.png$/.test(rel);
      let off = 8;
      let ended = false;
      while (off + 12 <= buf.length) {
        const len = buf.readUInt32BE(off);
        const type = buf.subarray(off + 4, off + 8).toString('ascii');
        off += 12 + len;
        if (off > buf.length) break;
        if (demo ? !['IHDR', 'IDAT', 'IEND'].includes(type) : ['tEXt', 'zTXt', 'iTXt', 'eXIf'].includes(type)) {
          errors.push(`PNG 包含未清理的元数据块 (${type}): ${rel}`);
        }
        if (type === 'IEND') {
          ended = len === 0 && off === buf.length;
          break;
        }
      }
      if (!ended) errors.push(`PNG 文件截断或包含结束块之后的数据: ${rel}`);
      continue;
    }
    const text = fs.readFileSync(full, 'utf8');
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      for (const rule of GENERIC_RULES) {
        if (rule.test(lines[i])) {
          errors.push(`[${rule.name}] ${rel}:${i + 1}`);
        }
      }
    }
  }

  if (errors.length > 0) {
    console.error('❌ 发布合规检查未通过：');
    for (const e of errors) console.error('  - ' + e);
    process.exit(1);
  }

  console.log(`✅ 发布合规检查通过：已全量扫描 ${files.length} 个文件（含扫描器自身），核对 ${REQUIRED_FILES.length} 个必需交付文件，无硬编码地址或敏感信息泄漏。`);
}

main();
