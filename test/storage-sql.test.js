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
  files.writeFileSync('/data/groups/g1/attachments/big.bin', Buffer.from('small'));
  assert.deepEqual(files.readFileSync('/data/groups/g1/attachments/big.bin'), Buffer.from('small'));
  files.writeFileSync('/data/groups/g1/attachments/big.bin', Buffer.alloc(0));
  assert.equal(files.readFileSync('/data/groups/g1/attachments/big.bin').length, 0);
  files.writeFileSync('/data/groups/g1/attachments/big.bin', bigBuf);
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

test('SqlFiles native group_messages table: legacy chunk auto-migration, O(1) upsert on 1000 msgs, indexed paging & backup JSON parity', { skip: !DatabaseSync }, async (t) => {
  const { createSchema, createFileCache, SqlFiles, first } = await import(pathToFileURL(path.join(__dirname, '..', 'src', 'storage.js')).href);
  const { posix } = require('node:path');
  const core = require('../hub-core.js');

  const baseSql = createDoSqlAdapter();
  t.after(() => baseSql.close());

  let groupMsgInsertCount = 0;
  let groupMsgDeleteCount = 0;
  let chunkInsertCount = 0;
  const sql = {
    exec(query, ...params) {
      if (/INSERT INTO group_messages\b/i.test(query)) groupMsgInsertCount += 1;
      if (/DELETE FROM group_messages\b/i.test(query)) groupMsgDeleteCount += 1;
      if (/INSERT INTO chunks\b/i.test(query)) chunkInsertCount += 1;
      return baseSql.exec(query, ...params);
    },
    close: () => baseSql.close(),
  };

  createSchema(sql);

  // 1. Seed a legacy group directly into files + chunks (pre-migration DO state)
  const legacyMsgs = [
    { id: 1, memberId: 'system', senderName: '系统', type: 'system', content: '建群欢迎', createdAt: '2026-01-01T00:00:00.000Z' },
    { id: 2, memberId: 'owner', senderName: '群主', type: 'chat', content: '历史消息 2', createdAt: '2026-01-01T00:01:00.000Z' },
    { id: 3, memberId: 'm1', senderName: '小青', type: 'blocker', blockerStatus: 'open', trackId: 'track-1', content: '历史待拍板', createdAt: '2026-01-01T00:02:00.000Z' },
  ];
  const legacyBytes = Buffer.from(JSON.stringify(legacyMsgs) + '\n', 'utf8');
  baseSql.exec("INSERT INTO files(scope, path, size, digest) VALUES ('live', 'data/groups/legacy1/messages.json', ?, 'legacy_sha')", legacyBytes.length);
  baseSql.exec("INSERT INTO chunks(scope, path, part, bytes) VALUES ('live', 'data/groups/legacy1/messages.json', 0, ?)", legacyBytes);

  const cache = createFileCache();
  const files = new SqlFiles(sql, 'live', true, cache);

  // Reading paged messages triggers transparent zero-loss migration & reclaims legacy chunks
  const legacyPage = files.queryGroupMessagesPage('legacy1', { limit: 2 });
  assert.equal(legacyPage.totalMessageCount, 3);
  assert.equal(legacyPage.hasMoreMessages, true);
  assert.deepEqual(legacyPage.messages.map((m) => m.id), [2, 3]);
  const legacyBlockers = files.queryGroupOpenBlockers('legacy1');
  assert.equal(legacyBlockers.length, 1);
  assert.equal(legacyBlockers[0].id, 3);
  const leftoverChunks = first(baseSql, "SELECT COUNT(*) AS count FROM chunks WHERE scope = 'live' AND path = 'data/groups/legacy1/messages.json'").count;
  assert.equal(leftoverChunks, 0, 'legacy chunks must be reclaimed after auto-migration');

  // 2. Build a 1,000-message group via hub-core on SqlFiles and verify O(1) sendMessage write
  const hub = core.createHub({ fs: files, path: posix, dataDir: '/data' });
  const created = hub.createGroup({ id: 'bench1k', name: '千条压测群' });
  const gid = created.meta.id;
  const seed = [];
  for (let i = 2; i <= 1000; i++) {
    seed.push({
      id: i,
      memberId: 'owner',
      senderName: '群主',
      type: i === 500 ? 'blocker' : 'chat',
      ...(i === 500 ? { blockerStatus: 'open', blockerKind: 'member_blocker' } : {}),
      trackId: 'track-1',
      content: `历史压测消息 #${i}：用于验证 DO 原生 SQLite 拆表写入与索引分页性能。`,
      createdAt: '2026-01-01T00:00:00.000Z',
    });
  }
  files.upsertGroupMessages(gid, seed);

  // Measure single sendMessage on 1,000-message group
  groupMsgInsertCount = 0;
  groupMsgDeleteCount = 0;
  chunkInsertCount = 0;
  const t0 = performance.now();
  const sent = hub.sendMessage(gid, { memberId: 'owner', content: '第 1001 条单行增量消息' });
  const elapsedMs = performance.now() - t0;

  assert.equal(sent.message.id, 1001);
  assert.equal(groupMsgInsertCount, 1, 'sendMessage on 1,000-msg group must do exactly 1 SQLite row upsert');
  assert.equal(groupMsgDeleteCount, 0, 'sendMessage must never DELETE & rewrite group_messages');
  assert.ok(elapsedMs < 100, `1,000-msg O(1) sendMessage should be fast, got ${elapsedMs.toFixed(2)}ms`);

  // Cold-cache indexed paging and open-blocker query
  cache.clear();
  const pageLatest = hub.getGroupMessagesPage(gid, { limit: 40 });
  assert.equal(pageLatest.totalMessageCount, 1001);
  assert.equal(pageLatest.latestMessageId, 1001);
  assert.equal(pageLatest.hasMoreMessages, true);
  assert.equal(pageLatest.messages.length, 40);
  assert.equal(pageLatest.messages[0].id, 962);
  assert.equal(pageLatest.messages[39].id, 1001);

  const pageOlder = hub.getGroupMessagesPage(gid, { beforeId: 962, limit: 20 });
  assert.equal(pageOlder.hasMoreMessages, true);
  assert.equal(pageOlder.messages.length, 20);
  assert.equal(pageOlder.messages[0].id, 942);
  assert.equal(pageOlder.messages[19].id, 961);

  const pageDelta = hub.getGroupMessagesPage(gid, { afterId: 999 });
  assert.deepEqual(pageDelta.messages.map((m) => m.id), [1000, 1001]);

  const blockers = hub.getGroupOpenBlockers(gid);
  assert.equal(blockers.length, 1);
  assert.equal(blockers[0].id, 500);

  // GitHub backup parity: readFileSync materializes complete valid JSON array
  cache.clear();
  const backupJson = files.readFileSync(`/data/groups/${gid}/messages.json`, 'utf8');
  const parsedBackup = JSON.parse(backupJson);
  assert.equal(parsedBackup.length, 1001);
  assert.equal(parsedBackup[0].id, 1);
  assert.equal(parsedBackup[1000].id, 1001);
  assert.equal(parsedBackup[1000].content, '第 1001 条单行增量消息');

  // Pending backup queue still marks messages.json dirty for async GitHub push
  const pendingRow = first(baseSql, 'SELECT path, deleted FROM pending WHERE path = ?', `data/groups/${gid}/messages.json`);
  assert.ok(pendingRow && pendingRow.deleted === 0);
});

