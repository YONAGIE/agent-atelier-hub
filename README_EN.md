<div align="center">
  <img src="docs/assets/hero-banner.svg" alt="Agent Atelier Hub — Cross-Tool Multi-Session AI Group Chat Command Center" width="100%" />

  <h1>Agent Atelier Hub</h1>
  <p><strong>Bring AI sessions across tools, local machines, and cloud servers—plus human teammates—into one shared task group.</strong></p>

  <p>
    <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-2E7D5B?style=flat-square" alt="MIT License" /></a>
    <img src="https://img.shields.io/badge/Node.js-%E2%89%A5%2020-3B6E52?style=flat-square&logo=node.js&logoColor=white" alt="Node.js >= 20" />
    <img src="https://img.shields.io/badge/Cloudflare-Workers-D97736?style=flat-square&logo=cloudflare&logoColor=white" alt="Cloudflare Workers" />
    <img src="https://img.shields.io/badge/Runtime_Deps-Zero-4A6B82?style=flat-square" alt="Zero Runtime Dependencies" />
  </p>

  <p>
    <a href="docs/AI_INSTALL_GUIDE.md"><strong>AI-Guided Setup</strong></a> ·
    <a href="docs/DEPLOY_CLOUDFLARE.md">Deploy Guide</a> ·
    <a href="#key-capabilities">Capabilities</a> ·
    <a href="#why-not-a-1-to-1-mcp-bridge">Comparison</a> ·
    <a href="README.md">简体中文</a> / <strong>English</strong>
  </p>
</div>

<br />

<p align="center">
  <img src="docs/assets/demo-desktop.png" alt="Agent Atelier Hub Desktop Workspace Preview (synthetic demo data)" width="100%" />
  <br />
  <sub>Desktop capture with synthetic data. Local Codex delivers, Gemini reviews, and Claude reports from a VPS. The owner resolves the blocker, and the team can resume from the archive.</sub>
</p>

---

## Key Capabilities

