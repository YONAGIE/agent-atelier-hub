'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { registerHooks } = require('node:module');
const { DatabaseSync } = require('node:sqlite');

// ===== In-Process Cloudflare Workers + Durable Objects + PartyServer + R2 Test Harness =====

// 1. Register `cloudflare:workers` ESM hook so real `partyserver`, `HubRoomDO`, and `GroupRoomDO` load natively in Node 24.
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

// 2. Patch WebSocketPair & PartyServer-compatible WebSocket attachment methods onto globalThis.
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

class MockCloudflareWebSocket {
  constructor() {
    this.readyState = 1;
    this.sent = [];
    this.closed = null;
    this.peer = null;
  }
  serializeAttachment(val) {
    wsAttachments.set(this, structuredClone(val));
  }
  deserializeAttachment() {
    return wsAttachments.has(this) ? structuredClone(wsAttachments.get(this)) : undefined;
  }
  accept() {}
  send(data) {
    if (this.readyState !== 1) throw new Error('WebSocket is not open');
    this.sent.push(data);
    if (this.peer) this.peer.received.push(data);
  }
  close(code = 1000, reason = '') {
    this.readyState = 3;
    this.closed = { code, reason };
    if (this.peer) {
      this.peer.readyState = 3;
      this.peer.closed = { code, reason };
    }
  }
}

globalThis.WebSocketPair = class MockWebSocketPair {
  constructor() {
    const client = new MockCloudflareWebSocket();
    const server = new MockCloudflareWebSocket();
    client.received = [];
    server.received = [];
    client.peer = server;
    server.peer = client;
    this[0] = client;
    this[1] = server;
  }
};

// Wrap Response so status 101 with `{ webSocket }` works in Node's Undici Response.
const OrigResponse = globalThis.Response;
globalThis.Response = class CloudflareCompatibleResponse extends OrigResponse {
  constructor(body, init) {
    if (init && init.status === 101 && init.webSocket) {
      super(null, { status: 200 });
      Object.defineProperty(this, 'status', { value: 101 });
      this.webSocket = init.webSocket;
      return;
    }
    super(body, init);
  }
};

