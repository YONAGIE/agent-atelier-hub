'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const readline = require('node:readline');
const { DatabaseSync } = require('node:sqlite');

function createJsonClient(baseUrl, authHeaders = {}) {
  return async (urlPath, opts = {}) => {
    const res = await fetch(`${baseUrl}${urlPath}`, {
      ...opts,
      headers: {
        'Content-Type': 'application/json',
        ...authHeaders,
        ...(opts.headers || {}),
      },
    });
    const text = await res.text();
    let data = {};
    try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text }; }
    return { status: res.status, headers: res.headers, data };
  };
}

async function startTestServer(dataDir, ownerPasscode) {
  const { createHubServer } = require('../server.js');
  const { server, service } = await createHubServer({
    dataDir,
    env: { OWNER_PASSCODE: ownerPasscode },
    host: '127.0.0.1',
    port: 0,
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  return {
    baseUrl,
    service,
    close: async () => {
      service.dispose();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

function createBridgeHarness(scriptPath, args, env = {}) {
  const child = spawn(process.execPath, [scriptPath, ...args], {
    env: { ...process.env, ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const events = [];
  const rawOut = [];
  const rawErr = [];
  const waiters = [];

  const notifyWaiters = () => {
    for (let i = waiters.length - 1; i >= 0; i--) {
      const w = waiters[i];
      const match = events.find((e) => w.pred(e));
      if (match) {
        waiters.splice(i, 1);
        clearTimeout(w.timer);
        w.resolve(match);
      }
    }
  };

  const rl = readline.createInterface({ input: child.stdout });
  rl.on('line', (line) => {
    rawOut.push(line);
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === 'object' && parsed.event) {
        events.push(parsed);
        notifyWaiters();
      }
    } catch { /* plain log line */ }
  });
  child.stderr.on('data', (chunk) => rawErr.push(String(chunk)));

  const exitPromise = new Promise((resolve) => {
    child.once('exit', (code, signal) => resolve({ code, signal }));
  });

  const waitForEvent = (pred, timeoutMs = 15_000, label = 'event') => {
    const existing = events.find(pred);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const entry = {
        pred,
        resolve,
        timer: setTimeout(() => {
          const idx = waiters.indexOf(entry);
          if (idx >= 0) waiters.splice(idx, 1);
          reject(new Error(`Timeout waiting for ${label}. stdout=${rawOut.join(' | ')} stderr=${rawErr.join(' | ')}`));
        }, timeoutMs),
      };
      waiters.push(entry);
    });
  };

  return {
    child,
    events,
    rawOut,
    rawErr,
    exitPromise,
    waitForEvent,
    sendLine(obj) {
      child.stdin.write(JSON.stringify(obj) + '\n');
    },
    kill() {
      try { rl.close(); } catch {}
      try { child.kill(); } catch {}
    },
  };
}

async function waitForFileContent(filePath, pred, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(filePath)) {
      const content = fs.readFileSync(filePath, 'utf8');
      if (pred(content)) return content;
    }
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error(`Timeout waiting for file ${filePath}`);
}

test('Same-seat one-time reconnect code rotates token, retires stale turn, preserves seat/history, enforces guards and single-use', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-reconnect-'));
  const ownerPasscode = 'reconnect-owner-2026';
  const srv = await startTestServer(tmpDir, ownerPasscode);
  try {
    const anon = createJsonClient(srv.baseUrl);
    const login = await anon('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ passcode: ownerPasscode }),
    });
    assert.equal(login.status, 200);
    const owner = createJsonClient(srv.baseUrl, { Authorization: `Bearer ${login.data.token}` });

    const created = await owner('/api/groups', {
      method: 'POST',
      body: JSON.stringify({ name: '重连测试群', trackTitle: '主线一', trackGoal: '验收同席位重连口令' }),
    });
    assert.equal(created.status, 201);
    const groupId = created.data.meta.id;
    const trackId = created.data.state.tracks[0].id;
    const gPath = `/api/groups/${encodeURIComponent(groupId)}`;

    const inv = await owner(`${gPath}/invites`, {
      method: 'POST',
      body: JSON.stringify({ trackId, roles: ['worker', 'reviewer'], maxUses: 1 }),
    });
    assert.equal(inv.status, 201);

    const joined = await anon('/api/invites/redeem', {
      method: 'POST',
      body: JSON.stringify({
        code: inv.data.invite.code,
        name: '青松Codex',
        remark: '负责热更新联调',
        clientType: 'codex',
      }),
    });
    assert.equal(joined.status, 201);
    const memberId = joined.data.member.memberId;
    const oldToken = joined.data.sessionToken;
    const oldAgent = createJsonClient(srv.baseUrl, { 'X-Session-Token': oldToken });

    // Sync session history & claim an active turn to simulate a mid-turn crash.
    const syncRes = await oldAgent(`${gPath}/members/${encodeURIComponent(memberId)}/session`, {
      method: 'POST',
      body: JSON.stringify({ mode: 'replace', turns: [{ role: 'user', text: '历史任务' }, { role: 'assistant', text: '已留档' }] }),
    });
    assert.equal(syncRes.status, 200);

    const cmd = await owner(`${gPath}/messages`, {
      method: 'POST',
      body: JSON.stringify({ trackId, type: 'command', content: '@青松Codex 请处理首轮任务' }),
    });
    assert.equal(cmd.status, 201);

    const claimed = await oldAgent(`${gPath}/turns/claim`, {
      method: 'POST',
      body: JSON.stringify({ sourceMessageId: cmd.data.message.id }),
    });
    assert.equal(claimed.status, 200);
    assert.equal(claimed.data.agentContext.member.status, 'working');

    // Guard checks: AI cannot issue reconnect codes; owner seat cannot get reconnect code.
    const aiAttempt = await oldAgent(`${gPath}/members/${encodeURIComponent(memberId)}/reconnect-code`, {
      method: 'POST',
      body: JSON.stringify({}),
    });
    assert.equal(aiAttempt.status, 403);

    const ownerSeatAttempt = await owner(`${gPath}/members/owner/reconnect-code`, {
      method: 'POST',
      body: JSON.stringify({}),
    });
    assert.equal(ownerSeatAttempt.status, 400);

    // Owner issues one-time reconnect code.
    const issued = await owner(`${gPath}/members/${encodeURIComponent(memberId)}/reconnect-code`, {
      method: 'POST',
      body: JSON.stringify({ expiresInMinutes: 30 }),
    });
    assert.equal(issued.status, 201);
    const rc = issued.data.reconnect.code;
    assert.match(rc, /^RC-[A-Z0-9]{4}-[A-Z0-9]{4}$/);
    assert.equal(issued.data.reconnect.memberId, memberId);
    assert.equal(issued.data.reconnect.mode, 'reconnect');
    assert.ok(issued.data.prompt.includes(rc));

    // Normal invite list must not be polluted by reconnect codes.
    const invList = await owner(`${gPath}/invites`);
    assert.equal(invList.status, 200);
    assert.equal(invList.data.invites.some((x) => x.code === rc), false);

    // Redeem reconnect code without providing name; keeps exact memberId/roles/track/history and retires stale turn.
    const redeemed = await anon('/api/invites/redeem', {
      method: 'POST',
      body: JSON.stringify({ code: rc }),
    });
    assert.equal(redeemed.status, 201);
    assert.equal(redeemed.data.reconnected, true);
    assert.equal(redeemed.data.retiredStaleTurn, true);
    assert.equal(redeemed.data.member.memberId, memberId);
    assert.equal(redeemed.data.member.name, '青松Codex');
    assert.equal(redeemed.data.member.remark, '负责热更新联调');
    assert.deepEqual(redeemed.data.member.roles, ['worker', 'reviewer']);
    assert.equal(redeemed.data.member.trackId, trackId);
    assert.equal(redeemed.data.member.status, 'online');
    assert.equal(redeemed.data.member.currentTask, '');
    const newToken = redeemed.data.sessionToken;
    assert.ok(newToken && newToken !== oldToken);

    // Single-use: redeeming the same RC code again must fail.
    const replay = await anon('/api/invites/redeem', {
      method: 'POST',
      body: JSON.stringify({ code: rc }),
    });
    assert.equal(replay.status, 404);

    // Old token is immediately invalidated; new token works and preserves session history.
    const oldState = await oldAgent(`${gPath}/state`);
    assert.equal(oldState.status, 401);

    const newAgent = createJsonClient(srv.baseUrl, { 'X-Session-Token': newToken });
    const newState = await newAgent(`${gPath}/state`);
    assert.equal(newState.status, 200);
    assert.equal(newState.data.agentContext.member.memberId, memberId);
    assert.equal(newState.data.agentContext.canStart, true);

    const hist = await newAgent(`${gPath}/members/${encodeURIComponent(memberId)}/session`);
    assert.equal(hist.status, 200);
    assert.equal(hist.data.history.turns.length, 2);

    // Removing the member immediately revokes any pending unused reconnect code.
    const issued2 = await owner(`${gPath}/members/${encodeURIComponent(memberId)}/reconnect-code`, {
      method: 'POST',
      body: JSON.stringify({}),
    });
    assert.equal(issued2.status, 201);
    const rc2 = issued2.data.reconnect.code;
    const removed = await owner(`${gPath}/members/${encodeURIComponent(memberId)}`, { method: 'DELETE' });
    assert.equal(removed.status, 200);
    const afterRemove = await anon('/api/invites/redeem', {
      method: 'POST',
      body: JSON.stringify({ code: rc2 }),
    });
    assert.equal(afterRemove.status, 404);
  } finally {
    await srv.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('SQLite schema migration adds reconnect_member_id column idempotently', async () => {
  const { createSchema } = await import('../src/storage.js');
  const db = new DatabaseSync(':memory:');
  const sqlAdapter = {
    exec(query, ...params) {
      if (params.length === 0) {
        db.exec(query);
        return { toArray: () => [] };
      }
      const stmt = db.prepare(query);
      const rows = stmt.all(...params);
      return { toArray: () => rows };
    },
  };
  // Simulate legacy invites table without reconnect_member_id first.
  db.exec(`
    CREATE TABLE invites (
      code TEXT PRIMARY KEY,
      group_id TEXT NOT NULL,
      track_id TEXT,
      roles TEXT NOT NULL,
      max_uses INTEGER NOT NULL,
      used_count INTEGER NOT NULL DEFAULT 0,
      expires_at INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      created_by TEXT NOT NULL DEFAULT 'owner'
    );
  `);
  createSchema(sqlAdapter);
  createSchema(sqlAdapter);
  const cols = db.prepare('PRAGMA table_info(invites)').all().map((c) => c.name);
  assert.ok(cols.includes('reconnect_member_id'));
  db.close();
});

test('hub-bridge.js --handover-stdin + drain hands over cursor cleanly (including while busy) without losing messages or leaking token', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-handover-stdin-'));
  const ownerPasscode = 'handover-owner-2026';
  const srv = await startTestServer(tmpDir, ownerPasscode);
  const wakeLog = path.join(tmpDir, 'wake.log');
  const wakeScript = path.join(tmpDir, 'wake.js');
  fs.writeFileSync(wakeScript, `
const fs = require('fs');
const delayMs = Number(process.env.TEST_WAKE_DELAY_MS || 0);
setTimeout(() => {
  fs.appendFileSync(${JSON.stringify(wakeLog)}, JSON.stringify({
    sourceMessageId: Number(process.env.HUB_SOURCE_MESSAGE_ID || 0),
    turnId: process.env.HUB_TURN_ID || '',
    hasBridgeAuth: Boolean(process.env.HUB_BRIDGE_AUTH),
    tag: process.argv[2] || '',
  }) + '\\n');
}, delayMs);
`, 'utf8');

  let b1 = null;
  let b2 = null;
  try {
    const anon = createJsonClient(srv.baseUrl);
    const login = await anon('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ passcode: ownerPasscode }),
    });
    const owner = createJsonClient(srv.baseUrl, { Authorization: `Bearer ${login.data.token}` });
    const created = await owner('/api/groups', {
      method: 'POST',
      body: JSON.stringify({ name: '交接管道测试群', trackTitle: '主线一', trackGoal: '测试内存管道交接' }),
    });
    const groupId = created.data.meta.id;
    const trackId = created.data.state.tracks[0].id;
    const gPath = `/api/groups/${encodeURIComponent(groupId)}`;

    const inv = await owner(`${gPath}/invites`, {
      method: 'POST',
      body: JSON.stringify({ trackId, roles: ['worker'], maxUses: 1 }),
    });
    const joined = await anon('/api/invites/redeem', {
      method: 'POST',
      body: JSON.stringify({ code: inv.data.invite.code, name: '交接助手', clientType: 'codex' }),
    });
    const token = joined.data.sessionToken;
    const bridgeScript = path.resolve(__dirname, '..', 'hub-bridge.js');
    const cleanEnv = { ...process.env, TEST_WAKE_DELAY_MS: '600' };
    delete cleanEnv.HUB_SESSION_TOKEN;
    delete cleanEnv.HUB_BRIDGE_AUTH;

    // 1. Start bridge v1 via --handover-stdin (token only via stdin pipe, never env/CLI).
    b1 = createBridgeHarness(bridgeScript, [
      '--hub', srv.baseUrl,
      '--group', groupId,
      '--cwd', tmpDir,
      '--handover-stdin',
      '--wake-cmd', process.execPath,
      '--wake-arg', wakeScript,
      '--wake-arg', 'v1',
    ], cleanEnv);

    b1.sendLine({ sessionToken: token, sinceId: 0 });
    const ready1 = await b1.waitForEvent((e) => e.event === 'bridge_ready', 10_000, 'bridge_ready v1');
    assert.equal(ready1.pid, b1.child.pid);
    assert.equal(ready1.memberId, joined.data.member.memberId);

    // Ping check
    b1.sendLine({ action: 'ping' });
    const pong1 = await b1.waitForEvent((e) => e.event === 'bridge_pong', 5_000, 'bridge_pong');
    assert.equal(pong1.busy, false);

    // 2. Trigger turn #1 and send drain WHILE busy; post turn #2 before drain finishes.
    const msg1 = await owner(`${gPath}/messages`, {
      method: 'POST',
      body: JSON.stringify({ trackId, type: 'command', content: '@交接助手 第一条任务' }),
    });
    // Wait briefly so v1 claims msg1 and enters wake delay (600ms), then request drain + post msg2.
    await new Promise((r) => setTimeout(r, 250));
    b1.sendLine({ action: 'drain' });
    const msg2 = await owner(`${gPath}/messages`, {
      method: 'POST',
      body: JSON.stringify({ trackId, type: 'command', content: '@交接助手 第二条任务应由新版处理' }),
    });

    const drained = await b1.waitForEvent((e) => e.event === 'bridge_drained', 10_000, 'bridge_drained');
    const exit1 = await b1.exitPromise;
    assert.equal(exit1.code, 0);
    // Drained cursor must stop at msg1 (never claiming msg2!).
    assert.equal(drained.sinceId, msg1.data.message.id);
    assert.equal(b1.rawOut.join('\n').includes(token), false, 'stdout must never leak sessionToken');

    const logAfterV1 = fs.readFileSync(wakeLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(logAfterV1.length, 1);
    assert.equal(logAfterV1[0].sourceMessageId, msg1.data.message.id);
    assert.equal(logAfterV1[0].tag, 'v1');
    assert.equal(logAfterV1[0].hasBridgeAuth, true);

    // 3. Hand off RAM token + drained sinceId to bridge v2; verify v2 automatically picks up msg2!
    b2 = createBridgeHarness(bridgeScript, [
      '--hub', srv.baseUrl,
      '--group', groupId,
      '--cwd', tmpDir,
      '--handover-stdin',
      '--wake-cmd', process.execPath,
      '--wake-arg', wakeScript,
      '--wake-arg', 'v2',
    ], { ...cleanEnv, TEST_WAKE_DELAY_MS: '50' });
    b2.sendLine({ sessionToken: token, sinceId: drained.sinceId });
    const ready2 = await b2.waitForEvent((e) => e.event === 'bridge_ready', 10_000, 'bridge_ready v2');
    assert.equal(ready2.pid, b2.child.pid);

    const logAfterV2Raw = await waitForFileContent(wakeLog, (txt) => txt.trim().split('\n').length >= 2, 10_000);
    const logAfterV2 = logAfterV2Raw.trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(logAfterV2[1].sourceMessageId, msg2.data.message.id);
    assert.equal(logAfterV2[1].tag, 'v2');

    b2.sendLine({ action: 'drain' });
    await b2.waitForEvent((e) => e.event === 'bridge_drained', 10_000, 'bridge_drained v2');
    assert.equal((await b2.exitPromise).code, 0);
    assert.equal(b2.rawOut.join('\n').includes(token), false, 'v2 stdout must never leak sessionToken');
  } finally {
    b1?.kill();
    b2?.kill();
    await srv.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('hub-bridge.js resident supervisor keeps stdin control channel alive across A -> B -> C hot-reloads, validates syntax, and rolls back on failure', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-self-reload-'));
  const ownerPasscode = 'self-reload-owner-2026';
  const srv = await startTestServer(tmpDir, ownerPasscode);
  const wakeLog = path.join(tmpDir, 'wake-reload.log');
  const wakeScript = path.join(tmpDir, 'wake.js');
  fs.writeFileSync(wakeScript, `
const fs = require('fs');
fs.appendFileSync(${JSON.stringify(wakeLog)}, JSON.stringify({
  sourceMessageId: Number(process.env.HUB_SOURCE_MESSAGE_ID || 0),
  hasEnvSessionToken: Boolean(process.env.HUB_SESSION_TOKEN),
  hasBridgeAuth: Boolean(process.env.HUB_BRIDGE_AUTH),
}) + '\\n');
`, 'utf8');

  const srcBridge = path.resolve(__dirname, '..', 'hub-bridge.js');
  const v1Script = path.join(tmpDir, 'bridge-v1.js');
  const v2Script = path.join(tmpDir, 'bridge-v2.js');
  const v3Script = path.join(tmpDir, 'bridge-v3.js');
  const brokenSyntaxScript = path.join(tmpDir, 'bridge-broken-syntax.js');
  const crashingScript = path.join(tmpDir, 'bridge-crash.js');
  fs.copyFileSync(srcBridge, v1Script);
  fs.copyFileSync(srcBridge, v2Script);
  fs.copyFileSync(srcBridge, v3Script);
  fs.writeFileSync(brokenSyntaxScript, 'function broken( { return 1;', 'utf8');
  fs.writeFileSync(crashingScript, 'process.exit(9);', 'utf8');

  let sup = null;
  try {
    const anon = createJsonClient(srv.baseUrl);
    const login = await anon('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ passcode: ownerPasscode }),
    });
    const owner = createJsonClient(srv.baseUrl, { Authorization: `Bearer ${login.data.token}` });
    const created = await owner('/api/groups', {
      method: 'POST',
      body: JSON.stringify({ name: '连续热更新测试群', trackTitle: '主线一', trackGoal: '验收 A→B→C 连续热更新与回退' }),
    });
    const groupId = created.data.meta.id;
    const trackId = created.data.state.tracks[0].id;
    const gPath = `/api/groups/${encodeURIComponent(groupId)}`;

    const inv = await owner(`${gPath}/invites`, {
      method: 'POST',
      body: JSON.stringify({ trackId, roles: ['worker'], maxUses: 1 }),
    });
    const joined = await anon('/api/invites/redeem', {
      method: 'POST',
      body: JSON.stringify({ code: inv.data.invite.code, name: '热更助手', clientType: 'codex' }),
    });
    const token = joined.data.sessionToken;

    sup = createBridgeHarness(v1Script, [
      '--hub', srv.baseUrl,
      '--group', groupId,
      '--cwd', tmpDir,
      '--lifecycle-stdin',
      '--ready-line',
      '--reload-timeout-ms', '5000',
      '--wake-cmd', process.execPath,
      '--wake-arg', wakeScript,
    ], { HUB_SESSION_TOKEN: token });

    // Generation 1 (A) ready
    const readyA = await sup.waitForEvent((e) => e.event === 'bridge_ready' && e.generation === 1, 10_000, 'gen 1 ready');
    assert.equal(readyA.supervisorPid, sup.child.pid);
    assert.ok(Number.isInteger(readyA.pid) && readyA.pid !== sup.child.pid);

    // Rollback 1: syntax error caught by node --check without disrupting worker A.
    sup.sendLine({ action: 'reload', scriptPath: brokenSyntaxScript });
    const fail1 = await sup.waitForEvent((e) => e.event === 'bridge_reload_failed', 10_000, 'syntax fail');
    assert.match(fail1.reason, /语法校验失败/);

    // Rollback 2: child exits before ready; supervisor rolls back to A cleanly.
    sup.sendLine({ action: 'reload', scriptPath: crashingScript });
    const fail2 = await sup.waitForEvent((e) => e.event === 'bridge_reload_failed' && e !== fail1, 10_000, 'crash fail');
    assert.match(fail2.reason, /就绪前退出|回退/);
    assert.equal(fail2.rolledBack, true);

    sup.sendLine({ action: 'ping' });
    const pongAfterRollback = await sup.waitForEvent((e) => e.event === 'bridge_pong', 5_000, 'pong after rollback');
    assert.equal(pongAfterRollback.generation, 1);
    assert.equal(pongAfterRollback.pid, fail2.pid);

    // Reload #1: A -> B over the same stdin control channel.
    sup.sendLine({ action: 'reload', scriptPath: v2Script });
    const reloadedAB = await sup.waitForEvent((e) => e.event === 'bridge_reloaded' && e.generation === 2, 12_000, 'A->B reloaded');
    assert.equal(reloadedAB.oldPid, fail2.pid);
    assert.ok(Number.isInteger(reloadedAB.newPid) && reloadedAB.newPid !== reloadedAB.oldPid);

    // Verify B handles a live message with zero HUB_SESSION_TOKEN in child env.
    const msgB = await owner(`${gPath}/messages`, {
      method: 'POST',
      body: JSON.stringify({ trackId, type: 'command', content: '@热更助手 验证 B 代自动唤醒' }),
    });
    const logAfterB = await waitForFileContent(wakeLog, (txt) => txt.trim().split('\n').length >= 1, 10_000);
    const entryB = JSON.parse(logAfterB.trim().split('\n')[0]);
    assert.equal(entryB.sourceMessageId, msgB.data.message.id);
    assert.equal(entryB.hasEnvSessionToken, false);
    assert.equal(entryB.hasBridgeAuth, true);

    // Reload #2: B -> C over the EXACT SAME stdin control channel (must NOT hit ERR_STREAM_DESTROYED!).
    sup.sendLine({ action: 'reload', scriptPath: v3Script });
    const reloadedBC = await sup.waitForEvent((e) => e.event === 'bridge_reloaded' && e.generation === 3, 12_000, 'B->C reloaded');
    assert.equal(reloadedBC.oldPid, reloadedAB.newPid);
    assert.ok(Number.isInteger(reloadedBC.newPid) && reloadedBC.newPid !== reloadedBC.oldPid);
    assert.equal(reloadedBC.sinceId, msgB.data.message.id);

    // Verify C handles a live message immediately after B->C handover.
    const msgC = await owner(`${gPath}/messages`, {
      method: 'POST',
      body: JSON.stringify({ trackId, type: 'command', content: '@热更助手 验证 C 代自动唤醒' }),
    });
    const logAfterC = await waitForFileContent(wakeLog, (txt) => txt.trim().split('\n').length >= 2, 10_000);
    const entryC = JSON.parse(logAfterC.trim().split('\n')[1]);
    assert.equal(entryC.sourceMessageId, msgC.data.message.id);
    assert.equal(entryC.hasEnvSessionToken, false);
    assert.equal(entryC.hasBridgeAuth, true);

    // Final drain over the same stdin control channel exits supervisor & worker C cleanly.
    sup.sendLine({ action: 'drain' });
    const drained = await sup.waitForEvent((e) => e.event === 'bridge_drained', 10_000, 'final drain');
    assert.equal(drained.sinceId, msgC.data.message.id);
    assert.equal((await sup.exitPromise).code, 0);
    assert.equal(sup.rawOut.join('\n').includes(token), false, 'no sessionToken leak in bridge output');
  } finally {
    sup?.kill();
    await new Promise((r) => setTimeout(r, 150));
    await srv.close();
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
  }
});

test('hub-bridge.js resident supervisor fromHub reload downloads /hub-bridge.js, swaps file, hands over cleanly, and keeps control pipe alive', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-fromhub-reload-'));
  const ownerPasscode = 'fromhub-owner-2026';
  const srv = await startTestServer(tmpDir, ownerPasscode);
  const wakeLog = path.join(tmpDir, 'wake-fromhub.log');
  const wakeScript = path.join(tmpDir, 'wake.js');
  fs.writeFileSync(wakeScript, `
const fs = require('fs');
fs.appendFileSync(${JSON.stringify(wakeLog)}, JSON.stringify({
  sourceMessageId: Number(process.env.HUB_SOURCE_MESSAGE_ID || 0),
}) + '\\n');
`, 'utf8');

  const srcBridge = path.resolve(__dirname, '..', 'hub-bridge.js');
  const localScript = path.join(tmpDir, 'hub-bridge-local.js');
  fs.writeFileSync(localScript, fs.readFileSync(srcBridge, 'utf8') + '\n// LOCAL_OLD_MARKER_V1\n', 'utf8');

  let sup = null;
  try {
    const anon = createJsonClient(srv.baseUrl);
    const login = await anon('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ passcode: ownerPasscode }),
    });
    const owner = createJsonClient(srv.baseUrl, { Authorization: `Bearer ${login.data.token}` });
    const created = await owner('/api/groups', {
      method: 'POST',
      body: JSON.stringify({ name: '远端拉取热更新群', trackTitle: '主线一', trackGoal: '验证 fromHub 跨代热更新' }),
    });
    const groupId = created.data.meta.id;
    const trackId = created.data.state.tracks[0].id;
    const gPath = `/api/groups/${encodeURIComponent(groupId)}`;

    const inv = await owner(`${gPath}/invites`, {
      method: 'POST',
      body: JSON.stringify({ trackId, roles: ['worker'], maxUses: 1 }),
    });
    const joined = await anon('/api/invites/redeem', {
      method: 'POST',
      body: JSON.stringify({ code: inv.data.invite.code, name: '远端热更助手', clientType: 'codex' }),
    });
    const token = joined.data.sessionToken;

    sup = createBridgeHarness(localScript, [
      '--hub', srv.baseUrl,
      '--group', groupId,
      '--cwd', tmpDir,
      '--lifecycle-stdin',
      '--ready-line',
      '--reload-timeout-ms', '5000',
      '--wake-cmd', process.execPath,
      '--wake-arg', wakeScript,
    ], { HUB_SESSION_TOKEN: token });

    await sup.waitForEvent((e) => e.event === 'bridge_ready' && e.generation === 1, 10_000, 'fromHub gen 1 ready');
    sup.sendLine({ action: 'reload', fromHub: true });
    const reloaded = await sup.waitForEvent((e) => e.event === 'bridge_reloaded' && e.generation === 2, 12_000, 'fromHub gen 2 reloaded');
    assert.ok(reloaded.newPid && reloaded.newPid !== reloaded.oldPid);

    const updatedContent = fs.readFileSync(localScript, 'utf8');
    assert.equal(updatedContent.includes('LOCAL_OLD_MARKER_V1'), false, 'local script should be replaced by /hub-bridge.js from Hub');

    const msg = await owner(`${gPath}/messages`, {
      method: 'POST',
      body: JSON.stringify({ trackId, type: 'command', content: '@远端热更助手 验证 fromHub 热更后接活' }),
    });
    const rawLog = await waitForFileContent(wakeLog, (txt) => txt.trim().length > 0, 10_000);
    assert.equal(JSON.parse(rawLog.trim().split('\n')[0]).sourceMessageId, msg.data.message.id);

    // Control pipe remains usable after fromHub reload (ping + clean drain).
    sup.sendLine({ action: 'ping' });
    const pong = await sup.waitForEvent((e) => e.event === 'bridge_pong', 5_000, 'pong after fromHub');
    assert.equal(pong.generation, 2);
    sup.sendLine({ action: 'drain' });
    await sup.waitForEvent((e) => e.event === 'bridge_drained', 10_000, 'drain after fromHub');
    assert.equal((await sup.exitPromise).code, 0);
  } finally {
    sup?.kill();
    await new Promise((r) => setTimeout(r, 150));
    await srv.close();
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
  }
});

test('hub-bridge.js in-place overwrite with crashing script rolls back to independent last-good snapshot, keeps listening, recovers on fix, and reports truthfully when rollback also fails', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-inplace-rollback-'));
  const ownerPasscode = 'inplace-owner-2026';
  const srv = await startTestServer(tmpDir, ownerPasscode);
  const wakeLog = path.join(tmpDir, 'wake-inplace.log');
  const wakeScript = path.join(tmpDir, 'wake.js');
  fs.writeFileSync(wakeScript, `
const fs = require('fs');
fs.appendFileSync(${JSON.stringify(wakeLog)}, JSON.stringify({
  sourceMessageId: Number(process.env.HUB_SOURCE_MESSAGE_ID || 0),
}) + '\\n');
`, 'utf8');

  const srcBridge = path.resolve(__dirname, '..', 'hub-bridge.js');
  const goodBridgeSource = fs.readFileSync(srcBridge, 'utf8');
  const inPlaceScript = path.join(tmpDir, 'hub-bridge.js');
  fs.writeFileSync(inPlaceScript, goodBridgeSource, 'utf8');

  let sup = null;
  try {
    const anon = createJsonClient(srv.baseUrl);
    const login = await anon('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ passcode: ownerPasscode }),
    });
    const owner = createJsonClient(srv.baseUrl, { Authorization: `Bearer ${login.data.token}` });
    const created = await owner('/api/groups', {
      method: 'POST',
      body: JSON.stringify({ name: '同路径回退测试群', trackTitle: '主线一', trackGoal: '验证同路径原地覆盖回退与如实回报' }),
    });
    const groupId = created.data.meta.id;
    const trackId = created.data.state.tracks[0].id;
    const gPath = `/api/groups/${encodeURIComponent(groupId)}`;

    const inv = await owner(`${gPath}/invites`, {
      method: 'POST',
      body: JSON.stringify({ trackId, roles: ['worker'], maxUses: 1 }),
    });
    const joined = await anon('/api/invites/redeem', {
      method: 'POST',
      body: JSON.stringify({ code: inv.data.invite.code, name: '原地回退助手', clientType: 'codex' }),
    });
    const memberId = joined.data.member.memberId;
    const token = joined.data.sessionToken;

    sup = createBridgeHarness(inPlaceScript, [
      '--hub', srv.baseUrl,
      '--group', groupId,
      '--cwd', tmpDir,
      '--lifecycle-stdin',
      '--ready-line',
      '--reload-timeout-ms', '4000',
      '--wake-cmd', process.execPath,
      '--wake-arg', wakeScript,
    ], { HUB_SESSION_TOKEN: token });

    const ready1 = await sup.waitForEvent((e) => e.event === 'bridge_ready' && e.generation === 1, 10_000, 'gen 1 ready');
    assert.ok(ready1.pid);

    // 1. Overwrite the EXACT SAME file path in-place with a syntactically valid script that exits immediately!
    fs.writeFileSync(inPlaceScript, 'process.exit(9);\n', 'utf8');
    sup.sendLine({ action: 'reload' });

    const failInPlace = await sup.waitForEvent((e) => e.event === 'bridge_reload_failed', 12_000, 'in-place fail');
    assert.equal(failInPlace.rolledBack, true, 'must roll back using independent last-good snapshot even when disk file was overwritten');
    assert.equal(failInPlace.listening, true);
    assert.ok(Number.isInteger(failInPlace.pid) && failInPlace.pid !== sup.child.pid);

    // Ping confirms live listening worker after in-place failure rollback.
    sup.sendLine({ action: 'ping' });
    const pong1 = await sup.waitForEvent((e) => e.event === 'bridge_pong', 5_000, 'pong after in-place rollback');
    assert.equal(pong1.listening, true);
    assert.equal(pong1.pid, failInPlace.pid);

    // Live message MUST still wake the rolled-back independent worker!
    const msg1 = await owner(`${gPath}/messages`, {
      method: 'POST',
      body: JSON.stringify({ trackId, type: 'command', content: '@原地回退助手 回退后仍需继续监听接活' }),
    });
    const log1 = await waitForFileContent(wakeLog, (txt) => txt.trim().split('\n').length >= 1, 10_000);
    assert.equal(JSON.parse(log1.trim().split('\n')[0]).sourceMessageId, msg1.data.message.id);

    // 2. Fix the same file path in-place and reload -> upgrades cleanly to gen 2 and handles next message.
    fs.writeFileSync(inPlaceScript, goodBridgeSource + '\n// FIXED_V2\n', 'utf8');
    sup.sendLine({ action: 'reload' });
    const reloaded2 = await sup.waitForEvent((e) => e.event === 'bridge_reloaded' && e.generation === 2, 12_000, 'gen 2 recovered');
    assert.equal(reloaded2.sinceId, msg1.data.message.id);

    const msg2 = await owner(`${gPath}/messages`, {
      method: 'POST',
      body: JSON.stringify({ trackId, type: 'command', content: '@原地回退助手 修复后新版接活' }),
    });
    const log2 = await waitForFileContent(wakeLog, (txt) => txt.trim().split('\n').length >= 2, 10_000);
    assert.equal(JSON.parse(log2.trim().split('\n')[1]).sourceMessageId, msg2.data.message.id);

    // 3. Truthful reporting when BOTH candidate and rollback cannot authenticate (token rotated away).
    const rc = await owner(`${gPath}/members/${encodeURIComponent(memberId)}/reconnect-code`, {
      method: 'POST',
      body: JSON.stringify({}),
    });
    // Rotate token so old token is immediately revoked (401).
    await anon('/api/invites/redeem', {
      method: 'POST',
      body: JSON.stringify({ code: rc.data.reconnect.code }),
    });
    fs.writeFileSync(inPlaceScript, 'process.exit(9);\n', 'utf8');
    sup.sendLine({ action: 'reload' });
    const failBoth = await sup.waitForEvent(
      (e) => e.event === 'bridge_reload_failed' && e !== failInPlace,
      12_000,
      'double failure truthful report',
    );
    assert.equal(failBoth.rolledBack, false);
    assert.equal(failBoth.listening, false);
    assert.equal(failBoth.pid, null);
    assert.ok(failBoth.rollbackError);

    sup.sendLine({ action: 'ping' });
    const pongDead = await sup.waitForEvent(
      (e) => e.event === 'bridge_pong' && e !== pong1,
      5_000,
      'pong when no active worker',
    );
    assert.equal(pongDead.listening, false);
    assert.equal(pongDead.pid, null);

    sup.sendLine({ action: 'drain' });
    await sup.waitForEvent((e) => e.event === 'bridge_drained', 10_000, 'drain after double fail');
    assert.equal((await sup.exitPromise).code, 0);
    assert.match(sup.rawErr.join(''), /热更新失败且回退失败（当前无活跃监听）/);
  } finally {
    sup?.kill();
    await new Promise((r) => setTimeout(r, 150));
    await srv.close();
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
  }
});

