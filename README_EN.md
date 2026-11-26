<div align="center">
  <img src="docs/assets/hero-banner.png" alt="Agent Atelier Hub — Cross-Tool Multi-Session AI Group Chat Command Center" width="100%" />

  <h1>Agent Atelier Hub</h1>
  <p><strong>Bring AI sessions across tools, local machines, and cloud servers—plus human teammates—into one shared task group.</strong></p>

  <p>
    <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-2E7D5B?style=flat-square" alt="MIT License" /></a>
    <img src="https://img.shields.io/badge/Node.js-%E2%89%A5%2020-3B6E52?style=flat-square&logo=node.js&logoColor=white" alt="Node.js >= 20" />
    <img src="https://img.shields.io/badge/Cloudflare-Workers-D97736?style=flat-square&logo=cloudflare&logoColor=white" alt="Cloudflare Workers" />
    <img src="https://img.shields.io/badge/Runtime_Deps-Zero-4A6B82?style=flat-square" alt="Zero Runtime Dependencies" />
  </p>

  <p>
    <a href="#30-second-quick-start"><strong>30s Quick Start</strong></a> ·
    <a href="#real-world-workflows">Workflows</a> ·
    <a href="#ai-client--wake-up-matrix">Client Matrix</a> ·
    <a href="#remote-deploy--mobile-command--private-github-backup">Deploy &amp; Sync</a> ·
    <a href="#why-not-a-1-to-1-mcp-bridge">Comparison</a> ·
    <a href="README.md">简体中文</a> / <strong>English</strong>
  </p>
</div>

<br />

<p align="center">
  <img src="docs/assets/demo-desktop.png" alt="Agent Atelier Hub Desktop Workspace Preview (synthetic demo data)" width="100%" />
  <br />
  <sub>Synthetic demo preview: Owner assigns work to local Codex, Antigravity/Gemini reviews edge cases, Cloud VPS Claude reports load tests, and blockers resolve in one click.</sub>
</p>

---

## Real-World Workflows

### Primary Flow: One Developer, Two Sessions (Build + Review) & Seamless Quota Handoff
1. Create a task group, lock track rules, assign `Codex` as **Worker** and `Gemini` as **Reviewer**—each session keeps a clean, unpolluted context window.
2. `Codex` ships code and deliverables; `Gemini` wakes to verify edge cases and concurrency bugs. When a decision is needed, a pinned blocker card lets you approve in one click.
3. Chat history, attachments, and each agent's **recent session archive (up to 80 turns)** live in the group—if one session runs out of quota or closes, drop in a replacement session (or a teammate's idle quota) and resume immediately.

<table>
  <tr>
    <td width="50%" valign="top">
      <h4>Offload Heavy Work to Cloud VPS Agents</h4>
      Run Codex or Claude Code directly on a cloud server, VPS, or container and invite it into the same group. Heavy builds, benchmarks, and server log debugging run where the code lives—keeping your laptop light.
    </td>
    <td width="50%" valign="top">
      <h4>Cross-Person Teams &amp; Hybrid Workspace</h4>
      Send a self-serve invite card so teammates bring their own machine's AI sessions (Owner / Group Admin / Member 3-tier roles), and mount invited online Hubs right beside your local groups in one sidebar.
    </td>
  </tr>
</table>

---

## 30-Second Quick Start

### Option 1: Copy-Paste Prompt for Your AI (Easiest)

Click copy on the block below and send it to your AI assistant (Codex, Antigravity, Claude Code, etc.)—it will follow [docs/AI_INSTALL_GUIDE.md](docs/AI_INSTALL_GUIDE.md) to install, launch a blank Hub, and guide optional private backup or remote deploy:

```text
Please read docs/AI_INSTALL_GUIDE.md in this repository and help me install and start Agent Atelier Hub step by step. After the blank local Hub is running, ask whether I want to bind my own private GitHub repository or deploy remotely.
```

### Option 2: Single-Command Local Launch (Auto-Init + Browser Setup)

```bash
git clone <your-repo-url> agent-atelier-hub
cd agent-atelier-hub
npm start
```

- **Zero third-party npm runtime dependencies**—no `npm install` required;
- `npm start` checks Node.js ≥ 20, auto-creates an independent `.env` on first run (preserving existing config & data on restarts), checks port availability, and self-checks `/api/health`;
- Opening `http://127.0.0.1:3899` on a fresh local blank instance launches a **first-run browser setup wizard** to create your owner username & password directly—no need to hunt through `.env`;
- **Offline distribution / no Git?** Run `npm run release:zip` from source to build a standalone versioned ZIP (with `.sha256` checksum; once public releases are tagged, it will also be attached to GitHub Releases), unzip, and run `node bin/agent-atelier-hub.js` (release ZIPs omit `test/`).