function createDoSqlAdapter(db) {
  let txDepth = 0;
  const exec = (query, ...params) => {
    const trimmed = String(query || '').trim();
    // Multi-statement DDL (ensureRoomSchema / createSchema) has no bind params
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
    const CLOUDFLARE_DO_MAX_ROW_BYTES = 2 * 1024 * 1024;
    const bound = params.map((p) => {
      if (p instanceof ArrayBuffer) {
        if (p.byteLength > CLOUDFLARE_DO_MAX_ROW_BYTES) {
          throw new Error(`SQLITE_TOOBIG: BLOB parameter ${p.byteLength} exceeds Cloudflare DO 2MB row limit`);
        }
        return new Uint8Array(p);
      }
      if (ArrayBuffer.isView(p)) {
        if (p.byteLength > CLOUDFLARE_DO_MAX_ROW_BYTES) {
          throw new Error(`SQLITE_TOOBIG: BLOB parameter ${p.byteLength} exceeds Cloudflare DO 2MB row limit`);
        }
        return p instanceof Uint8Array ? p : new Uint8Array(p.buffer, p.byteOffset, p.byteLength);
      }
      if (typeof p === 'string' && Buffer.byteLength(p, 'utf8') > CLOUDFLARE_DO_MAX_ROW_BYTES) {
        throw new Error(`SQLITE_TOOBIG: TEXT parameter exceeds Cloudflare DO 2MB row limit`);
      }
      if (p === undefined) return null;
      return p;
    });
    const isRead = /^\s*(?:SELECT|PRAGMA|WITH)\b/i.test(trimmed) || /\bRETURNING\b/i.test(trimmed);
    let objRows = null;
    let rawRows = null;
    const runObj = () => {
      if (objRows === null) {
        if (isRead) {
          objRows = stmt.all(...bound).map((r) => ({ ...r }));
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
        } else {
          stmt.run(...bound);
          rawRows = [];
        }
      }
      return rawRows;
    };
    // Eagerly execute write statements even if caller doesn't inspect .toArray() / .raw()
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
  const sockets = [];
  const socketTags = new WeakMap();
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
        acceptWebSocket(ws, tags = []) {
          sockets.push(ws);
          socketTags.set(ws, [...tags]);
        },
        getWebSockets(tag) {
          return sockets.filter((ws) => {
            if (ws.readyState !== 1) return false;
            if (!tag) return true;
            return (socketTags.get(ws) || []).includes(tag);
          });
        },
        async blockConcurrencyWhile(fn) {
          return fn();
        },
        waitUntil(promise) {
          pendingWaitUntils.push(Promise.resolve(promise));
        },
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

function createNamespace(DOClass, getEnv) {
  const instances = new Map();
  const adapters = new Map();
  const getByName = (name) => {
    if (!instances.has(name)) {
      const db = new DatabaseSync(':memory:');
      const adapter = createDoSqlAdapter(db);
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
  };
}

const rootDir = path.resolve(__dirname, '..');
const importEsm = (rel) => import(pathToFileURL(path.join(rootDir, rel)).href);

async function createBackupHarness() {
  const { HubRoomDO, GroupRoomDO } = await importEsm('src/worker.js');
  const remote = new Map();
  const commits = [];
  let failOnce = false;
  const provider = {
    enabled: true,
    driver: 'test',
    inspect: async () => ({ hasData: true, files: [...remote].map(([path, bytes]) => ({ path, sha: path, size: bytes.length })) }),
    readFile: async (_sha, path) => new Uint8Array(remote.get(path)),
    pushFiles: async (batch) => {
      if (failOnce) { failOnce = false; throw Error('offline'); }
      for (const { path, bytes } of batch) {
        if (bytes === null) remote.delete(path);
        else remote.set(path, Buffer.from(bytes));
      }
      commits.push(batch.map(f => f.path));
      return { changed: batch.length };
    },
  };
  function instance(daily, bindings = {}) {
    const env = { HUB_LOCAL_TEST: '1', HUB_BACKUP_DAILY_MESSAGES: daily ? '1' : '0' };
    Object.assign(env, bindings);
    env.HUB_DO = createNamespace(HubRoomDO, () => env);
    env.GROUP_DO = createNamespace(GroupRoomDO, () => env);
    const global = env.HUB_DO.getByName('global');
    global.syncProvider = provider;
    return { global, env };
  }
  return { instance, remote, commits, failNextPush() { failOnce = true; } };
}

test('Worker: daily journal round trip, failed upload retry, missing room invalidation and failed restore rollback', async () => {
  const { instance, remote, commits, failNextPush } = await createBackupHarness();
  const { global: writer } = instance(true);
  writer.local = false;
  const groupId = 'journal';
  const base = 'data/groups/journal/messages.json';
  await writer.run(hub => hub.createGroup({ id: groupId, name: 'daily backup' }));
  const make = id => ({ id, memberId: 'owner', type: 'chat', content: 'x'.repeat(700) + id,
    createdAt: '2026-12-' + (id > 2000 ? '25' : '24') + 'T01:00:00Z' });
  const seed = Array.from({ length: 2000 }, (_, i) => make(i+1));
  await writer.mirrorGroupDelta(groupId, { fullMessagesJson: JSON.stringify(seed) });
  await writer.push();
  assert.ok(remote.get(base).length > 1_000_000);
  const more = Array.from({ length: 65 }, (_, i) => make(i+2001));
  const state = writer.hub().getGroupCoreReadOnly(groupId).state;
  const stateJson = JSON.stringify({ ...state, messageStats: { messageCount: 2065, latestMessageId: 2065 } });
  await writer.mirrorGroupDelta(groupId, { upsertedMessages: more, stateJson });
  failNextPush();
  assert.equal((await writer.push()).error, 'offline');
  const edited = { ...make(110), content: 'changed prior day' };
  await writer.mirrorGroupDelta(groupId, { upsertedMessages: [edited] });
  await writer.push();
  assert.equal(commits.length, 2);
  assert.ok(commits[1].length >= 4 && commits[1].every(p => p.includes('/messages/2026-12-') || p.endsWith('/state.json')));
  assert.ok(commits[1].reduce((n,p) => n + remote.get(p).length, 0) < 60_000);
  const { global: reader, env } = instance(false);
  await reader.run(hub => hub.createGroup({ id: 'old', name: 'old' }));
  const oldRoom = env.GROUP_DO.getByName('old');
  await oldRoom.ensureHydrated();
  reader.activeRoomIds.clear();
  reader.local = false;
  const restore = await reader.pull();
  assert.equal(restore.restored, true, restore.error);
  await env.HUB_DO.flushAllWaitUntil();
  await assert.rejects(oldRoom.run(h => h.getGroup('old')), err => err.status === 404);
  assert.equal((await reader.mirrorGroupDelta('old',{ metaJson: '{}' })).discarded, 'group_deleted');
  reader.invalidateLiveCache();
  const expected = [...seed, ...more];
  expected[109] = edited;
  assert.deepEqual(reader.hub().getGroupMessagesPage(groupId, {}).messages, expected);
  assert.equal(reader.meta('daily-base:journal'), true);
  const shard = commits[1].find(p => p.includes('/messages/2026-12-25/'));
  remote.delete(shard);
  assert.equal((await reader.pull()).restored, false, 'incomplete journal must never replace live data');
  remote.set(shard, Buffer.from('[]'));
  assert.equal((await reader.pull()).restored, false);
  assert.deepEqual(reader.hub().getGroupMessagesPage(groupId, {}).messages, expected);
});

test('Worker backup: split large history, recover after interruption, check each generation and compact', async () => {
  const { parseManifest, partPath, PARTS_PREFIX } = await importEsm('src/storage/backup-parts.js');
  const { instance, remote, commits, failNextPush } = await createBackupHarness();
  const { global: writer } = instance(false);
  writer.local = false;
  await writer.run(h => h.createGroup({ id: 'huge', name: 'huge' }));
  await writer.push();
  const path = 'data/groups/huge/messages.json';
  const good = remote.get(path);
  const make = id => ({ id, memberId: 'owner', type: 'chat', content: '文本 }{ " \\ ' + id + '汉'.repeat(6700), extra: [{ flag: true }] });
  for (let n = 0; n < 13; n++) {
    const upsertedMessages = Array.from({ length:100 }, (_,i) => make(n * 100 + i + 1));
    await writer.mirrorGroupDelta('huge', { upsertedMessages });
  }
  const originalPush = writer.syncProvider.pushFiles;
  writer.syncProvider.pushFiles = async batch => {
    assert.ok(batch.length <= 12);
    assert.ok(batch.reduce((n,f) => n + (f.bytes?.length || 0), 0) <= 24 * 1024 * 1024);
    return originalPush(batch);
  };
  const drain = async () => {
    for (let n = 0; n < 15; n++) {
      const result = await writer.push();
      assert.ifError(result.error);
      if (!(await writer.status()).pending && !writer.meta('retiredBackupParts')?.length) return;
    }
    assert.fail('backup queue must drain');
  };
  assert.equal((await writer.push()).partial, true);
  const firstBatch = commits.at(-1);
  assert.ok(firstBatch.length && firstBatch.every(p => p.startsWith(PARTS_PREFIX)));
  failNextPush();
  assert.equal((await writer.push()).error, 'offline');
  assert.deepEqual(remote.get(path), good, 'the old snapshot stays readable');
  writer.invalidateLiveCache();
  await drain();
  assert.equal(commits.flat().filter(p => p === firstBatch[0]).length, 1, 'reuse uploaded parts');
  const manifest = parseManifest(path, remote.get(path));
  assert.ok(manifest.size > 24 * 1024 * 1024);
  assert.equal(manifest.parts.length, 7);
  const { global: reader, env } = instance(false);
  const restore = async () => {
    let result = await reader.pull();
    for (let n = 0; result.remaining && n < 8; n++) result = await reader.restore();
    return result;
  };
  assert.equal((await restore()).restored, true);
  const check = () => reader.hub().getGroupMessagesPage('huge', { limit: 1 }).messages.at(-1);
  assert.deepEqual(check(), make(1300));
  const room = env.GROUP_DO.getByName('huge');
  await room.ensureHydrated();
  assert.deepEqual(await room.run(h => h.getGroupMessageById('huge', 1035)), make(1035));
  const piece = partPath(path, manifest.parts[2].sha256);
  const bytes = remote.get(piece);
  remote.delete(piece);
  assert.equal((await restore()).restored, false);
  assert.deepEqual(check(), make(1300));
  const bad = Buffer.from(bytes); bad[40] ^= 1;
  remote.set(piece, bad);
  assert.equal((await restore()).restored, false);
  assert.deepEqual(check(), make(1300));
  remote.set(piece, bytes);
  const before = commits.length;
  await writer.mirrorGroupDelta('huge', { upsertedMessages: [make(1301)] });
  let injected = false;
  writer.syncProvider.pushFiles = async batch => {
    if (!injected && batch.some(p => p.path === path)) {
      injected = true;
      await writer.mirrorGroupDelta('huge', { upsertedMessages: [make(1302)] });
    }
    return originalPush(batch);
  };
  await drain();
  assert.ok(injected);
  assert.equal(commits.slice(before).flat().filter(p => p.startsWith(PARTS_PREFIX) && remote.has(p)).length, 1);
  assert.equal((await restore()).restored, true);
  assert.deepEqual(check(), make(1302));
  // A busy room can change while the remote index is being read and again
  // before each part ACK. The frozen generation must still reach the remote.
  const inspect = writer.syncProvider.inspect;
  await writer.mirrorGroupDelta('huge', { upsertedMessages: [make(1303)] });
  writer.syncProvider.inspect = async () => {
    await writer.mirrorGroupDelta('huge', { upsertedMessages: [make(1304)] });
    return inspect();
  };
  writer.syncProvider.pushFiles = async batch => {
    if (batch.some(p => p.bytes && p.path.startsWith(PARTS_PREFIX))) {
      await writer.mirrorGroupDelta('huge', { upsertedMessages: [make(1305)] });
    }
    return originalPush(batch);
  };
  for (let i = 0; i < 2 && writer.meta('retiredBackupParts')?.length; i++) await writer.push();
  assert.ifError((await writer.push()).error);
  assert.ok((await writer.status()).pending > 0);
  assert.equal((await restore()).restored, true);
  assert.deepEqual(check(), make(1304));
  writer.syncProvider.inspect = inspect;
  writer.syncProvider.pushFiles = originalPush;
  await drain();
  assert.equal((await restore()).restored, true);
  assert.deepEqual(check(), make(1305));
  await writer.mirrorGroupDelta('huge', { fullMessagesJson: '[{"id":1,"content":"compact"}]' });
  await drain();
  assert.equal(JSON.parse(remote.get(path))[0].content, 'compact');
  assert.equal([...remote.keys()].some(p => p.startsWith(PARTS_PREFIX)), false);
  assert.equal((await restore()).restored, true);
  assert.equal(check().content, 'compact');
});

test('Worker backup: edited pages, sparse IDs and replacements keep the full snapshot exact', async () => {
  const { instance, remote } = await createBackupHarness();
  const { global: writer } = instance(false);
  writer.local = false;
  const path = 'data/groups/pages/messages.json';
  await writer.run(h => h.createGroup({ id: 'pages', name: 'pages' }));
  const messages = Array.from({ length: 520 }, (_, i) => ({ id: i+1, type: 'chat', content: '样例' + i }));
  messages.push({ id: 99999999, type:'chat', content:'sparse' });
  await writer.mirrorGroupDelta('pages', { fullMessagesJson: JSON.stringify(messages) });
  await writer.push();
  assert.deepEqual(JSON.parse(remote.get(path)), messages);
  messages[5].content = 'edited';
  messages[128].content = '边界';
  messages.splice(520,0,{ id: 1000, type: 'chat', content: 'late' });
  await writer.mirrorGroupDelta('pages', { upsertedMessages: [messages[5], messages[128], messages[520]] });
  await writer.push();
  assert.equal(remote.get(path).toString(), JSON.stringify(messages) + '\n');
  await writer.mirrorGroupDelta('pages', { fullMessagesJson: JSON.stringify([messages[1], messages[510]]) });
  await writer.push();
  assert.deepEqual(JSON.parse(remote.get(path)), [messages[1], messages[510]]);
});

async function createRestoreFixture(bindings = {}) {
  const harness = await createBackupHarness();
  const { global, env } = harness.instance(true, bindings);
  global.local = false;
  const groupId = 'restore';
  await global.run(hub => hub.createGroup({ id: groupId, name: 'restore' }));
  await global.push();
  const room = env.GROUP_DO.getByName(groupId);
  assert.equal(await room.ensureHydrated(), true);
  const send = (hub, content) => hub.sendMessage(groupId, { memberId: 'owner', type: 'chat', content }).message;
  const messages = hub => hub.getGroupMessagesPage(groupId, {}).messages;
  return { ...harness, global, env, room, groupId, send, messages };
}

// Hold the first result at the RPC boundary without relying on wall-clock delays.
function delayNextResult(target, method) {
  const original = target[method];
  const started = Promise.withResolvers();
  const gate = Promise.withResolvers();
  target[method] = async function (...args) {
    target[method] = original;
    const result = await original.apply(this, args);
    started.resolve();
    await gate.promise;
    return result;
  };
  return { started: started.promise, release: gate.resolve };
}

test('Worker restore: a failed room mirror blocks pull until the acknowledged message is backed up', async () => {
  const { global, env, room, send, messages } = await createRestoreFixture();
  const mirror = global.mirrorGroupDelta;
  global.mirrorGroupDelta = async () => { throw Error('offline'); };
  const accepted = await room.run(hub => send(hub, 'pending mirror'));
  await env.GROUP_DO.flushAllWaitUntil();
  global.mirrorGroupDelta = mirror;
  global.activeRoomIds.clear(); // Simulate a global DO waking from hibernation.
  await assert.rejects(global.pull(), { status: 409 });
  await env.HUB_DO.flushAllWaitUntil();
  assert.deepEqual((await room.run(messages)).at(-1), accepted);
  await room.alarm();
  assert.deepEqual(messages(global.hub()).at(-1), accepted);
  await global.push();
  assert.equal((await global.pull()).restored, true);
  await env.HUB_DO.flushAllWaitUntil();
  assert.deepEqual((await room.run(messages)).at(-1), accepted);
});

test('Worker restore: a room write during remote reads aborts pull without replacing local history', async () => {
  const { global, env, room, send, messages, instance, commits } = await createRestoreFixture();
  const { global: other } = instance(false);
  other.local = false;
  assert.equal((await other.pull()).restored, true);
  await other.run(hub => send(hub, 'remote 2'));
  await other.run(hub => send(hub, 'remote 3'));
  await other.push();
  const before = commits.length;
  const gate = delayNextResult(global.syncProvider, 'readFile');
  const pulling = global.pull();
  await gate.started;
  let accepted;
  try {
    accepted = await room.run(hub => send(hub, 'local 2'));
  } finally {
    gate.release();
  }
  await assert.rejects(pulling, { status: 409 });
  await env.HUB_DO.flushAllWaitUntil();
  await env.GROUP_DO.flushAllWaitUntil();
  const local = await room.run(messages);
  assert.deepEqual(local.map(m => m.id), [1, 2]);
  assert.deepEqual(local[1], accepted);
  assert.equal(commits.length, before);
});

test('Worker restore: cold start reloads a repaired remote manifest after an incomplete snapshot', async () => {
  const { instance, remote, messages } = await createRestoreFixture();
  const { global: reader } = instance(false);
  reader.local = false;
  reader.setMeta('ready', false);
  const path = 'data/groups/restore/state.json';
  const original = remote.get(path);
  const broken = JSON.parse(original);
  broken.messageStats = { messageCount: 2, latestMessageId: 2 };
  remote.set(path, Buffer.from(JSON.stringify(broken)));
  assert.equal((await reader.restore()).restored, false);
  assert.equal(reader.meta('ready'), false);
  remote.set(path, original);
  const retry = await reader.restore();
  assert.equal(retry.restored, true, retry.error);
  assert.deepEqual(messages(reader.hub()).map(m => m.id), [1]);
});

test('Worker restore: same-bucket R2 attachments remain readable after rehydration', async () => {
  const bucket = createMockR2Bucket();
  const { global, env, room, groupId } = await createRestoreFixture({ ATTACHMENTS_R2: bucket });
  const bytes = Buffer.from('R2 attachment');
  const att = await room.run(hub => hub.addAttachment(groupId, {
    name: 'test.txt', mimeType: 'text/plain', base64Data: bytes.toString('base64'), uploadedBy: 'owner',
  }));
  await env.GROUP_DO.flushAllWaitUntil();
  const record = global.hub().getGroupCoreReadOnly(groupId).state.attachments.find(a => a.id === att.id);
  assert.equal(bucket.store.size, 1);
  assert.deepEqual(await room.readAttachment({ record }), bytes);
  await global.push();
  assert.equal((await global.pull()).restored, true);
  await env.HUB_DO.flushAllWaitUntil();
  assert.equal(await room.ensureHydrated(), true);
  assert.equal(bucket.store.size, 1);
  assert.deepEqual(await room.readAttachment({ record }), bytes);
});

test('Worker restore: invalidation discards an older in-flight room snapshot', async () => {
  const { global, room, send, messages } = await createRestoreFixture();
  await room.invalidateForRehydration();
  const gate = delayNextResult(global, 'exportGroupSnapshot');
  const hydration = room.ensureHydrated();
  await gate.started;
  try {
    await global.run(hub => send(hub, 'new snapshot'));
    await room.invalidateForRehydration();
  } finally {
    gate.release();
  }
  await hydration;
  assert.deepEqual(await room.run(messages), messages(global.hub()));
  assert.equal((await room.run(messages)).at(-1).content, 'new snapshot');
});

// ===== Test 1: Drizzle ORM Per-Room Storage + R2-First / SQLite-Fallback Attachments =====

test('DrizzleRoomFs & RoomAttachmentStore: native SQLite tables, indexed paging, R2-first & SQLite fallback', async () => {
  const { drizzle } = await import('drizzle-orm/durable-sqlite');
  const { ensureRoomSchema, roomAttachments, roomSchema } = await importEsm('src/db/room-schema.js');
  const { DrizzleRoomFs } = await importEsm('src/db/drizzle-room-fs.js');
  const { RoomAttachmentStore } = await importEsm('src/storage/attachments.js');

  const dbSync = new DatabaseSync(':memory:');
  const adapter = createDoSqlAdapter(dbSync);
  const ctx = adapter.createCtx('grp_drizzle_test');
  ensureRoomSchema(ctx.storage.sql);
  const orm = drizzle(ctx.storage, { schema: roomSchema });

  const fsAdapter = new DrizzleRoomFs({ db: orm, groupId: 'grp_drizzle_test' });
  fsAdapter.writeJsonAtomic('data/groups/grp_drizzle_test/meta.json', { id: 'grp_drizzle_test', name: 'Drizzle 群' });
  fsAdapter.writeJsonAtomic('data/groups/grp_drizzle_test/state.json', { tracks: [] });
  fsAdapter.writeJsonAtomic('data/groups/grp_drizzle_test/members.json', [
    { memberId: 'owner', name: '群主', isHuman: true, status: 'online' },
  ]);

  // O(1) message upserts + indexed pagination + open blocker queries
  const msgs = [
    { id: 1, type: 'chat', memberId: 'owner', content: 'msg 1', createdAt: '2026-12-22T01:00:00Z' },
    { id: 2, type: 'blocker', blockerStatus: 'open', memberId: 'm1', content: 'blocker 2', createdAt: '2026-12-22T01:01:00Z' },
    { id: 3, type: 'chat', memberId: 'owner', content: 'msg 3', createdAt: '2026-12-22T01:02:00Z' },
    { id: 4, type: 'blocker', blockerStatus: 'resolved', memberId: 'm1', content: 'blocker 4', createdAt: '2026-12-22T01:03:00Z' },
    { id: 5, type: 'chat', memberId: 'owner', content: 'msg 5', createdAt: '2026-12-22T01:04:00Z' },
  ];
  fsAdapter.upsertGroupMessages('grp_drizzle_test', msgs);

  const pageLatest = fsAdapter.queryGroupMessagesPage('grp_drizzle_test', { limit: 2 });
  assert.deepEqual(pageLatest.messages.map((m) => m.id), [4, 5]);
  assert.equal(pageLatest.hasMoreMessages, true);
  assert.equal(pageLatest.totalMessageCount, 5);

  const pageBefore = fsAdapter.queryGroupMessagesPage('grp_drizzle_test', { beforeId: 4, limit: 2 });
  assert.deepEqual(pageBefore.messages.map((m) => m.id), [2, 3]);
  assert.equal(pageBefore.hasMoreMessages, true);

  const pageAfter = fsAdapter.queryGroupMessagesPage('grp_drizzle_test', { afterId: 3 });
  assert.deepEqual(pageAfter.messages.map((m) => m.id), [4, 5]);

  const openBlockers = fsAdapter.queryGroupOpenBlockers('grp_drizzle_test');
  assert.deepEqual(openBlockers.map((b) => b.id), [2]);

  // R2-first attachment store
  const r2 = createMockR2Bucket();
  const r2Store = new RoomAttachmentStore({ db: orm, r2Bucket: r2, groupId: 'grp_drizzle_test' });
  assert.equal(r2Store.backend, 'r2');
  const payloadBytes = Buffer.from('hello-r2-binary-payload');
  const staged = await r2Store.stageUpload({
    storedName: 'att_1_demo.bin',
    attachmentId: 'att_1',
    name: 'demo.bin',
    mimeType: 'application/octet-stream',
    bytes: payloadBytes,
  });
  r2Store.saveRecordSync({ storedName: 'att_1_demo.bin', attachmentId: 'att_1', name: 'demo.bin', mimeType: 'application/octet-stream', ...staged });

  assert.equal(r2.store.has('groups/grp_drizzle_test/attachments/att_1_demo.bin'), true);
  const sqlRow = orm.select().from(roomAttachments).all().find((r) => r.storedName === 'att_1_demo.bin');
  assert.equal(sqlRow.storageBackend, 'r2');
  assert.equal(sqlRow.bytes, null, 'R2-backed row must keep SQLite bytes NULL');
  const readBackR2 = await r2Store.readBytesByStoredName('att_1_demo.bin');
  assert.deepEqual(readBackR2, payloadBytes);

  // SQLite fallback store when R2 is null
  const sqliteStore = new RoomAttachmentStore({ db: orm, r2Bucket: null, groupId: 'grp_drizzle_test' });
  assert.equal(sqliteStore.backend, 'sqlite');
  const fallbackBytes = Buffer.from('hello-sqlite-fallback');
  const fb = await sqliteStore.stageUpload({
    storedName: 'att_2_fallback.txt',
    attachmentId: 'att_2',
    name: 'fallback.txt',
    mimeType: 'text/plain',
    bytes: fallbackBytes,
  });
  sqliteStore.saveRecordSync({ storedName: 'att_2_fallback.txt', attachmentId: 'att_2', name: 'fallback.txt', mimeType: 'text/plain', ...fb });
  const readBackSqlite = await sqliteStore.readBytesByStoredName('att_2_fallback.txt');
  assert.deepEqual(readBackSqlite, fallbackBytes);

  // deleteAll clears both R2 and SQLite
  await r2Store.deleteAll();
  assert.equal(r2.store.size, 0);
  assert.equal(orm.select().from(roomAttachments).all().length, 0);
});

// ===== Test 2: Full Split-Plane Worker (Hono + HubRoomDO v1 + PartyServer GroupRoomDO v2 + R2 + Zero-Downtime Migration) =====

test('Split-plane Worker: zero-downtime lazy migration, PartyServer room WS isolation, R2 offload, auth cache + revocation', async () => {
  const workerMod = await importEsm('src/worker.js');
  const { HubRoomDO, GroupRoomDO } = workerMod;
  const worker = workerMod.default;

  assert.equal(GroupRoomDO.options?.hibernate, true, 'GroupRoomDO must enable PartyServer WebSocket hibernation');

  const r2 = createMockR2Bucket();
  let env;
  const hubNs = createNamespace(HubRoomDO, () => env);
  const groupNs = createNamespace(GroupRoomDO, () => env);
  env = {
    HUB_SERVICE_NAME: 'agent-atelier-hub',
    OWNER_PASSCODE: 'stage-b-owner-secret',
    AGENT_API_KEY: 'stage-b-agent-key',
    HUB_LOCAL_TEST: '1',
    HUB_DO: hubNs,
    GROUP_DO: groupNs,
    ATTACHMENTS_R2: r2,
    ASSETS: { fetch: async () => new Response('static', { status: 200 }) },
  };

  const ORIGIN = 'https://hub.example.test';
  const callWorker = (reqPath, init = {}) => {
    const req = new Request(`${ORIGIN}${reqPath}`, init);
    return worker.fetch(req, env);
  };

  // 1. /api/health reports Stage B Hono + PartyServer + Drizzle + R2 architecture
  const healthRes = await callWorker('/api/health');
  assert.equal(healthRes.status, 200);
  const health = await healthRes.json();
  assert.equal(health.architecture, 'hono-partyserver-drizzle');
  assert.equal(health.perGroupDo, true);
  assert.equal(health.attachmentBackend, 'r2');
  assert.equal(health.service, 'agent-atelier-hub');

  // 2. Removed legacy routes return 404; unauthenticated room WS returns 401; cross-origin WS returns 403
  assert.equal((await callWorker('/api/auth/bootstrap-owner', { method: 'POST', body: '{}' })).status, 404);
  assert.equal((await callWorker('/api/remotes')).status, 404);
  const unauthRoomWs = await callWorker('/api/groups/grp_a/ws', { headers: { Upgrade: 'websocket' } });
  assert.equal(unauthRoomWs.status, 401);

  // 3. Login as owner
  const loginRes = await callWorker('/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ passcode: env.OWNER_PASSCODE }),
  });
  assert.equal(loginRes.status, 200);
  const { token: ownerToken } = await loginRes.json();
  const authHeaders = { Authorization: `Bearer ${ownerToken}` };

  // Cross-origin room WS rejected with 403 even with valid token
  const cswshWs = await callWorker('/api/groups/grp_a/ws', {
    headers: { ...authHeaders, Upgrade: 'websocket', Origin: 'https://evil.example' },
  });
  assert.equal(cswshWs.status, 403);

  // 4. Simulate EXISTING live production data in HubRoomDO (v1) BEFORE GroupRoomDO (v2) is ever touched!
  const hubDO = hubNs.getByName('global');
  const legacyPng = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4]);
  let legacyAttId;
  await hubDO.run((hub) => {
    hub.createGroup({ id: 'grp_legacy', name: '存量生产群', tracks: [{ title: '主线一' }] });
    const att = hub.addAttachment('grp_legacy', {
      name: 'legacy.png',
      mimeType: 'image/png',
      base64Data: legacyPng.toString('base64'),
      uploadedBy: '群主',
    });
    legacyAttId = att.id;
    hub.sendMessage('grp_legacy', { memberId: 'owner', type: 'chat', content: '升级前已有的历史消息', attachmentIds: [legacyAttId] });
    hub.createGroup({ id: 'grp_b', name: '独立二群', tracks: [{ title: '二群主线' }] });
  });
  assert.equal(groupNs.instances.has('grp_legacy'), false, 'GroupRoomDO should not exist before first access');

  // 5. First access to legacy group via Worker triggers zero-downtime lazy migration into GroupRoomDO!
  const getLegacyRes = await callWorker('/api/groups/grp_legacy?lite=1', { headers: authHeaders });
  assert.equal(getLegacyRes.status, 200);
  const legacyDetail = await getLegacyRes.json();
  assert.equal(legacyDetail.meta.name, '存量生产群');
  assert.equal(legacyDetail.messages.some((m) => m.content === '升级前已有的历史消息'), true, 'All existing legacy messages must survive lazy migration');
  assert.equal(groupNs.instances.has('grp_legacy'), true, 'GroupRoomDO must now serve grp_legacy');

  // Legacy attachment stays readable lazily on demand AND migrates to R2 in background when R2 is bound!
  assert.equal(r2.store.size, 0, 'Lazy hydration must NOT eagerly transfer attachment binaries');
  const legacyAttRes = await callWorker(`/api/groups/grp_legacy/attachments/${encodeURIComponent(legacyAttId)}`, { headers: authHeaders });
  assert.equal(legacyAttRes.status, 200);
  assert.deepEqual(Buffer.from(await legacyAttRes.arrayBuffer()), legacyPng);
  await groupNs.flushAllWaitUntil();
  assert.equal(r2.store.size, 1, 'Accessed legacy attachment should lazily offload to R2 in background');

  // 6. Verify 60s RAM auth cache inside GroupRoomDO avoids repeated HubRoomDO RPC hops
  let verifyCalls = 0;
  const origVerify = hubDO.verifyAuthForRoom.bind(hubDO);
  hubDO.verifyAuthForRoom = async (...args) => {
    verifyCalls += 1;
    return origVerify(...args);
  };
  await callWorker('/api/groups/grp_legacy?lite=1', { headers: authHeaders });
  await callWorker('/api/groups/grp_legacy?lite=1', { headers: authHeaders });
  assert.equal(verifyCalls, 0, 'Warm GroupRoomDO auth cache must serve repeat requests with 0 HubRoomDO RPCs');

  // 7. Connect PartyServer room WebSockets to BOTH grp_legacy and grp_b (strict per-room isolation!)
  const wsARes = await callWorker('/api/groups/grp_legacy/ws', { headers: { ...authHeaders, Upgrade: 'websocket' } });
  assert.equal(wsARes.status, 101);
  const wsA = wsARes.webSocket;
  assert.equal(JSON.parse(wsA.received[0]).scope, 'room');
  assert.equal(JSON.parse(wsA.received[0]).groupId, 'grp_legacy');

  const wsBRes = await callWorker('/api/groups/grp_b/ws', { headers: { ...authHeaders, Upgrade: 'websocket' } });
  assert.equal(wsBRes.status, 101);
  const wsB = wsBRes.webSocket;
  assert.equal(JSON.parse(wsB.received[0]).groupId, 'grp_b');

  // Verify ping/pong inside PartyServer room DO
  const roomA = groupNs.getByName('grp_legacy');
  const avatarRpc = hubDO.readCrossGroupAvatarFallbackRpc;
  let avatarCalls = 0;
  hubDO.readCrossGroupAvatarFallbackRpc = async (_, id) => {
    avatarCalls++;
    return id === 'found' ? { bytes: new Uint8Array([1,2]) } : null;
  };
  const avatar = id => roomA.readCrossGroupAvatarFallback('grp_legacy', id);
  const lookups = await Promise.all(['found', 'found', 'missing', 'missing'].map(avatar));
  lookups[0].bytes[0] = 5;
  assert.equal((await avatar('found')).bytes[0], 1);
  assert.equal(await avatar('missing'), null);
  assert.equal(avatarCalls, 2);
  hubDO.readCrossGroupAvatarFallbackRpc = avatarRpc;
  const roomAServerWs = roomA.ctx.getWebSockets()[0];
  await roomA.webSocketMessage(roomAServerWs, 'ping');
  assert.equal(wsA.received.at(-1), 'pong');

  // 8. Post message in grp_legacy -> GroupRoomDO broadcasts ONLY to wsA (wsB stays silent) + mirrors delta to HubRoomDO
  const wsBCountBefore = wsB.received.length;
  const postRes = await callWorker('/api/groups/grp_legacy/messages', {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: 'chat', content: 'Stage B 分群 DO 新消息' }),
  });
  assert.equal(postRes.status, 201);
  const pushedA = wsA.received.slice(1).map((raw) => { try { return JSON.parse(raw); } catch { return null; } }).filter(Boolean);
  assert.equal(pushedA.some((ev) => ev.kind === 'message' && ev.message?.content === 'Stage B 分群 DO 新消息'), true);
  assert.equal(wsB.received.length, wsBCountBefore, 'Group B PartyServer socket must receive ZERO events from Group A');

  // Flush async mirrorGroupDelta -> global GET /api/groups sees the new message immediately!
  await groupNs.flushAllWaitUntil();
  const listGroupsRes = await callWorker('/api/groups', { headers: authHeaders });
  assert.equal(listGroupsRes.status, 200);
  const listGroupsData = await listGroupsRes.json();
  const legacySummary = listGroupsData.groups.find((g) => g.id === 'grp_legacy');
  assert.equal(legacySummary.lastMessage?.content, 'Stage B 分群 DO 新消息');

  // 9. Streaming live activity stays strictly inside GroupRoomDO (zero mirror RPC to HubRoomDO!)
  let mirrorCalls = 0;
  const origMirror = hubDO.mirrorGroupDelta.bind(hubDO);
  hubDO.mirrorGroupDelta = async (...args) => {
    mirrorCalls += 1;
    return origMirror(...args);
  };
  const actRes = await callWorker('/api/groups/grp_legacy/activity', {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ phase: 'streaming', text: '正在推导方案', preview: '草稿第 1 段...' }),
  });
  assert.equal(actRes.status, 200);
  await groupNs.flushAllWaitUntil();
  assert.equal(mirrorCalls, 0, 'Ephemeral 600ms streaming activity must NOT mirror to HubRoomDO');
  const lastFrameA = JSON.parse(wsA.received.at(-1));
  assert.equal(lastFrameA.kind, 'agent_activity');
  assert.equal(lastFrameA.activity.preview, '草稿第 1 段...');

  // 10. Upload new attachment via HTTP -> automatically offloaded to R2 with SQLite bytes=NULL
  const newPng = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 9, 8, 7, 6]);
  const upRes = await callWorker('/api/groups/grp_legacy/attachments', {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'fresh.png', mimeType: 'image/png', base64Data: newPng.toString('base64') }),
  });
  assert.equal(upRes.status, 201);
  const { attachment: newAtt } = await upRes.json();
  assert.equal(r2.store.has(`groups/grp_legacy/attachments/${newAtt.diskName}`), true);
  const dlRes = await callWorker(`/api/groups/grp_legacy/attachments/${encodeURIComponent(newAtt.id)}`, { headers: authHeaders });
  assert.equal(dlRes.status, 200);
  assert.deepEqual(Buffer.from(await dlRes.arrayBuffer()), newPng);

  // 11. Control-plane invite redeem syncs new AI member into hydrated GroupRoomDO WITHOUT losing messages!
  const invRes = await callWorker('/api/groups/grp_legacy/invites', {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ roles: ['worker'], maxUses: 1 }),
  });
  assert.equal(invRes.status, 201);
  const { invite } = await invRes.json();
  const redeemRes = await callWorker('/api/invites/redeem', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: invite.code, name: '青柚-GPT', clientType: 'codex' }),
  });
  assert.equal(redeemRes.status, 201);
  const afterJoinDetail = await (await callWorker('/api/groups/grp_legacy?lite=1', { headers: authHeaders })).json();
  assert.equal(afterJoinDetail.members.some((m) => m.name === '青柚-GPT'), true, 'Global invite join must sync into GroupRoomDO');
  assert.equal(afterJoinDetail.messages.some((m) => m.content === 'Stage B 分群 DO 新消息'), true, 'Room messages must remain intact after member sync');
  const joined = afterJoinDetail.messages.find(m => m.eventMeta?.eventKind === 'member_joined' && m.eventMeta.targetName === '青柚-GPT');
  assert.ok(joined, 'membership must append a system message to the active room');
  const next = await (await callWorker('/api/groups/grp_legacy/messages', {
    method: 'POST', headers: { ...authHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: 'chat', content: 'after join' }),
  })).json();
  assert.ok(next.message.id > joined.id);
  await groupNs.flushAllWaitUntil();
  assert.equal(hubDO.hub().getGroupMessageById('grp_legacy', joined.id).content, joined.content);

  // 12. Logout immediately revokes GroupRoomDO auth cache AND closes PartyServer WS with 4001!
  const logoutRes = await callWorker('/api/auth/logout', { method: 'POST', headers: authHeaders });
  assert.equal(logoutRes.status, 200);
  await hubNs.flushAllWaitUntil();
  assert.equal(wsA.closed?.code, 4001, 'Logout must close active PartyServer room WebSocket with 4001');
  const afterLogoutGet = await callWorker('/api/groups/grp_legacy?lite=1', { headers: authHeaders });
  assert.equal(afterLogoutGet.status, 401, 'Revoked token must be rejected immediately by GroupRoomDO');

  // 13. Re-login and dissolve group via X-HTTP-Method-Override: DELETE -> cleans BOTH HubRoomDO, GroupRoomDO & R2!
  const reLogin = await (await callWorker('/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ passcode: env.OWNER_PASSCODE }),
  })).json();
  const reAuth = { Authorization: `Bearer ${reLogin.token}` };
  const dissolveRes = await callWorker('/api/groups/grp_legacy', {
    method: 'POST',
    headers: { ...reAuth, 'X-HTTP-Method-Override': 'DELETE' },
  });
  assert.equal(dissolveRes.status, 200);
  assert.equal(r2.store.size, 0, 'Dissolving group must purge its R2 attachments');
  const afterDissolveGet = await callWorker('/api/groups/grp_legacy?lite=1', { headers: reAuth });
  assert.equal(afterDissolveGet.status, 404);
});

