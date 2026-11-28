# Changelog

All notable changes to **Agent Atelier Hub** are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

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
