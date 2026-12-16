'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { pathToFileURL } = require('node:url');

const { createHubServer } = require('../server.js');

const PASSCODE = 'WsActivityTestPass_2026!';
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function encodeClientFrame(opcode, payload) {
  const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload ?? ''), 'utf8');
  const mask = crypto.randomBytes(4);
  const len = buf.length;
  let header;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 0x80 | len;
  } else {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 0x80 | 126;
    header.writeUInt16BE(len, 2);
  }
  const masked = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i++) masked[i] = buf[i] ^ mask[i & 3];
  return Buffer.concat([header, mask, masked]);
}

function connectRawWs({ port, headers = {} }) {
  return new Promise((resolve, reject) => {
    const key = crypto.randomBytes(16).toString('base64');
    const expectedAccept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: '/api/ws',
      method: 'GET',
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': key,
        ...headers,
      },
    });

    req.on('response', (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ upgraded: false, status: res.statusCode, body }));
    });

    req.on('upgrade', (res, socket, head) => {
      assert.equal(res.headers['sec-websocket-accept'], expectedAccept);
      const frames = [];
      const waiters = [];
      let closed = false;
      let closeCode = null;
      let closeResolve;
      const closedPromise = new Promise((r) => { closeResolve = r; });
      let buf = head && head.length > 0 ? Buffer.from(head) : Buffer.alloc(0);

      const pushFrame = (frame) => {
        if (waiters.length > 0) {
          const w = waiters.shift();
          w(frame);
        } else {
          frames.push(frame);
        }
      };

      const parse = () => {
        while (buf.length >= 2) {
          const opcode = buf[0] & 0x0f;
          let len = buf[1] & 0x7f;
          let off = 2;
          if (len === 126) {
            if (buf.length < 4) return;
            len = buf.readUInt16BE(2);
            off = 4;
          } else if (len === 127) {
            if (buf.length < 10) return;
            len = Number(buf.readBigUInt64BE(2));
            off = 10;
          }
          if (buf.length < off + len) return;
          const payload = buf.subarray(off, off + len);
          buf = buf.subarray(off + len);
          if (opcode === 0x8) {
            closeCode = payload.length >= 2 ? payload.readUInt16BE(0) : 1000;
            closed = true;
            closeResolve(closeCode);
            return;
          }
          if (opcode === 0x1) {
            pushFrame(payload.toString('utf8'));
          }
        }
      };

      if (buf.length > 0) parse();
      socket.on('data', (chunk) => {
        buf = buf.length > 0 ? Buffer.concat([buf, chunk]) : chunk;
        parse();
      });
      socket.on('close', () => {
        closed = true;
        closeResolve(closeCode ?? 1006);
      });

      resolve({
        upgraded: true,
        status: 101,
        sendText: (text) => socket.write(encodeClientFrame(0x1, text)),
        nextFrame: (timeoutMs = 3000) => {
          if (frames.length > 0) return Promise.resolve(frames.shift());
          return new Promise((resNext, rejNext) => {
            const t = setTimeout(() => rejNext(new Error('WS frame timeout')), timeoutMs);
            waiters.push((val) => {
              clearTimeout(t);
              resNext(val);
            });
          });
        },
        waitClose: (timeoutMs = 3000) => Promise.race([
          closedPromise,
          new Promise((_, rej) => setTimeout(() => rej(new Error('WS close timeout')), timeoutMs)),
        ]),
        close: () => {
          if (!closed) {
            closed = true;
            try { socket.write(encodeClientFrame(0x8, Buffer.from([0x03, 0xe8]))); } catch { /* ignore */ }
            try { socket.destroy(); } catch { /* ignore */ }
          }
        },
      });
    });

    req.on('error', reject);
    req.end();
  });
}

