'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { setImmediate: tick } = require('node:timers/promises');
const http = require('node:http');
const { createHash } = require('node:crypto');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { createInterface } = require('node:readline');
const { waitForTurn } = require('../hub-bridge.js');

const token = 'fake-session-for-local-test';
const opts = { hub: 'https://hub.example.test', group: 'room' };
const empty = { wakeTransport: 'ws-ticket', lastMessageId: 10, hasNew: false, agentContext: { canStart: true } };
const actionable = { ...empty, hasNew: true, messages: [{ id: 11 }], lastMessageId: 11 };
const claimed = { turnId: 'test-turn', agentContext: { canStart: true } };
const clockTests = { skip: Number(process.versions.node.split('.')[0]) < 22 };

function fakeHub(t, respond, issueTicket = null) {
  const oldFetch = globalThis.fetch;
  const oldSocket = globalThis.WebSocket;
  const sockets = [];
  const requests = [];
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'] });
  t.after(() => {
    globalThis.fetch = oldFetch;
    globalThis.WebSocket = oldSocket;
  });
  globalThis.fetch = async (target, init) => {
    const url = new URL(target);
    assert.equal(init.headers['X-Session-Token'], token);
    assert.equal(url.search.includes(token), false);
    requests.push(url);
    if (url.pathname.endsWith('/ws-ticket')) {
      assert.equal(init.method, 'POST');
      return issueTicket ? issueTicket() : Response.json({ ticket: 'single-use-' + sockets.length });
    }
    if (url.pathname.endsWith('/turns/claim')) {
      assert.deepEqual(JSON.parse(init.body), { sourceMessageId: 11 });
      return Response.json(claimed);
    }
    assert.equal(url.pathname, '/api/groups/room/wait');
    assert.ok(url.searchParams.get('immediate') === '1' || url.searchParams.get('timeout') === '0');
    return respond(url);
  };
  globalThis.WebSocket = class extends EventTarget {
    constructor(url) {
      super();
      this.pings = 0;
      this.url = String(url);
      sockets.push(this);
      queueMicrotask(() => this.receive('connected'));
    }
    receive(kind) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ kind }) })); }
    send(data) {
      assert.equal(data, 'ping');
      this.pings++;
      this.dispatchEvent(new MessageEvent('message', { data: 'pong' }));
    }
    close(code) { this.closed = true; this.closeCode = code; this.dispatchEvent(new Event('close')); }
  };
  return { sockets, requests };
}

test('AI WS: one simulated hour uses no idle HTTP requests; only /wait can trigger a claim', clockTests, async (t) => {
  let answer = empty;
  const { sockets, requests } = fakeHub(t, () => Response.json(answer));
  const turn = waitForTurn(opts, token, { sinceId: 9 });
  await tick();
  assert.equal(sockets[0].url, 'wss://hub.example.test/api/groups/room/ws?ticket=single-use-0');
  assert.equal(requests.length, 3); // probe, ticket, handshake catch-up
  assert.equal(requests.at(-1).searchParams.get('sinceId'), '10');
  for (const kind of ['read_updated', 'agent_activity', 'presence_updated', 'message', 'connected']) {
    sockets[0].receive(kind);
  }
  for (let i = 0; i < 60; i++) t.mock.timers.tick(60_000);
  await tick();
  assert.equal(sockets[0].pings, 60);
  assert.equal(requests.length, 3);
  for (let i = 0; i < 10; i++) sockets[0].receive('wake');
  await tick();
  assert.equal(requests.length, 4, 'a burst of hints should coalesce into one read');
  answer = actionable;
  sockets[0].receive('wake');
  await tick();
  assert.equal(requests.length, 6);
  assert.equal((await turn).sourceMessageId, 11);
  assert.equal(sockets[0].closed, true);
  assert.equal(sockets[0].closeCode, 1000);
});

test('AI WS reconnect rechecks the same cursor with a fresh ticket; no lost in-flight hints', clockTests, async (t) => {
  let checks = 0;
  let resume;
  const { sockets, requests } = fakeHub(t, () => {
    checks++;
    if (checks === 4) return new Promise((resolve) => { resume = () => resolve(Response.json(empty)); });
    return Response.json(checks >= 5 ? actionable : empty);
  });
  const result = waitForTurn(opts, token, { sinceId: 10 });
  await tick();
  sockets[0].close();
  await tick();
  assert.equal(sockets.length, 1, 'no immediate reconnect loop');
  t.mock.timers.tick(3_000);
  await tick();
  assert.equal(sockets.length, 2);
  assert.notEqual(sockets[1].url, sockets[0].url);
  sockets[1].receive('wake');
  resume();
  await tick();
  assert.equal(checks, 5);
  assert.equal((await result).sourceMessageId, 11);
  const waits = requests.filter((url) => url.pathname.endsWith('/wait'));
  assert.ok(waits.every((url) => url.searchParams.get('sinceId') === '10'));
  assert.equal(requests.filter((url) => url.pathname.endsWith('/turns/claim')).length, 1);
});

test('AI WS: missing native WebSocket sleeps locally for 30s; drain interrupts idle sleep', clockTests, async (t) => {
  const { requests } = fakeHub(t, () => Response.json(empty));
  globalThis.WebSocket = undefined;
  const runtime = { sinceId: 10 };
  const result = waitForTurn(opts, token, runtime);
  await tick();
  t.mock.timers.tick(29_999);
  await tick();
  assert.equal(requests.length, 1);
  t.mock.timers.tick(1);
  await tick();
  assert.equal(requests.length, 2);
  assert.equal(requests[1].searchParams.get('timeout'), '0');
  runtime.drainRequested = true;
  runtime.waitAbort.abort();
  assert.equal((await result).controlInterrupt, true);
});

