'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { posix } = require('node:path');
const { createHub } = require('../hub-core');
let DatabaseSync;
try { ({ DatabaseSync } = require('node:sqlite')); } catch { /* pre-22.5 */ }

// The integration benchmark counts native index writes. These tests verify
// query plans and read/write semantics without inferring bills from SQLite.
async function setup(t, old = false) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const { drizzle } = await import('drizzle-orm/durable-sqlite');
  const { ensureRoomSchema, roomSchema } = await import('../src/db/room-schema.js');
  const { DrizzleRoomFs, createRoomRamCache } = await import('../src/db/drizzle-room-fs.js');
  const plans = [];
  const sql = { exec(query, ...args) {
    if (!args.length && /;\s*\S/.test(query)) { db.exec(query); return; }
    if (/^select.*room_messages/i.test(query)) {
      plans.push(...db.prepare('EXPLAIN QUERY PLAN ' + query).all(...args).map(r => r.detail));
    }
    const rows = db.prepare(query).all(...args);
    const view = list => ({ toArray: () => list, [Symbol.iterator]: () => list[Symbol.iterator]() });
    return { ...view(rows), raw: () => view(rows.map(Object.values)) };
  } };
  if (old) {
    db.exec(`
      CREATE TABLE room_read_receipts(member_id TEXT PRIMARY KEY, last_read_id INTEGER NOT NULL, last_read_at TEXT NOT NULL);
      INSERT INTO room_read_receipts VALUES ('owner',1,'2024-01-01T00:00:00.000Z');
      CREATE TABLE room_messages(msg_id INTEGER PRIMARY KEY, type TEXT NOT NULL, blocker_status TEXT, track_id TEXT,
        member_id TEXT, client_message_id TEXT, payload TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE INDEX idx_room_messages_blockers ON room_messages(type, blocker_status);
      CREATE INDEX idx_room_messages_client_id ON room_messages(client_message_id);
      INSERT INTO room_messages VALUES
        (1,'chat',NULL,'main','owner','k','{"id":1,"type":"chat","memberId":"owner","clientMessageId":"k"}','t'),
        (2,'blocker','open','main','owner',NULL,'{"id":2,"type":"blocker","blockerStatus":"open"}','t'),
        (3,'deliverable',NULL,'main','owner',NULL,'{"id":3,"type":"deliverable"}','t');
    `);
  }
  ensureRoomSchema(sql);
  ensureRoomSchema(sql);
  const fs = new DrizzleRoomFs({ db: drizzle({ sql }, { schema: roomSchema }), groupId: 'room', cache: createRoomRamCache() });
  const hub = createHub({ fs, path: posix, dataDir: '/data' });
  return { db, fs, hub, plans, sql };
}

test('existing rooms retain indexed history, blockers, timeline, dedup and prior receipts', { skip: !DatabaseSync }, async t => {
  const { db, fs, plans } = await setup(t, true);
  assert.equal(fs.findMessageByClientMessageId('room', 'owner', 'k').id, 1);
  assert.deepEqual(fs.queryGroupOpenBlockers('room').map(m => m.id), [2]);
  assert.deepEqual(fs.queryGroupRecentBlockersBefore('room', 3).map(m => m.id), [2]);
  assert.deepEqual(fs.queryGroupTimelineMessages('room').map(m => m.id), [2, 3]);
  assert.equal(db.prepare('SELECT last_read_id AS id FROM room_read_receipts').get().id, 1);
  assert.ok(plans.some(p => p.includes('idx_room_messages_client_key')));
  assert.ok(plans.filter(p => p.includes('idx_room_messages_events')).length >= 3, plans.join('\n'));
  const indexes = db.prepare('PRAGMA index_list(room_messages)').all();
  assert.equal(indexes.filter(i => i.partial).length, 2);
  assert.equal(indexes.filter(i => !i.partial).length, 1);
});

test('fresh chat writes just state and message paths; new timestamps survive a cold read and dedup', { skip: !DatabaseSync }, async t => {
  const { db, fs, hub } = await setup(t);
  hub.createGroup({ id: 'room', name: 'first' });
  const prefix = 'data/groups/room/';
  const meta = hub.getGroup('room').meta;
  fs.writeJsonAtomic(prefix + 'meta.json', { ...meta, updatedAt: '2024-01-01T00:00:00.000Z' });
  fs.changedPaths.clear();
  const input = { memberId: 'owner', content: 'first', clientMessageId: 'client-message-01' };
  const { message } = hub.sendMessage('room', input);
  assert.deepEqual([...fs.changedPaths].sort(), [prefix+'messages.json', prefix+'state.json']);
  fs.changedPaths.clear();
  fs.cache.clear();
  assert.equal(hub.getGroupCoreReadOnly('room').meta.updatedAt, message.createdAt);
  assert.equal(hub.getGroup('room').meta.updatedAt, message.createdAt);
  assert.equal(hub.listGroups()[0].updatedAt, message.createdAt);
  assert.equal(hub.getGroup('room').members[0].lastSeenAt, message.createdAt);
  assert.equal(hub.getGroupCoreReadOnly('room').members[0].lastSeenAt, message.createdAt);
  assert.equal(hub.sendMessage('room', input).message.id, message.id);
  assert.equal(fs.changedPaths.size, 0);
  assert.equal(db.prepare('SELECT count(*) AS n FROM room_messages').get().n, 2);
  const [owner] = hub.getGroup('room').members;
  fs.writeJsonAtomic(prefix + 'members.json', [{ ...owner, lastSeenAt: '2024-01-01T00:00:00.000Z' }]);
  fs.changedPaths.clear();
  const later = hub.sendMessage('room', { memberId: 'owner', content: 'later' }).message;
  assert.ok(fs.changedPaths.has(prefix + 'members.json'));
  assert.equal(JSON.parse(fs.readFileSync(prefix + 'members.json', 'utf8'))[0].lastSeenAt, later.createdAt);
  fs.writeJsonAtomic(prefix + 'members.json', [{ ...owner, status: 'offline' }]);
  fs.changedPaths.clear();
  hub.sendMessage('room', { memberId: 'owner', content: 'back' });
  assert.ok(fs.changedPaths.has(prefix + 'members.json'));
  assert.equal(hub.getGroup('room').members[0].status, 'online');
});

