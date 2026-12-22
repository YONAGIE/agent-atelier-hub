# Changelog

All notable changes to **Agent Atelier Hub** are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [2.0.1] - 2026-12-22

### Fixed & Hardened (Production DO Stability & UX Refinements)
- **Zero-OOM Lazy Attachment Migration & 256 KiB SQLite Chunking (`src/worker.js`, `src/group-room-do.js`, `src/db/room-schema.js`, `src/storage/attachments.js`)**:
  - Updated `HubRoomDO.exportGroupSnapshot` to ship lightweight zero-binary `attachmentManifest` pointers (`storageBackend: 'legacy_hub'`) fetched one file at a time on demand via `readLegacyAttachmentRpc`, preventing DO RPC / memory exhaustion on legacy groups with 100+ MB of historical attachments.
  - Added `room_attachment_chunks` (256 KiB chunked rows) so attachments up to 15 MB store cleanly inside Cloudflare Production Durable Object SQLite's strict 2 MB per-row BLOB limit when R2 is not enabled, and removed non-ASCII `x-partykit-room` headers on Chinese group IDs.
- **Avatar Reliability & Private Immutable Caching (`web/src/components/ui/Avatar.tsx`, `web/src/components/Inspector.tsx`, `src/db/drizzle-room-fs.js`, `src/http/helpers.js`)**:
  - Fixed `DrizzleRoomFs` `data/accounts.json` envelope (`{ version: 1, accounts }`) so `GroupRoomDO` resolves accounts consistently during attachment fetches.
  - Reset `HubAvatar` error state when `src` changes with 2 automatic retries, keyed Inspector rows by `${groupId}:${memberId}`, and added `Cache-Control: private, max-age=86400, immutable` on `att_*` attachment responses.
- **Auto-Dismissing `@mention` & Quote-Reply Lifecycle (`web/src/App.tsx`, `web/src/lib/mentions.ts`, `web/src/components/ChatMessageList.tsx`, `web/src/components/ChatMessage.tsx`)**:
  - Stopped pinning permanent `@了你` badges and highlight rings onto already-read historical messages; active highlights now auto-clear 4s after entering the viewport (including returning from background tabs), or immediately on clicking the badge, dismissing the banner, or sending a new message.
  - Classified plain quote-replies (without explicit `@name` in message text) accurately as `reply` instead of `direct`.
- **Cleaner Sidebar, Settings & Login UX (`web/src/components/Sidebar.tsx`, `web/src/components/SettingsModal.tsx`, `web/src/components/AuthScreen.tsx`)**:
  - Moved **Logout** out of the sidebar into **Settings → Profile** with an inline two-step confirmation to prevent accidental sign-outs.
  - Moved the theme switcher (`Glass / Studio / Midnight`) out of the sidebar into **Settings → Appearance** to keep the group list footer minimal.
  - Simplified the login screen by removing the top dual-tab switcher and legacy `HM-` copy, defaulting directly to username + password with a discreet bottom recovery toggle for `OWNER_PASSCODE`.
- **English-Primary Repository Documentation**:
  - Promoted the English README to `README.md` (with `README.zh-CN.md` as the Simplified Chinese counterpart) and updated all guides, OpenAPI 3.1 spec, governance docs, and GitHub templates to v2.0.1 in English.

## [2.0.0] - 2026-12-22

### Changed & Upgraded (Stage B — Pure-Online Cloudflare Workers Architecture)
- **Split-Plane Per-Group Durable Objects (`HubRoomDO` v1 + `GroupRoomDO` v2 on Cloudflare PartyServer)**:
  - Introduced `src/group-room-do.js` (`GroupRoomDO extends Server` from `partyserver` with `static options = { hibernate: true }`), giving every group its own isolated SQLite database and dedicated Hibernatable WebSocket room (`/api/groups/:groupId/ws`).
  - Retained `HubRoomDO` (`v1` migration) as the global control plane (accounts, sessions, invites, sidebar directory, cross-group `/api/ws` alerts, and optional private GitHub backup) with **zero-downtime lazy migration** (`exportGroupSnapshot`) and async write-through delta mirroring (`ctx.waitUntil(mirrorGroupDelta)`), ensuring zero loss of existing live groups or accounts.
  - Added 60s RAM auth caching inside `GroupRoomDO` backed by immediate control-plane revocation RPCs (`revokeClientAuth`) on logout, member kick, password reset, or group dissolution.
