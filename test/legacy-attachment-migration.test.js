'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { DatabaseSync } = require('node:sqlite');
const { registerHooks } = require('node:module');
const { createHash } = require('node:crypto');

registerHooks({
  resolve(id, ctx, next) {
    if (id === 'cloudflare:workers') return { url: 'mock:workers', shortCircuit: true };
    return next(id, ctx);
  },
  load(url, ctx, next) {
    if (url !== 'mock:workers') return next(url, ctx);
    return { format: 'module', shortCircuit: true, source: 'export const env={}; export class DurableObject { constructor(ctx,env){ Object.assign(this,{ctx,env}); }}' };
  },
});

const sha = bytes => createHash('sha256').update(bytes).digest('hex');

async function fixture(t, count, bucket) {
  const { GroupRoomDO } = await import('../src/group-room-do.js');
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  let alarmAt = null;
  const waits = [];
  const storage = {
    sql: { exec(sql, ...params) {
      const bound = params.map(p => p instanceof ArrayBuffer ? new Uint8Array(p) : p);
      let rows = [];
      if (/^\s*SELECT\b/i.test(sql)) rows = db.prepare(sql).all(...bound);
      else if (bound.length) db.prepare(sql).run(...bound);
      else db.exec(sql);
      return { toArray: () => rows, raw: () => ({ toArray: () => rows.map(r => Object.values(r)) }) };
    } },
    transactionSync(fn) {
      db.exec('BEGIN');
      try { const result = fn(); db.exec('COMMIT'); return result; }
      catch (e) { db.exec('ROLLBACK'); throw e; }
    },
    async getAlarm() { return alarmAt; },
    async setAlarm(ts) { alarmAt = ts; },
  };
  const ctx = { id: { name: 'cold' }, storage, getWebSockets: () => [], waitUntil: p => waits.push(p) };
  const inputs = new Map(Array.from({length: count}, (_, i) => ['file-'+i, Buffer.alloc(100, i)]));
  const reads = [];
  const stub = {
    async readLegacyAttachmentRpc(gid, name, verify) {
      assert.equal(gid, 'cold');
      assert.equal(verify, true);
      reads.push(name);
      const bytes = inputs.get(name);
      return bytes && {bytes, digest:sha(bytes)};
    },
  };
  const env = { HUB_DO:{getByName:()=>stub}, ATTACHMENTS_R2:bucket };
  const start = () => new GroupRoomDO(ctx,env);
  const room = start();
  await room.seedFromSnapshot({
    groupId:'cold', exists:true, metaJson:'{"id":"cold"}', stateJson:'{}',
    attachmentManifest:[...inputs].map(([storedName, bytes]) => ({ storedName, size:bytes.length, digest:sha(bytes) })),
  });
  return { db, room, start, stub, inputs, reads, waits, storage, async fire(instance=room) {
    assert.ok(alarmAt);
    alarmAt = null;
    db.exec("UPDATE room_meta SET value=json_set(value, '$.due',0) WHERE key='legacy_progress'");
    await instance.alarm();
  } };
}

test('indexed legacy work drains 257 files across hibernation, shares one alarm with a dirty mirror and stops', async t => {
  const f = await fixture(t, 257);
  const plan = f.db.prepare("EXPLAIN QUERY PLAN SELECT stored_name,size FROM room_attachments WHERE storage_backend='legacy_hub' AND stored_name > ? ORDER BY stored_name LIMIT 8").all('');
  assert.ok(plan.some(p => /SEARCH.*idx_room_legacy_pending/.test(p.detail)));
  assert.equal(f.reads.length,0);
  f.db.exec("INSERT INTO room_meta(key,value,updated_at) VALUES('mirror_dirty','{}','now')");
  let mirrored = 0;
  f.stub.mirrorGroupDelta = async () => { mirrored++; };
  await f.fire(f.start());
  assert.equal(mirrored,1);
  assert.equal(f.reads.length,8);
  for (let i = 1; i < 33; i++) await f.fire(f.start());
  assert.equal(f.reads.length,257);
  assert.equal(new Set(f.reads).size,257);
  assert.equal(await f.storage.getAlarm(),null);
  const after = f.start();
  for (const [name, bytes] of f.inputs) {
    assert.deepEqual(after.attachments.readSqliteBytesSync(name),bytes);
  }
  await f.start().ensureHydrated();
  assert.equal(await f.storage.getAlarm(),null);
});

