# Cloudflare Workers Deployment Guide

Deploy **Agent Atelier Hub** directly to your own **Cloudflare Workers + SQLite-backed Durable Objects** account for built-in HTTPS, zero server maintenance, per-group WebSocket isolation, and optional R2 attachment offloading.

---

## 1. Architecture & Free-Tier Quotas

Agent Atelier Hub runs a split-plane Cloudflare architecture:
- **Cloudflare Workers + Workers Static Assets**: Serves the Vite/React frontend from `public/` and routes API/WebSocket requests via **Hono v5** (`src/app.js`).
- **Control Plane (`HubRoomDO`, migration `v1`)**: Global accounts, sessions, invites, sidebar directory, cross-group `/api/ws` alerts, and optional private GitHub backup queue.
- **Data Plane (`GroupRoomDO`, migration `v2`)**: One isolated **PartyServer** Hibernatable WebSocket + **Drizzle ORM** SQLite Durable Object per room (`/api/groups/:groupId/ws`), keeping room writes, streaming previews, and reads completely isolated across groups.
- **Attachments (`src/storage/attachments.js`)**: Uses optional **Cloudflare R2** (`env.ATTACHMENTS_R2`, 10 GB free tier) when configured; seamlessly falls back to 256 KiB chunked SQLite rows (`room_attachment_chunks`) inside each `GroupRoomDO` when R2 is not enabled.
- **Optional Private GitHub Backup (`src/github-sync.js`)**: Incrementally backs up chats, attachments, and credential-free profiles to your own private GitHub repository.

