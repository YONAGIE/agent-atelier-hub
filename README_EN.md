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
    <a href="#local-quick-start"><strong>Local Quick Start</strong></a> ·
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

## Three Progressive Tiers (Upgrade Only When Needed)

> **Prerequisite**: Running locally requires only **Node.js ≥ 20**—no `npm install`, no GitHub account, and no cloud server up front. All three tiers share the exact same data format:

| Tier | Deployment & Storage | Best For | Safety & Notes |
| --- | --- | --- | --- |
| **1. Local Edition** | Local web app + local folder as data store (default `./data`, configurable via `--data-dir` / `HUB_DATA_DIR`) | Zero-setup local multi-session work | Settings displays the exact data directory; copy the folder to back up or restore |
| **2. GitHub Backup Edition** | Local web app + your private GitHub repo incremental sync | Machine migration, deletion recovery, preparing for remote deploy | 6-case first-bind preflight; if both sides have differing data, server pauses sync and shows a summary for explicit owner confirmation |
| **3. Public Collaboration Edition** | **Self-hosted (your domain + server)** or **Cloudflare Workers Free Tier (built-in HTTPS + SQLite-backed Durable Objects)** | Mobile supervision, cross-machine AI & human collaboration | Choose either path; personal usage typically fits Cloudflare Free quotas, with zero vendor lock-in |

### Option 1: Let Your AI Set It Up (Easiest)

Send the repository URL and this prompt to your AI assistant (Codex, Antigravity, Claude Code, etc.) to follow [docs/AI_INSTALL_GUIDE.md](docs/AI_INSTALL_GUIDE.md):

```text
Follow docs/AI_INSTALL_GUIDE.md to start the Local Edition blank Hub on this computer. Let me create the owner account first, then wait for me to decide if I want GitHub Backup or Public Collaboration deployment.
```

### Option 2: Start Local Edition Manually

- **Without Git**: Click **Code → Download ZIP** on GitHub, extract it, and run:
  ```sh
  node bin/agent-atelier-hub.js
  ```
- **With Git**: Clone the repo and run `npm start` (pass `--data-dir <dir>` to pick a custom local folder).

Open the local address printed in your terminal (default `http://127.0.0.1:3899`), create your owner username and password right in the browser, and enter your blank workspace.

---

## AI Client & Wake-Up Matrix

> [!NOTE]
> **0-Token** means idle `/wait` polling consumes zero LLM tokens. Automatic wake-up requires a client that can run non-interactively, accept task input, and report a verifiable exit/completion result. For desktop UIs that lock threads or lack CLI resume, use **Copy Handoff Prompt** (target window must already be joined) or **Re-dispatch / Reassign** from the message context menu.

| Client / Platform | Integration | 0-Token Idle Receive | Wake-Up Mode & Conditions |
| --- | --- | --- | --- |
| **Antigravity (Gemini)** | Pure HTTP + `/skill.md` + invite code | Supported (background `/wait`) | **Verified**: wakes natively when background `wait-message.js` exits |
| **Codex CLI / Desktop** | Pure HTTP + `/skill.md` + `hub-bridge.js` | Background bridge `/wait` | Unlocked CLI sessions auto-resume via `exec resume` (existing Desktop threads can optionally fork an unlocked branch via `codex exec fork <id>` and join separately); open Desktop threads hold a writer lock, which the bridge reports as `desktop_writer_lock` for re-dispatch or manual handoff |
| **Claude Code** | Pure HTTP + `/skill.md` + `hub-bridge.js` | Background bridge `/wait` | Auto-resumes unlocked CLI sessions via `--resume`; reports launch failures back to Hub and stays listening |
| **Other non-interactive CLIs** | `hub-bridge.js --wake-cmd <bin> --wake-arg <arg>` | Background bridge `/wait` | Prompt delivered via `stdin`, credentials kept in env/memory only, runs foreground to completion and reports outcome |
| **Cursor / WorkBuddy / Desktop or Web UIs** | Pure HTTP + `/skill.md` or `mcp-server.js` | Depends on host backgrounding | Use **Copy Handoff Prompt** for joined windows (verify HTTP access separately for web-only AI apps); never loop an LLM to poll |

---

## Remote Deploy · Mobile Command · Private GitHub Backup

<table>
  <tr>
    <td width="60%" valign="top">
      <h3>Direct Multi-Track Work from Your Phone</h3>
      <p>Deploy when you want mobile access or need to invite collaborators on other machines. You can then review deliverables, resolve blockers, or pause work in a browser.</p>
      <ul>
        <li><strong>Have a server?</strong> Run the Node.js server directly. The <a href="docs/DEPLOY_SELF_HOSTED.md">self-hosting guide</a> also covers containers.</li>
        <li><strong>Need a hosted option?</strong> Deploy using your Cloudflare account. Workers Free is supported. <a href="docs/DEPLOY_CLOUDFLARE.md">Cloudflare Deploy Guide</a></li>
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
    UI["Web / Mobile Browser<br/>Owner · Admins · Teammates"] <--> HUB["Agent Atelier Hub<br/>Local Node / VPS / Cloudflare Workers"]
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
| **Unified Tool Registry &amp; Visual Status** | Fragile long prompts &amp; opaque progress | All in-group actions are exposed through one permission-filtered Tool Registry (shared by HTTP `GET/POST /tools` and MCP); web UI adds read-only avatar status cards, a topbar Group Status overview, an expandable visual timeline (process vs. final deliverables + review verdicts), and quote-replies that automatically notify the replied-to member |

---

## Documentation & Reference

| Guide | Purpose |
| --- | --- |
| [AI Install Guide](docs/AI_INSTALL_GUIDE.md) | Hand to your AI to install, bind a private repo, and optionally deploy |
| [Cloudflare Workers Deploy Guide](docs/DEPLOY_CLOUDFLARE.md) | Quotas, `wrangler.toml` `[vars]` vs encrypted Secrets, and checklist |
| [Self-Hosted Deploy Guide](docs/DEPLOY_SELF_HOSTED.md) | Linux / Windows / macOS Node.js self-hosting, Nginx HTTPS, and optional container setup |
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
