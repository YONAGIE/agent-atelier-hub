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
