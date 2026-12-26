import { Hono } from 'hono';
import {
  RouteError,
  authenticateRealtimeRequest,
  digest,
  hex,
  json,
  readId,
  resolveAuthContext,
  sessionTokenFrom,
} from '../http/helpers.js';

export function createRealtimeRoutes() {
  const app = new Hono();

  // A client that cannot set headers on the WebSocket handshake can trade its
  // scoped credential for one short-lived, room-bound, notification-only ticket.
  app.post('/api/groups/:groupId/ws-ticket', async (c) => {
    const { service } = c.env;
    if (typeof service.issueWakeTicket !== 'function') throw new RouteError(501, '当前运行时不支持休眠通知');
    const groupId = readId(c.req.param('groupId'));
    const token = sessionTokenFrom(c.req.raw);
    if (!token) throw new RouteError(401, '请使用单会话凭证');
    const result = await service.issueWakeTicket(groupId, hex(await digest(token)));
    if (!result) throw new RouteError(403, '该会话不能订阅此群');
    return json(200, result);
  });

  app.get('/api/events', async (c) => {
    const request = c.req.raw;
    const { env, service } = c.env;
    const auth = await resolveAuthContext(request, env, service);
    if (auth.scopedSession && !auth.owner && !auth.isHumanAuthed) {
      throw new RouteError(403, '单会话凭证请直接轮询所属群的 /messages 与 /state 接口');
    }
    if (auth.hasAgentKey && !auth.owner && !auth.isHumanAuthed) {
      throw new RouteError(403, '实时推送流仅对已登录真人会话开放，AI 成员请使用 /wait 长轮询');
    }
    return service.events(request, {
      isOwner: Boolean(auth.owner),
      accountId: auth.memberAccount ? auth.memberAccount.accountId : (auth.accountObj?.accountId || null),
      memberId: auth.owner ? 'owner' : (auth.memberAccount ? auth.memberAccount.accountId : (auth.humanSession ? auth.humanSession.memberId : null)),
      groupId: auth.humanSession ? auth.humanSession.groupId : '*',
      sessionType: auth.sessionType,
      sessionTokenHash: auth.sessionTokenHash,
    });
  });

  app.get('/api/ws', async (c) => {
    const request = c.req.raw;
    const { env, service } = c.env;
    const upgradeHeader = (request.headers.get('Upgrade') || '').toLowerCase();
    if (upgradeHeader !== 'websocket') {
      throw new RouteError(426, '请使用 WebSocket 协议升级连接');
    }
    const rtAuth = await authenticateRealtimeRequest(request, env, service);
    if (typeof service.websocket !== 'function') {
      throw new RouteError(501, '当前运行时不支持直接 WebSocket 升级');
    }
    return service.websocket(request, rtAuth);
  });

  // Per-group room WebSocket fallback when running inside a single service (tests / local dev).
  // In Cloudflare Workers production, edge `src/worker.js` authenticates first and upgrades directly into `GroupRoomDO` (PartyServer).
  app.get('/api/groups/:groupId/ws', async (c) => {
    const request = c.req.raw;
    const { env, service } = c.env;
    const groupId = readId(c.req.param('groupId'));
    const upgradeHeader = (request.headers.get('Upgrade') || '').toLowerCase();
    if (upgradeHeader !== 'websocket') {
      throw new RouteError(426, '请使用 WebSocket 协议升级连接');
    }
    const rtAuth = await authenticateRealtimeRequest(request, env, service, { groupId });
    if (typeof service.websocket !== 'function') {
      throw new RouteError(501, '当前运行时不支持直接 WebSocket 升级');
    }
    return service.websocket(request, { ...rtAuth, groupId });
  });

  return app;
}
