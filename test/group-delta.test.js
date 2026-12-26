'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { posix } = require('node:path');
const { createHub } = require('../hub-core');

test('lite detail replaces stale cursors, preserves contiguous deltas and paginates older messages', async () => {
  const { createGroupRoutes } = await import('../src/routes/groups.js');
  const messages = Array.from({ length: 200 }, (_, index) => ({ id: index + 1, type: 'chat' }));
  messages[150] = { id: 151, type: 'blocker', blockerStatus: 'resolved' };
  const files = {
    'meta.json': { id: 'fixture', name: 'fixture' },
    'state.json': { tracks: [{ id: 'main', scope: [], nonScope: [] }], messageStats: { messageCount: 200, latestMessageId: 200 } },
    'messages.json': messages,
    'members.json': [{ memberId: 'owner', name: 'Owner' }],
  };
  const fs = { readJsonReadOnly: (path, fallback) => files[posix.basename(path)] ?? fallback };
  const hub = createHub({ fs, path: posix, dataDir: '/fixture' });
  const service = {
    resolveRequestAuth: () => ({ owner: true, legacyOwner: true }),
    run: (fn) => fn(hub),
    overlayHumanPresence: (_, members) => members,
  };
  const app = createGroupRoutes();
  const get = async (query) => {
    const response = await app.request('/api/groups/fixture?' + query, {}, { service });
    assert.equal(response.status, 200);
    return response.json();
  };
  const page = await get('lite=1&afterId=139');
  assert.equal(page.incremental, false);
  assert.equal(page.hasMoreMessages, true);
  assert.deepEqual(page.messages, messages.slice(-60));
  const older = await get('lite=1&beforeId=' + page.oldestMessageId + '&limit=500');
  assert.deepEqual([...older.messages, ...page.messages], messages);
  assert.equal(older.hasMoreMessages, false);
  const exact = await get('lite=1&afterId=140');
  assert.equal(exact.incremental, true);
  assert.deepEqual(exact.messages, page.messages);
  const latest = await get('lite=1&afterId=200');
  assert.equal(latest.incremental, true);
  assert.deepEqual(latest.messages, []);
  assert.deepEqual(latest.updatedBlockers, [messages[150]]);
  const rewind = await get('lite=1&afterId=250&limit=12');
  assert.equal(rewind.incremental, false);
  assert.deepEqual(rewind.messages, messages.slice(-12));
  const legacy = await get('afterId=1');
  assert.equal(legacy.incremental, true);
  assert.deepEqual(legacy.messages, messages.slice(1));
  delete files['state.json'].messageStats;
  const unknown = await get('lite=1&afterId=1');
  assert.equal(unknown.incremental, false);
  assert.deepEqual(unknown.messages, page.messages);
});

test('restoring while an IndexedDB read is in flight does not revive stale groups or cursors', async () => {
  const { groupCache } = await import('../web/src/lib/groupCache.ts');
  const cache = new groupCache.constructor();
  const group = { meta: { id: 'fixture' }, messages: [{ id: 200 }] };
  cache.idbGet = async () => ({ detail: group, groups: [{ id: group.meta.id }] });
  cache.setGroup('other', group);
  const oldList = cache.loadGroupListFromIdb();
  const oldDetail = cache.loadGroupFromIdb('fixture');
  const before = cache.generation;
  await cache.clearAll();
  assert.notEqual(cache.generation, before);
  assert.equal(await oldList, null);
  assert.equal(await oldDetail, null);
  assert.equal(cache.getGroupListMem(), null);
  assert.equal(cache.getGroupMem('fixture'), null);
  assert.equal(cache.getGroupMem('other'), null);
});
