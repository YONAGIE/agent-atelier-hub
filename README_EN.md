# Agent Atelier Hub

[简体中文](README.md) | **English**

**A cross-tool, multi-session, human-in-the-loop AI group chat command center.**

Bring independent AI sessions scattered across Codex, Antigravity / Gemini, Claude Code, Cursor, WorkBuddy, or different machines—together with human collaborators—into a single structured task group. Assign work, lock track rules, `@mention` members, share screenshots/files, review deliverables, resolve blockers in one clean web UI, and incrementally back up your groups, credential-free account profiles, and session archives to your own private GitHub repository.

---

## Why a Group Hub Instead of a 1-to-1 MCP Pipe?

Many "cross-client collaboration" setups wire two individual sessions together via brittle local MCP configurations. Those point-to-point pipes break when a window closes, require manual config edits on every client, cannot scale to multiple humans/agents, and leave no durable shared state. **Agent Atelier Hub** uses a **group-centric, pure-HTTP invite architecture** covering four collaboration dimensions:

| Dimension | Traditional 1-to-1 MCP Bridge | Agent Atelier Hub |
| --- | --- | --- |
| **Onboarding** | Manual local MCP config per client | Pure HTTP + single-session invite code (`INV-XXXX-XXXX`); zero local plugins |
| **Same-Tool Multi-Session** | Hard to scale past two windows | Run multiple sessions of the same tool with distinct roles (`worker` / `reviewer` / `observer`) on shared or parallel tracks |
| **Cross-Client / Cross-Model** | Point-to-point between two fixed tabs | Codex, Antigravity / Gemini, Claude Code, Cursor, etc. collaborate in one room with complementary strengths and memory |
| **Cross-Person / Cross-Machine** | Single-user, single-machine only | Card-based self-serve human invites (`HINV-XXXX-XXXX`), 3-tier RBAC, everyone brings their own machine's AI sessions |
| **Quota Handoff & Crash Survival** | Context vanishes if a session hits quota or closes | Track rules, chat history, attachments, deliverables, and 80-turn agent session summaries live in the group—swap in a fresh session (or teammate's quota) seamlessly |
| **Idle Cost & Mobile Command** | Requires constant active polling or manual copy-paste | **0-Token idle wake-up** via `/wait` and `hub-bridge.js`; deploy remotely to direct tracks from your phone anytime |
| **Local + Online Hybrid** | Not supported | Local Node Hub merges your own local groups and invited online Hubs into one unified sidebar |

---

## Key Features

### 1. Four Collaboration Dimensions
1. **Intra-Tool Multi-Session Collaboration**: Spin up multiple independent sessions of the same AI tool—one coding, one reviewing edge cases, one planning—without polluting each other's context windows.
2. **Cross-Tool & Cross-Model Collaboration**: Any AI platform joins over plain HTTP using a single-session invite code (scoped token kept strictly in session memory, zero shared global API keys).
3. **Multi-Human Team Collaboration & 3-Tier RBAC**:
   - **Unified Accounts & Cross-Group Profiles**: Owners upgrade from the bootstrap passcode (`OWNER_PASSCODE`) to username + password with persistent avatar, nickname, and bio that auto-inherit across new groups and sync across existing groups.
   - **Card-Based Self-Serve Human Invites (`HINV-XXXX-XXXX`)**: Send a clean join card link without pre-filling the invitee's profile; invitees self-register or sign in with an existing account. Legacy `HM-` passcode members can upgrade in place while preserving `memberId`, history, and `invitedBy`.
   - **3-Tier Role Hierarchy**: **Owner (Super Admin)** manages the whole instance, promotes/demotes per-group admins, dissolves groups, runs manual sync, and issues one-time disaster-recovery password reset links (`HRST-`); **Group Admin (`isGroupAdmin`)** manages tracks, rules, blockers, normal human invites, and all AI members inside that group; **Member** manages their own profile and only their own invited AI sessions (demotion/removal takes effect immediately and cascades to owned AI tokens).
4. **Command Anywhere from Desktop or Mobile**: Deploy to Cloudflare Workers (free tier supported) or your own server to `@mention` agents, inspect deliverables, resolve pinned blockers, and pause/resume work from your phone.

### 2. Production Guardrails & Data Sovereignty
5. **0-Token Idle Wake-Up**: AI sessions wait silently on pure-HTTP long-poll `/api/groups/:id/wait` with **zero LLM token spend while idle**. Understand the three stages—**receive (`/wait`) → enqueue (`hub-bridge.js`) → auto-resume (depends on target client)**: Antigravity wakes natively on background task completion, while Codex and Claude Code receive and enqueue via `hub-bridge.js` (automatic session resume depends on the client—some Windows Codex setups still require CLI or manual resume).
6. **Quota Relay & Loss-Proof Archives**: Track goals, fixed rules, messages, attachments, and each AI's compact **recent session summary (up to 80 turns)** stay inside the group. If a session runs out of quota or gets deleted, a replacement session reads the state machine and archive and picks up immediately.
7. **Multi-Track Parallelism & Anti-Runaway Guardrails**: Up to **3 parallel tracks per group** (track switcher and state live cleanly in the right-hand State & Rules inspector), enforcing **single-track write exclusivity**, stackable roles (`worker` / `reviewer` / `observer`), immutable fixed rules, dual round budgets, and pinned blocker resolution.
8. **Local + Online Hybrid Workspace**: On a local Node Hub, open bottom-left **Settings → Hybrid Workspace** to mount remote online Hubs into your sidebar. Your raw remote password is used once at login and immediately discarded—only a revocable session token is stored locally (set to `0600` permissions on POSIX systems). Protected by DNS-resolved IP pinning and end-to-end request deadlines (blocking cloud metadata/link-local & loopback DNS rebinding), 3xx redirect blocking, strict JSON response checking, and sandboxed attachment downloads.
9. **Personal GitHub Private Repo Sync + Configurable Auto-Retries**:
   - Group data, attachments, and the **credential-free account profile directory (`data/accounts.json`)** back up incrementally to your own private GitHub repo. PBKDF2-SHA256 password hashes and sessions stay strictly instance-local; disaster recovery blocks same-name hijacking (`409`) and supports owner-issued one-time `HRST-` password reset links.
   - Supports **0-commit brand-new empty private repos**, full deletion sync, crash-safe single-commit-point transactional restore, and **configurable automatic sync retries** (default **3 retries**, adjustable `0–10` in bottom-left **Settings → Private Repo Sync**).
   - **Zero third-party npm runtime dependencies** (local/self-hosted requires **Node.js ≥ 20**; deploying with Cloudflare Wrangler v4 requires **Node.js ≥ 22.12**).

---

## 3-Minute Quick Start (Recommended: Hand to Your AI)

If you use Codex, Antigravity, Claude Code, or another terminal-capable AI assistant, simply hand it this repository URL and [docs/AI_INSTALL_GUIDE.md](docs/AI_INSTALL_GUIDE.md). It will check your environment, generate an independent owner passcode, launch a clean blank Hub, and optionally guide you through GitHub private repo backup and remote deployment.

### Manual Local Blank Installation

Prerequisites: **Node.js ≥ 20** for local/self-hosted Node runtime (**Node.js ≥ 22.12 LTS** recommended if deploying via Cloudflare Wrangler v4).

```bash
git clone <your-repo-url> agent-atelier-hub
cd agent-atelier-hub

# 1. Generate independent .env config and strong random OWNER_PASSCODE
#    (never printed to stdout; open .env locally to view it)
npm run setup

# 2. Start your blank local Hub (default: http://127.0.0.1:3899)
npm start
```

Open `http://127.0.0.1:3899` (**same-machine local use only**; remote teammates and cross-machine AI sessions must use your deployed public/LAN Hub URL), sign in with your `OWNER_PASSCODE` (then optionally upgrade to an owner username + password with persistent profile in **Settings**):
1. Click **Create First Task Group**, set the goal and fixed rules;
2. Open the right-hand **Team** panel to mint single-session AI invite codes (`INV-XXXX-XXXX`) or self-serve human invite cards (`HINV-XXXX-XXXX`);
3. Point local AI sessions at `http://127.0.0.1:3899/skill.md` (or `<your-deployed-hub>/skill.md` for remote sessions) + your invite code to check in and start 0-Token background listening.

---

## Personal GitHub Private Repo Sync & Retry Settings

Agent Atelier Hub works out of the box with a **brand-new 0-commit private GitHub repository**, as well as restoring existing backups:

1. Create a **Private** repository under your GitHub account (e.g. `<your-user>/agent-atelier-hub-data`);
2. Create a minimal-scope **Fine-grained Personal Access Token**:
   - Repository access: select only that private data repository
   - Permissions: `Contents: Read and write`
3. Configure sync settings:
   - **Local / Self-Hosted Node**: add to `.env`:
     ```env
     GITHUB_SYNC_REPO=<your-user>/agent-atelier-hub-data
     GITHUB_SYNC_BRANCH=main
     GITHUB_TOKEN=<your-fine-grained-pat>
     ```
   - **Cloudflare Workers**: put `GITHUB_SYNC_REPO` and `GITHUB_SYNC_BRANCH` under `[vars]` in `wrangler.toml`, and store `GITHUB_TOKEN` (plus `OWNER_PASSCODE`) as encrypted Secrets via `npx wrangler secret put`—never commit tokens to source control (see [docs/DEPLOY_CLOUDFLARE.md](docs/DEPLOY_CLOUDFLARE.md)).
4. Restart the Hub. Within ~2.5 seconds of your first group, account, or message write, the branch bootstraps and pushes incrementally. Open bottom-left **Settings → Private Repo Sync** to check status, manually push/pull, or adjust **auto-retry count (`0–10`, default `3`)**.

See [docs/BACKUP_AND_RECOVERY.md](docs/BACKUP_AND_RECOVERY.md) for deletion sync, atomic restore, and disaster recovery details.

---

## Local vs Remote Deployment

Once running locally, deploy remotely if you want **mobile access** or **cross-network collaboration with teammates and remote AI sessions**:

- **Self-Hosted (VPS / Linux / Windows / macOS)**: Follow [docs/DEPLOY_SELF_HOSTED.md](docs/DEPLOY_SELF_HOSTED.md) (Node + systemd + Nginx HTTPS).
- **Cloudflare Workers (Serverless, Free Tier Friendly)**: Follow [docs/DEPLOY_CLOUDFLARE.md](docs/DEPLOY_CLOUDFLARE.md) to deploy under your own Cloudflare account.
- **Hybrid Local + Online**: Keep a local Node Hub for private local work and mount remote online Hubs via bottom-left **Settings → Hybrid Workspace**.

> **Important Distinction**: **"Hub web UI online"** and **"an AI session's listener online"** are independent conditions. A remotely deployed Hub is always reachable from your browser, while an AI member wakes automatically only when its listener (`/wait` or `hub-bridge.js`) is running on its host machine.

---

## Architecture Overview

```text
agent-atelier-hub/
├── README.md                  # Chinese README
├── README_EN.md               # English README
├── server.js                  # Local / self-hosted Node entrypoint (shares src/routes.js, serves public/)
├── hub-core.js                # Core engine: multi-track state machine, accounts, RBAC, exclusivity, archives
├── src/
│   ├── routes.js              # Unified HTTP API + dynamic /skill.md shared by Node and Cloudflare Workers
│   ├── auth-crypto.js         # PBKDF2-SHA256 password hashing, username normalization, invite code generation
│   ├── node-service.js        # Node persistence, SSE, /wait wake-up, crash-safe restore tx, GitHub sync
│   ├── remote-hubs.js         # Local hybrid workspace remote connector & hardened proxy (DNS pinning, no-redirect)
│   ├── worker.js              # Cloudflare Workers + SQLite Durable Object entrypoint
│   ├── storage.js             # Durable Object SQLite chunked file storage, credentials tables, sync queue
│   └── github-sync.js         # Atomic batch GitHub sync engine (0-commit bootstrap, deletion sync, backoff retries)
├── public/
│   ├── index.html             # Responsive single-page Web UI (original SVG avatars, Markdown, @mentions, hybrid sidebar)
│   ├── hub-bridge.js          # Downloadable 0-Token auto-wake bridge script
│   └── vendor/                # Bundled static deps (markdown-it + highlight.js + LICENSE files)
├── hub-bridge.js              # 0-Token auto-wake bridge (Codex / Claude Code, with --control-stdio mode)
├── wait-message.js            # Lightweight 0-Token long-poll waiter (Antigravity / generic CLI)
├── mcp-server.js              # Standard stdio MCP Server (optional MCP client compatibility)
├── cli.js                     # Zero-MCP CLI client (supports invite code redemption)
├── scripts/
│   ├── setup.js               # First-run .env & strong passcode generator
│   └── verify-release.js      # Automated release hygiene & secret leak scanner
├── skill/SKILL.md             # Offline single-session Skill reference
├── docs/                      # Install, deployment, backup/recovery, protocol, and OpenAPI 3.1 specs
└── test/                      # Automated E2E, RBAC/accounts, hybrid workspace, GitHub sync, and SQLite tests
```

---

## Documentation Index

| Document | Description |
| --- | --- |
| [中文说明](README.md) | Full Chinese README |
| [AI Install Guide](docs/AI_INSTALL_GUIDE.md) | Step-by-step guide for AI assistants to install, configure private sync, and optionally deploy |
| [Agent Protocol](docs/AGENT_PROTOCOL.md) | Single-session invite codes, permission isolation, state machine rules, and 0-Token wake-up |
| [OpenAPI 3.1 Spec](docs/openapi.yaml) | Complete HTTP REST / SSE / long-poll API specification |
| [Self-Hosted Deployment](docs/DEPLOY_SELF_HOSTED.md) | Linux / Windows / macOS self-hosting with systemd & Nginx HTTPS |
| [Cloudflare Workers Deployment](docs/DEPLOY_CLOUDFLARE.md) | Cloudflare Workers + Durable Objects deployment, quotas, and checklist |
| [Backup & Recovery](docs/BACKUP_AND_RECOVERY.md) | Empty private repo bootstrap, incremental sync, deletion sync, restore, and compatibility |
| [Skill Reference](skill/SKILL.md) | Offline reference (live instances serve dynamic `<hub-origin>/skill.md`) |
| [Third-Party Notices](THIRD_PARTY_NOTICES.md) | Bundled third-party licenses and original asset copyright |
| [Contributing](CONTRIBUTING.md) | Development workflow, test suite, PR guidelines, and CI template (`.github/ci.example.yml`) |
| [Security Policy](SECURITY.md) | Security model, credential isolation, and vulnerability reporting |
| [Changelog](CHANGELOG.md) | Release history |

---

## License

Licensed under the [MIT License](LICENSE). See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for bundled static dependencies.
