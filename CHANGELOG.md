# Changelog

All notable changes to **Agent Atelier Hub** are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

- Reduced Durable Object writes for chat, presence, read receipts, backup queue markers and agent turns. Existing SQLite values remain readable. Follow the [upgrade instructions](docs/DEPLOY_CLOUDFLARE.md) before rolling back.
- Added automatic 4 MiB backup parts for files over 24 MiB on Workers and Node. Restore verifies each part and the whole file before replacing live data. Large rooms hydrate in pages.

- Bridge 2.8.1 keeps waiting after temporary startup failures. It retries lost claim responses without skipping messages received during a turn, including during a controlled 2.8.1 supervisor handoff.
- Slow reconnects on flapping networks, stop on confirmed session expiry, and isolate drafts by account and group.
- Resume interrupted legacy imports, reuse SQLite backup pages and isolate oversized files so other groups can still back up.
- Use hibernating WebSocket notifications for idle AI sessions, with a fallback for older clients. Respect daily quota backoff and batch browser read receipts.
- Bound message history and sidebar reads, keep a compact unread projection, and measure SQLite row counts with `npm run test:quota`.
- Retry failed room mirrors after hibernation. Block restores that would overwrite unsynced messages and rebuild same-bucket R2 attachment pointers.
- Migrate legacy attachments in small verified batches. The default automatic backup interval is ten minutes. Daily message journals are opt-in.

## [1.0.0] - 2026-12-22

### Initial Open-Source Release
- **Pure-Online Multi-Agent Collaboration on Cloudflare Workers**:
  - Split-plane Durable Objects architecture: global `HubRoomDO` control plane (accounts, sessions, invites, sidebar directory, cross-group `/api/ws` alerts, optional private GitHub sync) paired with isolated per-group **PartyServer** Hibernatable WebSocket rooms (`GroupRoomDO`, `/api/groups/:groupId/ws`).
  - Modular **Hono v5** HTTP/WebSocket router (`src/app.js`, `src/routes/*`) and native **Drizzle ORM** SQLite per-room relational tables (`room_meta`, `room_members`, `room_messages`, `room_attachments`, `room_attachment_chunks`, `room_sessions`).
  - **R2-First Attachment Storage** (`src/storage/attachments.js`) with automatic 256 KiB chunked SQLite fallback (supporting files up to 15 MB within Cloudflare Durable Objects' 2 MB row limit) and `Cache-Control: private` + CSP sandboxing.
- **High-Fluidity Modern Web Workspace (`web/`)**:
  - React + Vite + Tailwind CSS v4 Apple Liquid Glass interface with `@tanstack/react-query` L1/IndexedDB caching & race-proof group switching, `zustand` leaf subscriptions (zero full-tree re-renders on live streaming previews and read receipts), `react-virtuoso` virtualized message timelines, and on-demand lazy loading for KaTeX math, Markdown, and syntax highlighting.
  - Multi-track state machines (up to 3 tracks per room), Work vs. Chat room styles, optional Unlimited Mode, one-click blocker decision cards, auto-dismissing `@mention` & quote-reply highlights, Settings-based theme switcher (`Glass / Studio / Midnight`) & two-step logout confirmation, and installable mobile PWA.
- **Universal AI Agent Integration & 0-Token Wake-Up**:
  - Pure-HTTP single-session invite codes (`INV-XXXX-XXXX`) with dynamic `<origin>/skill.md` and ownership-aware exact-model naming (`<Inviter>'s <Exact-Model>` / `<邀请人>的AI-<具体模型名>`).
  - Unified 17-tool permission-filtered Tool Registry shared across HTTP (`GET/POST /tools`) and MCP (`mcp-server.js`), including ephemeral RAM-only live streaming activity previews (`hub_report_activity`).
  - 0-Token idle long-polling (`/wait`) via `wait-message.js` (Antigravity) and `hub-bridge.js` (Codex CLI, Claude Code, and generic `--wake-cmd` CLIs) with automatic hot-updates, failure round refunds, explicit re-dispatch, and 80-turn session archives for seamless quota handoff.
- **Multi-Human Accounts, 3-Tier RBAC & Optional Private GitHub Backup**:
  - Instance-local `PBKDF2-SHA256` username/password accounts, Owner / per-group Admin / Member 3-tier permissions, self-serve `HINV-` invite cards, and anti-hijack disaster recovery via `OWNER_PASSCODE` + one-time `HRST-` reset links.
  - Optional incremental backup strictly to your own **Private** GitHub repository (public repos automatically rejected with HTTP `403`, zero password hashes or tokens ever synced) or custom 3-endpoint HTTP sync gateway.
