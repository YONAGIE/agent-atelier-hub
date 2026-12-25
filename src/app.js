/**
 * Copyright (c) 2026 YONAGIE — Agent Atelier Hub
 * SPDX-License-Identifier: Apache-2.0
 * https://github.com/YONAGIE/agent-atelier-hub
 */
import { Hono } from 'hono';
import { buildSkillMarkdown, buildPlatformSkillMarkdown } from './http/skill-doc.js';
import {
  checkOrigin,
  formatRouteError,
  json,
  resolveEffectiveMethod,
} from './http/helpers.js';
import { createAuthRoutes } from './routes/auth.js';
import { createSyncRoutes } from './routes/sync.js';
import { createRealtimeRoutes } from './routes/realtime.js';
import { createGroupRoutes } from './routes/groups.js';

/**
 * Root Hono HTTP application for Agent Atelier Hub (Pure-Online Cloudflare Workers Architecture).
 *
 * Mounts modular sub-routers:
 *  - `/skill.md` & `/api/health`
 *  - `auth` (`/api/auth/*`, `/api/human-invites/*`, `/api/invites/redeem`)
 *  - `sync` (`/api/sync/*`)
 *  - `realtime` (`/api/events`, `/api/ws`, `/api/groups/:groupId/ws`)
 *  - `groups` (`/api/groups`, `/api/groups/:groupId/*`)
 */
export function createHubApp() {
  const app = new Hono();

  // Enforce Same-Origin CSRF protection and attach standard Agent Atelier Hub attribution header.
  app.use('*', async (c, next) => {
    const url = new URL(c.req.url);
    checkOrigin(c.req.raw, url, c.req.method.toUpperCase());
    await next();
    if (c.res && c.res.status !== 101 && !c.res.headers.has('X-Powered-By')) {
      try {
        c.res.headers.set('X-Powered-By', 'Agent-Atelier-Hub');
      } catch {
        // Immutable Response (e.g. WebSocket upgrade or cloned upstream Response)
      }
    }
  });

  app.get('/skill.md', (c) => {
    const url = new URL(c.req.url);
    return new Response(buildSkillMarkdown(url.origin), {
      status: 200,
      headers: {
        'Content-Type': 'text/markdown; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'X-Powered-By': 'Agent-Atelier-Hub',
      },
    });
  });

  app.get('/skill/:guide', (c) => {
    const url = new URL(c.req.url);
    const body = buildPlatformSkillMarkdown(c.req.param('guide'), url.origin);
    if (!body) return json(404, { error: '平台接入文档不存在' });
    return new Response(body, {
      status: 200,
      headers: {
        'Content-Type': 'text/markdown; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'X-Powered-By': 'Agent-Atelier-Hub',
      },
    });
  });

  app.get('/api/health', async (c) => {
    const { env, service } = c.env;
    const url = new URL(c.req.url);
    const rawSync = await service.status();
    const safeSync = {
      enabled: Boolean(rawSync?.enabled),
      mode: rawSync?.mode || (rawSync?.enabled ? 'github_backup' : 'local'),
      ready: Boolean(rawSync?.ready),
      hasConflict: Boolean(rawSync?.conflict || rawSync?.mode === 'conflict_paused'),
    };
    const bridgeSha256 = typeof service.getLatestBridgeSha256 === 'function'
      ? await Promise.resolve().then(() => service.getLatestBridgeSha256(url.origin)).catch(() => null)
      : null;
    return json(200, {
      ok: true,
      service: env.HUB_SERVICE_NAME || 'agent-atelier-hub',
      hubName: 'Agent Atelier Hub',
      version: '2.0.0',
      architecture: 'hono-partyserver-drizzle',
      perGroupDo: Boolean(env.GROUP_DO),
      attachmentBackend: env.ATTACHMENTS_R2 ? 'r2' : 'sqlite',
      bridgeVersion: service.getLatestBridgeVersion?.() || '2.7.0',
      ...(bridgeSha256 ? { bridgeSha256 } : {}),
      runtime: service.runtime || 'workers',
      configured: Boolean(env.OWNER_PASSCODE),
      agentMemberAuth: true,
      inviteCodes: true,
      skillUrl: `${url.origin}/skill.md`,
      sync: safeSync,
    });
  });

  app.route('/', createAuthRoutes());
  app.route('/', createSyncRoutes());
  app.route('/', createRealtimeRoutes());
  app.route('/', createGroupRoutes());

  app.notFound(() => json(404, { error: '接口不存在' }));
  app.onError((error) => formatRouteError(error));

  return app;
}

const sharedApp = createHubApp();

/**
 * Rewrites `POST` + `X-HTTP-Method-Override: PATCH|DELETE` into a standard Request before Hono routing.
 */
export function normalizeMethodOverrideRequest(request) {
  const rawMethod = request.method.toUpperCase();
  const effective = resolveEffectiveMethod(request);
  if (effective === rawMethod) return request;
  const init = {
    method: effective,
    headers: new Headers(request.headers),
    signal: request.signal,
  };
  if (request.body) {
    init.body = request.body;
    init.duplex = 'half';
  }
  return new Request(request.url, init);
}

/**
 * Dispatches any Web Request through the Hono router with `(env, service)` bindings.
 */
export async function routeRequest(request, env, service) {
  try {
    const normalized = normalizeMethodOverrideRequest(request);
    return await sharedApp.fetch(normalized, { env, service });
  } catch (error) {
    return formatRouteError(error);
  }
}