// ===== Test 3: Production-Scale Regression (Chinese Group ID + >2MB Legacy & New Attachments under Strict 2MB DO SQLite Row Guard) =====

test('Production regression: Chinese group ID + 3.5MB legacy & uploaded attachments stay under Cloudflare DO 2MB row limit without R2', async () => {
  const workerMod = await importEsm('src/worker.js');
  const { HubRoomDO, GroupRoomDO } = workerMod;
  const worker = workerMod.default;

  let env;
  const hubNs = createNamespace(HubRoomDO, () => env);
  const groupNs = createNamespace(GroupRoomDO, () => env);
  env = {
    HUB_SERVICE_NAME: 'agent-group-hub',
    OWNER_PASSCODE: 'prod-reg-secret',
    HUB_LOCAL_TEST: '1',
    HUB_DO: hubNs,
    GROUP_DO: groupNs,
    // Explicitly NO ATTACHMENTS_R2 -> exercises chunked 256 KiB per-room SQLite fallback!
    ASSETS: { fetch: async () => new Response('static', { status: 200 }) },
  };

  const ORIGIN = 'https://prod.example.test';
  const callWorker = (reqPath, init = {}) => worker.fetch(new Request(`${ORIGIN}${reqPath}`, init), env);

  const login = await (await callWorker('/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ passcode: env.OWNER_PASSCODE }),
  })).json();
  const authHeaders = { Authorization: `Bearer ${login.token}` };

  // Seed a legacy group with a Chinese ID, an owner account with a global custom avatar, and a 3.5 MB (> 2 MB Cloudflare DO row limit!) attachment in HubRoomDO v1
  const bigLegacy = Buffer.alloc(3.5 * 1024 * 1024, 0x5a);
  const groupId = '哈基米大群回归';
  let legacyAttId;
  await hubNs.getByName('global').run((hub) => {
    hub.createAccount({
      accountId: 'acc_owner',
      username: 'ye_owner',
      role: 'owner',
      profile: { name: '夜', avatar: { type: 'image', value: 'data:image/png;base64,iVBORw0KGgo=' }, remark: '群主' },
    });
    hub.createGroup({ id: groupId, name: '哈基米大群回归', tracks: [{ title: '主线一' }] });
    const att = hub.addAttachment(groupId, {
      name: 'huge-legacy.bin',
      mimeType: 'application/octet-stream',
      base64Data: bigLegacy.toString('base64'),
      uploadedBy: '群主',
    });
    legacyAttId = att.id;
    hub.sendMessage(groupId, { memberId: 'owner', type: 'chat', content: '3.5MB 存量附件测试', attachmentIds: [legacyAttId] });
  });

  // 1. Export snapshot ships ZERO binary bytes (only attachmentManifest metadata)
  const snap = await hubNs.getByName('global').exportGroupSnapshot(groupId);
  assert.equal(snap.attachments, undefined);
  assert.equal(snap.attachmentManifest.length, 1);
  assert.equal(snap.attachmentManifest[0].bytes, undefined);

  // 2. First GET on Chinese group ID hydrates cleanly under strict 2MB SQLite row guard AND preserves global owner avatar!
  const getRes = await callWorker(`/api/groups/${encodeURIComponent(groupId)}?lite=1`, { headers: authHeaders });
  assert.equal(getRes.status, 200);
  const detail = await getRes.json();
  assert.equal(detail.meta.id, groupId);
  assert.equal(detail.messages.some((m) => m.content === '3.5MB 存量附件测试'), true);
  const ownerMem = detail.members.find((m) => m.memberId === 'owner');
  assert.equal(ownerMem?.avatar?.value, 'data:image/png;base64,iVBORw0KGgo=', 'GroupRoomDO must read { version: 1, accounts } and apply global human avatar');

  // 3. Downloading the 3.5MB legacy attachment fetches lazily on demand and matches byte-for-byte
  const dlLegacy = await callWorker(`/api/groups/${encodeURIComponent(groupId)}/attachments/${encodeURIComponent(legacyAttId)}`, { headers: authHeaders });
  assert.equal(dlLegacy.status, 200);
  assert.deepEqual(Buffer.from(await dlLegacy.arrayBuffer()), bigLegacy);
  await groupNs.flushAllWaitUntil();
  const globalHub = hubNs.getByName('global');
  let extraReads = 0;
  const originalRead = globalHub.readLegacyAttachmentRpc.bind(globalHub);
  globalHub.readLegacyAttachmentRpc = (...args) => { extraReads++; return originalRead(...args); };
  const repeat = await callWorker(`/api/groups/${encodeURIComponent(groupId)}/attachments/${encodeURIComponent(legacyAttId)}`, { headers: authHeaders });
  assert.deepEqual(Buffer.from(await repeat.arrayBuffer()), bigLegacy);
  assert.equal(extraReads, 0, 'a verified legacy file must stay in the room even without R2');

  // 4. Uploading a brand-new 3.5MB attachment into GroupRoomDO without R2 chunks cleanly into 256 KiB rows!
  const bigFresh = Buffer.alloc(3.5 * 1024 * 1024, 0x3c);
  const upRes = await callWorker(`/api/groups/${encodeURIComponent(groupId)}/attachments`, {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'fresh-3.5mb.bin', mimeType: 'application/octet-stream', base64Data: bigFresh.toString('base64') }),
  });
  assert.equal(upRes.status, 201);
  const { attachment: freshAtt } = await upRes.json();

  const dlFresh = await callWorker(`/api/groups/${encodeURIComponent(groupId)}/attachments/${encodeURIComponent(freshAtt.id)}`, { headers: authHeaders });
  assert.equal(dlFresh.status, 200);
  assert.deepEqual(Buffer.from(await dlFresh.arrayBuffer()), bigFresh);
});