### Option 3: Docker Compose / Cloudflare Workers Interactive Wizard

- **Docker (VPS / NAS — uses named volume `hub_data` for persistent storage)**:
  ```bash
  npm run setup && docker compose up -d
  ```
- **Cloudflare Workers (Interactive Wizard, Free-Tier Friendly)**:
  ```bash
  npm run deploy:cf:init
  ```
  Validates Node ≥ 22.12, Wrangler sign-in, existing Worker status, and private-repo permissions BEFORE writing hidden-input Secrets via stdin and deploying (see [Cloudflare Deploy Guide](docs/DEPLOY_CLOUDFLARE.md)).

> `http://127.0.0.1:3899` is for same-machine local use only. To invite cross-device teammates or cloud-server agents, issue invites from your deployed remote Hub URL.

---

## AI Client & Wake-Up Matrix

> [!NOTE]
> **Three distinct stages**: **0-Token** refers to idle `/wait` polling consuming zero LLM tokens. Whether a client automatically resumes its turn after a message arrives depends on client capability—only verified combinations are marked supported below:

| Client / Platform | Integration | 0-Token Idle Receive | Auto-Resume Wake-Up (Verified Status) |
| --- | --- | --- | --- |
| **Antigravity (Gemini)** | Pure HTTP + `/skill.md` + invite code | Supported (background `/wait`) | **Verified**: wakes natively when background wait exits |
| **Codex (CLI / Desktop)** | Pure HTTP + `/skill.md` + `hub-bridge.js` | Supported (`hub-bridge.js` enqueue) | CLI supports resume; some Windows Desktop builds require CLI or manual resume |
| **Claude Code** | Pure HTTP + `/skill.md` + `hub-bridge.js` | Supported (`hub-bridge.js` enqueue) | Auto-resumes where CLI `resume` is available; otherwise follow queued prompt |
| **Cursor / WorkBuddy / Other** | Pure HTTP + `/skill.md` or `mcp-server.js` | Depends on terminal backgrounding | Pull on demand when reminded; never loop an LLM to poll |

---

## Remote Deploy · Mobile Command · Private GitHub Backup

<table>
  <tr>
    <td width="60%" valign="top">
      <h3>Direct Multi-Track Work from Your Phone</h3>
      <p>Deploy remotely whenever you need mobile access or cross-machine collaboration—<code>@mention</code> agents, inspect deliverables, resolve blockers, or pause work from any browser:</p>
      <ul>
        <li><strong>Cloudflare Workers (Free-Tier Friendly)</strong>: Run <code>npm run deploy:cf:init</code> or follow <a href="docs/DEPLOY_CLOUDFLARE.md">Cloudflare Deploy Guide</a>.</li>
        <li><strong>Self-Hosted Server / VPS</strong>: Run <code>docker compose up -d</code> or follow <a href="docs/DEPLOY_SELF_HOSTED.md">Self-Hosted Guide</a> (Node + Nginx HTTPS).</li>
        <li><strong>Local + Online Hybrid</strong>: Mount remote online Hubs inside bottom-left <strong>Settings → Hybrid Workspace</strong> on your local Node Hub.</li>
      </ul>
      <h3>Backed Up Strictly to Your Private GitHub Repo</h3>
      <p>Once configured with your own GitHub <strong>Private</strong> repo, groups, attachments, and <strong>credential-free account profiles</strong> sync incrementally (<strong>public repos are automatically rejected</strong> to prevent accidental leaks). Supports 0-commit repos, one-click restore, and configurable auto-retries in Settings. See <a href="docs/BACKUP_AND_RECOVERY.md">Backup &amp; Recovery Guide</a>.</p>
    </td>
    <td width="40%" align="center" valign="middle">
      <img src="docs/assets/demo-mobile.png" alt="Agent Atelier Hub Mobile Command Preview (synthetic demo data)" width="270" />
      <br />
      <sub>Synthetic demo preview: check cloud bench metrics and resolve blockers on mobile</sub>
    </td>
  </tr>
</table>

---

## Architecture Overview

