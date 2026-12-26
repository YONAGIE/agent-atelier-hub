'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

test('Realtime polling backs off to one minute, and ignores activity for the group directory', async () => {
  const p = await import('../web/src/features/realtime/policy.ts');
  assert.equal(p.BACKGROUND_GRACE_MS, 300_000);
  assert.equal(p.HEALTHY_POLL_MS, 120_000);
  const sequence = [p.INITIAL_RETRY_MS];
  for (let n = 0; n < 5; n++) sequence.push(p.nextRetryMs(sequence.at(-1)));
  assert.deepEqual(sequence, [5000, 10000, 20000, 40000, 60000, 60000]);
  for (const kind of ['presence_updated', 'member_updated', 'read_updated', 'turn_finished', 'agent_activity', 'message']) {
    assert.equal(p.changesDirectory(kind), false, kind);
  }
  for (const kind of ['group_created', 'group_dissolved', 'meta_updated', 'member_joined', 'member_left', 'member_removed', 'github_pulled']) {
    assert.equal(p.changesDirectory(kind), true, kind);
  }
});

test('Only explicit quota errors pause the web client, with old-server UTC fallback', async () => {
  const { isDailyQuotaError, nextQuotaReset } = await import('../web/src/lib/dailyQuota.ts');
  assert.equal(isDailyQuotaError(503, { code: 'DO_QUOTA_EXCEEDED' }), true);
  assert.equal(isDailyQuotaError(503, { code: 'DO_UNAVAILABLE' }), false);
  assert.equal(isDailyQuotaError(429, null), false);
  const boundary = Date.parse('2027-01-01T00:00:00Z');
  assert.equal(nextQuotaReset(boundary - 1), boundary);
  assert.equal(nextQuotaReset(boundary), boundary + 86_400_000);
  assert.equal(nextQuotaReset(boundary, { resetAt: '2027-01-01T00:05:00Z' }), boundary + 300_000);
  assert.equal(nextQuotaReset(boundary, { resetAt: '2026-12-31T00:00:00Z', retryAfterSeconds: 120 }), boundary + 120_000);
});

test('Short-lived WebSocket and SSE handshakes cannot reset the reconnect backoff', async (t) => {
  const { createStreamBackoff } = await import('../web/src/features/realtime/policy.ts');
  t.mock.timers.enable({ apis: ['Date'], now: 0 });
  const backoff = createStreamBackoff();
  const delays = [];
  for (let i = 0; i < 6; i++) {
    backoff.opened();
    t.mock.timers.tick(200);
    delays.push(backoff.failed());
  }
  assert.deepEqual(delays, [5000, 10000, 20000, 40000, 60000, 60000]);
  backoff.opened();
  t.mock.timers.tick(60_000);
  assert.equal(backoff.failed(), 5000);
  assert.equal(backoff.failed(), 10000);
  backoff.reset();
  assert.equal(backoff.failed(), 5000);
});

test('Inactive sidebar coalesces both streams and keeps mentions, blockers and unread counts', async () => {
  const { patchInactiveSummary, hasMessageGap } = await import('../web/src/features/realtime/policy.ts');
  const group = { myMemberId: 'm1', lastMessage: { id: 31 }, unreadCount: 8, unreadMentionCount: 1 };
  const chunk = [
    { id: 32, type: 'system' },
    { id: 33, type: 'chat', memberId: 'm1' },
    { id: 34, type: 'chat', memberId: 'm2', content: 'ok', replyTo: { memberId: 'm1' } },
    { id: 35, type: 'blocker', memberId: 'm2', blockerStatus: 'open' },
  ];
  const patch = patchInactiveSummary(group, chunk);
  assert.equal(patch.unreadCount, 10);
  assert.equal(patch.unreadMentionCount, 2);
  assert.equal(patch.latestUnreadMention.kind, 'reply');
  assert.equal(patch.openBlockerCount, 1);
  assert.equal(patch.lastMessage.id, 35);
  assert.equal(patchInactiveSummary(patch, chunk), patch);
  const detail = { messages: [group.lastMessage] };
  assert.equal(hasMessageGap(detail, chunk), false);
  assert.equal(hasMessageGap(detail, [chunk[0], chunk[2]]), true);
  assert.equal(hasMessageGap(detail, [chunk[3]]), true);
});