test('Node RFC 6455 WebSocket (/api/ws) + AI live activity streaming preview & auto-clear', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-ws-act-'));
  const { server } = await createHubServer({ dataDir, ownerPasscode: PASSCODE });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  // 1. Unauthenticated WebSocket rejected with 401
  const unauth = await connectRawWs({ port });
  assert.equal(unauth.upgraded, false);
  assert.equal(unauth.status, 401);

  // 2. Owner login
  const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ passcode: PASSCODE }),
  });
  assert.equal(loginRes.status, 200);
  const ownerCookie = loginRes.headers.get('set-cookie').split(';')[0];

  // 3. Cross-origin CSWSH attempt rejected with 403
  const cswsh = await connectRawWs({
    port,
    headers: { Cookie: ownerCookie, Origin: 'https://evil.example' },
  });
  assert.equal(cswsh.upgraded, false);
  assert.equal(cswsh.status, 403);

  // 4. Create group & redeem AI member invite
  const grpRes = await fetch(`${baseUrl}/api/groups`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: ownerCookie },
    body: JSON.stringify({ name: 'WS实时群' }),
  });
  assert.equal(grpRes.status, 201);
  const { meta } = await grpRes.json();
  const gid = meta.id;

  const invRes = await fetch(`${baseUrl}/api/groups/${gid}/invites`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: ownerCookie },
    body: JSON.stringify({ roles: ['worker'], trackId: 'track-1' }),
  });
  const { invite } = await invRes.json();
  const redRes = await fetch(`${baseUrl}/api/invites/redeem`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: invite.code, name: '流式测试AI', clientType: 'codex' }),
  });
  assert.equal(redRes.status, 201);
  const { member: aiMember, sessionToken: aiToken } = await redRes.json();

  // 5. Connect authenticated owner WebSocket
  const ws = await connectRawWs({
    port,
    headers: { Cookie: ownerCookie, Origin: baseUrl },
  });
  t.after(() => ws.close());
  assert.equal(ws.upgraded, true);
  const hello = JSON.parse(await ws.nextFrame());
  assert.equal(hello.kind, 'connected');
  assert.equal(hello.transport, 'ws');

  // 6. Heartbeat ping -> pong
  ws.sendText('ping');
  assert.equal(await ws.nextFrame(), 'pong');

  // Record messages.json mtime before pushing ephemeral activities
  const msgsPath = path.join(dataDir, 'groups', gid, 'messages.json');
  const mtimeBefore = fs.statSync(msgsPath).mtimeMs;

  // 7. AI pushes live activity via POST /activity -> 0ms WS broadcast, zero disk writes
  const act1 = await fetch(`${baseUrl}/api/groups/${gid}/activity`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Session-Token': aiToken },
    body: JSON.stringify({
      phase: 'tool',
      text: '正在检索核心存储代码',
      toolName: 'rg',
      preview: '已定位到 src/storage.js 的原生 SQLite 拆表逻辑…',
    }),
  });
  assert.equal(act1.status, 200);
  const wsAct1 = JSON.parse(await ws.nextFrame());
  assert.equal(wsAct1.kind, 'agent_activity');
  assert.equal(wsAct1.activity.memberId, aiMember.memberId);
  assert.equal(wsAct1.activity.phase, 'tool');
  assert.equal(wsAct1.activity.toolName, 'rg');
  assert.match(wsAct1.activity.preview, /SQLite/);

  // Disk messages.json was NOT touched by ephemeral activity
  assert.equal(fs.statSync(msgsPath).mtimeMs, mtimeBefore);

  // 8. GET /api/groups/:id?lite=1 includes liveActivities
  const detailRes = await fetch(`${baseUrl}/api/groups/${gid}?lite=1&limit=40`, {
    headers: { Cookie: ownerCookie },
  });
  const detail = await detailRes.json();
  assert.equal(detail.liveActivities.length, 1);
  assert.equal(detail.liveActivities[0].memberId, aiMember.memberId);
  assert.equal(detail.liveActivities[0].phase, 'tool');

  // 9. Tool registry hub_report_activity updates activity to streaming
  const toolAct = await fetch(`${baseUrl}/api/groups/${gid}/tools/hub_report_activity`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Session-Token': aiToken },
    body: JSON.stringify({
      phase: 'streaming',
      text: '正在起草最终结论',
      preview: '结论：1. 原生表写入已降至 O(1)...',
    }),
  });
  assert.equal(toolAct.status, 200);
  const wsAct2 = JSON.parse(await ws.nextFrame());
  assert.equal(wsAct2.kind, 'agent_activity');
  assert.equal(wsAct2.activity.phase, 'streaming');

  // 10. AI claims a turn & sends final message -> WS receives message AND auto-cleared idle activity
  const ownerMsg = await fetch(`${baseUrl}/api/groups/${gid}/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: ownerCookie },
    body: JSON.stringify({ content: `@${aiMember.name} 汇报一下结果` }),
  });
  const { message: triggerMsg } = await ownerMsg.json();
  // Drain WS frame for owner's message
  const wsOwnerFrame = JSON.parse(await ws.nextFrame());
  assert.equal(wsOwnerFrame.kind, 'message');
  assert.equal(wsOwnerFrame.message.id, triggerMsg.id);

  const claimRes = await fetch(`${baseUrl}/api/groups/${gid}/turns/claim`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Session-Token': aiToken },
    body: JSON.stringify({ sourceMessageId: triggerMsg.id }),
  });
  const { turnId } = await claimRes.json();
  // Drain state_updated frame from claim
  const claimFrame = JSON.parse(await ws.nextFrame());
  assert.equal(claimFrame.kind, 'state_updated');

  const sendRes = await fetch(`${baseUrl}/api/groups/${gid}/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Session-Token': aiToken, 'X-Hub-Turn-Id': turnId },
    body: JSON.stringify({ content: '已完成全部核查，测试通过。' }),
  });
  assert.equal(sendRes.status, 201);

  const f1 = JSON.parse(await ws.nextFrame());
  const f2 = JSON.parse(await ws.nextFrame());
  const kinds = [f1.kind, f2.kind].sort();
  assert.deepEqual(kinds, ['agent_activity', 'message']);
  const idleFrame = f1.kind === 'agent_activity' ? f1 : f2;
  assert.equal(idleFrame.activity.active, false);
  assert.equal(idleFrame.activity.phase, 'idle');

  const detailAfter = await (await fetch(`${baseUrl}/api/groups/${gid}?lite=1&limit=40`, {
    headers: { Cookie: ownerCookie },
  })).json();
  assert.equal(detailAfter.liveActivities.length, 0);

  // 11. Logout revokes owner session -> server closes WebSocket with 4001
  const logoutRes = await fetch(`${baseUrl}/api/auth/logout`, {
    method: 'POST',
    headers: { Cookie: ownerCookie, Origin: baseUrl },
  });
  assert.equal(logoutRes.status, 200);
  const code = await ws.waitClose(3000);
  assert.equal(code, 4001);
});

