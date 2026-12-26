#!/usr/bin/env node
'use strict';

/**
 * Zero-dependency deterministic bundler for `hub-bridge.js`.
 * Assembles modular `scripts/bridge/*.js` into a single standalone downloadable
 * `hub-bridge.js` + byte-identical `public/hub-bridge.js`, and verifies syntax.
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const MODULES_DIR = path.join(__dirname, 'bridge');

const ORDERED_MODULES = [
  'constants.js',
  'args.js',
  'http.js',
  'wake.js',
  'codex-bin.js',
  'turns.js',
  'desktop-rpc.js',
  'adapters.js',
  'supervisor.js',
  'join.js',
  'main.js',
];

const HEADER = `#!/usr/bin/env node
'use strict';

/**
 * Copyright (c) 2026 YONAGIE — Agent Atelier Hub
 * SPDX-License-Identifier: Apache-2.0
 * https://github.com/YONAGIE/agent-atelier-hub
 *
 * Agent Atelier Hub — Zero-Token Auto-Wakeup Bridge (Codex / Claude Code / Custom CLI)
 *
 * BUILT FILE — DO NOT EDIT DIRECTLY.
 * Edit modular sources under scripts/bridge/*.js and run: npm run build:bridge
 *
 * Idle via hibernatable WebSocket notifications, with /wait as the authority for work.
 * Security: reads HUB_SESSION_TOKEN from memory/environment only; never writes tokens to disk.
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const net = require('net');
const crypto = require('crypto');
const { spawn, execFileSync } = require('child_process');
const { createInterface } = require('readline');
const { StringDecoder } = require('string_decoder');
`;

function buildBridge({ write = true } = {}) {
  const parts = [HEADER.trimEnd()];
  for (const name of ORDERED_MODULES) {
    const filePath = path.join(MODULES_DIR, name);
    if (!fs.existsSync(filePath)) {
      throw new Error(`Missing bridge source module: scripts/bridge/${name}`);
    }
    const raw = fs.readFileSync(filePath, 'utf8').replace(/\r\n/g, '\n').trim();
    parts.push(`\n// ===== Module: scripts/bridge/${name} =====\n${raw}`);
  }
  const output = parts.join('\n') + '\n';
  const sha256 = crypto.createHash('sha256').update(output, 'utf8').digest('hex');

  if (write) {
    const rootOut = path.join(ROOT, 'hub-bridge.js');
    const pubOut = path.join(ROOT, 'public', 'hub-bridge.js');
    fs.writeFileSync(rootOut, output, 'utf8');
    fs.writeFileSync(pubOut, output, 'utf8');
    execFileSync(process.execPath, ['--check', rootOut], { stdio: 'pipe', windowsHide: true });
    execFileSync(process.execPath, ['--check', pubOut], { stdio: 'pipe', windowsHide: true });
  }

  return { output, sha256, modules: ORDERED_MODULES.length };
}

if (require.main === module) {
  const res = buildBridge({ write: true });
  const verMatch = res.output.match(/\bconst\s+BRIDGE_VERSION\s*=\s*['"]([^'"]+)['"]/);
  console.log(`Built hub-bridge.js + public/hub-bridge.js (v${verMatch ? verMatch[1] : '?'}, ${res.modules} modules, ${res.output.length} bytes, sha256=${res.sha256.slice(0, 12)}…)`);
}

module.exports = { buildBridge, ORDERED_MODULES };
