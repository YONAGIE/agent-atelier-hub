# Contributing to Agent Atelier Hub

Contributions—bug fixes, features, documentation improvements, and test coverage—are welcome!

---

## Architecture & Engineering Guidelines

1. **Pure-Online Cloudflare Workers Only**: Production backend runs exclusively on Cloudflare Workers with **Hono v5** (`src/app.js`, `src/routes/*`), split-plane Durable Objects (**`HubRoomDO`** control plane + per-group **PartyServer** `GroupRoomDO`), **Drizzle ORM** (`src/db/*`), and optional **R2** attachment offloading (`src/storage/attachments.js`). `server.js` + `src/node-service.js` exist strictly as an in-process Node test harness for `npm test` (not a standalone local server edition).
2. **State-Machine & Router Consistency**: Keep core business logic in `hub-core.js` and route wiring inside `src/routes/*`, keeping `GroupRoomDO`, `HubRoomDO`, and `src/node-service.js` aligned.
3. **Frontend Performance & Craft**: Follow modern React + Vite ergonomics (`web/src/`): keep `@tanstack/react-query` cache keys/cancellations deterministic, route high-frequency live updates (600ms streaming drafts, read receipts, scroll indicators) through `zustand` leaf selectors, preserve responsive desktop & mobile (390px) layouts, and keep heavy renderers (KaTeX, Markdown, Highlight) lazily loaded.
4. **Never Commit Secrets or Private Data**: Never commit `.env`, `.dev.vars`, `data/`, real tokens, personal URLs, or private repo names.

---

## Local Development Workflow

```sh
# 1. Install backend and frontend dependencies
npm install
npm --prefix web install

# 2. Build the web bundle into public/
npm run build:web

# 3. Run the full automated test suite
npm test

# 4. Run the release hygiene & security scanner
npm run verify:release

# 5. Start local Cloudflare Workers dev server
npm run dev:cf
```

---

## Pull Request Checklist

- [ ] New or changed behavior is covered by automated tests in `test/`, and `npm test` passes completely.
- [ ] If `web/` changed, `npm run build:web` compiles cleanly with zero TypeScript errors.
- [ ] `npm run verify:release` passes (and any changes to `hub-bridge.js` or `wait-message.js` are mirrored into `public/`).
- [ ] API, protocol, or deployment changes are reflected in `docs/openapi.yaml` and `docs/*.md`.
- [ ] Commit messages and PR description clearly explain the motivation, design, and verification performed.

## Enabling GitHub Actions CI

A ready-to-use CI template is provided at [`.github/ci.example.yml`](.github/ci.example.yml). Copy it to `.github/workflows/ci.yml` to automatically install dependencies, build the frontend, and run `npm test` + `npm run verify:release` across Node 20 / 22 / 24 on every push and pull request.