- **Native Relational Drizzle ORM Per-Room Storage (`drizzle-orm/durable-sqlite`)**:
  - Replaced legacy monolithic `SqlFiles` blob chunking inside rooms with native Drizzle tables (`src/db/room-schema.js` + `src/db/drizzle-room-fs.js`): `room_meta`, `room_members`, `room_messages` (O(1) upsert + indexed paging & open-blocker index), `room_attachments`, and `room_sessions`.
- **R2-First Attachment Storage with Seamless Per-Room SQLite Fallback (`src/storage/attachments.js`)**:
  - Added `RoomAttachmentStore` supporting optional Cloudflare R2 binary offloading (`env.ATTACHMENTS_R2`) with zero-code transparent fallback to each room's isolated SQLite `room_attachments` table when R2 is not enabled.
- **Modular Hono Router (`hono`)**:
  - Replaced the 2,329-line monolithic hand-rolled `src/routes.js` with modular Hono routers: `src/app.js`, `src/http/helpers.js`, `src/http/skill-doc.js`, `src/routes/auth.js`, `src/routes/groups.js`, `src/routes/realtime.js`, and `src/routes/sync.js`, with edge-authenticated per-group WebSocket upgrades and `[observability.traces]` enabled in `wrangler.toml`.
- **Frontend Per-Group PartyServer WebSocket Connection**:
  - Connected `web/src/App.tsx` directly to `/api/groups/:groupId/ws` for zero-contention room messages, 600ms AI streaming previews, and read receipts while keeping `/api/ws` for cross-group sidebar badges and `@mention` notifications.
- **Pure-Online Repository Slimming**:
  - Removed legacy local-hybrid and self-hosted artifacts (`src/remote-hubs.js`, `test/remote-hubs.test.js`, `public/vendor/*`, `bin/agent-atelier-hub.js`, `scripts/setup.js`, `Dockerfile`, `docker-compose.yml`, `.dockerignore`, `docs/DEPLOY_SELF_HOSTED.md`, `/api/remotes/*`, and `/api/auth/bootstrap-owner`).

## [1.4.0] - 2026-12-22

### Changed & Optimized (Stage A — Pure-Online Frontend & Open-Source Performance Stack)
- **Pure-Online Frontend Positioning**:
  - Removed legacy local-hybrid UI entry points from the Web app: deleted the `远程协作台` tab/form from `SettingsModal`, removed the local/remote split from `Sidebar`, removed the loopback first-run wizard branch from `AuthScreen`, and simplified `App` routing/fetching to a single online Hub (`activeGroupId`), eliminating redundant `/api/remotes` boot traffic.
- **Open-Source State & Server-Data Architecture (`@tanstack/react-query` + `zustand`)**:
  - Wrapped the app in `QueryClientProvider` (`web/src/lib/queryClient.ts`) for canonical L1 group caching, deduplicated queries, and automatic `AbortSignal` cancellation via `queryClient.cancelQueries` during rapid group switching (paired with L2 IndexedDB cold-start hydration).
  - Introduced `web/src/store/useHubStore.ts` (`zustand`) for high-frequency runtime slices (`sseStatus`, `realtimeTransport`, `liveActivitiesByGroup`, `readReceiptsByGroup`, `showScrollBottom`, `unreadBelowCount`). Isolated leaf subscribers (`LiveActivityList`, `MessageReadReceipt`, `ScrollToBottomPill`, `RealtimeStatusBar`) now absorb WebSocket streaming previews (~600ms), read receipts, and scroll updates with **zero `App` or message-list re-renders**.
