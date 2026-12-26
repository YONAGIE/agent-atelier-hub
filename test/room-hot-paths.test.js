'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { posix } = require('node:path');
const { createHub } = require('../hub-core');
const { buildMessageStatsFromList } = require('../src/core/projections.cjs');
let DatabaseSync;
try { ({ DatabaseSync } = require('node:sqlite')); } catch { /* Node <22.5 */ }

// SQL shape and functional regressions only. Billing counters are measured by
// quota-workerd.cjs rather than inferred from this Node adapter.
async function fixture(t, global = false) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const calls = [];
  const sql = { exec(text, ...args) {
    if (/;\s*\S/.test(text) && !args.length) { db.exec(text); return; }
    const stmt = db.prepare(text);
    const params = args.map((v) => v instanceof ArrayBuffer ? new Uint8Array(v) : v);
    const rows = stmt.all(...params);
    calls.push({ sql: text.toLowerCase().replace(/["`]/g, ''), args, rows: rows.length });
    const view = (data) => ({ toArray: () => data, [Symbol.iterator]: () => data[Symbol.iterator]() });
    return { ...view(rows), raw: () => view(rows.map(Object.values)) };
  } };
  const groupId = 'large';
  let fs;
  if (global) {
    const { SqlFiles, createFileCache, createSchema } = await import('../src/storage.js');
    createSchema(sql);
    fs = new SqlFiles(sql, 'live', false, createFileCache());
  } else {
    const { drizzle } = await import('drizzle-orm/durable-sqlite');
    const { ensureRoomSchema, roomSchema } = await import('../src/db/room-schema.js');
    const { DrizzleRoomFs, createRoomRamCache } = await import('../src/db/drizzle-room-fs.js');
    ensureRoomSchema(sql);
    fs = new DrizzleRoomFs({ db: drizzle({ sql }, { schema: roomSchema }), groupId, cache: createRoomRamCache() });
  }
  const hub = createHub({ fs, dataDir: '/data', path: posix });
  hub.createGroup({ id: groupId, name: 'Synthetic', maxTotalRounds: 3 });
  const { member } = hub.joinGroup(groupId, { name: 'Bench-Codex', roles: ['worker'] });
  const messages = Array.from({ length: 2000 }, (_, index) => ({
    id: index + 1, type: 'chat', content: 'line ' + index,
    memberId: 'other', trackId: index % 7 === 0 ? null : (index % 2 ? member.trackId : 'other'),
  }));
  messages[5].memberId = member.memberId;
  messages[1999].replyTo = { id: 6 };
  const prefix = 'data/groups/' + groupId + '/';
  fs.writeFileSync(prefix + 'messages.json', new TextEncoder().encode(JSON.stringify(messages)));
  const state = structuredClone(hub.getGroupCoreReadOnly(groupId).state);
  state.messageStats = buildMessageStatsFromList(messages);
  state.readReceipts = { owner: { lastReadId: 5, lastReadAt: '2025-01-01T00:00:00.000Z' } };
  state.padding = 'x'.repeat(140 * 1024);
  fs.writeJsonAtomic(prefix + 'state.json', state);
  calls.length = 0;
  return { db, fs, hub, member, calls, prefix, messages, groupId };
}

test('AI returning from a long gap scans forward without skipping tasks across pages', { skip: !DatabaseSync }, async t => {
  const { WaiterHub } = await import('../src/runtime/room-runtime.js');
  for (const global of [false, true]) {
    const { hub, member, groupId, calls } = await fixture(t, global);
    const waiter = new WaiterHub();
    const targets = [2, 130, 388, 2000];
    const seen = [];
    const view = { ...hub, getWakeCutoff: () => 0, getAgentContext: () => ({ canStart: true }),
      canClaimFromMessage: (_g, _mid, msg) => targets.includes(msg.id) };
    let sinceId = 1;
    while (sinceId < 2000) {
      const result = await waiter.waitForMessages({ groupId, memberId: member.memberId, sinceId, timeoutMs: 0,
        run: fn => fn(view), bridgeCoordinator: { getDirective: () => null } });
      assert.ok(result.lastMessageId > sinceId);
      if (sinceId === 1) assert.equal(result.lastMessageId, 129);
      seen.push(...result.messages.map(m => m.id));
      sinceId = result.lastMessageId;
    }
    assert.deepEqual(seen, targets);
    assert.ok(calls.every(q => q.rows <= 129));
    assert.equal(hub.getGroupMessagesPage(groupId, { afterId: 1 }).messages.length, 1999);
  }
});

test('2k room: hot mutation and context paths avoid full history, preserve status, quotas and replies', { skip: !DatabaseSync }, async (t) => {
  const { hub, member, fs, groupId, calls, prefix, messages } = await fixture(t);
  const mid = member.memberId;
  assert.equal(fs.cache.messages.length, 300);
  assert.equal(fs.cache.messagesLoaded, false);
  assert.equal(hub.getMessages(groupId, { limit: 30 }).messages.length, 30);
  assert.equal(calls.filter((q) => q.sql.includes('from room_messages')).length, 0);
  fs.cache.clear();
  const page = hub.getMessages(groupId, { limit: 60 });
  assert.equal(page.hasMoreMessages, true);
  assert.equal(page.messages.length, 60);
  assert.equal(fs.cache.messages.length, 61);
  calls.length = 0;
  assert.deepEqual(hub.getMessages(groupId, { limit: 60 }), page);
  assert.equal(calls.length, 0);
  fs.cache.clear();
  const state = () => hub.getGroupCoreReadOnly(groupId).state;
  const turn = hub.claimTurn(groupId, mid, 2000);
  assert.equal(turn.agentContext.member.status, 'working');
  hub.updateMember(groupId, mid, { currentTask: 'test' }, { turnId: turn.turnId, isOwnerActor: false });
  hub.syncSessionHistory(groupId, mid, [{ role: 'user', text: 'history' }]);
  assert.equal(hub.getSessionHistory(groupId, mid).history.turns[0].text, 'history');
  assert.equal(hub.getHumanAvatarAttachmentFallback(groupId, 'att_missing'), null);
  const failure = hub.finishTurn(groupId, mid, turn.turnId, { outcome: 'launch_failed' });
  assert.equal(failure.roundRefunded, true);
  const replay = hub.redispatchMessage(groupId, 2000, { actorMemberId: 'owner', targetMemberId: mid });
  assert.equal(replay.message.id, 2001);
  assert.equal(hub.getGroupMessageById(groupId, 2000).redispatchedTo, 2001);
  assert.ok(hub.getGroupMessageById(groupId, 2000).wakeReports.length);
  const retry = hub.claimTurn(groupId, mid, 2001);
  hub.finishTurn(groupId, mid, retry.turnId);
  const card = hub.sendMessage(groupId, { memberId: mid, type: 'blocker', content: 'check' }).message;
  hub.resolveBlocker(groupId, card.id, { action: 'hold' });
  assert.equal(state().messageStats.latestBlocker.heldBy, 'owner');
  fs.cache.clear();
  const resolved = hub.resolveBlocker(groupId, card.id, { action: 'resolve', decisionText: 'ok' });
  assert.equal(resolved.decisionMessage.replyTo.id, card.id);
  assert.equal(state().messageStats.openBlockerCount, 0);
  assert.throws(() => hub.resolveBlocker(groupId, card.id, {}), { status: 409 });
  hub.updateGroupMeta(groupId, { paused: true });
  hub.updateGroupMeta(groupId, { paused: false });
  assert.equal(state().messageStats.latestMessageId, resolved.decisionMessage.id + 2);
  const reconnected = hub.reconnectMember(groupId, mid);
  assert.equal(reconnected.recentMessages.length, 20);
  assert.equal(reconnected.latestMessageId, resolved.decisionMessage.id + 2);
  const scoped = hub.getMessages(groupId, { trackId: member.trackId, beforeId: 1800, limit: 12 });
  assert.deepEqual(scoped.messages, messages.filter((m) => m.id < 1800 && (!m.trackId || m.trackId === member.trackId)).slice(-12));
  assert.equal(calls.some((q) => /from room_messages/.test(q.sql)
    && (/count\(/.test(q.sql) || (!/where|limit|max\(/.test(q.sql)))), false);
  assert.equal(calls.some((q) => /delete from room_members/.test(q.sql)), false);
  const exported = JSON.parse(fs.readFileSync(prefix + 'messages.json', 'utf8'));
  assert.equal(exported.length, state().messageStats.messageCount);
  assert.equal(exported[0].id, 1);
  assert.equal(exported.at(-1).id, reconnected.latestMessageId);
  assert.equal(scoped.totalMessageCount, exported.filter((m) => !m.trackId || m.trackId === member.trackId).length);
});

test('room receipts: one small write, legacy overlay, mirror export, member removal and explicit restore', { skip: !DatabaseSync }, async (t) => {
  const { hub, member, fs, groupId, calls, prefix, db } = await fixture(t);
  const file = prefix + 'state.json';
  const state = () => JSON.parse(fs.readFileSync(file, 'utf8'));
  const old = state();
  hub.markRead(groupId, 'owner', 100);
  hub.markRead(groupId, 'owner', 50);
  assert.equal(calls.filter((q) => /insert into room_read_receipts/.test(q.sql)).length, 1);
  assert.equal(calls.filter((q) => /insert into room_meta/.test(q.sql)).length, 0);
  assert.equal(state().readReceipts.owner.lastReadId, 100);
  fs.cache.clear();
  assert.equal(state().readReceipts.owner.lastReadId, 100);
  hub.markRead(groupId, member.memberId, 400);
  hub.sendMessage(groupId, { memberId: 'owner', content: 'next' });
  fs.cache.clear();
  assert.equal(state().readReceipts[member.memberId].lastReadId, 400);
  assert.equal(state().readReceipts.owner.lastReadId, 100);
  calls.length = 0;
  hub.updateMember(groupId, member.memberId, { status: 'online' });
  assert.equal(calls.filter((q) => /insert into room_members/.test(q.sql)).length, 1);
  assert.equal(calls.filter((q) => /delete from room_members/.test(q.sql)).length, 0);
  hub.removeMember(groupId, member.memberId);
  fs.cache.clear();
  assert.equal(state().readReceipts[member.memberId], undefined);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM room_read_receipts').get().n, 1);
  fs.writeFileSync(file, JSON.stringify(old));
  fs.cache.clear();
  assert.deepEqual(state(), old);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM room_read_receipts').get().n, 0);
});

test('directory: binary restore, bounded 100-message unread window, per-viewer cache, incremental updates and invalidation', { skip: !DatabaseSync }, async (t) => {
  const { hub, groupId, fs, db, calls, prefix, messages } = await fixture(t, true);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM group_messages').get().n, 2000);
  fs.cache.clear();
  const viewer = { memberId: 'owner', name: 'Host' };
  const get = (latestId, lastReadId = 1, member = viewer) =>
    hub.getUnreadSummary(groupId, member, { lastReadId, latestId, isOwner: member === viewer });
  const selected = () => calls.filter((q) => q.sql.startsWith('select payload from group_messages'));
  assert.equal(get(2000).unreadCount, 100);
  assert.equal(selected().length, 0, 'compact unread tail survives a cold cache');
  db.exec('DELETE FROM group_unread_tails');
  fs.cache.clear();
  assert.equal(get(2000).unreadCount, 100, 'older snapshots backfill once');
  assert.equal(selected().length, 1);
  assert.equal(selected()[0].rows, 100);
  calls.length = 0;
  assert.equal(get(2000).unreadCount, 100);
  assert.equal(get(2000, 1997).unreadCount, 3);
  assert.equal(selected().length, 0);
  fs.upsertGroupMessages(groupId, [{ id: 2001, memberId: 'other', type: 'chat', content: 'check', mentionMemberIds: ['owner'] }]);
  const latest = get(2001, 1997);
  assert.equal(latest.unreadCount, 4);
  assert.equal(latest.latestUnreadMention.id, 2001);
  assert.equal(selected().length, 1);
  assert.equal(selected()[0].rows, 1);
  assert.equal(get(2001, 1997, { memberId: 'other' }).unreadCount, 0);
  fs.upsertGroupMessages(groupId, [{ id: 2001, memberId: 'other', type: 'chat', content: 'updated' }]);
  assert.equal(get(2001, 1997).unreadMentionCount, 0);
  const restored = messages.map((m) => ({ ...m, content: '新消息', memberId: 'owner' }));
  fs.writeFileSync(prefix + 'messages.json', new TextEncoder().encode(JSON.stringify(restored)));
  assert.equal(get(2000).unreadCount, 0);
  assert.equal(hub.getGroupMessageById(groupId, 2000).content, '新消息');
});