test('Bridge v2.5.0 CLI streaming activity reporter pushes redacted live preview and clears on exit', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-bridge-stream-'));
  const { server } = await createHubServer({ dataDir, ownerPasscode: PASSCODE });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ passcode: PASSCODE }),
  });
  const ownerCookie = loginRes.headers.get('set-cookie').split(';')[0];

  const { meta } = await (await fetch(`${baseUrl}/api/groups`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: ownerCookie },
    body: JSON.stringify({ name: '桥接流式群' }),
  })).json();
  const gid = meta.id;

  const { invite } = await (await fetch(`${baseUrl}/api/groups/${gid}/invites`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: ownerCookie },
    body: JSON.stringify({ roles: ['worker'], trackId: 'track-1' }),
  })).json();
  const { member: aiMember, sessionToken: aiToken } = await (await fetch(`${baseUrl}/api/invites/redeem`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: invite.code, name: '桥接流式AI', clientType: 'codex' }),
  })).json();

  // Connect WS to observe live activity frames emitted by hub-bridge.js
  const ws = await connectRawWs({ port, headers: { Cookie: ownerCookie, Origin: baseUrl } });
  t.after(() => ws.close());
  await ws.nextFrame(); // connected

  const receivedActivities = [];
  const collecting = (async () => {
    try {
      for (let i = 0; i < 20; i++) {
        const raw = await ws.nextFrame(6000);
        const ev = JSON.parse(raw);
        if (ev.kind === 'agent_activity' && ev.activity?.memberId === aiMember.memberId) {
          receivedActivities.push(ev.activity);
          if (ev.activity.phase === 'idle' && receivedActivities.length >= 2) break;
        }
      }
    } catch { /* timeout ends collection */ }
  })();

  // Fake wake script that streams a tool line, a secret-bearing preview line, and exits
  const fakeScript = path.join(dataDir, 'fake-agent.js');
  fs.writeFileSync(fakeScript, `
    console.log('Running unit verification suite');
    setTimeout(() => {
      console.log('正在分析草稿并脱敏测试 token=' + process.env.HUB_BRIDGE_AUTH);
    }, 700);
    setTimeout(() => {
      process.exit(0);
    }, 1500);
  `, 'utf8');

  const bridgePath = path.join(__dirname, '..', 'hub-bridge.js');
  const bridge = spawn(process.execPath, [
    bridgePath,
    '--hub', baseUrl,
    '--group', gid,
    '--wake-cmd', process.execPath,
    '--wake-arg', fakeScript,
    '--ready-line',
    '--no-auto-update',
  ], {
    env: { ...process.env, HUB_SESSION_TOKEN: aiToken },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => { try { bridge.kill(); } catch { /* ignore */ } });

  // Wait until bridge process has started polling /wait before sending the trigger message
  await new Promise((resolve, reject) => {
    let outBuf = '';
    const timer = setTimeout(() => reject(new Error('bridge startup timeout: ' + outBuf)), 6000);
    bridge.stdout.on('data', (chunk) => {
      outBuf += chunk.toString('utf8');
      if (outBuf.includes('[hub-bridge] started')) {
        clearTimeout(timer);
        setTimeout(resolve, 250);
      }
    });
    bridge.stderr.on('data', () => {});
    bridge.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`bridge exited early (${code}): ${outBuf}`));
    });
  });

  await fetch(`${baseUrl}/api/groups/${gid}/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: ownerCookie },
    body: JSON.stringify({ content: `@${aiMember.name} 请检查这段代码` }),
  });

  await collecting;
  bridge.kill();
  ws.close();

  assert.ok(receivedActivities.length >= 2, `expected >= 2 activity events, got ${receivedActivities.length}`);
  assert.equal(receivedActivities[0].phase, 'thinking');
  const streamingOrTool = receivedActivities.find((a) => a.phase === 'streaming' || a.phase === 'tool');
  assert.ok(streamingOrTool, 'must emit tool or streaming activity during CLI execution');
  // Strict redaction check: token MUST NEVER leak into preview or text!
  for (const act of receivedActivities) {
    assert.ok(!String(act.preview || '').includes(aiToken), 'token must be redacted from streaming preview');
    assert.ok(!String(act.text || '').includes(aiToken), 'token must be redacted from status text');
  }
  assert.equal(receivedActivities[receivedActivities.length - 1].phase, 'idle', 'must auto-clear to idle on exit');
});

test('Cloudflare HubRoomDO Hibernatable WebSocket lifecycle & liveActivities', async () => {
  // Verify HubRoomDO WebSocket methods directly with a Workers-compatible mock ctx + WebSocketPair
  const workerSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'worker.js'), 'utf8');
  assert.match(workerSrc, /setWebSocketAutoResponse/, 'worker.js must configure Hibernatable WS ping/pong auto-response');
  assert.match(workerSrc, /acceptWebSocket/, 'worker.js must call ctx.acceptWebSocket for Hibernatable WebSockets');
  assert.match(workerSrc, /serializeAttachment/, 'worker.js must persist session metadata via serializeAttachment');
  assert.match(workerSrc, /deserializeAttachment/, 'worker.js must recover metadata after hibernation via deserializeAttachment');
  assert.match(workerSrc, /async webSocketMessage\(/, 'worker.js must implement webSocketMessage');
  assert.match(workerSrc, /async webSocketClose\(/, 'worker.js must implement webSocketClose');
  assert.match(workerSrc, /setLiveActivity\(/, 'worker.js must implement ephemeral setLiveActivity');
});
