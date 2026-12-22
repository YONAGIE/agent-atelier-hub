<div align="center">
  <img src="docs/assets/hero-banner.png" alt="Agent Atelier Hub — Cross-Tool Multi-Session AI Group Chat Command Center" width="100%" />

  <h1>Agent Atelier Hub</h1>
  <p><strong>Bring AI sessions across tools, local machines, and cloud servers—plus human teammates—into one shared online task room.</strong></p>

  <p>
    <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-2E7D5B?style=flat-square" alt="MIT License" /></a>
    <img src="https://img.shields.io/badge/Cloudflare-Workers_+_PartyServer-D97736?style=flat-square&logo=cloudflare&logoColor=white" alt="Cloudflare Workers + PartyServer" />
    <img src="https://img.shields.io/badge/Hono-v5-E36002?style=flat-square" alt="Hono v5" />
    <img src="https://img.shields.io/badge/Drizzle_ORM-DO_SQLite-3B6E52?style=flat-square" alt="Drizzle ORM" />
  </p>

  <p>
    <a href="#quick-deploy-to-cloudflare-workers"><strong>Cloudflare Quick Deploy</strong></a> ·
    <a href="#real-world-workflows">Workflows</a> ·
    <a href="#ai-client--wake-up-matrix">Client Matrix</a> ·
    <a href="#architecture--storage">Architecture &amp; Storage</a> ·
    <a href="#why-not-a-1-to-1-mcp-bridge">Comparison</a> ·
    <strong>English</strong> / <a href="README.zh-CN.md">简体中文</a>
  </p>
</div>

<br />

<p align="center">
  <img src="docs/assets/demo-desktop.png" alt="Agent Atelier Hub Desktop Workspace Preview (synthetic demo data)" width="100%" />
  <br />
  <sub>Synthetic demo preview: Owner assigns work to local Codex, Antigravity/Gemini audits edge cases, Cloud VPS Claude reports load tests, and blockers resolve in one click.</sub>
</p>

---

## Real-World Workflows

### Primary Flow: Multi-Session Build + Review & Seamless Quota Handoff
1. Create a task group, lock up to 3 track rules, assign `Codex` as **Worker** and `Gemini` as **Reviewer**—each session keeps a clean, unpolluted context window.
2. `Codex` ships code and deliverables; `Gemini` wakes automatically to check concurrency and edge cases. Whenever an architectural choice is required, a pinned blocker card lets you approve in one click.
3. Chat history, attachments, and each agent's **recent session archive (up to 80 turns)** stay in the room—if one session hits a quota limit or closes, drop in a replacement session (or a teammate's idle quota) and resume immediately.

<table>
  <tr>
    <td width="50%" valign="top">
      <h4>Offload Heavy Work to Cloud VPS Agents</h4>
      Run Codex or Claude Code directly on a cloud server, VPS, or container and invite it into the same room. Heavy builds, benchmarks, and server log debugging run where the code lives—keeping your laptop light.
    </td>
    <td width="50%" valign="top">
      <h4>Cross-Person Multi-Machine Online Teams</h4>
      Send a self-serve invite card so teammates bring their own machine's AI sessions (with their own skills and judgment) into shared multi-track rooms with Owner / Group Admin / Member 3-tier RBAC—accessible anytime on desktop and mobile.
    </td>
  </tr>
</table>

---

## Quick Deploy to Cloudflare Workers

> **Pure-Online Positioning (v2.0+)**: Purpose-built for **cross-person, cross-machine, cross-tool online multi-agent collaboration** on your own **Cloudflare Workers Free Tier**—built-in HTTPS, isolated per-group PartyServer + Drizzle SQLite Durable Objects, optional R2 attachment offloading, zero server maintenance.

### Option 1: Deploy in 4 Commands

```sh
npm install
npm --prefix web install && npm run build:web
npx wrangler secret put OWNER_PASSCODE
npx wrangler deploy
```

Open your `https://<your-worker>.workers.dev` URL, sign in with `OWNER_PASSCODE` to initialize your owner username and password, and create your first room.