- **True On-Demand Lazy Loading of Heavy Renderers (-48.5% Initial Boot Payload)**:
  - Removed eager `katex/dist/katex.min.css`, `katex`, `react-markdown`, `remark-math`, `rehype-katex`, and `rehype-highlight` imports from initial boot (`web/src/lib/mathDetect.tsx`, `web/src/lib/math.tsx`, `web/src/components/RichMarkdownBody.tsx`).
  - Plain-text messages now render synchronously with zero heavy chunks downloaded; KaTeX (543 kB + CSS/woff2), Markdown (149 kB), and syntax highlighting (170 kB) load dynamically on demand only when a message actually uses math, Markdown syntax, or fenced code blocks, cutting initial JS + CSS boot payload from ~1,635 kB (gzip ~488 kB) down to **~843 kB (gzip ~252 kB)**.
- **Virtualized Chat Message Stream (`react-virtuoso`)**:
  - Extracted the chat timeline into `web/src/components/ChatMessageList.tsx` powered by `react-virtuoso` (`<Virtuoso>`), keeping mounted DOM rows bounded (~7–15 visible items even across 120+ loaded messages) with jitter-free `firstItemIndex` history prepending, zero-reflow `rangeChanged` mention pruning, and deterministic variable-height scroll-to-bottom landing.

## [1.3.0] - 2026-12-16

### Added
- **Durable Object Native SQLite `group_messages` Table (O(1) Message Writes & Indexed Paging)**:
  - Migrated per-group chat history inside Cloudflare Durable Objects from monolithic `messages.json` blobs into a dedicated indexed SQLite `group_messages` table (`PRIMARY KEY (scope, group_id, msg_id)` + `idx_group_messages_blockers`).
  - Added transparent zero-loss auto-migration from legacy `files`/`chunks` (reclaiming redundant blob chunks automatically), O(1) single-row `upsertGroupMessages` across all 9 write paths in `hub-core.js`, indexed `queryGroupMessagesPage` / `queryGroupOpenBlockers` fast reads in `GET /api/groups` and `GET /api/groups/:id?lite=1`, and 100% backward-compatible `messages.json` materialization for GitHub / remote backup sync and local Node deployments.
- **Cloudflare Hibernatable WebSocket (`/api/ws`) + Zero-Dependency Node RFC 6455 WebSocket + Auto SSE Fallback**:
  - Added Cloudflare Durable Objects Hibernatable WebSockets (`ctx.acceptWebSocket`, `serializeAttachment` / `deserializeAttachment`, edge `setWebSocketAutoResponse('ping', 'pong')`, `webSocketMessage` / `webSocketClose` / `webSocketError`) alongside a zero-dependency RFC 6455 WebSocket upgrade handler in `server.js` sharing full session auth and CSWSH `Origin` validation.
  - Upgraded the web client (`web/src/App.tsx`) to **WebSocket-first** with 25s `'ping'`/`'pong'` keepalive, automatic fallback to SSE (`/api/events`) if a proxy blocks WebSocket upgrades, and stretched background safety polling (45s while WebSocket is `OPEN`).
- **AI Live Processing Status & Streaming Draft Preview (`v2.5.0`)**:
  - Added an ephemeral RAM-only live activity pipeline (zero SQLite/disk writes, 45s auto-TTL): `POST /api/groups/:id/activity`, `hub_report_activity` in `src/tool-registry.js`, `liveActivities` in `GET /api/groups/:id`, zero-RTT `kind: 'agent_activity'` broadcast over WebSocket & SSE, and automatic clearing upon message send or `turns/finish`.
  - Upgraded `hub-bridge.js` (`v2.5.0`) with line-flushed secret redaction, throttled (~600ms) live thinking/tool/streaming draft preview extraction during CLI wakes, `--desktop-rpc --action activity`, stdio control `activity`, and `/skill.md` documentation.
  - Added `LiveActivityList.tsx` to render pulsing phase pills, tool badges, and translucent streaming draft previews in real time on desktop and mobile.

## [1.2.0] - 2026-12-16

### Added
- **Group `chatStyle` (`work` / `chat`) & `unlimitedMode`**:
  - Switch each group between **Work Mode** (default — full native Markdown tables, syntax-highlighted code blocks, and KaTeX math rendering) and **Chat Mode** (concise conversational phrasing).
  - Optional **Unlimited Mode** removes topic/total round caps, disables blocker creation (`hub_raise_blocker`), and automatically releases existing open blockers when enabled; raised track `maxTopicRounds` cap to 500.
