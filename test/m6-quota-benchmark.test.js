'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { registerHooks } = require('node:module');
const { DatabaseSync } = require('node:sqlite');

// Register `cloudflare:workers` mock so real Worker + HubRoomDO + GroupRoomDO run in-process.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'cloudflare:workers') {
      return { url: 'cloudflare-mock:workers', shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === 'cloudflare-mock:workers') {
      return {
        format: 'module',
        shortCircuit: true,
        source: `
          export class DurableObject {
            constructor(ctx, env) {
              this.ctx = ctx;
              this.env = env;
            }
          }
          export const env = {};
        `,
      };
    }
    return nextLoad(url, context);
  },
});

const wsAttachments = new WeakMap();
if (typeof globalThis.WebSocket === 'undefined') {
  globalThis.WebSocket = class MockBaseWebSocket {};
}
globalThis.WebSocket.READY_STATE_CONNECTING = 0;
globalThis.WebSocket.READY_STATE_OPEN = 1;
globalThis.WebSocket.READY_STATE_CLOSING = 2;
globalThis.WebSocket.READY_STATE_CLOSED = 3;
globalThis.WebSocket.prototype.serializeAttachment = function serializeAttachment(val) {
  wsAttachments.set(this, structuredClone(val));
};
globalThis.WebSocket.prototype.deserializeAttachment = function deserializeAttachment() {
  return wsAttachments.has(this) ? structuredClone(wsAttachments.get(this)) : undefined;
};

function createRowsReadMeter() {
  return {
    enabled: false,
    queries: 0,
    rowsRead: 0,
    fullScans: [],
    bySql: new Map(),
    reset() {
      this.queries = 0;
      this.rowsRead = 0;
      this.fullScans = [];
      this.bySql.clear();
    },
  };
}

