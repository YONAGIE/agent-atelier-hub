'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

let DatabaseSync = null;
try {
  ({ DatabaseSync } = require('node:sqlite'));
} catch {
  // Node < 22.5 without built-in node:sqlite: skip SQLite unit test cleanly.
}

function createDoSqlAdapter() {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON;');
  return {
    exec(query, ...params) {
      if (params.length === 0 && query.includes(';')) {
        db.exec(query);
        return { toArray: () => [] };
      }
      const normalized = params.map((p) => (p instanceof ArrayBuffer ? new Uint8Array(p) : p));
      const stmt = db.prepare(query);
      if (/^\s*SELECT\b/i.test(query) || /\bRETURNING\b/i.test(query)) {
        const rows = stmt.all(...normalized);
        return { toArray: () => rows, [Symbol.iterator]: () => rows[Symbol.iterator]() };
      }
      stmt.run(...normalized);
      return { toArray: () => [] };
    },
    close: () => db.close(),
  };
}

test('SqlFiles (Cloudflare Durable Object storage): write, chunked read, and deletion queue', { skip: !DatabaseSync }, async (t) => {
  const { createSchema, SqlFiles, first } = await import(pathToFileURL(path.join(__dirname, '..', 'src', 'storage.js')).href);
  const sql = createDoSqlAdapter();
  t.after(() => sql.close());

  createSchema(sql);
  const files = new SqlFiles(sql, 'live', true);

  // 1. Write JSON and large multi-chunk binary (> 256 KB)
  files.writeJsonAtomic('/data/groups/g1/meta.json', { id: 'g1', name: 'DO测试群' });
  const bigBuf = Buffer.alloc(300 * 1024, 0x5a);
  files.writeFileSync('/data/groups/g1/attachments/big.bin', bigBuf);

  assert.equal(files.existsSync('/data/groups/g1/meta.json'), true);
  assert.deepEqual(files.readFileSync('/data/groups/g1/attachments/big.bin'), bigBuf);
  assert.deepEqual(files.readdirSync('/data/groups'), ['g1']);

  const pendingAfterWrite = sql.exec('SELECT path, deleted FROM pending ORDER BY path').toArray();
  assert.equal(pendingAfterWrite.length, 2);
  assert.ok(pendingAfterWrite.every((r) => r.deleted === 0));

  // 2. Delete group directory -> removed files MUST be queued with deleted=1 (not dropped from pending)
  files.rmSync('/data/groups/g1');
  assert.equal(files.existsSync('/data/groups/g1/meta.json'), false);
  assert.deepEqual(files.readdirSync('/data/groups'), []);

  const pendingAfterDelete = sql.exec('SELECT path, deleted FROM pending ORDER BY path').toArray();
  assert.equal(pendingAfterDelete.length, 2);
  assert.ok(pendingAfterDelete.every((r) => r.deleted === 1));

  // 3. Re-writing a previously deleted file MUST reset deleted=0
  files.writeJsonAtomic('/data/groups/g1/meta.json', { id: 'g1', name: '重建群' });
  const row = first(sql, 'SELECT deleted FROM pending WHERE path = ?', 'data/groups/g1/meta.json');
  assert.equal(row.deleted, 0);
});

test('SqlFiles RAM cache (createFileCache): zero-SQLite hot hits, write-through invalidation, rollback clear & LRU cap', { skip: !DatabaseSync }, async (t) => {
  const { createSchema, createFileCache, SqlFiles } = await import(pathToFileURL(path.join(__dirname, '..', 'src', 'storage.js')).href);
  const baseSql = createDoSqlAdapter();
  t.after(() => baseSql.close());

  let selectCount = 0;
  const sql = {
    exec(query, ...params) {
      if (/^\s*SELECT\b/i.test(query)) selectCount += 1;
      return baseSql.exec(query, ...params);
    },
    close: () => baseSql.close(),
  };

  createSchema(sql);
  const cache = createFileCache({ maxBytes: 1024 * 1024 });
  const files = new SqlFiles(sql, 'live', true, cache);

  files.writeJsonAtomic('/data/groups/g1/meta.json', { id: 'g1', name: '热缓存群' });
  files.writeJsonAtomic('/data/groups/g1/messages.json', [{ id: 1, content: '第一条' }]);
  assert.deepEqual(files.readdirSync('/data/groups'), ['g1']);

  // Reset SELECT counter after priming cache
  selectCount = 0;
  assert.equal(files.existsSync('/data/groups/g1/meta.json'), true);
  assert.deepEqual(files.readdirSync('/data/groups'), ['g1']);
  const msgs1 = files.readJsonReadOnly('/data/groups/g1/messages.json', []);
  const msgs2 = files.readJsonReadOnly('/data/groups/g1/messages.json', []);
  assert.equal(msgs1.length, 1);
  assert.equal(msgs1, msgs2, 'readJsonReadOnly returns cached parsed JSON pointer on hit');
  assert.equal(selectCount, 0, 'hot cache hits must execute 0 SQLite SELECT queries');

  // No-op identical write must also skip SQLite SELECT/UPDATE
  files.writeJsonAtomic('/data/groups/g1/meta.json', { id: 'g1', name: '热缓存群' });
  assert.equal(selectCount, 0, 'identical digest write short-circuits in RAM');

  // Mutating write updates cache and invalidates cached parsed JSON
  files.writeJsonAtomic('/data/groups/g1/messages.json', [{ id: 1, content: '第一条' }, { id: 2, content: '第二条' }]);
  const msgs3 = files.readJsonReadOnly('/data/groups/g1/messages.json', []);
  assert.equal(msgs3.length, 2);
  assert.equal(msgs3[1].content, '第二条');

  // rmSync evicts cached file and dir entries cleanly
  files.rmSync('/data/groups/g1');
  assert.equal(files.existsSync('/data/groups/g1/meta.json'), false);
  assert.deepEqual(files.readdirSync('/data/groups'), []);

  // cache.clear() (simulating rollback/restore) forces fresh SQLite reads
  files.writeJsonAtomic('/data/groups/g2/meta.json', { id: 'g2', name: '恢复校验群' });
  cache.clear();
  selectCount = 0;
  const g2Meta = files.readJsonReadOnly('/data/groups/g2/meta.json', null);
  assert.equal(g2Meta.name, '恢复校验群');
  assert.ok(selectCount > 0, 'cleared cache re-reads from SQLite cleanly');

  // Oversized file (>4MB) bypasses RAM cache without breaking readFileSync
  const huge = Buffer.alloc(4 * 1024 * 1024 + 16, 0x41);
  files.writeFileSync('/data/groups/g2/attachments/huge.bin', huge);
  assert.equal(cache.getFile('data/groups/g2/attachments/huge.bin'), undefined);
  assert.equal(files.readFileSync('/data/groups/g2/attachments/huge.bin').length, huge.length);
});