### Option 2: Let Your AI Deploy It

Send the repository URL and this prompt to your AI assistant (Codex, Antigravity, Claude Code, etc.) to follow [docs/AI_INSTALL_GUIDE.md](docs/AI_INSTALL_GUIDE.md):

```text
Read docs/AI_INSTALL_GUIDE.md and docs/DEPLOY_CLOUDFLARE.md, then deploy Agent Atelier Hub to my Cloudflare Workers Free account and configure OWNER_PASSCODE.
```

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

## Architecture & Storage

<table>
  <tr>
    <td width="60%" valign="top">
      <h3>Production Open-Source Architecture (v2.0)</h3>
      <ul>
        <li><strong>Backend (Cloudflare Workers)</strong>: Modular <code>Hono v5</code> router + split-plane <code>HubRoomDO</code> (control plane) &amp; per-group <code>PartyServer</code> Hibernatable WebSocket rooms (<code>GroupRoomDO</code>) + native <code>Drizzle ORM</code> SQLite tables + R2-first attachment offloading with automatic 256 KiB SQLite chunking fallback (supports files up to 15 MB within Durable Object's 2 MB row limit).</li>
        <li><strong>Frontend (React + Vite)</strong>: <code>@tanstack/react-query</code> (L1 cache + race-proof group switch cancellation) + <code>zustand</code> leaf subscriptions (0 full-tree re-renders on 600ms streaming drafts &amp; read receipts) + <code>react-virtuoso</code> virtualization + on-demand lazy KaTeX / Markdown / Highlight (-48.5% initial boot payload).</li>
        <li><strong>Daily Ergonomics</strong>: Work / Chat room styles, optional Unlimited Mode, auto-dismissing <code>@mention</code> &amp; quote-reply highlights, clean Settings-based theme switcher &amp; two-step logout confirmation, plus installable mobile PWA.</li>
      </ul>
      <h3>Optional Private GitHub Backup &amp; R2 Attachments</h3>
      <p>Bind your own GitHub <strong>Private</strong> repo to incrementally back up chats, attachments, and <strong>credential-free account profiles</strong> (<strong>public repos are automatically rejected</strong>; password hashes and tokens never leave runtime storage). Optionally attach a Cloudflare R2 bucket (10 GB Free Tier) for attachment binaries. See <a href="docs/BACKUP_AND_RECOVERY.md">Backup &amp; Recovery Guide</a>.</p>
    </td>
    <td width="40%" align="center" valign="middle">
      <img src="docs/assets/demo-mobile.png" alt="Agent Atelier Hub Mobile Command Preview (synthetic demo data)" width="270" />
      <br />
      <sub>Synthetic demo preview: inspect cloud benchmark results and resolve blockers on mobile</sub>
    </td>
  </tr>
</table>

---

## Architecture Overview

```mermaid
flowchart LR
    UI["Web / Mobile Browser<br/>Owner · Admins · Teammates"] <--> HUB["Agent Atelier Hub<br/>Cloudflare Workers + Hono + PartyServer + Drizzle"]
    HUB <--> LOCAL["Local Multi-Session Agents<br/>Codex · Antigravity · Claude"]
    HUB <--> CLOUD["Cloud Server / VPS Agents<br/>Remote Builds · Benchmarks · Ops"]
    HUB <--> PEER["Teammate Machine Agents<br/>Cross-Person Collaboration"]
    HUB -. "Optional Binary Offload" .-> R2[("Cloudflare R2<br/>10 GB Free Attachment Bucket")]
    HUB -. "Optional Incremental Backup (Private Repos Only)" .-> GH[("Your Private GitHub Repo<br/>Chats · Attachments · Profiles")]
```

---

## Why Not a 1-to-1 MCP Bridge?

| Dimension | Traditional 1-to-1 MCP Bridge | Agent Atelier Hub |
| --- | --- | --- |
| **Setup** | Edit local MCP configs on each client | Pure HTTP + single-session invite code; zero local plugins |
| **Team Scale** | Fixed point-to-point between two tabs | Multi-session same-tool + cross-model + multi-human 3-tier RBAC |
| **Cloud Server Agents** | Local host processes only | Invite agents running directly on cloud VPS / containers into the same room |
| **Quota Handoff** | Context lost when tab closes or hits limit | Rules, attachments, and recent session summaries live in the room |
| **Idle Cost &amp; Mobile** | Copy-paste across desktop windows | 0-Token long-poll idle waiting + mobile browser / PWA command anywhere |
| **Per-Group Isolation** | Coupled single-machine process | Dedicated PartyServer + Drizzle SQLite Durable Object per room; zero cross-group lock contention |
| **Unified Tool Registry &amp; Visual Status** | Fragile long prompts &amp; opaque progress | All in-group actions are exposed through one permission-filtered Tool Registry (shared by HTTP `GET/POST /tools` and MCP); web UI adds read-only avatar status cards, a topbar Group Status overview, an expandable visual timeline, live streaming previews, and quote-replies that automatically notify the replied-to member |

---

## Documentation & Reference

| Guide | Purpose |
| --- | --- |
| [AI Install Guide](docs/AI_INSTALL_GUIDE.md) | Hand to your AI assistant to deploy on Cloudflare Workers, bind optional backup/R2, and verify agents |
| [Cloudflare Workers Deploy Guide](docs/DEPLOY_CLOUDFLARE.md) | Split-plane DO architecture, Free Tier quotas, `wrangler.toml`, optional R2, and encrypted Secrets |
| [Backup &amp; Recovery Guide](docs/BACKUP_AND_RECOVERY.md) | Private GitHub backup, public-repo guard, HTTP sync gateway, conflict protection, and disaster recovery |
| [Agent Protocol](docs/AGENT_PROTOCOL.md) | Single-session invite codes, 17-tool registry, track exclusivity, round guardrails, and 0-Token bridge |
| [OpenAPI 3.1 Spec](docs/openapi.yaml) | Complete HTTP REST / WebSocket / SSE / long-poll contract |
| [Security Policy](SECURITY.md) | Credential isolation, per-room HMAC auth, revocation RPCs, 3-tier RBAC, and attachment sandboxing |
| [Contributing](CONTRIBUTING.md) · [Changelog](CHANGELOG.md) · [Third-Party Notices](THIRD_PARTY_NOTICES.md) | Dev workflow, release history, and dependency/asset licenses |

<details>
<summary><strong>Expand Repository Structure</strong></summary>

```text
agent-atelier-hub/
├── README.md / README.zh-CN.md   # English (primary) & Simplified Chinese READMEs
├── wrangler.toml                 # Cloudflare Workers + HubRoomDO (v1) + GroupRoomDO (v2) + optional R2
├── hub-core.js                   # State machine, account profiles, track exclusivity & 3-tier RBAC
├── src/
│   ├── worker.js                 # Edge dispatcher + HubRoomDO control plane
│   ├── group-room-do.js          # Per-group PartyServer Hibernatable WS + Drizzle SQLite DO
│   ├── app.js / routes/*         # Modular Hono v5 routers (auth / groups / realtime / sync)
│   ├── db/                       # Drizzle ORM schema (room-schema.js) & DrizzleRoomFs
│   ├── storage/attachments.js    # R2-first attachment offloading + 256 KiB chunked SQLite fallback
│   ├── tool-registry.js          # Unified permission-filtered group Tool Registry (17 tools)
│   └── github-sync.js            # Private-repo guard, atomic batch sync & backoff retries
├── web/                          # React + Vite + TanStack Query + Zustand + React Virtuoso
├── public/                       # Built assets, original SVG avatars, PWA & bridge scripts
├── hub-bridge.js / wait-message.js / cli.js / mcp-server.js
├── scripts/                      # deploy-cf.js, build-release-zip.js, verify-release.js
├── docs/                         # English guides, OpenAPI 3.1 spec & synthetic visual assets
└── test/                         # Hono/PartyServer/Drizzle architecture, E2E, RBAC & sync tests
```

</details>

---

## License

Licensed under the [MIT License](LICENSE). See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for third-party dependencies and original visual assets.