test('SqlFiles resumes an interrupted legacy import without overwriting newer native messages', { skip: !DatabaseSync }, async (t) => {
  const { createSchema, createFileCache, SqlFiles, first } = await import(pathToFileURL(path.join(__dirname, '..', 'src', 'storage.js')).href);
  const db = createDoSqlAdapter();
  t.after(() => db.close());
  createSchema(db);
  const key = 'data/groups/resume/messages.json';
  const msgs = Array.from({ length: 6 }, (_, i) => ({ id: i + 1, content: '历史消息 ' + (i + 1) }));
  const bytes = Buffer.from(JSON.stringify(msgs) + '\n');
  db.exec("INSERT INTO files(scope,path,size,digest) VALUES ('live', ?, ?, 'legacy')", key, bytes.length);
  const split = bytes.indexOf('历史') + 1; // Split a multi-byte character across the two legacy chunks.
  db.exec("INSERT INTO chunks VALUES ('live', ?, 0, ?)", key, bytes.subarray(0, split));
  db.exec("INSERT INTO chunks VALUES ('live', ?, 1, ?)", key, bytes.subarray(split));

  let inserts = 0;
  let chunkReads = 0;
  const sql = {
    exec(query, ...params) {
      if (/INSERT INTO group_messages/i.test(query) && ++inserts === 3) throw Error('interrupt');
      if (/SELECT .* FROM chunks/i.test(query)) chunkReads++;
      return db.exec(query, ...params);
    },
  };
  const before = new SqlFiles(sql, 'live', true, createFileCache());
  assert.throws(() => before.queryGroupMessagesPage('resume'), /interrupt/);
  assert.equal(first(db, 'SELECT COUNT(*) AS n FROM chunks').n, 2);
  assert.equal(first(db, 'SELECT COUNT(*) AS n FROM group_messages').n, 2);

  // An older Worker already treated the partial import as complete, edited a
  // blocker and appended a message. Native data must win on conflicting IDs.
  msgs[1] = { id: 2, type: 'blocker', blockerStatus: 'open', content: '新版' };
  msgs.push({ id: 7, content: '后来追加' });
  db.exec("UPDATE group_messages SET payload=?, type='blocker', blocker_status='open' WHERE msg_id=2", JSON.stringify(msgs[1]));
  db.exec("INSERT INTO group_messages(scope,group_id,msg_id,payload) VALUES ('live','resume',7,?)", JSON.stringify(msgs[6]));
  db.exec("UPDATE files SET digest='gm:7:newer', size=size+100 WHERE path=?", key);
  const cache = createFileCache();
  const after = new SqlFiles(sql, 'live', true, cache);
  assert.deepEqual(after.queryGroupMessagesPage('resume').messages, msgs);
  assert.deepEqual(after.queryGroupOpenBlockers('resume'), [msgs[1]]);
  assert.equal(first(db, 'SELECT COUNT(*) AS n FROM chunks').n, 0);
  const restoredReads = chunkReads;
  assert.deepEqual(JSON.parse(after.readFileSync(key, 'utf8')), msgs);
  assert.equal(chunkReads, restoredReads, 'warm reads should skip the migration probe');
  cache.clear();
  assert.deepEqual(JSON.parse(after.readFileSync(key, 'utf8')), msgs);
  assert.equal(first(db, 'SELECT COUNT(*) AS n FROM pending').n, 0, 'migration alone must not queue a remote write');
});