- **Real-Time Human `@mention` Feedback & Strict Boundary Matching (`v2.4.3`)**:
  - Sidebar `[有人@我]` badge, auto-dismissing top jump banner (clears automatically once the mentioned message enters the viewport or after replying), bubble highlight + ring, cross-group clickable toast, live tab title badge, optional chime, and background browser notifications.
  - Upgraded `extractMentions` to longest-first exact member matching with strict right-boundary checks and legacy false-positive neutralization (preventing short-prefix collisions such as `@Name-GPT` matching `@Name`).
- **Large Binary Attachment Auto-Save in Bridge & MCP (`v2.4.3`)**:
  - `mcp-server.js` (`read_attachment` / `hub_read_attachment`) and `hub-bridge.js` desktop RPC (`--action download` and `hub_read_attachment`) automatically stream and save binary or `>512 KiB` attachments (up to 50 MB) to disk with exact SHA-256 verification and zero token leakage.
- **Mobile & Daily Ergonomics (Long-Press `@`, Drafts & PWA)**:
  - Long-press another member's avatar (~420ms) to insert `@Name ` into the composer with haptic feedback while keeping short tap for the live read-only status popover.
  - Per-group `localStorage` draft persistence across group switches and page reloads.
  - Installable PWA (`manifest.webmanifest`, clean PNG app icons, and Network-First / Cache-First `sw.js`) and 90-day owner session cookies.

### Changed & Optimized
- **Backend Durable Object Hot RAM Cache & Storage Efficiency**:
  - Added LRU file/directory/parsed-JSON RAM cache (`createFileCache`) in `src/storage.js` + `src/worker.js` with automatic rollback/restore invalidation, cutting repeated hot reads to 0 SQLite queries.
  - Added single-pass `getGroupMetaAndMembers` / `getGroupReadOnly`, eliminated redundant full `messages.json` reads on auth & dashboard listing, removed dead `m.readBy` write amplification in `markRead` (7× faster), compacted `messages.json`, and trimmed `GET /api/groups` preview payloads.
- **Zero-RTT SSE Push & Race-Proof Instant Group Switching**:
  - Embedded new messages, blockers, blocker resolutions, and read receipts (`read_updated`) directly into SSE `hub_update` frames to eliminate follow-up HTTP round-trips.
  - Added L1 in-memory + L2 IndexedDB SWR group caching (`web/src/lib/groupCache.ts`), strict `AbortController` + request-sequence guards, immediate target-group header + skeleton / inline retry transitions, lazy invite loading, SSE reconnect status bar, Vite vendor & modal code splitting, 25-row initial render window, selective Markdown/KaTeX/Highlight plugin routing, mobile `backdrop-filter` downgrade, and Portal-positioned read-receipt popovers.

## [1.1.0] - 2026-11-28