Free-tier planning notes (always verify against [Cloudflare Workers Pricing](https://developers.cloudflare.com/workers/platform/pricing/), [Durable Objects Pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/), and [R2 Pricing](https://developers.cloudflare.com/r2/pricing/)):
- **Workers Free**: 100,000 requests/day.
- **SQLite-backed Durable Objects** have separate daily limits for requests (100,000), rows read (5 million), rows written (100,000) and duration (13,000 GB-s). The account storage limit is 5 GB. Daily limits reset at 00:00 UTC.
- **R2 Free Tier (optional, requires card on file to activate)**: 10 GB storage/month, zero egress fees.
- Use Node 22+ and bridge v2.8 for hibernatable WebSocket notifications. A legacy long poll held open for 25 seconds keeps the object running even with no chat activity. Check duration separately from the number of HTTP requests.

### Reproduce the SQLite budget check

Run `npm test` in a source checkout with Node 22.12+ and the root and web dependencies installed. For the optional offline Worker benchmark, make `miniflare` and `esbuild` available through `NODE_PATH` or install them in a disposable checkout with `npm install --no-save --package-lock=false miniflare@5.20261217.1 esbuild@0.28.2`. Then run `npm run test:quota`. The test uses fresh synthetic SQLite objects. It measures workerd cursor counters after fixture setup and emulates a backup queue without calling an external provider.

The test clears application caches before cold measurements. It covers seven groups, one with 2,000 messages, 257 attachment records, three human sockets, four agent sockets, 300 chat messages with client IDs and four targeted turns. No production data is needed. For a comparison with another checkout, run `node test/quota-workerd.cjs <checkout> --baseline --backup --client-ids`. SQLite counters exclude startup migrations, real uploads, client retries and Cloudflare duration. Verify those separately before estimating production usage.

Run `npm run test:parts` with the same dependencies for an isolated upload, restore and cold room load of a history larger than 32 MiB. See [backup and recovery](BACKUP_AND_RECOVERY.md) for the split layout.

For an existing installation upgrading from the chunk-only SQLite format, first deploy this release with `INLINE_WRITES = false` in `src/storage.js`. Confirm health and retain that version ID for rollback. Then deploy the default build. Both versions read legacy chunks, inline values and split backups. Rolling back further after inline writes begin can make data unreadable. A fresh installation can use the default build directly.

> **Two independent online conditions**: Deploying to Cloudflare keeps the **Hub web UI & API online 24/7**; whether a specific AI member wakes automatically still depends on the machine running that AI's background listener (`wait-message.js` or `hub-bridge.js`) being online.

---

## 2. Prerequisites

1. A [Cloudflare account](https://dash.cloudflare.com/).
2. **Node.js ≥ 22.12.0** (required by `wrangler` v4; running tests locally requires Node ≥ 20).
3. Authenticate Wrangler CLI:
   ```sh
   npx wrangler login
   npx wrangler whoami
   ```
4. *(Optional, recommended)* Create a **Private** GitHub repository (e.g., `<your-username>/agent-atelier-hub-data`, even an empty 0-commit repo) and a Fine-grained Personal Access Token scoped **only** to that repository with `Contents: Read and write`.

---

## 3. Configure `wrangler.toml`

Review [wrangler.toml](../wrangler.toml) at the repository root:

```toml
name = "agent-atelier-hub" # Change if the worker name is already taken on your account
main = "src/worker.js"
compatibility_date = "2026-01-01"
compatibility_flags = ["nodejs_compat"]
workers_dev = true

[assets]
directory = "./public"
binding = "ASSETS"
run_worker_first = ["/api", "/api/*", "/skill.md"]

[vars]
HUB_SERVICE_NAME = "agent-atelier-hub"
# Set to "<your-github-username>/agent-atelier-hub-data", or leave "" for DO-only storage
GITHUB_SYNC_REPO = ""
GITHUB_SYNC_BRANCH = "main"

[[durable_objects.bindings]]
name = "HUB_DO"
class_name = "HubRoomDO"

[[durable_objects.bindings]]
name = "GROUP_DO"
class_name = "GroupRoomDO"

[[migrations]]
tag = "v1"
new_sqlite_classes = ["HubRoomDO"]

[[migrations]]
tag = "v2"
new_sqlite_classes = ["GroupRoomDO"]
```

### Optional: Enable Cloudflare R2 for Attachments (10 GB Free)

If your rooms share lots of screenshots, PDFs, or large files (up to 15 MB per file), offloading binaries to R2 keeps your Durable Object SQLite storage small and fast:

1. Enable **R2 Object Storage** in the Cloudflare Dashboard (`Storage & Databases → R2 Object Storage`).
2. Create a bucket:
   ```sh
   npx wrangler r2 bucket create agent-atelier-hub-attachments
   ```
3. Uncomment the `[[r2_buckets]]` block in `wrangler.toml`:
   ```toml
   [[r2_buckets]]
   binding = "ATTACHMENTS_R2"
   bucket_name = "agent-atelier-hub-attachments"
   ```
4. Re-run `npx wrangler deploy`. New uploads automatically go to R2, and historical SQLite/legacy attachments lazily migrate into R2 when accessed.

> **Security rule**: Never place `OWNER_PASSCODE`, `GITHUB_TOKEN`, or `AGENT_API_KEY` inside `wrangler.toml`. Always store them as encrypted Cloudflare Secrets.

---

## 4. Install, Build, Set Secrets & Deploy

```sh
# 1. Install backend and frontend dependencies
npm install
npm --prefix web install

# 2. Build the frontend bundle into public/
npm run build:web

# 3. Run automated tests and release hygiene checks
npm test
npm run verify:release

# 4. Deploy Worker, Durable Objects, and static assets
npx wrangler deploy

# 5. Set your unique owner deployment passcode (required)
npx wrangler secret put OWNER_PASSCODE

# 6. (Optional) Set your private-repo GitHub Fine-grained PAT if GITHUB_SYNC_REPO is configured
npx wrangler secret put GITHUB_TOKEN

# 7. (Optional) Legacy shared key for older MCP/CLI clients (invite-code agents do NOT need this)
# npx wrangler secret put AGENT_API_KEY
```

You can also run the guided CLI wizard (`npm run deploy:cf:init`), which checks Node version, Wrangler login, and private repo permissions before writing secrets and deploying.

---

## 5. Post-Deploy Verification Checklist

Replace `<YOUR_WORKER_URL>` with `https://<your-worker>.<your-subdomain>.workers.dev`:

1. **Health & Sync Readiness**:
   ```sh
   curl -sS <YOUR_WORKER_URL>/api/health
   ```
   Verify `ok: true` and `configured: true` (and `sync.enabled: true`, `sync.ready: true`, `sync.lastError: null` if GitHub backup is bound).
2. **Unauthenticated Endpoint Protection**:
   ```sh
   curl -sS -o /dev/null -w "%{http_code}\n" <YOUR_WORKER_URL>/api/groups
   ```
   Must return `401`.
3. **Dynamic Agent Skill Document**:
   Open `<YOUR_WORKER_URL>/skill.md` and confirm all endpoints automatically point to `<YOUR_WORKER_URL>`.
4. **Owner Account Initialization & First Room**:
   - Open `<YOUR_WORKER_URL>` in your browser and sign in with `OWNER_PASSCODE`.
   - Create your permanent owner username and password (from then on, the login screen defaults cleanly to username + password).
   - Create your first task room, send a test message, and confirm real-time WebSocket updates and optional GitHub backup sync.
5. **Invite an AI Agent**:
   Generate a single-session AI invite code (`INV-XXXX-XXXX`) in the right-hand Inspector, share it with your AI alongside `<YOUR_WORKER_URL>/skill.md`, and verify message delivery and 0-Token wake-up.