test('History jumps fill the gap by bounded beforeId pages, ordinary scroll reads one page', async () => {
  const { readOlderPages } = await import('../web/src/features/messages/history.ts');
  const all = Array.from({ length: 2000 }, (_, i) => ({ id: i + 1 }));
  const calls = [];
  const fetch = async ({ beforeId, limit, lite }) => {
    calls.push([beforeId, limit, lite]);
    const older = all.filter((m) => m.id < beforeId);
    return { messages: older.slice(-limit), hasMoreMessages: older.length > limit };
  };
  const scroll = await readOlderPages(1941, undefined, fetch);
  assert.deepEqual(calls, [[1941, 60, true]]);
  assert.deepEqual(scroll.messages, all.slice(1880, 1940));
  const jump = await readOlderPages(1881, 817, fetch);
  assert.deepEqual(calls.slice(1), [[1881, 500, true], [1381, 500, true], [881, 64, true]]);
  assert.equal(jump.hasMoreMessages, true);
  assert.deepEqual([...jump.messages, ...scroll.messages, ...all.slice(-60)], all.slice(816));
  const oldest = await readOlderPages(21, 1, fetch);
  assert.equal(oldest.hasMoreMessages, false);
  assert.deepEqual(oldest.messages, all.slice(0, 20));
  const stale = await readOlderPages(40, 1, async () => ({ messages: [{ id: 40 }], hasMoreMessages: true }));
  assert.deepEqual(stale.messages, []);
});

test('Silent blocker resolution updates the sidebar once and removes off-page pinned blockers', async () => {
  const { patchInactiveSummary } = await import('../web/src/features/realtime/policy.ts');
  const { mergePushedMessages } = await import('../web/src/features/messages/messageMerge.ts');
  const lastMessage = { id: 100, type: 'chat' };
  const card = { id: 5, type: 'blocker', blockerStatus: 'open' };
  const resolved = { ...card, blockerStatus: 'resolved' };
  const group = { openBlockerCount: 2, lastMessage, unreadCount: 3, unreadMentionCount: 1 };
  const patch = patchInactiveSummary(group, [], resolved);
  assert.equal(patch.openBlockerCount, 1);
  assert.equal(patch.lastMessage, lastMessage);
  assert.equal(patch.unreadCount, 3);
  assert.equal(patch.unreadMentionCount, 1);
  assert.equal(patchInactiveSummary(patch, [], resolved), patch);
  assert.equal(patchInactiveSummary(patch, [], { ...resolved, id: 6 }).openBlockerCount, 0);
  const detail = { messages: [lastMessage], openBlockers: [card] };
  const held = { ...card, heldAt: '2026-10-01T12:00:00Z' };
  const paused = mergePushedMessages(detail, [], held);
  assert.deepEqual(paused.nextDetail.openBlockers, [held]);
  const closed = mergePushedMessages(paused.nextDetail, [], resolved);
  assert.deepEqual(closed.nextDetail.openBlockers, []);
  assert.deepEqual(closed.nextDetail.messages, [lastMessage]);
  assert.equal(mergePushedMessages(closed.nextDetail, [], resolved).changed, false);
});

test('Read batching sends the latest receipt per burst and flushes before switching groups', async (t) => {
  const { createReadBatch } = await import('../web/src/features/groups/readBatch.ts');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sent = [];
  const batch = createReadBatch(async (groupId, id) => { sent.push([groupId, id]); });
  for (let id = 1; id <= 300; id++) batch.queue('g', id);
  t.mock.timers.tick(999);
  assert.deepEqual(sent, []);
  t.mock.timers.tick(1);
  assert.deepEqual(sent, [['g', 300]]);
  batch.queue('g', 297);
  batch.queue('g', 301);
  batch.queue('g2', 5);
  assert.deepEqual(sent, [['g', 300], ['g', 301]]);
  batch.flush();
  batch.queue('g2', 6);
  batch.reset();
  t.mock.timers.tick(2000);
  assert.deepEqual(sent, [['g', 300], ['g', 301], ['g2', 5]]);
});