test('SqlFiles keeps incomplete legacy chunks retriable instead of exporting empty history', { skip: !DatabaseSync }, async (t) => {
  const { createSchema, createFileCache, SqlFiles, first } = await import(pathToFileURL(path.join(__dirname, '..', 'src', 'storage.js')).href);
  const db = createDoSqlAdapter();
  t.after(() => db.close());
  createSchema(db);
  const key = 'data/groups/damaged/messages.json';
  const bytes = Buffer.from('[{"id":1}]');
  db.exec("INSERT INTO files(scope,path,size,digest) VALUES ('live', ?, ?, 'legacy')", key, bytes.length);
  db.exec("INSERT INTO chunks VALUES ('live', ?, 0, ?)", key, bytes.subarray(0, -1));
  const files = new SqlFiles(db, 'live', true, createFileCache());
  assert.throws(() => files.readFileSync(key, 'utf8'), /旧版消息/);
  assert.equal(first(db, 'SELECT COUNT(*) AS n FROM chunks').n, 1);
  db.exec("UPDATE chunks SET bytes=? WHERE path=?", Buffer.alloc(bytes.length, 0x21), key);
  assert.throws(() => files.readJsonReadOnly(key, []), /旧版消息/);
  db.exec("UPDATE chunks SET bytes=? WHERE path=?", bytes, key);
  assert.deepEqual(files.readJsonReadOnly(key, []), [{ id: 1 }]);
});

