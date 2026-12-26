'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const { posix } = require('node:path');
const { createHub } = require('../hub-core');
const { waitForTurn, finishTurn, startDesktopRpcServer } = require('../hub-bridge');
const { canClaimFromMessage } = require('../src/core/turns.cjs');

const opts = { hub: 'https://fixture.invalid', group: 'room' };
const token = 'fixture-session';
const feed = (id) => Response.json({
  agentContext: { canStart: true }, lastMessageId: id, hasNew: true, messages: [{ id }],
});
const quota = () => Response.json({ code: 'DO_QUOTA_EXCEEDED', retryAfterSeconds: 3600 }, { status: 503 });

function captureDelays(t) {
  const delays = [];
  t.mock.method(globalThis, 'setTimeout', (fn, ms) => {
    delays.push(ms);
    queueMicrotask(fn);
  });
  t.mock.method(Math, 'random', () => 0.5);
  return delays;
}

test('a lost claim ACK is recoverable only for the same request and active turn', async (t) => {
  const data = new Map();
  const hub = createHub({
    fs: {
      readJsonReadOnly: (key, fallback) => data.get(key) ?? fallback,
      writeJsonAtomic: (key, value) => data.set(key, structuredClone(value)),
      mkdirSync() {}, existsSync: key => data.has(key), readdirSync: () => [],
    },
    path: posix, dataDir: '/data',
  });
  hub.createGroup({ id: opts.group, name: 'Synthetic' });
  const { member } = hub.joinGroup(opts.group, { name: 'Bench-Codex', roles: ['worker'] });
  const { message } = hub.sendMessage(opts.group, {
    memberId: 'owner', type: 'chat', content: '@Bench-Codex ping', mentionMemberIds: [member.memberId],
  });
  const claim = id => hub.claimTurn(opts.group, member.memberId, message.id, id);
  const delays = captureDelays(t);
  const requestIds = [];
  let waits = 0;
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (url.includes('/wait?')) return ++waits === 1 ? feed(message.id) : Response.json({ revoked: true });
    if (requestIds.length > 1) return Response.json({}, { status: 401 });
    requestIds.push(init.headers['X-Bridge-Claim-Id']);
    const result = claim(requestIds.at(-1));
    if (requestIds.length === 1) throw new Error('simulated lost ACK');
    return Response.json(result);
  });
  const turn = await waitForTurn(opts, token, { sinceId: message.id - 1 });
  assert.equal(turn.sourceMessageId, message.id);
  assert.equal(waits, 1);
  assert.deepEqual(delays, [2000]);
  assert.match(requestIds[0], /^[a-f0-9]{32}$/);
  assert.deepEqual(requestIds, [requestIds[0], requestIds[0]]);
  assert.equal(turn.agentContext.track.currentTotalRound, 1);
  assert.equal(claim().replayed, true);
  assert.notEqual(claim().recovered, true);
  assert.notEqual(claim('a'.repeat(32)).recovered, true);
  hub.finishTurn(opts.group, member.memberId, turn.turnId);
  assert.notEqual(claim(requestIds[0]).recovered, true);
});

test('claim and finish honour quota pauses, transient claim errors back off independently', async (t) => {
  const delays = captureDelays(t);
  let waits = 0, claims = 0, finishes = 0;
  t.mock.method(globalThis, 'fetch', async url => {
    if (url.includes('/wait?')) { waits++; return feed(11); }
    if (url.endsWith('/finish')) return ++finishes === 1 ? quota() : Response.json({ finished: true });
    if (++claims < 3) return Response.json({}, { status: 502 });
    if (claims === 3) return quota();
    return Response.json({ turnId: 'fixture-turn', agentContext: { canStart: false } });
  });
  const turn = await waitForTurn(opts, token, { sinceId: 10 });
  assert.equal(await finishTurn(opts, token, turn.turnId), true);
  assert.deepEqual([waits, claims, finishes], [1, 4, 2]);
  assert.deepEqual(delays, [2000, 4000, 3600000, 3600000]);
});

test('desktop reads and replies preserve intervening requests for the next wait', async t => {
  const runtime = { sinceId: 11, desktopTurn: { turnId: 'turn-11', sourceMessageId: 11 } };
  const server = await startDesktopRpcServer({ ...opts, session: randomUUID() }, token, runtime);
  t.after(() => server.close());
  const rpcSecret = fs.readFileSync(server.secretPath, 'utf8').trim();
  const call = action => new Promise((resolve, reject) => {
    const socket = net.createConnection(server.pipePath);
    let data = '';
    socket.setEncoding('utf8');
    socket.once('error', reject);
    socket.once('connect', () => socket.write(JSON.stringify({ action, content: 'done', rpcSecret, sourceMessageId: 11 }) + '\n'));
    socket.on('data', chunk => { data += chunk; });
    socket.once('end', () => resolve(JSON.parse(data)));
  });
  let cursor;
  t.mock.method(globalThis, 'fetch', async url => {
    if (url.includes('/messages?')) return Response.json({ messages: [{ id: 11 }, { id: 12 }] });
    if (url.endsWith('/messages')) return Response.json({ message: { id: 14 } });
    if (url.includes('/wait?')) {
      cursor = new URL(url).searchParams.get('sinceId');
      return feed(13);
    }
    if (url.endsWith('/claim')) return Response.json({ turnId: 'turn-13', agentContext: {} });
    return Response.json({});
  });
  assert.equal((await call('read')).ok, true);
  assert.equal(runtime.sinceId, 11);
  // The owner sends #13 while the agent is working. Its response gets #14.
  assert.equal((await call('report')).messageId, 14);
  assert.equal((await call('finish')).reportId, 14);
  assert.equal(runtime.sinceId, 11);
  assert.equal((await waitForTurn(opts, token, runtime)).sourceMessageId, 13);
  assert.equal(cursor, '11');
});

test('explicit reply authors avoid N+1 lookups, legacy replies and checkpoints retain their semantics', () => {
  const group = { members: [{ memberId: 'me', trackId: 't', roles: ['worker'] }] };
  let lookups = 0;
  const eligible = (replyTo, type = 'chat') => canClaimFromMessage(group, 'me', {
    type, memberId: 'other', replyTo,
  }, id => { lookups++; return { memberId: 'me', blockerKind: id === 2 ? 'progress_checkpoint' : null }; });
  for (let i = 0; i < 1000; i++) assert.equal(eligible({ id: i + 3, memberId: 'owner' }), false);
  assert.equal(eligible({ id: 1, memberId: 'me' }), true);
  assert.equal(lookups, 0);
  assert.equal(eligible({ id: 1 }), true);
  assert.equal(eligible({ id: 2, memberId: 'me' }, 'decision'), false);
  assert.equal(lookups, 2);
});