async function mockRoom(t, stub) {
  const { registerHooks } = require('node:module');
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier !== 'cloudflare:workers') return next(specifier, context);
      const source = 'export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } export const env = {};';
      return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(source) };
    },
  });
  t.after(() => hooks.deregister());
  const { GroupRoomDO } = await import('../src/group-room-do.js');
  const { db, sql } = await setup(t);
  const storage = {
    sql,
    transactionSync(fn) {
      db.exec('BEGIN');
      try { fn(); db.exec('COMMIT'); }
      catch (e) { db.exec('ROLLBACK'); throw e; }
    },
  };
  const ctx = { id: { name: 'room' }, storage, getWebSockets: () => [] };
  const fresh = () => new GroupRoomDO(ctx, { HUB_DO: { getByName: () => stub } });
  return { db, fresh };
}

test('room hydrates >32 MiB in pages, shares concurrent requests and never caches just the first page', async t => {
  const calls = [];
  const page = after => {
    const messages = Array.from({ length: Math.min(128, 257 - after) }, (_, i) => ({
      id: after + i + 1, type: 'chat', content: 'x'.repeat(134_000),
    }));
    const end = messages.at(-1).id;
    return { messages, messageCursor: end < 257 ? { afterId: end, digest: 'v1' } : null };
  };
  const { db, fresh } = await mockRoom(t, {
    async exportGroupSnapshot(groupId, options) {
      assert.equal(groupId, 'room');
      assert.equal(options.paged, true);
      calls.push(0);
      return { exists: true, groupId, ...page(0) };
    },
    async exportMessagePage(groupId, cursor) {
      assert.equal(groupId, 'room');
      assert.equal(cursor.digest, 'v1');
      calls.push(cursor.afterId);
      return page(cursor.afterId);
    },
  });
  const room = fresh();
  assert.deepEqual(await Promise.all([room.ensureHydrated(), room.ensureHydrated()]), [true, true]);
  assert.deepEqual(calls, [0, 128, 256]);
  assert.equal(db.prepare('SELECT count(*) AS n FROM room_messages').get().n, 257);
  assert.equal(room.roomCache.messagesLoaded, false);
  assert.equal(room.roomCache.latestId, 257);
  assert.ok(room.roomCache.messagesApproxBytes <= 4 * 1024 * 1024);
  assert.equal((await room.run(h => h.getGroupMessageById('room', 257))).content.length, 134_000);
  assert.equal((await room.run(h => h.getGroupMessageById('room', 1))).content.length, 134_000);
  assert.equal(await fresh().ensureHydrated(), true);
  assert.equal(calls.length, 3);
});

test('incomplete pages and invalidation during hydration leave the room unreadable until a successful retry', async t => {
  const first = { exists: true, messages: [{ id: 7 }], messageCursor: { afterId: 7, digest: 'v1' } };
  const stub = {
    async exportGroupSnapshot() { return first; },
    async exportMessagePage() { throw new Error('interrupted'); },
  };
  const { db, fresh } = await mockRoom(t, stub);
  const inactive = () => assert.equal(db.prepare("SELECT value FROM room_meta WHERE key='hydrated'").get(), undefined);
  await assert.rejects(fresh().ensureHydrated(), /interrupted/);
  inactive();
  const room = fresh();
  stub.exportMessagePage = async () => ({ messages: [{ id: 9 }], messageCursor: { afterId: 9, digest: 'v2' } });
  await assert.rejects(room.ensureHydrated(), /游标/);
  inactive();
  stub.exportMessagePage = async () => {
    await room.invalidateForRehydration({ prepare: true });
    return { messages: [{ id: 9 }], messageCursor: null };
  };
  assert.equal(await room.ensureHydrated(), false);
  inactive();
  stub.exportGroupSnapshot = async () => ({ exists: true, messages: [{ id: 11 }] });
  assert.equal(await room.ensureHydrated(), true);
  assert.deepEqual(db.prepare('SELECT msg_id FROM room_messages').all().map(r => r.msg_id), [11]);
});
