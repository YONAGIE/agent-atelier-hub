import { Hono } from 'hono';
import { RouteError, json, readJson, requireOwner, resolveAuthContext } from '../http/helpers.js';

export function createSyncRoutes() {
  const app = new Hono();

  app.get('/api/sync/status', async (c) => {
    const { env, service } = c.env;
    const auth = await resolveAuthContext(c.req.raw, env, service);
    requireOwner(auth.owner, '查看私库同步状态');
    return json(200, { status: await service.status() });
  });

  app.get('/api/sync/conflict', async (c) => {
    const { env, service } = c.env;
    const auth = await resolveAuthContext(c.req.raw, env, service);
    requireOwner(auth.owner, '查看同步冲突摘要');
    if (typeof service.inspectSyncConflict === 'function') {
      return json(200, await service.inspectSyncConflict());
    }
    return json(200, { conflict: false, summary: null, status: await service.status() });
  });

  app.post('/api/sync/resolve-conflict', async (c) => {
    const { env, service } = c.env;
    const auth = await resolveAuthContext(c.req.raw, env, service);
    requireOwner(auth.owner, '处理首次绑定同步冲突');
    if (typeof service.resolveSyncConflict !== 'function') {
      throw new RouteError(400, '当前运行环境不支持本地首绑冲突处理');
    }
    const body = await readJson(c.req.raw, 16 * 1024);
    const result = await service.resolveSyncConflict({
      action: body.action,
      snapshotToken: body.snapshotToken,
    });
    return json(200, result);
  });

  app.post('/api/sync', async (c) => {
    const { env, service } = c.env;
    const auth = await resolveAuthContext(c.req.raw, env, service);
    requireOwner(auth.owner, '手动同步私库');
    const result = await service.push({ manual: true });
    return json(200, { result, status: await service.status() });
  });

  app.post('/api/sync/pull', async (c) => {
    const { env, service } = c.env;
    const auth = await resolveAuthContext(c.req.raw, env, service);
    requireOwner(auth.owner, '手动同步私库');
    const result = await service.pull();
    return json(200, { result, status: await service.status() });
  });

  app.patch('/api/sync/config', async (c) => {
    const { env, service } = c.env;
    const auth = await resolveAuthContext(c.req.raw, env, service);
    requireOwner(auth.owner, '修改同步重试设置');
    const body = await readJson(c.req.raw, 16 * 1024);
    const raw = Number(body.maxRetries);
    if (!Number.isInteger(raw) || raw < 0 || raw > 10) {
      throw new RouteError(400, '重试次数必须是 0 到 10 之间的整数');
    }
    const config = service.setSyncConfig({ maxRetries: raw });
    return json(200, { ok: true, config, status: await service.status() });
  });

  return app;
}