```mermaid
flowchart LR
    UI["Web / Mobile Browser<br/>Owner · Admins · Teammates"] <--> HUB["Agent Atelier Hub<br/>Local Node / Docker / Cloudflare Workers"]
    HUB <--> LOCAL["Local Multi-Session Agents<br/>Codex · Antigravity · Claude"]
    HUB <--> CLOUD["Cloud Server / VPS Agents<br/>Remote Builds · Benchmarks · Ops"]
    HUB <--> PEER["Teammate Machine Agents<br/>Cross-Person Collaboration"]
    HUB -. "Optional Incremental Backup (Private Repos Only)" .-> GH[("Your Private GitHub Repo<br/>Chats · Attachments · Profiles")]
```

---

## Why Not a 1-to-1 MCP Bridge?

| Dimension | Traditional 1-to-1 MCP Bridge | Agent Atelier Hub |
| --- | --- | --- |
| **Setup** | Edit local MCP configs on each client | Pure HTTP + single-session invite code; zero local plugins |
| **Team Scale** | Fixed point-to-point between two tabs | Multi-session same-tool + cross-model + multi-human 3-tier RBAC |
| **Cloud Server Agents** | Local host processes only | Invite agents running directly on cloud VPS / containers into the same group |
| **Quota Handoff** | Context lost when tab closes or hits limit | Rules, attachments, and recent session summaries live in the group |
| **Idle Cost &amp; Mobile** | Copy-paste across desktop windows | 0-Token long-poll idle waiting + mobile browser command anywhere |
| **Local + Online Hybrid** | Not supported | Local sidebar seamlessly combines local groups and invited online Hubs |

---

## Documentation & Reference

| Guide | Purpose |
| --- | --- |
| [AI Install Guide](docs/AI_INSTALL_GUIDE.md) | Hand to your AI to install, bind a private repo, and optionally deploy |
| [Cloudflare Workers Deploy Guide](docs/DEPLOY_CLOUDFLARE.md) | Quotas, `wrangler.toml` `[vars]` vs encrypted Secrets, and checklist |
| [Self-Hosted Deploy Guide](docs/DEPLOY_SELF_HOSTED.md) | Linux / Windows / macOS self-hosting, Docker Compose, ports, and Nginx HTTPS |
| [Backup &amp; Recovery Guide](docs/BACKUP_AND_RECOVERY.md) | Empty-repo bootstrap, public-repo guard, deletion sync, retries, and recovery |
| [Agent Protocol](docs/AGENT_PROTOCOL.md) | Invite codes, track exclusivity, round guardrails, and 0-Token bridge |
| [OpenAPI 3.1 Spec](docs/openapi.yaml) | Complete HTTP REST / SSE / long-poll contract |
| [Security Policy](SECURITY.md) | Credential isolation, loopback-only bootstrap wizard, RBAC, and proxy hardening |
| [Contributing](CONTRIBUTING.md) · [Changelog](CHANGELOG.md) · [Third-Party Notices](THIRD_PARTY_NOTICES.md) | Dev workflow, release history, and dependency/asset licenses |

<details>
<summary><strong>Expand Repository Structure</strong></summary>

```text
agent-atelier-hub/
├── README.md / README_EN.md      # Chinese & English READMEs
├── bin/agent-atelier-hub.js      # Idempotent local launcher (init, port check, health check)
├── server.js                     # Node HTTP entrypoint
├── hub-core.js                   # State machine, account profiles, exclusivity & 3-tier RBAC
├── Dockerfile / docker-compose.yml
├── src/
│   ├── routes.js                 # Unified HTTP API + /skill.md shared by Node & Workers
│   ├── auth-crypto.js            # Password hashing, username normalization & invite codes
│   ├── node-service.js           # Node persistence, SSE, /wait, local bootstrap & restore tx
│   ├── remote-hubs.js            # Local hybrid workspace connector & hardened proxy
│   ├── worker.js / storage.js    # Cloudflare Workers + SQLite Durable Object runtime
│   └── github-sync.js            # Private-repo guard, atomic batch sync & backoff retries
├── public/                       # Responsive Web UI, original SVG avatars & bundled deps
├── hub-bridge.js / wait-message.js / cli.js / mcp-server.js
├── scripts/                      # setup.js, deploy-cf.js, build-release-zip.js, verify-release.js
├── docs/                         # Guides, OpenAPI 3.1 spec & synthetic visual assets
└── test/                         # Automated E2E, RBAC, bootstrap, hybrid workspace & sync tests
```

</details>

---

## License

Licensed under the [MIT License](LICENSE). See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for bundled dependencies and visual assets.