test('SqlFiles legacy chunks, inline files and rollback reader round-trip through cold caches', { skip: !DatabaseSync }, async t => {
  const { createSchema, createFileCache, SqlFiles, first } = await import('../src/storage.js');
  const db = createDoSqlAdapter();
  t.after(() => db.close());
  db.exec(`CREATE TABLE files(scope TEXT, path TEXT, size INTEGER, digest TEXT, PRIMARY KEY(scope,path));
           CREATE TABLE chunks(scope TEXT,path TEXT,part INTEGER,bytes BLOB,PRIMARY KEY(scope,path,part));`);
  const path = 'data/groups/old/state.json';
  const old = Buffer.from('{"v":"旧版"}');
  db.exec("INSERT INTO files VALUES ('live', ?, ?, 'old')", path, old.length);
  db.exec("INSERT INTO chunks VALUES ('live', ?, 0, ?)", path, old);
  createSchema(db);
  createSchema(db);
  const fresh = (inline = true) => {
    const fs = new SqlFiles(db, 'live', true, createFileCache());
    fs.inlineWrites = inline;
    return fs;
  };
  const chunks = () => first(db, 'SELECT COUNT(*) AS n FROM chunks WHERE path=?', path).n;
  assert.deepEqual(fresh().readJsonReadOnly(path), { v: '旧版' });
  assert.equal(chunks(), 1);
  fresh().writeJsonAtomic(path, { v: '新版' });
  assert.equal(chunks(), 0);
  assert.deepEqual(fresh(false).readJsonReadOnly(path), { v: '新版' });
  fresh(false).writeJsonAtomic(path, { v: 'compatibility writer' });
  assert.equal(chunks(), 1);
  assert.deepEqual(fresh().readJsonReadOnly(path), { v: 'compatibility writer' });
  const big = { v: 's'.repeat(650_000) };
  fresh().writeJsonAtomic(path, big);
  assert.equal(chunks(), 3);
  assert.deepEqual(fresh().readJsonReadOnly(path), big);
  fresh().writeJsonAtomic(path, { v: 'short' });
  assert.equal(chunks(), 0);
  assert.deepEqual(fresh(false).readJsonReadOnly(path), { v: 'short' });
  const messagesPath = 'data/groups/old/messages.json';
  const messages = [{ id: 1, content: 'first' }, { id: 2, content: '第二条' }];
  fresh(false).writeJsonAtomic(messagesPath, messages.slice(0, 1));
  fresh().upsertGroupMessages('old', messages.slice(1));
  assert.deepEqual(fresh(false).getUnreadTail('old', 0).map(m => m.content), ['first', '第二条']);
  assert.deepEqual(JSON.parse(fresh(false).readBackupFile(messagesPath, 1024)), messages);
  fresh(false).upsertGroupMessages('old', [{id: 2, content: 'edited'}]);
  assert.deepEqual(fresh().getUnreadTail('old', 0).map(m => m.content), ['first', 'edited']);
  fresh().upsertGroupMessages('old', [{id: 3, content:'third'}]);
  fresh().writeJsonAtomic(messagesPath, messages.slice(0, 1));
  assert.deepEqual(fresh().getUnreadTail('old', 0).map(m => m.content), ['first']);
});