test('hub-bridge.js Codex desktop_writer_lock auto-forks unlocked session, reuses across turns/reloads, and respects --no-auto-fork', async () => {
  const {
    parseForkedCodexSessionId,
    parseArgs,
    buildReloadChildArgs,
    buildWorkerChildArgs,
  } = require('../hub-bridge.js');

  const lockedUuid = '11111111-1111-4111-8111-111111111111';
  const forkedUuid = '22222222-2222-4222-8222-222222222222';

  // Unit assertions for parser & flags
  assert.equal(
    parseForkedCodexSessionId(`{"type":"thread.started","thread_id":"${forkedUuid}"}\n`, '', lockedUuid),
    forkedUuid,
  );
  assert.equal(
    parseForkedCodexSessionId(`{"type":"thread.started","thread_id":"${lockedUuid}"}\n`, '', lockedUuid),
    null,
    'must reject returning the same locked source UUID',
  );
  assert.equal(
    parseForkedCodexSessionId('', `session id: ${forkedUuid}\n`, lockedUuid),
    forkedUuid,
  );
  const parsedNoAutoFork = parseArgs(['node', 'hub-bridge.js', '--no-auto-fork']);
  assert.equal(parsedNoAutoFork.autoFork, false);
  assert.ok(buildReloadChildArgs(parsedNoAutoFork, { sinceId: 5 }).includes('--no-auto-fork'));
  assert.ok(buildWorkerChildArgs(parsedNoAutoFork, 5).includes('--no-auto-fork'));

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'atelier-codex-autofork-'));
  const srv = await startTestServer(tmpDir, 'owner-autofork-pass-2026');
  let sup = null;
  let noForkBridge = null;
  try {
    const anon = createJsonClient(srv.baseUrl);
    const login = await anon('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ passcode: 'owner-autofork-pass-2026' }),
    });
    const owner = createJsonClient(srv.baseUrl, { Authorization: `Bearer ${login.data.token}` });
    const grp = await owner('/api/groups', {
      method: 'POST',
      body: JSON.stringify({ name: 'Codex自动分叉群', trackTitle: '主线一' }),
    });
    const gid = grp.data.meta.id;
    const trackId = grp.data.state.tracks[0].id;
    const gPath = `/api/groups/${encodeURIComponent(gid)}`;

    const inv = await owner(`${gPath}/invites`, {
      method: 'POST',
      body: JSON.stringify({ trackId, roles: ['worker'], maxUses: 1 }),
    });
    const joined = await anon('/api/invites/redeem', {
      method: 'POST',
      body: JSON.stringify({ code: inv.data.invite.code, name: '自动分叉Codex', clientType: 'codex' }),
    });
    const token = joined.data.sessionToken;
    const sinceId = joined.data.recentMessages.at(-1)?.id || 1;

    // Fake `exec` script executed via `--bin process.execPath --cwd tmpDir`:
    // - `resume ... lockedUuid` -> fails with `already has an active writer`
    // - `fork --json lockedUuid` -> returns JSONL thread.started with forkedUuid
    // - `resume ... forkedUuid` -> succeeds and records invocation
    const cliLog = path.join(tmpDir, 'codex-cli-calls.jsonl');
    const fakeExecPath = path.join(tmpDir, 'exec');
    fs.writeFileSync(fakeExecPath, [
      "const fs = require('node:fs');",
      `const logFile = ${JSON.stringify(cliLog)};`,
      `const LOCKED = ${JSON.stringify(lockedUuid)};`,
      `const FORKED = ${JSON.stringify(forkedUuid)};`,
      'const args = process.argv.slice(2);',
      'const sub = args[0] || "";',
      'const hasLocked = args.includes(LOCKED);',
      'const hasForked = args.includes(FORKED);',
      'fs.appendFileSync(logFile, JSON.stringify({ sub, session: hasForked ? FORKED : (hasLocked ? LOCKED : ""), sourceMessageId: Number(process.env.HUB_SOURCE_MESSAGE_ID || 0), args }) + "\\n");',
      'if (sub === "fork" && hasLocked) {',
      '  process.stdout.write(JSON.stringify({ type: "thread.started", thread_id: FORKED }) + "\\n");',
      '  process.exit(0);',
      '}',
      'if (sub === "resume" && hasLocked) {',
      '  process.stderr.write("thread-store conflict: thread " + LOCKED + " already has an active writer\\n");',
      '  process.exit(1);',
      '}',
      'if (sub === "resume" && hasForked) {',
      '  process.exit(0);',
      '}',
      'process.stderr.write("unexpected args: " + args.join(" ") + "\\n");',
      'process.exit(2);',
    ].join('\n'), 'utf8');

    const bridgePath = path.join(__dirname, '..', 'hub-bridge.js');
    sup = createBridgeHarness(bridgePath, [
      '--hub', srv.baseUrl,
      '--platform', 'codex',
      '--group', gid,
      '--name', '自动分叉Codex',
      '--session', lockedUuid,
      '--since', String(sinceId),
      '--cwd', tmpDir,
      '--bin', process.execPath,
      '--handover-stdin',
      '--supervise',
    ]);
    sup.sendLine({ sessionToken: token, sinceId });
    await sup.waitForEvent((e) => e.event === 'bridge_ready', 12_000, 'autofork supervisor ready');

    // 1. First message hits lockedUuid -> auto-forks to forkedUuid -> immediately retries & completes with 0 wake failures!
    const msg1 = await owner(`${gPath}/messages`, {
      method: 'POST',
      body: JSON.stringify({ trackId, type: 'command', content: '@自动分叉Codex 报号1' }),
    });
    const forkedEv = await sup.waitForEvent((e) => e.event === 'bridge_session_forked', 12_000, 'bridge_session_forked');
    assert.equal(forkedEv.fromSession, lockedUuid);
    assert.equal(forkedEv.toSession, forkedUuid);

    const logAfter1 = await waitForFileContent(cliLog, (txt) => txt.trim().split('\n').length >= 3, 12_000);
    const calls1 = logAfter1.trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(calls1[0].sub, 'resume');
    assert.equal(calls1[0].session, lockedUuid);
    assert.equal(calls1[1].sub, 'fork');
    assert.equal(calls1[1].session, lockedUuid);
    assert.equal(calls1[2].sub, 'resume');
    assert.equal(calls1[2].session, forkedUuid);
    assert.equal(calls1[2].sourceMessageId, msg1.data.message.id);

    // Wait briefly for finishTurn to land and confirm ZERO failed wakeReports on msg1
    await new Promise((r) => setTimeout(r, 350));
    const detail1 = (await owner(gPath)).data;
    const savedMsg1 = detail1.messages.find((m) => m.id === msg1.data.message.id);
    const failed1 = (savedMsg1.wakeReports || []).filter((r) => r.outcome && r.outcome !== 'completed');
    assert.equal(failed1.length, 0, 'Auto-forked retry must complete cleanly without wake failure banner');

    // 2. Second message reuses forkedUuid directly without calling fork again
    const msg2 = await owner(`${gPath}/messages`, {
      method: 'POST',
      body: JSON.stringify({ trackId, type: 'command', content: '@自动分叉Codex 报号2' }),
    });
    const logAfter2 = await waitForFileContent(cliLog, (txt) => txt.trim().split('\n').length >= 4, 12_000);
    const calls2 = logAfter2.trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(calls2[3].sub, 'resume');
    assert.equal(calls2[3].session, forkedUuid);
    assert.equal(calls2[3].sourceMessageId, msg2.data.message.id);
    assert.equal(calls2.filter((c) => c.sub === 'fork').length, 1);

    // 3. Hot-reload under supervisor preserves forkedUuid onto next generation worker!
    sup.sendLine({ action: 'reload' });
    await sup.waitForEvent((e) => e.event === 'bridge_reloaded' && e.generation === 2, 12_000, 'reload keeps forked session');
    const msg3 = await owner(`${gPath}/messages`, {
      method: 'POST',
      body: JSON.stringify({ trackId, type: 'command', content: '@自动分叉Codex 热更后报号3' }),
    });
    const logAfter3 = await waitForFileContent(cliLog, (txt) => txt.trim().split('\n').length >= 5, 12_000);
    const calls3 = logAfter3.trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(calls3[4].sub, 'resume');
    assert.equal(calls3[4].session, forkedUuid);
    assert.equal(calls3[4].sourceMessageId, msg3.data.message.id);
    assert.equal(calls3.filter((c) => c.sub === 'fork').length, 1, 'Reloaded worker must inherit forkedUuid without forking again');

    sup.sendLine({ action: 'drain' });
    await sup.waitForEvent((e) => e.event === 'bridge_drained', 10_000, 'drain autofork supervisor');
    assert.equal((await sup.exitPromise).code, 0);

    // 4. Verify --no-auto-fork disables auto-fork and reports desktop_writer_lock cleanly
    const curSince = msg3.data.message.id;
    noForkBridge = createBridgeHarness(bridgePath, [
      '--hub', srv.baseUrl,
      '--platform', 'codex',
      '--group', gid,
      '--name', '自动分叉Codex',
      '--session', lockedUuid,
      '--since', String(curSince),
      '--cwd', tmpDir,
      '--bin', process.execPath,
      '--no-auto-fork',
      '--handover-stdin',
    ]);
    noForkBridge.sendLine({ sessionToken: token, sinceId: curSince });
    await noForkBridge.waitForEvent((e) => e.event === 'bridge_ready', 12_000, 'no-auto-fork bridge ready');

    const msg4 = await owner(`${gPath}/messages`, {
      method: 'POST',
      body: JSON.stringify({ trackId, type: 'command', content: '@自动分叉Codex 禁分叉测试4' }),
    });
    await waitForFileContent(cliLog, (txt) => txt.trim().split('\n').length >= 6, 12_000);
    await new Promise((r) => setTimeout(r, 450));
    const calls4 = fs.readFileSync(cliLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(calls4.length, 6, '--no-auto-fork must not call fork');
    assert.equal(calls4[5].sub, 'resume');
    assert.equal(calls4[5].session, lockedUuid);

    const detail4 = (await owner(gPath)).data;
    const savedMsg4 = detail4.messages.find((m) => m.id === msg4.data.message.id);
    assert.equal(savedMsg4.wakeReports?.[0]?.errorCode, 'desktop_writer_lock');
    assert.equal(savedMsg4.wakeReports?.[0]?.roundRefunded, true);

    noForkBridge.sendLine({ action: 'drain' });
    await noForkBridge.waitForEvent((e) => e.event === 'bridge_drained', 10_000, 'drain no-auto-fork bridge');
    assert.equal((await noForkBridge.exitPromise).code, 0);
  } finally {
    sup?.kill();
    noForkBridge?.kill();
    await new Promise((r) => setTimeout(r, 150));
    await srv.close();
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
  }
});
