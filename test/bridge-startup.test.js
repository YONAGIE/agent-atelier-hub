'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const http = require('node:http');
const path = require('node:path');
const { createInterface } = require('node:readline');
const { setTimeout: delay } = require('node:timers/promises');

// Exercise the real supervisor/worker handshake without a model or external Hub.
async function fixture(t, answer, legacyParent = false) {
  const requests = [];
  const server = http.createServer((req, res) => {
    const route = new URL(req.url, 'http://localhost').pathname.split('/').at(-1);
    req.resume();
    requests.push(route);
    const [status, payload] = answer(route, requests.length, req);
    if (status === 0) {
      // Leave the old worker in flight while its supervisor begins a reload.
      setTimeout(() => res.destroy(), 500);
      return;
    }
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(payload));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const scope = legacyParent ? ['--worker-internal', '--handover-stdin'] : ['--supervise'];
  const child = spawn(process.execPath, [
    path.resolve(__dirname, '../hub-bridge.js'), ...scope,
    '--hub', 'http://127.0.0.1:' + server.address().port, '--group', 'room', '--since', '10',
    '--reload-timeout-ms', '3000', '--wake-cmd', process.execPath,
    '--wake-arg', '-e', '--wake-arg', 'process.stdin.resume()',
  ], {
    windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, HUB_SESSION_TOKEN: 'fixture-session', HUB_BRIDGE_AUTH: '' },
  });
  const events = [];
  const exit = once(child, 'exit').then(([code]) => code);
  child.stderr.resume();
  child.stdin.on('error', () => {});
  const send = cmd => child.stdin.write(JSON.stringify(cmd) + '\n');
  if (legacyParent) send({ sessionToken: 'fixture-session', previousVersion: '2.8.0', sinceId: 10 });
  createInterface({ input: child.stdout }).on('line', line => {
    if (line.startsWith('{')) events.push(JSON.parse(line));
  });
  async function until(check) {
    const deadline = Date.now() + 14000;
    while (!check()) {
      if (child.exitCode !== null || Date.now() > deadline) {
        assert.fail('Unexpected bridge state ' + JSON.stringify({ requests, events, exit: child.exitCode }));
      }
      await delay(25);
    }
  }
  t.after(async () => {
    if (child.exitCode === null) {
      send({ action: 'drain' });
      const deadline = setTimeout(() => child.kill(), 4000);
      await exit;
      clearTimeout(deadline);
    }
    server.closeAllConnections();
    server.close();
  });
  return { events, requests, send, until, exit };
}

const quota = () => [503, { code: 'DO_QUOTA_EXCEEDED', retryAfterSeconds: 3600 }];

test('supervisor survives quota at startup and remains controllable without polling', async t => {
  const { events, requests, send, until } = await fixture(t, quota);
  await until(() => events.some(e => e.event === 'bridge_waiting'));
  assert.equal(events[0].reason, 'quota');
  await delay(3200); // longer than the supervisor startup timeout
  send({ action: 'ping' });
  await until(() => events.some(e => e.event === 'bridge_pong'));
  assert.equal(events.find(e => e.event === 'bridge_pong').listening, false);
  assert.equal(events.some(e => e.event === 'bridge_ready'), false);
  assert.deepEqual(requests, ['wait']);
});

test('two startup outages followed by recovery emit ready once and deliver one turn', async t => {
  const { events, requests, until } = await fixture(t, (route, count) => {
    if (count < 3) return [502, {}];
    const agentContext = { canStart: true };
    if (count === 3) return [200, { hasNew: true, lastMessageId: 11, messages: [{ id: 11, content: 'fixture' }], agentContext }];
    if (route === 'claim') return [200, { turnId: 'fixture-turn', agentContext }];
    if (route === 'finish') return [200, { finished: true }];
    return [200, { hasNew: false, lastMessageId: 11, agentContext }];
  });
  await until(() => requests.includes('finish'));
  assert.deepEqual(events.filter(e => e.event === 'bridge_waiting' || e.event === 'bridge_ready')
    .map(e => e.event), ['bridge_waiting', 'bridge_ready']);
  assert.equal(requests.filter(r => r === 'claim').length, 1);
});

test('authentication rejection at startup exits without entering waiting or ready', { timeout: 12000 }, async t => {
  const { events, exit, requests } = await fixture(t, () => [401, {}]);
  assert.equal(await exit, 1);
  assert.deepEqual(requests, ['wait']);
  assert.equal(events.length, 0);
});

test('2.8.0 supervisor handshake acknowledges process startup during quota without claiming authentication', async t => {
  const { events, until, requests } = await fixture(t, quota, true);
  await until(() => events.some(e => e.event === 'bridge_ready'));
  assert.equal(events[0].authenticated, false);
  assert.equal(events[0].listening, false);
  assert.deepEqual(requests, ['wait']);
});

for (const recovered of [true, false]) {
  test('controlled reload after lost claim ACK ' + (recovered ? 'delivers once' : 'skips a completed replay'), async t => {
    const claims = [];
    const pages = [];
    const source = { id: 11, type: 'chat', content: 'fixture-message-private' };
    const { events, requests, send, until } = await fixture(t, (route, count, req) => {
      const agentContext = { canStart: false, reason: 'turn_active' };
      if (route === 'wait' && !claims.length) {
        return [200, { hasNew: true, messages: [source], lastMessageId: 11, agentContext: { canStart: true } }];
      }
      if (route === 'wait') return [200, { hasNew: false, lastMessageId: 12, agentContext }];
      if (route === 'messages') {
        pages.push(req.url);
        return [200, { messages: [source] }];
      }
      if (route === 'claim') {
        claims.push(req.headers['x-bridge-claim-id']);
        if (claims.length === 1) return [0];
        return [200, { turnId: 'fixture-turn', agentContext, replayed: true, recovered }];
      }
      return [200, { finished: true }];
    });
    await until(() => claims.length === 1);
    send({ action: 'reload' });
    await until(() => requests.filter(r => r === 'wait').length >= 3);
    assert.ok(events.some(e => e.event === 'bridge_reloaded' && e.generation === 2));
    assert.deepEqual(pages, ['/api/groups/room/messages?beforeId=12&limit=1']);
    assert.match(claims[0], /^[a-f0-9]{32}$/);
    assert.deepEqual(claims, [claims[0], claims[0]]);
    assert.equal(requests.filter(r => r === 'finish').length, recovered ? 1 : 0);
    assert.equal(JSON.stringify(events).includes(claims[0]), false);
    assert.equal(JSON.stringify(events).includes(source.content), false);
  });
}
