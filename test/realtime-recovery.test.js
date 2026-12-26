'use strict';

// Exercise the real React callbacks in isolation. No browser, live credentials
// or external network. The optional compiler is the web project's own dev tool.
const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const { runInNewContext } = require('node:vm');
const web = resolve(__dirname, '../web');
let ts;
try { ts = require(require.resolve('typescript', { paths: [web] })); } catch { /* server-only install */ }
const options = { skip: ts ? false : 'Install web dev dependencies for hook integration tests' };

function loadHook(file, mocks, scope) {
  const { outputText } = ts.transpileModule(readFileSync(resolve(web, 'src/features', file), 'utf8'), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  });
  const exports = {};
  runInNewContext(outputText, { ...scope, exports, require: (name) => mocks[name] });
  return exports;
}

const react = {
  useRef: (current) => ({ current }),
  useCallback: (fn) => fn,
  useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
};

test('Protected reads expire sessions only on 401, successful logout clears other tabs', options, async () => {
  const tabs = new Set();
  class BroadcastChannel {
    constructor() { tabs.add(this); }
    postMessage(data) { for (const tab of tabs) if (tab !== this) tab.onmessage({ data }); }
    close() { tabs.delete(this); }
  }
  class ApiError extends Error { constructor(status) { super(); this.status = status; } }
  const createTab = () => {
    let status = 503;
    const rejected = async () => { throw new ApiError(status); };
    const cache = { generation: 0, clearAll() { this.generation++; }, getGroupMem: () => null };
    const qc = { clear() {}, getQueryData() {}, fetchQuery: rejected };
    const mockStore = Object.assign(() => 0, { getState: () => ({ resetAll() {} }) });
    const { useGroupsWorkspace } = loadHook('groups/useGroupsWorkspace.ts', {
      react: { ...react, useEffect: (fn) => fn() },
      '@tanstack/react-query': { useQueryClient: () => qc, useQuery: () => ({}) },
      '@/api/client': { ApiError, isAbortError: () => false, api: {
        me: () => new Promise(() => {}), listGroups: rejected,
        logout: async () => { if (status !== 200) throw new ApiError(status); },
      } },
      '@/lib/groupCache': { groupCache: cache },
      '@/lib/queryClient': { hubQueryKeys: { groups: [], group: () => [] } },
      '@/store/useHubStore': { useHubStore: mockStore },
      './readBatch': require('../web/src/features/groups/readBatch.ts'),
    }, { BroadcastChannel });
    const pane = useGroupsWorkspace({ pushToast() {}, onResetBeforeSwitch() {} });
    pane.authMetaRef.current = { authenticated: true, account: { accountId: 'fixture' } };
    pane.activeGroupIdRef.current = 'g';
    return { pane, cache, status: (next) => { status = next; } };
  };

  const a = createTab();
  const b = createTab();
  for (const status of [408, 429, 500, 503]) {
    a.status(status);
    await assert.rejects(a.pane.loadGroups());
    await a.pane.loadGroupDetail('g', { silent: true });
    assert.equal(a.pane.authMetaRef.current.authenticated, true);
  }
  await assert.rejects(a.pane.logout());
  assert.equal(a.pane.authMetaRef.current.authenticated, true);
  assert.equal(b.pane.authMetaRef.current.authenticated, true);
  a.status(200);
  await a.pane.logout();
  for (const tab of [a, b]) {
    assert.equal(tab.pane.authMetaRef.current.authenticated, false);
    assert.equal(tab.pane.authMetaRef.current.account, null);
    assert.equal(tab.pane.activeGroupIdRef.current, null);
    assert.equal(tab.cache.generation, 1);
  }
  const c = createTab();
  const d = createTab();
  c.status(401);
  d.status(401);
  await assert.rejects(c.pane.loadGroups());
  await d.pane.loadGroupDetail('g', { silent: true });
  assert.equal(c.pane.authMetaRef.current.authenticated, false);
  assert.equal(d.pane.authMetaRef.current.authenticated, false);
});

test('Flapping sockets back off together, hidden tabs stop polling and terminal closes stay closed', options, async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 0 });
  const listeners = {};
  const listen = (name, fn) => (listeners[name] ??= []).push(fn);
  const trigger = (name) => listeners[name]?.forEach((fn) => fn());
  const document = { hidden: false, addEventListener: listen };
  const window = { location: { host: 'example.invalid', protocol: 'https:' }, addEventListener: listen,
    setTimeout, clearTimeout, setInterval, clearInterval };
  const hits = { global: 0, room: 0, details: 0, groups: 0, expired: 0 };
  let terminal = false;
  class WebSocket {
    constructor(url) {
      const room = url.endsWith('/g/ws');
      hits[room ? 'room' : 'global']++;
      setTimeout(() => { this.readyState = 1; this.onopen?.(); }, 10);
      setTimeout(() => this.onclose?.({ code: terminal ? (room ? 4004 : 4001) : 1006 }), 210);
    }
    close() {}
  }
  const store = { setSseStatus() {}, setRoomWsStatus() {}, setRealtimeTransport() {} };
  const { useRealtimeSync } = loadHook('realtime/useRealtimeSync.ts', {
    react: { ...react, useEffect: (fn) => fn() },
    '@tanstack/react-query': { useQueryClient: () => ({}) },
    '@/store/useHubStore': { useHubStore: { getState: () => store, subscribe() {} } },
    './policy': require('../web/src/features/realtime/policy.ts'),
  }, { WebSocket, window, document, navigator: { onLine: true }, Date });
  const hook = useRealtimeSync({
    authenticated: true, activeGroupId: 'g', activeGroupIdRef: { current: 'g' },
    mainStageRef: { current: null }, lastDetailAtRef: { current: Date.now() },
    loadGroups: async () => { hits.groups++; },
    loadGroupDetail: async () => { hits.details++; },
    onSessionEnded: () => { hits.expired++; },
  });
  const advance = async (ms) => {
    for (let i = 0; i < ms; i += 100) {
      t.mock.timers.tick(100);
      await Promise.resolve();
    }
  };
  await advance(600_000);
  assert.ok(hits.global >= 10 && hits.global <= 14);
  assert.equal(hits.room, hits.global);
  assert.equal(hits.groups, hits.details);
  assert.ok(hits.groups > 0 && hits.groups <= hits.global);
  document.hidden = true;
  trigger('visibilitychange');
  const hidden = { ...hits };
  await advance(360_000);
  assert.deepEqual(hits, hidden);
  document.hidden = false;
  terminal = true;
  trigger('visibilitychange');
  await advance(1_000);
  assert.equal(hits.expired, 1);
  const expired = { ...hits };
  trigger('online');
  trigger('visibilitychange');
  hook.reconnectStream();
  await advance(200_000);
  assert.deepEqual(hits, expired);
});