test('bootstrap does not poll empty rooms; pre-upgrade pointers schedule only when present', async t => {
  const f = await fixture(t, 0);
  await f.start().ensureHydrated();
  assert.equal(await f.storage.getAlarm(), null);
  f.room.attachments.saveRecordSync({storedName:'old', attachmentId:'old', storageBackend:'legacy_hub'});
  const after = f.start();
  await after.ensureHydrated();
  f.stub.readLegacyAttachmentRpc = async () => ({ bytes:Buffer.from('bad'), digest:sha(Buffer.from('good')) });
  await f.fire(after);
  assert.equal(after.attachments.getRecordSync('old').storageBackend,'legacy_hub');
  f.stub.readLegacyAttachmentRpc = async () => Uint8Array.from([3,4,5]);
  await f.fire(after);
  assert.deepEqual(after.attachments.readSqliteBytesSync('old'),Buffer.from([3,4,5]));
  assert.equal(await f.storage.getAlarm(),null);
});

test('wrong digest keeps the pointer, skips over bad files, and backs off before trying again', async t => {
  const f = await fixture(t, 2);
  const original = f.inputs.get('file-0');
  f.inputs.set('file-0', Buffer.alloc(original.length,9));
  await f.fire();
  assert.equal(f.room.attachments.getRecordSync('file-0').storageBackend,'legacy_hub');
  assert.equal(f.room.attachments.getRecordSync('file-1').storageBackend,'sqlite');
  assert.ok(await f.storage.getAlarm() > Date.now()+50000);
  await f.room.alarm(); // unrelated alarm while waiting
  assert.equal(f.reads.length,2);
  for (let i=0;i<4;i++) await f.fire(f.start());
  assert.equal(await f.storage.getAlarm(),null);
  await f.start().ensureHydrated();
  assert.equal(await f.storage.getAlarm(),null);
  f.inputs.set('file-0', original);
  assert.deepEqual(await f.room.readAttachment({record:{diskName:'file-0'}}),original);
  await Promise.all(f.waits);
  assert.deepEqual(f.room.attachments.readSqliteBytesSync('file-0'),original);
});

test('R2: verify destination bytes before switching, discard in-flight copy across invalidation', async t => {
  const objects = new Map();
  let corrupt = true, invalidate = false;
  const bucket = {
    async put(key, bytes) { objects.set(key, corrupt ? Buffer.from('bad') : Buffer.from(bytes)); },
    async get(key) {
      if (invalidate) await f.room.invalidateForRehydration();
      return {arrayBuffer: async () => Uint8Array.from(objects.get(key)).buffer};
    },
    async delete(key) { objects.delete(key); },
  };
  const f = await fixture(t, 2, bucket);
  await f.fire();
  assert.equal(objects.size,0);
  assert.equal(f.room.attachments.getRecordSync('file-0').storageBackend,'legacy_hub');
  corrupt = false;
  await f.room.readAttachment({record:{diskName:'file-0'}});
  await Promise.all(f.waits);
  assert.equal(objects.size,1);
  assert.deepEqual(await f.room.attachments.readBytesByStoredName('file-0'), f.inputs.get('file-0'));
  invalidate = true;
  await f.fire();
  assert.equal(objects.size,1);
  assert.equal(f.room.attachments.getRecordSync('file-1').storageBackend,'legacy_hub');
});
