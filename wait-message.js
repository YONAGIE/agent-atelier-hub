#!/usr/bin/env node
'use strict';

// One-shot waiter for hosts that wake the chat when a background command exits.
// An allowed wake holds a server turn until the host explicitly finishes it.

const { waitForTurn, finishTurn } = require('./hub-bridge.js');

function parseArgs(argv) {
  let hub = (process.env.HUB_URL || '').replace(/\/+$/, '');
  let finish = '';
  const positional = [];
  for (let i = 2; i < argv.length; i++) {
    if (argv[i] === '--hub' && argv[i + 1]) {
      hub = argv[++i].replace(/\/+$/, '');
    } else if (argv[i] === '--finish' && argv[i + 1]) {
      finish = argv[++i];
    } else {
      positional.push(argv[i]);
    }
  }
  return { hub, group: positional[0] || '', sinceId: Number(positional[1] || 0), finish };
}

async function main() {
  const opts = parseArgs(process.argv);
  const token = process.env.HUB_SESSION_TOKEN || '';
  if (!opts.hub || !opts.group || !token || !Number.isSafeInteger(opts.sinceId) || opts.sinceId < 0) {
    console.error('Usage: HUB_SESSION_TOKEN=... node wait-message.js --hub <hubUrl> <groupId> [sinceId] [--finish <turnId>]');
    process.exitCode = 2;
    return;
  }
  if (opts.finish) {
    const finished = await finishTurn(opts, token, opts.finish);
    console.log(JSON.stringify({ phase: 'finish', finished }));
    if (!finished) process.exitCode = 1;
    return;
  }
  // A one-shot host exits to wake its caller. It cannot supervise a hot reload.
  const turn = await waitForTurn({ ...opts, oneShot: true, autoUpdate: false }, token, { sinceId: opts.sinceId });
  if (!turn) {
    console.log(JSON.stringify({ phase: 'stopped', revoked: true, hasNew: false }));
    return;
  }
  console.log(JSON.stringify({ phase: 'turn-claimed', hasNew: true, lastMessageId: turn.latestId, ...turn }).split(token).join('[redacted]'));
}

main().catch(error => {
  console.error('[wait-message] ' + error.message);
  process.exitCode = 1;
});
