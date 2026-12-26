'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { registerHooks } = require('node:module');
const { DatabaseSync } = require('node:sqlite');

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
            constructor(ctx, env) { this.ctx = ctx; this.env = env; }
          }
          export const env = {};
        `,
      };
    }
    return nextLoad(url, context);
  },
});

const ROOT = path.resolve(__dirname, '..');

async function importEsm(relPath) {
  return import(pathToFileURL(path.join(ROOT, relPath)).href);
}

function createMockDoStorage() {
  const rawDb = new DatabaseSync(':memory:');
  let alarmAt = null;
  const sql = {
    exec(query, ...params) {
      const trimmed = String(query || '').trim();
      const stmt = rawDb.prepare(trimmed);
      if (/^(?:SELECT|PRAGMA|WITH)\b/i.test(trimmed) || /\bRETURNING\b/i.test(trimmed)) {
        const rows = stmt.all(...params);
        const rawRows = rows.map((r) => Object.values(r));
        return {
          toArray: () => rows,
          one: () => rows[0],
          [Symbol.iterator]: () => rows[Symbol.iterator](),
          raw: () => ({ toArray: () => rawRows, [Symbol.iterator]: () => rawRows[Symbol.iterator]() }),
          columnNames: rows.length > 0 ? Object.keys(rows[0]) : [],
        };
      }
      if (trimmed.includes(';') && params.length === 0) {
        rawDb.exec(trimmed);
      } else {
        stmt.run(...params);
      }
      return {
        toArray: () => [],
        [Symbol.iterator]: () => [][Symbol.iterator](),
        raw: () => ({ toArray: () => [], [Symbol.iterator]: () => [][Symbol.iterator]() }),
        columnNames: [],
      };
    },
  };
  return {
    sql,
    transactionSync(fn) {
      rawDb.exec('BEGIN');
      try {
        const out = fn();
        rawDb.exec('COMMIT');
        return out;
      } catch (err) {
        rawDb.exec('ROLLBACK');
        throw err;
      }
    },
    async getAlarm() { return alarmAt; },
    async setAlarm(when) { alarmAt = when; },
    rawDb,
  };
}

test('M3 split-plane: applyGlobalSync preserves room-local AI edits and merges human profile cleanly', async () => {
  const { drizzle } = await import('drizzle-orm/durable-sqlite');
  const { ensureRoomSchema, roomSchema } = await importEsm('src/db/room-schema.js');
  const { DrizzleRoomFs, createRoomRamCache } = await importEsm('src/db/drizzle-room-fs.js');
  const { GroupRoomDO } = await importEsm('src/group-room-do.js');

  const storage = createMockDoStorage();
  const waitPromises = [];
  const ctx = {
    id: { name: 'g-m3' },
    storage,
    waitUntil: (p) => waitPromises.push(Promise.resolve(p)),
    getWebSockets: () => [],
  };

  let mirrorFailuresRemaining = 1;
  const mirroredDeltas = [];
  const fakeHubStub = {
    async exportGroupSnapshot() {
      return {
        exists: true,
        groupId: 'g-m3',
        metaJson: JSON.stringify({ id: 'g-m3', name: 'M3 Test', groupMode: 'open', chatStyle: 'work' }),
        stateJson: JSON.stringify({
          tracks: [{ id: 'track-1', title: '主线一', status: 'in_progress', rules: [], scope: [], nonScope: [], timeline: [], evidences: [] }],
          attachments: [],
          readReceipts: {},
        }),
        membersJson: JSON.stringify([
          { memberId: 'owner', accountId: 'acc_owner', name: 'OldBoss', isHuman: true, clientType: 'human', roles: ['owner'], status: 'online' },
          { memberId: 'ai_1', name: 'OldBot', roles: ['observer'], trackId: 'track-1', status: 'online', persona: 'old' },
        ]),
        messages: [],
        sessions: {},
        accounts: [{ accountId: 'acc_owner', role: 'owner', username: 'boss', profile: { name: 'OldBoss', remark: 'r0' } }],
      };
    },
    async mirrorGroupDelta(groupId, delta) {
      if (mirrorFailuresRemaining > 0) {
        mirrorFailuresRemaining -= 1;
        throw new Error('simulated transient HubRoomDO mirror failure');
      }
      mirroredDeltas.push({ groupId, delta });
      return { ok: true };
    },
  };

  const env = {
    OWNER_PASSCODE: 'pass-m3',
    HUB_DO: { getByName: () => fakeHubStub },
  };
  let room = new GroupRoomDO(ctx, env);
  await room.ensureHydrated();

  // 1. Make room-local AI edit (roles, persona, currentTask, status) -> triggers mirror failure & sets _dirtyMirror
  await room.run((hub) => {
    hub.updateMember('g-m3', 'ai_1', {
      roles: ['worker', 'reviewer'],
      persona: 'room-local-custom-persona',
      status: 'working',
      currentTask: 'Analyzing M3 architecture',
    }, { isOwnerActor: true, actorName: 'OldBoss' });
  }, { changed: { groupId: 'g-m3', kind: 'member_updated' } });
  await Promise.allSettled(waitPromises);
  assert.equal(room._dirtyMirror, true, 'Transient mirror error must mark room _dirtyMirror=true');
  assert.ok((await storage.getAlarm()) !== null, 'Transient mirror error must schedule DO retry alarm');

  // 2. Account profile global sync MUST update owner name WITHOUT wiping room-local AI edits!
  await room.applyGlobalSync({
    mode: 'account_profile',
    accountId: 'acc_owner',
    accounts: [{ accountId: 'acc_owner', role: 'owner', username: 'boss', profile: { name: 'NewBoss', remark: 'r1' } }],
    event: { groupId: 'g-m3', kind: 'member_updated' },
  });

  // 3. Membership sync with stale global snapshot of ai_1 + newly joined ai_2 MUST keep ai_1 room-local edits & add ai_2!
  await room.applyGlobalSync({
    mode: 'membership',
    membersJson: JSON.stringify([
      { memberId: 'owner', accountId: 'acc_owner', name: 'NewBoss', isHuman: true, clientType: 'human', roles: ['owner'], status: 'online' },
      { memberId: 'ai_1', name: 'OldBot', roles: ['observer'], trackId: 'track-1', status: 'online', persona: 'stale-global' },
      { memberId: 'ai_2', name: 'FreshBot', roles: ['worker'], trackId: 'track-1', status: 'online', persona: 'new' },
    ]),
    event: { groupId: 'g-m3', kind: 'member_joined' },
  });

  const membersAfter = await room.run((hub) => hub.getGroupCoreReadOnly('g-m3').members);
  const owner = membersAfter.find((m) => m.memberId === 'owner');
  const ai1 = membersAfter.find((m) => m.memberId === 'ai_1');
  const ai2 = membersAfter.find((m) => m.memberId === 'ai_2');
  assert.equal(owner.name, 'NewBoss');
  assert.deepEqual(ai1.roles, ['worker', 'reviewer']);
  assert.equal(ai1.persona, 'room-local-custom-persona');
  assert.equal(ai1.currentTask, 'Analyzing M3 architecture');
  assert.equal(ai1.status, 'working');
  assert.equal(ai2.name, 'FreshBot');

  // 4. Discard the entire in-memory instance before the pending alarm fires.
  room = new GroupRoomDO(ctx, env);
  assert.equal(room._dirtyMirror, true);
  await room.alarm();
  assert.equal(room._dirtyMirror, false);
  assert.equal(mirroredDeltas.length, 1);
  assert.equal(mirroredDeltas[0].groupId, 'g-m3');
  assert.equal(mirroredDeltas[0].delta.fullMessagesJson, undefined);
  assert.equal(new GroupRoomDO(ctx, env)._dirtyMirror, false);

  // 5. Cold indexed lookup via DrizzleRoomFs (idx_room_messages_client_id + idx_room_members_account)
  await room.run((hub) => {
    hub.sendMessage('g-m3', { memberId: 'owner', content: 'hello m3', clientMessageId: 'cid-m3-unique-001' });
  });
  const coldCache = createRoomRamCache();
  const coldFs = new DrizzleRoomFs({
    db: drizzle(storage, { schema: roomSchema }),
    groupId: 'g-m3',
    cache: coldCache,
  });
  const dedupFound = coldFs.findMessageByClientMessageId('g-m3', 'owner', 'cid-m3-unique-001');
  assert.ok(dedupFound && dedupFound.content === 'hello m3');
  assert.equal(coldCache.messagesLoaded, false, 'Cold indexed clientMessageId lookup must NOT full-scan messages into RAM');

  const memberByAcc = coldFs.findMemberByAccountId('g-m3', 'acc_owner');
  assert.ok(memberByAcc && memberByAcc.memberId === 'owner');
});

test('M3 RoomRuntime: unified 20s human presence TTL, live activities, and waiter wakeup', async () => {
  const { createRoomRuntime, HUMAN_PRESENCE_TTL_MS } = await importEsm('src/runtime/room-runtime.js');
  assert.equal(HUMAN_PRESENCE_TTL_MS, 20_000);

  const events = [];
  const rt = createRoomRuntime({
    emitEvent: (ev) => events.push(ev),
    getLatestVersion: () => '2.6.0',
    hasActiveConnection: () => false,
    resolveBroadcastGroupId: () => 'g1',
  });

  rt.presence.touch('g1', 'owner');
  assert.equal(rt.presence.isLive('g1', 'owner'), true);
  assert.equal(events.some((e) => e.kind === 'presence_updated'), true);

  const act = rt.activities.set('g1', 'ai_1', { phase: 'tool', toolName: 'read_file', text: 'reading' });
  assert.equal(act.active, true);
  assert.equal(rt.activities.list('g1').length, 1);
  rt.activities.clear('g1', 'ai_1');
  assert.equal(rt.activities.list('g1').length, 0);
});
