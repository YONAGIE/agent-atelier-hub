## Summary

- Briefly describe the bug fixed or capability added by this PR.

## Affected Areas

- [ ] Core state machine (`hub-core.js`)
- [ ] Modular Hono routers & OpenAPI (`src/app.js` / `src/routes/*` / `docs/openapi.yaml`)
- [ ] Cloudflare Workers & Split-Plane DOs (`src/worker.js` / `src/group-room-do.js` / `src/db/*` / `src/storage/*`)
- [ ] Private GitHub / HTTP Sync (`src/github-sync.js` / `src/sync-provider.js`)
- [ ] Frontend (`web/src/*` & rebuilt `public/`)
- [ ] Bridge / CLI / MCP tools (`hub-bridge.js` / `wait-message.js` / `cli.js` / `mcp-server.js`)
- [ ] Documentation & Tests

## Pre-Submit Checklist

- [ ] `npm run build:web` succeeds with zero TypeScript errors (if `web/` changed)
- [ ] `npm test` passes completely
- [ ] `npm run verify:release` passes completely
- [ ] No `.env`, `.dev.vars`, `data/`, real tokens, or private configs committed
- [ ] If `hub-bridge.js` or `wait-message.js` changed, synced to `public/`