function estimateRowsRead(db, query, bound, returnedRows) {
  const isCountQuery = /\bcount\s*\(\s*\*\s*\)/i.test(query);
  const hasLimit = /\blimit\s+(?:\?|\d+)/i.test(query);
  const hasWhere = /\bwhere\b/i.test(query);
  let scanCost = 0;
  let fullScanTable = null;
  try {
    const plan = db.prepare(`EXPLAIN QUERY PLAN ${query}`).all(...bound);
    for (const step of plan) {
      const detail = String(step.detail || '');
      const scanMatch = detail.match(/\bSCAN\s+(?:TABLE\s+)?["`]?([a-zA-Z0-9_]+)["`]?/i);
      if (scanMatch) {
        // In SQLite, `ORDER BY pk DESC LIMIT N` without WHERE uses a bounded B-tree cursor
        // (reported as SCAN in EXPLAIN QUERY PLAN) and stops after reading N rows, NOT the whole table.
        if (hasLimit && !hasWhere && !isCountQuery && !/TEMP B-TREE/i.test(detail)) {
          scanCost += Math.max(1, returnedRows.length);
        } else {
          const table = scanMatch[1];
          const tableCount = Number(db.prepare(`SELECT COUNT(*) AS c FROM "${table}"`).get()?.c || 0);
          scanCost += Math.max(1, tableCount);
          if (tableCount > 10) fullScanTable = `${table}(${tableCount})`;
        }
      }
    }
  } catch {
    // Fallback if EXPLAIN fails on pragma/CTE
  }
  if (scanCost > 0) {
    return { rows: Math.max(scanCost, returnedRows.length), fullScanTable };
  }
  if (isCountQuery && returnedRows.length === 1) {
    const firstVal = Array.isArray(returnedRows[0]) ? returnedRows[0][0] : Object.values(returnedRows[0])[0];
    return { rows: Math.max(1, Number(firstVal) || 0), fullScanTable: null };
  }
  return { rows: Math.max(1, returnedRows.length), fullScanTable: null };
}

function createInstrumentedDoSqlAdapter(db, meter) {
  let txDepth = 0;
  const exec = (query, ...params) => {
    const trimmed = String(query || '').trim();
    if (params.length === 0 && /;\s*\S/.test(trimmed)) {
      db.exec(trimmed);
      const empty = [];
      return {
        toArray: () => empty,
        raw: () => ({ toArray: () => empty, [Symbol.iterator]: () => empty[Symbol.iterator]() }),
        [Symbol.iterator]: () => empty[Symbol.iterator](),
      };
    }
    const stmt = db.prepare(trimmed);
    const bound = params.map((p) => {
      if (p instanceof ArrayBuffer) return new Uint8Array(p);
      if (ArrayBuffer.isView(p)) return p instanceof Uint8Array ? p : new Uint8Array(p.buffer, p.byteOffset, p.byteLength);
      if (p === undefined) return null;
      return p;
    });
    const isRead = /^\s*(?:SELECT|PRAGMA|WITH)\b/i.test(trimmed) || /\bRETURNING\b/i.test(trimmed);
    let objRows = null;
    let rawRows = null;
    let metered = false;

    const recordRead = (rows) => {
      if (metered || !meter.enabled || !/^\s*(?:SELECT|WITH)\b/i.test(trimmed)) return;
      metered = true;
      const { rows: est, fullScanTable } = estimateRowsRead(db, trimmed, bound, rows);
      meter.queries += 1;
      meter.rowsRead += est;
      const key = trimmed.replace(/\s+/g, ' ').slice(0, 96);
      meter.bySql.set(key, (meter.bySql.get(key) || 0) + est);
      if (fullScanTable) meter.fullScans.push({ table: fullScanTable, query: key });
    };

    const runObj = () => {
      if (objRows === null) {
        if (isRead) {
          objRows = stmt.all(...bound).map((r) => ({ ...r }));
          recordRead(objRows);
        } else {
          stmt.run(...bound);
          objRows = [];
        }
      }
      return objRows;
    };
    const runRaw = () => {
      if (rawRows === null) {
        if (isRead) {
          stmt.setReturnArrays(true);
          rawRows = stmt.all(...bound);
          recordRead(rawRows);
        } else {
          stmt.run(...bound);
          rawRows = [];
        }
      }
      return rawRows;
    };
    if (!isRead) {
      stmt.run(...bound);
      objRows = [];
      rawRows = [];
    }
    return {
      toArray: () => runObj(),
      raw: () => ({
        toArray: () => runRaw(),
        [Symbol.iterator]: () => runRaw()[Symbol.iterator](),
      }),
      [Symbol.iterator]: () => runObj()[Symbol.iterator](),
    };
  };

  const kv = new Map();
  const pendingWaitUntils = [];
  let alarmAt = null;
  return {
    createCtx(name) {
      return {
        id: { name, toString: () => `do:${name}` },
        storage: {
          sql: { exec },
          transactionSync(fn) {
            if (txDepth > 0) return fn();
            txDepth += 1;
            db.exec('BEGIN');
            try {
              const out = fn();
              db.exec('COMMIT');
              return out;
            } catch (err) {
              try { db.exec('ROLLBACK'); } catch { /* ignore */ }
              throw err;
            } finally {
              txDepth -= 1;
            }
          },
          async get(k) { return kv.get(k); },
          async put(k, v) { kv.set(k, v); },
          async getAlarm() { return alarmAt; },
          async setAlarm(ts) { alarmAt = ts; },
        },
        acceptWebSocket() {},
        getWebSockets() { return []; },
        async blockConcurrencyWhile(fn) { return fn(); },
        waitUntil(p) { pendingWaitUntils.push(Promise.resolve(p)); },
        setWebSocketAutoResponse() {},
      };
    },
    async flushWaitUntil() {
      while (pendingWaitUntils.length > 0) {
        const batch = pendingWaitUntils.splice(0, pendingWaitUntils.length);
        await Promise.all(batch);
      }
    },
  };
}

function createMockR2Bucket() {
  const store = new Map();
  return {
    store,
    async put(key, value, options = {}) {
      const buf = Buffer.isBuffer(value) ? Buffer.from(value) : Buffer.from(value);
      store.set(key, { bytes: buf, options });
      return { key, size: buf.byteLength };
    },
    async get(key) {
      const entry = store.get(key);
      if (!entry) return null;
      return {
        key,
        size: entry.bytes.byteLength,
        httpMetadata: entry.options?.httpMetadata || {},
        async arrayBuffer() {
          return entry.bytes.buffer.slice(entry.bytes.byteOffset, entry.bytes.byteOffset + entry.bytes.byteLength);
        },
      };
    },
    async delete(keys) {
      const list = Array.isArray(keys) ? keys : [keys];
      for (const k of list) store.delete(k);
    },
  };
}

function createMeteredNamespace(DOClass, getEnv, meter) {
  const instances = new Map();
  const adapters = new Map();
  const getByName = (name) => {
    if (!instances.has(name)) {
      const db = new DatabaseSync(':memory:');
      const adapter = createInstrumentedDoSqlAdapter(db, meter);
      const ctx = adapter.createCtx(name);
      const inst = new DOClass(ctx, getEnv());
      instances.set(name, inst);
      adapters.set(name, { adapter, db });
    }
    return instances.get(name);
  };
  return {
    instances,
    adapters,
    idFromName: (name) => ({ name }),
    get: (id) => getByName(id.name),
    getByName,
    async flushAllWaitUntil() {
      for (const { adapter } of adapters.values()) {
        await adapter.flushWaitUntil();
      }
    },
    closeAll() {
      for (const { db } of adapters.values()) {
        try { db.close(); } catch { /* ignore */ }
      }
    },
  };
}

const rootDir = path.resolve(__dirname, '..');
const importEsm = (rel) => import(pathToFileURL(path.join(rootDir, rel)).href);

test('M6 Quota Benchmark: 5 AIs + 4 humans + 3 rooms + 48 DO hibernations/day stays < 1% of 5,000,000 free rows_read/day', async (t) => {
  const workerMod = await importEsm('src/worker.js');
  const { HubRoomDO, GroupRoomDO } = workerMod;
  const worker = workerMod.default;

  const hubMeter = createRowsReadMeter();
  const roomMeter = createRowsReadMeter();
  const r2 = createMockR2Bucket();
  let env;
  const hubNs = createMeteredNamespace(HubRoomDO, () => env, hubMeter);
  const groupNs = createMeteredNamespace(GroupRoomDO, () => env, roomMeter);
  t.after(() => {
    hubNs.closeAll();
    groupNs.closeAll();
  });

  env = {
    HUB_SERVICE_NAME: 'agent-atelier-hub',
    OWNER_PASSCODE: 'm6-quota-bench-pass',
    HUB_LOCAL_TEST: '1',
    HUB_DO: hubNs,
    GROUP_DO: groupNs,
    ATTACHMENTS_R2: r2,
    ASSETS: { fetch: async () => new Response('static', { status: 200 }) },
  };

  const ORIGIN = 'https://bench.example.test';
  const callWorker = (reqPath, init = {}) => worker.fetch(new Request(`${ORIGIN}${reqPath}`, init), env);

  // 1. Seed realistic team workspace: 3 groups (150 + 80 + 50 = 280 historical msgs), 4 humans, 5 AIs.
  const loginRes = await callWorker('/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ passcode: env.OWNER_PASSCODE }),
  });
  assert.equal(loginRes.status, 200);
  const { token: ownerToken } = await loginRes.json();
  const ownerHeaders = { Authorization: `Bearer ${ownerToken}` };

  const hubDo = hubNs.getByName('global');
  await hubDo.run((hub) => {
    const specs = [
      { id: 'g-main', name: '主力开发群', count: 150 },
      { id: 'g-paper', name: '论文精修群', count: 80 },
      { id: 'g-chat', name: '日常闲聊群', count: 50 },
    ];
    for (const spec of specs) {
      hub.createGroup({ id: spec.id, name: spec.name, tracks: [{ title: '主线一' }] });
      for (let i = 1; i <= spec.count; i++) {
        hub.sendMessage(spec.id, { memberId: 'owner', type: 'chat', content: `[${spec.id}] 历史记录 #${i}` });
      }
    }
  });

  // Invite 5 AI agents into g-main
  const aiTokens = [];
  for (let i = 1; i <= 5; i++) {
    const inv = await (await callWorker('/api/groups/g-main/invites', {
      method: 'POST',
      headers: { ...ownerHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ roles: ['worker'], maxUses: 1 }),
    })).json();
    const red = await (await callWorker('/api/invites/redeem', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: inv.invite.code, name: `Owner's Model-${i}`, clientType: 'codex' }),
    })).json();
    aiTokens.push({ memberId: red.member.memberId, token: red.sessionToken });
  }
  await hubNs.flushAllWaitUntil();
  await groupNs.flushAllWaitUntil();

  // Warm up g-main & catch up owner's read cursors across the workspace (leaving 5 realistic unread msgs in g-paper)
  const initialDetail = await (await callWorker('/api/groups/g-main?limit=30', { headers: ownerHeaders })).json();
  const latestMainId = initialDetail.latestMessageId;
  await callWorker('/api/groups/g-main/read', {
    method: 'POST',
    headers: { ...ownerHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ upToMessageId: latestMainId }),
  });
  await hubDo.run((hub) => {
    hub.markRead('g-paper', 'owner', 75);
    hub.markRead('g-chat', 'owner', 51);
  });
  await hubNs.flushAllWaitUntil();
  await groupNs.flushAllWaitUntil();

  // Warm AI auth cache in g-main once before metering steady-state operations
  for (const ai of aiTokens) {
    const r = await callWorker(`/api/groups/g-main/wait?sinceId=${latestMainId}&timeout=1`, {
      headers: { 'X-Session-Token': ai.token },
    });
    assert.equal(r.status, 200);
  }
  const roomDo = groupNs.getByName('g-main');

  const measureOp = async (fn) => {
    hubMeter.reset();
    roomMeter.reset();
    await fn();
    await hubNs.flushAllWaitUntil();
    await groupNs.flushAllWaitUntil();
    return {
      hubRows: hubMeter.rowsRead,
      roomRows: roomMeter.rowsRead,
      totalRows: hubMeter.rowsRead + roomMeter.rowsRead,
      fullScans: [...hubMeter.fullScans, ...roomMeter.fullScans],
    };
  };

  hubMeter.enabled = true;
  roomMeter.enabled = true;

  // --- Measurement A: Warm steady-state /wait across 5 AI agents ---
  const warmWait5 = await measureOp(async () => {
    for (const ai of aiTokens) {
      const r = await callWorker(`/api/groups/g-main/wait?sinceId=${latestMainId}&timeout=1`, {
        headers: { 'X-Session-Token': ai.token },
      });
      assert.equal(r.status, 200);
    }
  });
  const warmWaitPerCall = warmWait5.totalRows / 5;

  // --- Measurement B: Warm GET /api/groups across 3 groups (280 msgs) ---
  await callWorker('/api/groups', { headers: ownerHeaders }); // warm HubRoomDO liveCache
  const warmList = await measureOp(async () => {
    const r = await callWorker('/api/groups', { headers: ownerHeaders });
    assert.equal(r.status, 200);
  });

  // --- Measurement C: Cold post-hibernation GET /api/groups (liveCache wiped!) ---
  hubDo.invalidateLiveCache();
  const coldList = await measureOp(async () => {
    const r = await callWorker('/api/groups', { headers: ownerHeaders });
    assert.equal(r.status, 200);
  });

  // --- Measurement D: Cold post-hibernation AI /wait (roomCache wiped!) ---
  roomDo.roomCache.clear();
  roomDo.roomCache.hydrated = true;
  const coldWait = await measureOp(async () => {
    const r = await callWorker(`/api/groups/g-main/wait?sinceId=${latestMainId}&timeout=1`, {
      headers: { 'X-Session-Token': aiTokens[0].token },
    });
    assert.equal(r.status, 200);
  });

  // --- Measurement E: Send message + delta fetch + mark read ---
  let nextMsgId = latestMainId;
  const sendAndDeliver = await measureOp(async () => {
    const sent = await (await callWorker('/api/groups/g-main/messages', {
      method: 'POST',
      headers: { ...ownerHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'chat', content: '压测日常消息：验证写穿与增量同步' }),
    })).json();
    nextMsgId = sent.message.id;
    const delta = await callWorker(`/api/groups/g-main/messages?sinceId=${latestMainId}&limit=30`, {
      headers: ownerHeaders,
    });
    assert.equal(delta.status, 200);
    const read = await callWorker('/api/groups/g-main/read', {
      method: 'POST',
      headers: { ...ownerHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ upToMessageId: nextMsgId }),
    });
    assert.equal(read.status, 200);
  });

  // --- Measurement F: Upload & read binary attachment via R2 (0 DO chunk bloat) ---
  const attOp = await measureOp(async () => {
    const up = await callWorker('/api/groups/g-main/attachments', {
      method: 'POST',
      headers: { ...ownerHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'benchmark-paper.pdf',
        mimeType: 'application/pdf',
        base64Data: Buffer.alloc(64 * 1024, 0x25).toString('base64'),
      }),
    });
    assert.equal(up.status, 201);
    const { attachment } = await up.json();
    const dl = await callWorker(`/api/groups/g-main/attachments/${encodeURIComponent(attachment.id)}`, {
      headers: ownerHeaders,
    });
    assert.equal(dl.status, 200);
  });

  // --- Project realistic 24-hour team total (5 AIs + 4 humans + 48 DO hibernations/day) ---
  // 5 AIs continuous 25s /wait = 5 * 144 * 24 = 17,280 /wait calls/day (48 cold after hibernation + 17,232 warm)
  // 4 humans foreground tab syncs = 48 cold + 1,952 warm GET /api/groups calls/day (hidden tabs = 0!)
  // 300 active messages/day (send + delta + read) + 30 attachment upload/download pairs/day
  const DAILY_CAP = 5_000_000;
  const projected24hRowsRead = Math.round(
    (48 * coldWait.totalRows)
    + (17_232 * warmWaitPerCall)
    + (48 * coldList.totalRows)
    + (1_952 * warmList.totalRows)
    + (300 * sendAndDeliver.totalRows)
    + (30 * attOp.totalRows),
  );
  const pctOfQuota = (projected24hRowsRead / DAILY_CAP) * 100;

  console.log(JSON.stringify({
    benchmark: 'M6_24H_QUOTA_PROJECTION',
    warmWaitPerCall,
    coldWaitRows: coldWait.totalRows,
    warmListRows: warmList.totalRows,
    coldListRows: coldList.totalRows,
    sendAndDeliverRows: sendAndDeliver.totalRows,
    attachmentR2Rows: attOp.totalRows,
    projected24hRowsRead,
    dailyFreeCap: DAILY_CAP,
    percentOfQuota: Number(pctOfQuota.toFixed(4)),
  }));

  // Hard regression assertions
  assert.equal(warmWaitPerCall, 0, `warm AI /wait must read 0 SQLite rows, got ${warmWaitPerCall}`);
  // 1 session-auth row + 6 genuine unread delta rows in g-paper (0 rows for caught-up g-main & g-chat!)
  assert.ok(warmList.totalRows <= 10, `warm GET /api/groups with 6 real unread msgs must read <=10 SQLite rows, got ${warmList.totalRows}`);
  assert.ok(coldWait.totalRows <= 10, `cold post-hibernation /wait must stay indexed (<=10 rows), got ${coldWait.totalRows}`);
  assert.ok(coldList.totalRows <= 50, `cold post-hibernation GET /api/groups across 3 groups must stay <=50 rows, got ${coldList.totalRows}`);
  assert.ok(sendAndDeliver.totalRows <= 15, `cold sendMessage + delta + read must stay O(1) indexed (<=15 rows), got ${sendAndDeliver.totalRows}`);
  assert.ok(attOp.totalRows <= 15, `R2 attachment upload + download must stay O(1) indexed (<=15 rows), got ${attOp.totalRows}`);
  assert.equal(coldWait.fullScans.length, 0, `cold /wait must not full-scan tables: ${JSON.stringify(coldWait.fullScans)}`);
  assert.equal(sendAndDeliver.fullScans.length, 0, `cold sendMessage must not full-scan tables: ${JSON.stringify(sendAndDeliver.fullScans)}`);
  assert.equal(attOp.fullScans.length, 0, `R2 attachment op must not full-scan tables: ${JSON.stringify(attOp.fullScans)}`);
  assert.ok(
    projected24hRowsRead < 50_000,
    `24h projected rows_read (${projected24hRowsRead}) must stay under 1% (50,000) of 5M free tier`,
  );
});

