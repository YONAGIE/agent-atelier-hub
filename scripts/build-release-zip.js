#!/usr/bin/env node
'use strict';

/**
 * Builds a clean, versioned release ZIP archive + SHA256 checksum for GitHub Releases
 * so users without Git can unzip and run `node bin/agent-atelier-hub.js` immediately.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const DIST_DIR = path.join(ROOT, 'dist');

const RELEASE_ENTRIES = [
  'package.json',
  'server.js',
  'hub-core.js',
  'hub-bridge.js',
  'wait-message.js',
  'mcp-server.js',
  'cli.js',
  'wrangler.toml',
  '.env.example',
  'Dockerfile',
  'docker-compose.yml',
  '.dockerignore',
  'README.md',
  'README_EN.md',
  'LICENSE',
  'THIRD_PARTY_NOTICES.md',
  'SECURITY.md',
  'CHANGELOG.md',
  'bin',
  'src',
  'public',
  'skill',
  'docs',
  'scripts/setup.js',
  'scripts/deploy-cf.js',
];

function copyEntry(rel, destRoot) {
  const src = path.join(ROOT, rel);
  if (!fs.existsSync(src)) return;
  const dest = path.join(destRoot, rel);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.cpSync(src, dest, { recursive: true });
}

function main() {
  const version = pkg.version || '1.0.0';
  const baseName = `agent-atelier-hub-v${version}`;
  const stageParent = fs.mkdtempSync(path.join(os.tmpdir(), 'aah-release-stage-'));
  const stageDir = path.join(stageParent, baseName);
  fs.mkdirSync(stageDir, { recursive: true });
  fs.mkdirSync(DIST_DIR, { recursive: true });

  const zipPath = path.join(DIST_DIR, `${baseName}.zip`);
  const shaPath = path.join(DIST_DIR, `${baseName}.zip.sha256`);

  try {
    for (const rel of RELEASE_ENTRIES) copyEntry(rel, stageDir);
    if (fs.existsSync(zipPath)) fs.rmSync(zipPath, { force: true });

    if (process.platform === 'win32') {
      execFileSync('powershell.exe', [
        '-NoProfile',
        '-Command',
        `Compress-Archive -Path '${stageDir.replace(/'/g, "''")}' -DestinationPath '${zipPath.replace(/'/g, "''")}' -Force`,
      ], { stdio: 'inherit' });
    } else {
      execFileSync('zip', ['-rq', zipPath, baseName], { cwd: stageParent, stdio: 'inherit' });
    }

    const bytes = fs.readFileSync(zipPath);
    const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
    fs.writeFileSync(shaPath, `${sha256}  ${baseName}.zip\n`, 'utf8');

    console.log(`✅ Release ZIP built: ${zipPath} (${bytes.length} bytes)`);
    console.log(`✅ SHA256 checksum:  ${sha256}`);
  } finally {
    fs.rmSync(stageParent, { recursive: true, force: true });
  }
}

main();