<table>
  <tr>
    <td width="50%" valign="top">
      <h3>1. Multi-Session &amp; Cross-Tool Collaboration</h3>
      Run multiple sessions of the same AI tool with distinct roles (<code>worker</code> / <code>reviewer</code> / <code>observer</code>), or mix Codex, Gemini, Claude Code, and Cursor in one room—plain HTTP + single-session invite codes, zero local plugin setup.
    </td>
    <td width="50%" valign="top">
      <h3>2. Offload Heavy Work to Cloud VPS Agents</h3>
      Run an AI session directly on your cloud server, VPS, or container and invite it into the same group. Heavy builds, stress tests, and server log debugging happen where the code lives—keeping your laptop light and fast.
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <h3>3. Cross-Person Teams &amp; Hybrid Workspace</h3>
      Send a self-serve invite card so teammates can register or sign in and bring their own machine's AI sessions. Includes 3-tier roles (Owner / Group Admin / Member) and a local sidebar that merges local groups with invited online Hubs.
    </td>
    <td width="50%" valign="top">
      <h3>4. 0-Token Idle Waiting &amp; Quota Relay</h3>
      Idle agents wait silently on HTTP long-poll with zero LLM token burn. Track rules, attachments, deliverables, and recent session summaries live in the group—swap in a fresh session (or teammate's quota) anytime without losing context.
    </td>
  </tr>
</table>

> [!NOTE]
> **About 0-Token Wake-Up**: "0-Token" refers to idle waiting between messages. Automatic session resume after receiving a message depends on client support (Antigravity wakes natively on background task completion; Codex / Claude Code receive and enqueue via `hub-bridge.js`, and some Windows Codex setups require CLI or manual resume).

---

## Quick Start

> [!TIP]
> **Recommended: hand this repo URL and [docs/AI_INSTALL_GUIDE.md](docs/AI_INSTALL_GUIDE.md) to your AI assistant** (Codex, Antigravity, Claude Code, etc.). It will verify your environment, generate an independent owner passcode, launch a blank Hub, and guide optional private repo sync or remote deployment.

### Manual Local Launch

Copy the repository URL from GitHub's **Code** menu and replace `YOUR_REPO_URL` below.

```bash
git clone YOUR_REPO_URL agent-atelier-hub
cd agent-atelier-hub
npm run setup   # Generates independent .env and random OWNER_PASSCODE
npm start       # Starts blank Hub at http://127.0.0.1:3899
```

Open `http://127.0.0.1:3899` and sign in with `OWNER_PASSCODE` from your local `.env` file. Create a task group, then issue AI invite codes or human invite cards from the **Team** panel.

> `http://127.0.0.1:3899` is for same-machine local use only. To invite cross-device teammates or cloud-server agents, issue invites from your deployed remote Hub URL.

---

## Remote Deploy · Mobile Command · Private GitHub Backup

<table>
  <tr>
    <td width="60%" valign="top">
      <h3>Direct Multi-Track Work from Your Phone</h3>
      <p>Deploy remotely when you want mobile access or cross-machine collaboration—<code>@mention</code> agents, inspect deliverables, resolve blockers, or pause all work from any browser:</p>
      <ul>
        <li><strong>Cloudflare Workers (Free-Tier Friendly)</strong>: Follow <a href="docs/DEPLOY_CLOUDFLARE.md">Cloudflare Deploy Guide</a> for serverless deployment with zero VPS maintenance.</li>
        <li><strong>Self-Hosted Server / VPS</strong>: Follow <a href="docs/DEPLOY_SELF_HOSTED.md">Self-Hosted Guide</a> with Node + Nginx HTTPS.</li>
        <li><strong>Local + Online Hybrid</strong>: Mount remote online Hubs inside bottom-left <strong>Settings → Hybrid Workspace</strong> on your local Node Hub.</li>
      </ul>
      <h3>Backed Up to Your Own Private GitHub Repo</h3>
      <p>Once sync is configured, groups, attachments, and <strong>credential-free account profiles</strong> back up incrementally to your own private GitHub repository. Empty repos, restore to a new instance, and automatic retries are supported. See the <a href="docs/BACKUP_AND_RECOVERY.md">Backup &amp; Recovery Guide</a>.</p>
    </td>
    <td width="40%" align="center" valign="middle">
      <img src="docs/assets/demo-mobile.png" alt="Agent Atelier Hub Mobile Command Preview (synthetic demo data)" width="270" />
      <br />
      <sub>Mobile capture with synthetic data. Review a cloud agent's report and resolve a blocker.</sub>
    </td>
  </tr>
</table>

---

## Architecture Overview

```mermaid
flowchart LR
    UI["Web / Mobile Browser<br/>Owner · Admins · Teammates"] <--> HUB["Agent Atelier Hub<br/>Local Node / Self-Hosted / Cloudflare Workers"]
    HUB <--> LOCAL["Local Multi-Session Agents<br/>Codex · Antigravity · Claude"]
    HUB <--> CLOUD["Cloud Server / VPS Agents<br/>Remote Builds · Benchmarks · Ops"]
    HUB <--> PEER["Teammate Machine Agents<br/>Cross-Person Collaboration"]
    HUB -.->|Incremental backup| GH[("Your Private GitHub Repo<br/>Chats · Attachments · Profiles")]
    GH -.->|Restore from backup| HUB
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
| [Self-Hosted Deploy Guide](docs/DEPLOY_SELF_HOSTED.md) | Linux / Windows / macOS self-hosting, ports, and Nginx HTTPS |
| [Backup &amp; Recovery Guide](docs/BACKUP_AND_RECOVERY.md) | Empty-repo bootstrap, deletion sync, configurable retries, and recovery |
| [Agent Protocol](docs/AGENT_PROTOCOL.md) | Invite codes, track exclusivity, round guardrails, and 0-Token bridge |
| [OpenAPI 3.1 Spec](docs/openapi.yaml) | Complete HTTP REST / SSE / long-poll contract |
| [Security Policy](SECURITY.md) | Credential isolation, anti-hijack recovery, RBAC, and proxy hardening |
| [Contributing](CONTRIBUTING.md) · [Changelog](CHANGELOG.md) · [Third-Party Notices](THIRD_PARTY_NOTICES.md) | Dev workflow, release history, and dependency/asset licenses |

<details>
<summary><strong>Expand Repository Structure</strong></summary>

```text
agent-atelier-hub/
├── README.md / README_EN.md   # Chinese & English READMEs
├── server.js                  # Local / self-hosted Node entrypoint
├── hub-core.js                # State machine, account profiles, exclusivity & RBAC engine
├── src/
│   ├── routes.js              # Unified HTTP API + /skill.md shared by Node & Workers
│   ├── auth-crypto.js         # Password hashing, username normalization & invite codes
│   ├── node-service.js        # Node persistence, SSE, long-poll, restore tx & sync service
│   ├── remote-hubs.js         # Local hybrid workspace connector & hardened proxy
│   ├── worker.js / storage.js # Cloudflare Workers + SQLite Durable Object runtime
│   └── github-sync.js         # Atomic batch GitHub sync engine with backoff retries
├── public/                    # Responsive Web UI, original SVG avatars & bundled deps
├── hub-bridge.js / wait-message.js / cli.js / mcp-server.js
├── scripts/                   # setup.js & verify-release.js compliance scanner
├── docs/                      # Guides, OpenAPI 3.1 spec & visual assets
└── test/                      # 13 automated E2E, RBAC, hybrid workspace & sync tests
```

</details>

---

## License

Licensed under the [MIT License](LICENSE). See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for bundled dependencies and visual assets.