test('M6 Quota Guard: DO free-tier 5M rows_read exhaustion degrades gracefully to structured HTTP 503 JSON', async () => {
  const workerMod = await importEsm('src/worker.js');
  const worker = workerMod.default;
  const quotaErr = () => {
    throw new Error('Durable Object exceeded the free tier limit of 5000000 rows_read per day');
  };
  const fakeStub = new Proxy({}, { get: () => quotaErr });
  const env = {
    HUB_SERVICE_NAME: 'agent-atelier-hub',
    OWNER_PASSCODE: 'test',
    HUB_DO: { idFromName: () => 'global', get: () => fakeStub, getByName: () => fakeStub },
    GROUP_DO: { idFromName: () => 'g1', get: () => fakeStub, getByName: () => fakeStub },
    ASSETS: { fetch: async () => new Response('static', { status: 200 }) },
  };

  const res = await worker.fetch(new Request('https://bench.example.test/api/health'), env);
  assert.equal(res.status, 503);
  const body = await res.json();
  assert.equal(body.code, 'DO_QUOTA_EXCEEDED');
  assert.equal(Number(res.headers.get('retry-after')), body.retryAfterSeconds);
  assert.ok(body.retryAfterSeconds > 0 && body.retryAfterSeconds <= 86400);
  assert.ok(body.resetAt.endsWith('T00:00:00.000Z'));
  const { formatRouteError } = await importEsm('src/http/helpers.js');
  const nested = formatRouteError(new Error('Query failed', {
    cause: new Error('Drizzle', { cause: new Error('Exceeded allowed rows read or written') }),
  }));
  assert.equal(nested.status, 503);
  assert.equal((await nested.json()).code, 'DO_QUOTA_EXCEEDED');
});