test('AI WS: unavailable ticket endpoint backs off, revoked credentials stop after authenticated confirmation', clockTests, async (t) => {
  let tickets = 0;
  const { sockets, requests } = fakeHub(t,
    () => tickets === 2 ? Response.json({ revoked: true }, { status: 401 }) : Response.json(empty),
    () => Response.json({}, { status: ++tickets === 1 ? 404 : 403 }),
  );
  const result = waitForTurn(opts, token, { sinceId: 10 });
  await tick();
  assert.equal(requests.length, 3);
  t.mock.timers.tick(1_000);
  await tick();
  assert.equal(tickets, 1);
  t.mock.timers.tick(2_000);
  await tick();
  assert.equal(tickets, 2);
  assert.equal(await result, null);
  assert.equal(requests.length, 5);
  assert.equal(sockets.length, 0);
});

test('AI WS: abort during a quiet connection releases all handles, quota errors respect the reported reset', clockTests, async (t) => {
  let limited = false;
  const { requests, sockets } = fakeHub(t, () => limited
    ? Response.json({ code: 'DO_QUOTA_EXCEEDED', retryAfterSeconds: 3_600 }, { status: 503 })
    : Response.json(empty));
  const runtime = { sinceId: 10 };
  const result = waitForTurn(opts, token, runtime);
  await tick();
  limited = true;
  sockets[0].receive('wake');
  await tick();
  limited = false;
  t.mock.timers.tick(900_000);
  await tick();
  assert.equal(requests.length, 4);
  t.mock.timers.tick(2_700_000);
  await tick();
  assert.equal(requests.length, 5);
  runtime.pendingReload = { fromHub: false };
  runtime.waitAbort.abort();
  assert.equal((await result).controlInterrupt, true);
  assert.equal(sockets[0].closed, true);
});

// Exercise Node's actual network stack and the distributed standalone scripts
// on loopback, including the one-shot process exit and MCP's bounded waits.
async function localHub(t) {
  const stats = { tickets: 0, claims: 0, checks: 0, ready: false };
  const server = http.createServer((req, res) => {
    assert.equal(req.headers['x-session-token'], token);
    const path = req.url.split('?')[0];
    let data;
    if (path === '/api/groups/room/ws-ticket') {
      stats.tickets++;
      data = { ticket: 'ticket' };
    } else if (path === '/api/groups/room/wait') {
      stats.checks++;
      data = stats.ready ? actionable : { ...empty, bridgeUpdate: { action: 'reload', mode: 'manual', requestId: 'push' } };
    } else {
      assert.equal(path, '/api/groups/room/turns/claim');
      stats.claims++;
      data = claimed;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(data));
  });
  let socket;
  function emit(kind) {
    const body = Buffer.from(JSON.stringify({ kind }));
    socket.write(Buffer.concat([Buffer.from([0x81, body.length]), body]));
  }
  server.on('upgrade', (req, client) => {
    assert.equal(req.url, '/api/groups/room/ws?ticket=ticket');
    assert.equal(req.headers['x-session-token'], undefined);
    socket = client;
    client.on('data', (chunk) => { if ((chunk[0] & 15) === 8) client.end(Buffer.from([0x88, 0])); });
    const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    client.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
    emit('connected');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { socket?.destroy(); server.closeAllConnections(); server.close(); });
  const hub = 'http://127.0.0.1:' + server.address().port;
  const launch = (script, ...args) => {
    const child = spawn(process.execPath, [require.resolve('../' + script), ...args], {
      env: { ...process.env, HUB_URL: hub, HUB_SESSION_TOKEN: token, AGENT_API_KEY: '' },
      stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
    });
    t.after(() => { if (child.exitCode == null) child.kill(); });
    child.stderr.on('data', (chunk) => assert.equal(chunk.toString().includes(token), false));
    return { child, output: createInterface({ input: child.stdout }), exit: once(child, 'exit') };
  };
  return { stats, launch, wake: () => { stats.ready = true; emit('wake'); } };
}

const realWsTests = { timeout: 10_000, skip: typeof globalThis.WebSocket !== 'function' };

test('wait-message waits for a real task even with a pending reload and exits after one claim', realWsTests, async (t) => {
  const { launch, stats, wake } = await localHub(t);
  const { output, exit } = launch('wait-message.js', 'room', '10');
  const response = once(output, 'line');
  const deadline = Date.now() + 5_000;
  while (stats.checks < 2 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(stats.checks, 2);
  wake();
  const [line] = await response;
  assert.equal(line.includes(token), false);
  assert.equal(JSON.parse(line).phase, 'turn-claimed');
  assert.equal((await exit)[0], 0);
  assert.equal(stats.claims, 1);
});

test('MCP bounded waits reuse one socket, perform no idle HTTP poll and never auto-claim', realWsTests, async (t) => {
  const { launch, stats, wake } = await localHub(t);
  const { child, output, exit } = launch('mcp-server.js');
  async function poll(id) {
    const line = once(output, 'line');
    child.stdin.write(JSON.stringify({ id, method: 'tools/call', params: {
      name: 'wait_for_messages', arguments: { group_id: 'room', since_id: 10, timeout_sec: 1 },
    } }) + '\n');
    return JSON.parse(JSON.parse((await line)[0]).result.content[0].text);
  }
  assert.equal((await poll(1)).hasNew, false);
  assert.equal((await poll(2)).hasNew, false);
  assert.equal(stats.checks, 2);
  const next = poll(3);
  wake();
  assert.equal((await next).messages[0].id, 11);
  assert.equal(stats.tickets, 1);
  assert.equal(stats.claims, 0);
  child.stdin.end();
  assert.equal((await exit)[0], 0);
});