test('pending paths coalesce until durable ACK and survive edits, deletes, recreation and restart', { skip: !DatabaseSync }, async t => {
  const { createSchema, createFileCache, SqlFiles, first, acknowledgePending } = await import('../src/storage.js');
  const db = createDoSqlAdapter();
  t.after(() => db.close());
  createSchema(db);
  const fs = () => new SqlFiles(db, 'live', true, createFileCache());
  const path = 'data/groups/sync/state.json';
  const current = (key = path) => first(db, `SELECT p.path, COALESCE(f.digest,p.digest) AS digest, p.deleted
    FROM pending p LEFT JOIN files f ON f.path=p.path AND f.scope='live' WHERE p.path=?`, key);
  fs().writeJsonAtomic(path, { v: 1 });
  const firstUpload = current();
  const changes = () => first(db, 'SELECT total_changes() AS n').n;
  const before = changes();
  fs().writeJsonAtomic(path, { v: 2 });
  assert.equal(changes() - before, 1, 'already dirty inline JSON only updates its data row');
  createSchema(db); // the next DO process must still see the second version
  const secondUpload = current();
  assert.notEqual(firstUpload.digest, secondUpload.digest);
  assert.equal(acknowledgePending(db, firstUpload), false);
  fs().rmSync(path);
  const deleted = current();
  assert.equal(deleted.deleted, 1);
  assert.equal(acknowledgePending(db, secondUpload), false);
  fs().writeJsonAtomic(path, { v: 3 });
  assert.equal(acknowledgePending(db, deleted), false);
  assert.equal(current().deleted, 0);
  assert.equal(acknowledgePending(db, current()), true);
  assert.equal(current(), undefined);
  fs().rmSync(path);
  assert.equal(acknowledgePending(db, current()), true);
  assert.equal(current(), undefined);

  const msg = 'data/groups/sync/messages.json';
  fs().upsertGroupMessages('sync', [{id: 1, content: 'old'}]);
  const uploading = current(msg);
  fs().upsertGroupMessages('sync', [{id: 1, content: 'edit'}]);
  assert.notEqual(uploading.digest, current(msg).digest);
  assert.equal(acknowledgePending(db, uploading), false);
  assert.equal(acknowledgePending(db, current(msg)), true);
});

test('global mirror indexes only blockers in split-plane mode, single-DO keeps scoped history', { skip: !DatabaseSync }, async t => {
  const { createSchema, SqlFiles, first } = await import('../src/storage.js');
  const db = createDoSqlAdapter();
  t.after(() => db.close());
  createSchema(db);
  db.exec('CREATE INDEX idx_group_messages_blockers ON group_messages(scope, group_id, type, blocker_status)');
  const fs = new SqlFiles(db, 'live', false);
  fs.upsertGroupMessages('g', [{ id: 1, type: 'blocker', blockerStatus: 'open' }, { id: 2, type: 'chat', trackId: 'other' }]);
  createSchema(db, { splitPlane: true });
  const hasIndex = index => Boolean(first(db, "SELECT 1 FROM sqlite_master WHERE type='index' AND name=?", index));
  assert.equal(hasIndex('idx_group_messages_track'), false);
  assert.equal(hasIndex('idx_group_messages_blockers'), false);
  assert.equal(hasIndex('idx_group_messages_blocker_only'), true);
  assert.deepEqual(fs.queryGroupOpenBlockers('g').map(m => m.id), [1]);
  fs.upsertGroupMessages('g', [{ id: 1, type: 'blocker', blockerStatus: 'resolved' }]);
  assert.deepEqual(fs.queryGroupOpenBlockers('g'), []);
  createSchema(db);
  assert.equal(hasIndex('idx_group_messages_track'), true);
  assert.deepEqual(fs.queryGroupMessagesPage('g', { trackId: 'main', limit: 10 }).messages.map(m => m.id), [1]);
});