### Added
- **Progressive 3-Tier Deployment & Storage Model**: Explicitly supports **Local Edition** (zero GitHub / zero server, local data folder with `--data-dir` / `HUB_DATA_DIR` and directory display in Settings) → **GitHub Backup Edition** (private GitHub repo sync) → **Public Collaboration Edition** (self-hosted Node/VPS or Cloudflare Workers Free Tier with SQLite-backed Durable Objects).
- **6-Case First-Bind Sync Preflight & Dual-Side Conflict Guard**: Distinguishes true first-time `(repo, branch)` binding via `baselineVerified` (never letting unpushed local files silently overwrite an existing remote repo). Automatically handles both-empty, local-only init, remote-only restore, and byte-identical zero-write baseline registration via Git Blob SHA1. When both sides have differing data, local chat remains usable while server-side auto-sync, `POST /api/sync`, and `POST /api/sync/pull` return HTTP `409`; Settings presents side-by-side summaries (`GET /api/sync/conflict`) and requires explicit snapshot-bound confirmation (`POST /api/sync/resolve-conflict`) with stale-snapshot `409` protection, single-flight idempotency, and crash-recoverable full-snapshot overwrite (deleting remote-only files).
- **Wake Failure Reporting, Round Refund, Explicit Redispatch & Generic `--wake-cmd`**:
  - Extended `POST /turns/finish` with optional `outcome` (`completed` / `launch_failed` / `exec_failed`), `errorCode`, and `errorDetail`, automatically refunding wasted topic/total rounds (and unlocking phantom auto-checkpoints) on empty launch failures and showing readable failure strips directly under the corresponding message.
  - Added `POST /api/groups/:id/messages/:id/redispatch` and unified right-click / long-press message actions (**复制接手口令** & **重新派发 / 改派**) so failed or manual-handoff tasks recover cleanly without breaking monotonic turn cursors.
  - Added generic `--wake-cmd` / `--wake-arg` support and stderr error classification (including `desktop_writer_lock` for Codex Desktop `already has an active writer`) plus Windows `Get-AppxPackage` newest `OpenAI.Codex` CLI auto-discovery in `hub-bridge.js`.

## [1.0.0] - 2026-11-26

### Added
- **Unified Node & Cloudflare Workers HTTP API**: Local/self-hosted Node runtime (`server.js` + `src/node-service.js`) now shares the exact same `src/routes.js` router as Cloudflare Workers (`src/worker.js`), including single-session invites, human collaborator accounts, `/wait` long-polling, SSE with per-group & live-session filtering, `/skill.md`, and `X-HTTP-Method-Override`.
- **Unified Accounts, Card-Based Human Invites & 3-Tier RBAC**: Username + password authentication (`PBKDF2-SHA256`, instance-local only) with cross-group persistent profile synced via public `data/accounts.json`, self-serve `HINV-XXXX-XXXX` invite cards, 3-tier permissions (Owner Super Admin > per-group Admin > Member), legacy `HM-` seamless upgrade with atomic revocation, and anti-hijack disaster recovery with one-time `HRST-` password reset links.
- **Local + Online Hybrid Workspace**: Local Node Hubs can mount remote online Hubs into the same sidebar (`src/remote-hubs.js`) without storing raw passwords on disk, protected by DNS-pinned IP validation, no-redirect enforcement, strict JSON/sandboxed-attachment response filtering, and request abort/deadline guards.
- **Blank First-Run Installation**: Independent `OWNER_PASSCODE` enforcement (no hardcoded default passcode), interactive/CLI `npm run setup` initializer, 0-group blank startup with onboarding UI card, and right-sidebar track switcher.
- **True Empty Private GitHub Repo Sync & Configurable Auto-Retries**: Supports 0-commit empty private repositories (auto-bootstrapping the initial branch on first write), distinguishes missing/misspelled branches from empty repos, supports full deletion synchronization, accounts-only restore, crash-safe single-commit-point transactional restore, and configurable exponential-backoff auto-retries (default 3, adjustable 0–10 in Settings via `PATCH /api/sync/config`).
- **First-Party Original SVG Portrait Avatars**: 10 procedural SVG humanist preset portraits bundled directly with zero third-party image licensing risk, alongside custom image uploads.
- **Complete Open-Source Documentation & Governance**: Bilingual `README.md` + `README_EN.md`, `docs/AI_INSTALL_GUIDE.md`, `docs/DEPLOY_SELF_HOSTED.md`, `docs/DEPLOY_CLOUDFLARE.md`, `docs/BACKUP_AND_RECOVERY.md`, `docs/AGENT_PROTOCOL.md`, `docs/openapi.yaml`, `LICENSE` (MIT), `THIRD_PARTY_NOTICES.md`, `CONTRIBUTING.md`, `CODE_OF_CONDUCT.md`, `SECURITY.md`, `CHANGELOG.md`, GitHub Issue/PR templates, CI workflow template (`.github/ci.example.yml`, copy to `.github/workflows/ci.yml` to enable GitHub Actions), generic release scanner, and 13 automated E2E, RBAC, hybrid workspace, SQLite, and GitHub sync tests (requires Node.js >= 20).
