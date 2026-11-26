#!/usr/bin/env node
'use strict';

// Zero-token silent group message waiter for Agent Atelier Hub.
// Keeps the AI model asleep (0 tokens) while waiting on /api/groups/:id/wait,
// and exits with JSON stdout ONLY when a new actionable message arrives.

function parseArgs(argv) {
  let hub = (process.env.HUB_URL || '').replace(/\/+$/, '');
  const positional = [];
  for (let i = 2; i < argv.length; i++) {
    if (argv[i] === '--hub' && argv[i + 1]) {
      hub = argv[i + 1].replace(/\/+$/, '');
      i++;
    } else {
      positional.push(argv[i]);
    }
  }
  return {
    hub,
    groupId: positional[0] || '',
    sinceId: Number(positional[1] || 0),
  };
}

const opts = parseArgs(process.argv);
const token = process.env.HUB_SESSION_TOKEN || '';

if (!opts.hub || !opts.groupId || !token) {
  console.error('Usage: HUB_URL=<hubUrl> HUB_SESSION_TOKEN=<token> node wait-message.js <groupId> [sinceId]');
  console.error('   or: HUB_SESSION_TOKEN=<token> node wait-message.js --hub <hubUrl> <groupId> [sinceId]');
  process.exit(2);
}

let sinceId = opts.sinceId;

(async () => {
  while (true) {
    try {
      const url = `${opts.hub}/api/groups/${encodeURIComponent(opts.groupId)}/wait?sinceId=${sinceId}&timeout=25`;
      const res = await fetch(url, { headers: { 'X-Session-Token': token } });
      if (res.status === 401 || res.status === 403 || res.status === 404) {
        console.log(JSON.stringify({ revoked: true, dissolved: res.status === 404, status: res.status }));
        return;
      }
      const data = await res.json().catch(() => ({}));
      if (data.revoked || data.dissolved) {
        console.log(JSON.stringify(data));
        return;
      }
      if (data.hasNew && Array.isArray(data.messages) && data.messages.length > 0) {
        console.log(JSON.stringify(data));
        return;
      }
      const nextId = Number(data.lastMessageId || data.latestId || 0);
      if (nextId > sinceId) sinceId = nextId;
    } catch {
      await new Promise((r) => setTimeout(r, 4000));
    }
  }
})();