test('GroupRoomDO RAM cache: warm /wait, GET /messages, GET /state, and paging execute 0 SQLite SELECT rows_read', async () => {
  const workerMod = await importEsm('src/worker.js');
  const { HubRoomDO, GroupRoomDO } = workerMod;
  const worker = workerMod.default;

  let env;
  const hubNs = createNamespace(HubRoomDO, () => env);
  const groupNs = createNamespace(GroupRoomDO, () => env);
  env = {
    HUB_SERVICE_NAME: 'agent-group-hub',
    OWNER_PASSCODE: 'cache-reg-secret',
    HUB_LOCAL_TEST: '1',
    HUB_DO: hubNs,
    GROUP_DO: groupNs,
    ASSETS: { fetch: async () => new Response('static', { status: 200 }) },
  };

  const ORIGIN = 'https://cache.example.test';
  const callWorker = (reqPath, init = {}) => worker.fetch(new Request(`${ORIGIN}${reqPath}`, init), env);

  const login = await (await callWorker('/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ passcode: env.OWNER_PASSCODE }),
  })).json();
  const authHeaders = { Authorization: `Bearer ${login.token}` };

  const groupId = 'zero_rows_read_room';
  await hubNs.getByName('global').run((hub) => {
    hub.createGroup({ id: groupId, name: 'Zero Rows Read Room', tracks: [{ title: '主线一' }] });
    for (let i = 1; i <= 150; i++) {
      hub.sendMessage(groupId, { memberId: 'owner', type: 'chat', content: `seed message #${i}` });
    }
  });

  // 1. Warm up GroupRoomDO (cold hydration + initial load)
  const warmRes = await callWorker(`/api/groups/${groupId}/messages?sinceId=145&limit=20`, { headers: authHeaders });
  assert.equal(warmRes.status, 200);
  const warmData = await warmRes.json();
  assert.equal(warmData.messages.length, 6);
  const latestId = warmData.latestId;

  // 2. Instrument GroupRoomDO rawSql.exec to count every SELECT query after warm-up
  const roomDo = groupNs.getByName(groupId);
  let selectCalls = 0;
  const origExec = roomDo.rawSql.exec.bind(roomDo.rawSql);
  roomDo.rawSql.exec = (query, ...params) => {
    if (/^\s*select\b/i.test(String(query || ''))) {
      selectCalls += 1;
    }
    return origExec(query, ...params);
  };

  // 3. Fire 20 hot reads across GET /messages, GET /state, GET /groups/:id?limit=30, and /wait (immediate & timeout)
  for (let i = 0; i < 6; i++) {
    const r1 = await callWorker(`/api/groups/${groupId}/messages?sinceId=${latestId}&limit=50`, { headers: authHeaders });
    assert.equal(r1.status, 200);
    const r2 = await callWorker(`/api/groups/${groupId}/state`, { headers: authHeaders });
    assert.equal(r2.status, 200);
    const r3 = await callWorker(`/api/groups/${groupId}?limit=30`, { headers: authHeaders });
    assert.equal(r3.status, 200);
    const d3 = await r3.json();
    assert.equal(d3.messages.length, 30);
    assert.equal(d3.totalMessageCount, 151);
  }
  const waitRes = await callWorker(`/api/groups/${groupId}/wait?sinceId=${latestId}&timeout=1`, { headers: authHeaders });
  assert.equal(waitRes.status, 200);
  const waitData = await waitRes.json();
  assert.equal(waitData.hasNew, false);
  assert.equal(waitData.lastMessageId, latestId);

  assert.equal(selectCalls, 0, `expected 0 SQLite SELECTs on warm GroupRoomDO hot path, got ${selectCalls}`);

  // 4. Write a new message -> write-through updates RAM cache with 0 SELECTs and is immediately readable
  const postRes = await callWorker(`/api/groups/${groupId}/messages`, {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: 'chat', content: 'after-cache message #151' }),
  });
  assert.equal(postRes.status, 201);
  const posted = await postRes.json();
  assert.equal(posted.message.id, latestId + 1);

  const afterRes = await callWorker(`/api/groups/${groupId}/messages?sinceId=${latestId}&limit=10`, { headers: authHeaders });
  assert.equal(afterRes.status, 200);
  const afterData = await afterRes.json();
  assert.equal(afterData.messages.length, 1);
  assert.equal(afterData.messages[0].content, 'after-cache message #151');
  assert.equal(selectCalls, 0, `expected 0 SQLite SELECTs even across write-through + read, got ${selectCalls}`);

  // 5. Verify long academic PDF filenames preserve their .pdf extension!
  const longPdfName = 'Requirement-Driven_Adaptive_Differential_Evolution_for_Many-Task_Optimization_Very_Long_Paper_Title_2026_IEEE_TEVC.pdf';
  const upPdf = await callWorker(`/api/groups/${groupId}/attachments`, {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: longPdfName,
      mimeType: 'application/pdf',
      base64Data: Buffer.from('%PDF-1.4 sample').toString('base64'),
    }),
  });
  assert.equal(upPdf.status, 201);
  const { attachment: pdfAtt } = await upPdf.json();
  assert.ok(pdfAtt.name.endsWith('.pdf'), `expected truncated PDF name to keep .pdf extension, got ${pdfAtt.name}`);
  assert.ok(pdfAtt.name.length <= 120);

  // 6. Simulate DO hibernation (wipe BOTH HubRoomDO.liveCache and GroupRoomDO.roomCache!)
  // Prove cold GET /api/groups and cold /wait NEVER execute SELECT COUNT(*) or full room_messages scans!
  await callWorker(`/api/groups/${groupId}/read`, {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ upToMessageId: latestId + 1 }),
  });
  const hubDo = hubNs.getByName('global');
  hubDo.invalidateLiveCache();
  roomDo.roomCache.clear();
  roomDo.roomCache.hydrated = true;

  let hubMessageQueries = 0;
  let hubCountQueries = 0;
  const origHubExec = hubDo.sql.exec.bind(hubDo.sql);
  hubDo.sql.exec = (q, ...params) => {
    const s = String(q || '');
    if (/group_messages/i.test(s)) hubMessageQueries += 1;
    if (/count\s*\(\s*\*\s*\)/i.test(s) && /group_messages/i.test(s)) hubCountQueries += 1;
    return origHubExec(q, ...params);
  };

  let roomFullScans = 0;
  let roomCountQueries = 0;
  roomDo.rawSql.exec = (q, ...params) => {
    const s = String(q || '');
    if (/from\s+["`]?room_messages["`]?/i.test(s) && !/where/i.test(s) && !/limit/i.test(s)) {
      roomFullScans += 1;
    }
    if (/count\s*\(\s*\*\s*\)/i.test(s) && /room_messages/i.test(s)) {
      roomCountQueries += 1;
    }
    return origExec(q, ...params);
  };

  const coldListRes = await callWorker('/api/groups', { headers: authHeaders });
  assert.equal(coldListRes.status, 200);
  const coldListData = await coldListRes.json();
  const coldItem = coldListData.groups.find((g) => g.id === groupId);
  assert.ok(coldItem);
  assert.equal(coldItem.messageCount, 152);
  assert.equal(hubCountQueries, 0, 'cold GET /api/groups must NEVER run SELECT COUNT(*) on group_messages');
  assert.equal(hubMessageQueries, 0, 'cold GET /api/groups with materialized stats & caught-up viewer must execute 0 group_messages queries');

  const coldWaitRes = await callWorker(`/api/groups/${groupId}/wait?sinceId=${latestId + 1}&timeout=1`, { headers: authHeaders });
  assert.equal(coldWaitRes.status, 200);
  assert.equal(roomFullScans, 0, 'cold post-hibernation /wait must NEVER full-scan room_messages');
  assert.equal(roomCountQueries, 0, 'cold post-hibernation /wait must NEVER run SELECT COUNT(*) on room_messages');
  assert.equal(roomDo.roomCache.messagesLoaded, false, 'cold /wait should stay indexed and NOT bulk-load all messages into RAM');
});
