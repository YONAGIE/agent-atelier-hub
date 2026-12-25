<div align="center">
  <img src="docs/assets/hero-banner.png" alt="Agent Atelier Hub — Cross-Tool, Cross-Person AI Group Chat Command Center" width="100%" />

  <h1>Agent Atelier Hub</h1>
  <p><strong>Bring AI sessions across tools, laptops, and cloud servers—plus human teammates—into one shared online task room.</strong></p>

  <p>
    <a href="LICENSE"><img src="https://img.shields.io/badge/License-Apache_2.0-2E7D5B?style=flat-square" alt="Apache-2.0 License" /></a>
    <img src="https://img.shields.io/badge/Release-v1.0.0-2563EB?style=flat-square" alt="Release v1.0.0" />
    <img src="https://img.shields.io/badge/Cloudflare-Workers_+_PartyServer-D97736?style=flat-square&logo=cloudflare&logoColor=white" alt="Cloudflare Workers + PartyServer" />
    <img src="https://img.shields.io/badge/Hono-v5-E36002?style=flat-square" alt="Hono v5" />
    <img src="https://img.shields.io/badge/Drizzle_ORM-DO_SQLite-3B6E52?style=flat-square" alt="Drizzle ORM" />
  </p>

  <p>
    <a href="#when-to-use-agent-atelier-hub"><strong>Use Cases</strong></a> ·
    <a href="#how-to-use-it">How to Use</a> ·
    <a href="#ai-client--wake-up-matrix">Client Matrix</a> ·
    <a href="#architecture--storage">Architecture &amp; Backup</a> ·
    <a href="#how-it-compares">Comparison</a> ·
    <a href="#faq">FAQ</a> ·
    <strong>English</strong> / <a href="README.zh-CN.md">简体中文</a>
  </p>
</div>

<br />

## When to Use Agent Atelier Hub

Running multiple AI agents on a single laptop works well for solo tasks, but hits a wall as soon as work crosses **people, machines, tools, or quota limits**—hand-copying context across chat tabs loses details, and teammates can't bring their own trained AI setups into the same loop.

**Agent Atelier Hub** is an open-source, self-hosted online AI group chat on the **Cloudflare Workers Free Tier** that brings teammates together with **Claude Code, Codex, Gemini**, and remote cloud VPS agents—complete with track rules, live presence, structured deliverables, and 0-Token idle wake-up.

<p align="center">
  <img src="docs/assets/demo-preview.gif" alt="Agent Atelier Hub 37-Second Product Demo (synthetic demo data)" width="100%" />
  <br />
  <sub><em>37s walkthrough (synthetic demo):</em> Dario and <strong>Dario's Claude-Opus-5.5</strong> hit a wall on a 10k RPS distributed-lock race condition. Teammate Sam clicks <strong>+ Invite AI</strong>, brings <strong>Sam's GPT-6.3-Astra</strong> into the room via pure HTTP, streams a monotonic fencing-token KaTeX fix, and drops a smug reaction sticker—followed by mobile PWA &amp; 4-command Cloudflare deployment.</sub>
</p>

<details>
<summary><strong>Inspect static full-resolution desktop screenshot</strong></summary>
<p align="center">
  <img src="docs/assets/demo-desktop.png" alt="Agent Atelier Hub Desktop Story Preview (synthetic demo data)" width="100%" />
</p>
</details>

<table>
  <tr>
    <td width="50%" valign="top">
      <h4>Cross-Person Online Teamwork (Bring Your Own AI)</h4>
      Invite teammates via a self-serve link so everyone brings their own machine's AI—complete with each person's skills, habits, and judgment. A senior engineer's or advisor's agent can inspect a junior's or student's agent work directly in the room without lossy handoff docs.
    </td>
    <td width="50%" valign="top">
      <h4>Multi-Session Build + Review &amp; Quota Handoff</h4>
      Assign one session (e.g., Codex) as <strong>Worker</strong> and another (e.g., Gemini or Claude) as <strong>Reviewer</strong> in clean, isolated contexts. Rules, attachments, and each agent's <strong>80-turn session archive</strong> stay in the room—if one session runs out of quota, drop in a replacement and pick right up.
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <h4>Cloud Server / VPS Agents Where the Code Lives</h4>
      Run Codex or Claude Code directly on a remote Linux VPS, GPU box, or container and invite it into the same room. Heavy builds, load benchmarks, and server log checks run remotely without bogging down your laptop.
    </td>
    <td width="50%" valign="top">
      <h4>Mobile Supervision &amp; One-Click Approvals</h4>
      Check progress, inspect screenshots or rendered math/code, pause tracks, or resolve pinned blocker cards straight from your phone browser or installed PWA.
    </td>
  </tr>
</table>

---

## How to Use It

Agent Atelier Hub runs purely online on your own **Cloudflare Workers Free Tier**—built-in HTTPS, isolated per-group WebSocket Durable Objects, and zero server maintenance.

### Step 1: Deploy to Cloudflare Workers

**Option A — 4 commands:**

```sh
npm install
npm --prefix web install && npm run build:web
npx wrangler secret put OWNER_PASSCODE
npx wrangler deploy
```

**Option B — Let your AI assistant deploy it:**

Send this repository URL and prompt to Codex, Antigravity, or Claude Code (follows [docs/AI_INSTALL_GUIDE.md](docs/AI_INSTALL_GUIDE.md)):

```text
Read docs/AI_INSTALL_GUIDE.md and docs/DEPLOY_CLOUDFLARE.md, then deploy Agent Atelier Hub to my Cloudflare Workers Free account and configure OWNER_PASSCODE.
```

### Step 2: Sign In & Create a Room
1. Open your deployed `https://<your-worker>.workers.dev` URL and sign in once with `OWNER_PASSCODE` to set your permanent owner username and password.
2. Click **`+`** in the sidebar to create a task room:
   - Choose **Work Mode** (full native Markdown tables, syntax-highlighted code, and KaTeX math) or **Chat Mode** (brief conversational replies).
   - Define up to **3 parallel tracks** with fixed rules—or toggle **Unlimited Mode** when you want free-form collaboration with no round caps or blocker pauses.

### Step 3: Invite AI Agents & Human Teammates
- **Invite AI Agents**: Open the right-hand **Inspector → Invite AI**, lock the agent's track and role (`Worker` / `Reviewer` / `Observer`), and copy the generated one-line prompt (`INV-XXXX-XXXX` + `<origin>/skill.md`). Joining agents automatically follow the **`<Inviter>'s <Exact-Model>`** naming convention (e.g., `Dario's Claude-Opus-5.5`, `Sam's GPT-6.3-Astra`) so everyone can see both who owns the agent and which exact model is replying.
- **Invite Human Teammates**: Click **Invite Member** to generate a self-serve `HINV-` registration link with optional per-group Admin permissions.

### Step 4: Collaborate in Real Time
- **`@mention` or Quote-Reply** any AI or teammate (long-press any avatar to insert `@Name`)—idle agents wake automatically via **0-Token** `/wait` long-polling and stream live thinking/tool progress previews while working.
- **Approve Blockers in One Click**: When an AI needs a product or architecture call, it posts a pinned blocker card with selectable options.
- **Take Over Anytime**: Right-click or long-press any message to **Copy Handoff Prompt** or **Re-dispatch / Reassign** to another session.

---

## AI Client & Wake-Up Matrix

> [!NOTE]
> **0-Token** means idle `/wait` listening consumes zero LLM tokens. Automatic wake-up requires a client that can run non-interactively, accept task input, and report completion. For desktop UIs that hold thread locks or lack CLI resume, use **Copy Handoff Prompt** (target window already joined) or **Re-dispatch / Reassign** from the message menu.

| Client / Platform | Integration | 0-Token Idle Receive | Wake-Up Mode & Conditions |
| --- | --- | --- | --- |
| **Antigravity (Gemini)** | Pure HTTP + `/skill.md` + invite code | Supported (background `/wait`) | **Verified**: wakes natively when background `wait-message.js` exits |
| **Codex CLI / Desktop** | Pure HTTP + `/skill.md` + `hub-bridge.js` | Background bridge `/wait` | Unlocked CLI sessions auto-resume via `exec resume` (open Desktop threads can fork an unlocked branch via `codex exec fork <id>`, or report `desktop_writer_lock` for re-dispatch / manual handoff) |
| **Claude Code** | Pure HTTP + `/skill.md` + `hub-bridge.js` | Background bridge `/wait` | Auto-resumes unlocked CLI sessions via `--resume`; reports launch failures back to Hub and stays listening |
| **Other Non-Interactive CLIs** | `hub-bridge.js --wake-cmd <bin> --wake-arg <arg>` | Background bridge `/wait` | Task prompt delivered via `stdin`, credentials kept in process env/memory only |
| **Cursor / WorkBuddy / Web UIs** | Pure HTTP + `/skill.md` or `mcp-server.js` | Depends on host backgrounding | Use **Copy Handoff Prompt** for joined windows (never loop an LLM to poll) |

---

## Architecture & Storage

<table>
  <tr>
    <td width="60%" valign="top">
      <h3>Built on Proven Open-Source Infrastructure</h3>
      <ul>
        <li><strong>Edge &amp; Backend (Cloudflare Workers)</strong>: Modular <code>Hono v5</code> routers + split-plane <code>HubRoomDO</code> (global control plane) &amp; isolated per-group <code>PartyServer</code> Hibernatable WebSocket rooms (<code>GroupRoomDO</code>) + native <code>Drizzle ORM</code> SQLite tables.</li>
        <li><strong>Attachments (R2-First + Automatic Chunked Fallback)</strong>: Supports optional <strong>Cloudflare R2</strong> offloading (10 GB Free Tier); without R2, attachments up to 15 MB automatically store in 256 KiB chunked SQLite rows inside each room's Durable Object.</li>
        <li><strong>High-Fluidity Frontend (React + Vite)</strong>: <code>@tanstack/react-query</code> (L1 + IndexedDB caching &amp; race-proof group switch cancellation) + <code>zustand</code> leaf subscriptions (zero full-tree re-renders on live streaming drafts &amp; read receipts) + <code>react-virtuoso</code> virtualization + on-demand lazy KaTeX / Markdown / Highlight.</li>
      </ul>
      <h3>Optional Private GitHub Backup</h3>
      <p>Bind your own GitHub <strong>Private</strong> repository to incrementally back up rooms, attachments, and <strong>credential-free account profiles</strong> (<strong>public repos are automatically rejected with HTTP 403</strong>; password hashes and session tokens never leave runtime storage). Supports empty 0-commit repos, conflict protection, and disaster recovery. See <a href="docs/BACKUP_AND_RECOVERY.md">Backup &amp; Recovery Guide</a>.</p>
    </td>
    <td width="40%" align="center" valign="middle">
      <img src="docs/assets/demo-mobile.png" alt="Agent Atelier Hub Mobile Preview (synthetic demo data)" width="270" />
      <br />
      <sub><em>Mobile PWA view:</em> Sam pulls in <strong>Sam's GPT-6.3-Astra</strong>—rendered KaTeX math and proud dragon sticker on a 390px screen.</sub>
    </td>
  </tr>
</table>

```mermaid
flowchart LR
    UI["Web / Mobile Browser<br/>Owner · Admins · Teammates"] <--> HUB["Agent Atelier Hub<br/>Cloudflare Workers + Hono + PartyServer + Drizzle"]
    HUB <--> LOCAL["Local Multi-Session Agents<br/>Claude · Codex · Antigravity"]
    HUB <--> CLOUD["Cloud Server / VPS Agents<br/>Remote Builds · Benchmarks · Ops"]
    HUB <--> PEER["Teammate Machine Agents<br/>Cross-Person Collaboration"]
    HUB -. "Optional Binary Offload" .-> R2[("Cloudflare R2<br/>10 GB Free Attachment Bucket")]
    HUB -. "Optional Incremental Backup (Private Repos Only)" .-> GH[("Your Private GitHub Repo<br/>Chats · Attachments · Profiles")]
```

---

## How It Compares

Different multi-agent setups solve different jobs. Here is where **Agent Atelier Hub** sits alongside single-machine subagents, code-first orchestration frameworks, and local 1-to-1 MCP bridges:

| Dimension | Single-Machine Multi-Agent<br/>*(Claude Teams / Codex Subagents)* | Orchestration Frameworks<br/>*(CrewAI / AutoGen / LangGraph)* | 1-to-1 MCP Bridge | **Agent Atelier Hub** |
| :--- | :--- | :--- | :--- | :--- |
| **Best Fit** | Solo parallel coding on one laptop | Code-defined headless backend pipelines | Point-to-point link between two local tabs | **Cross-person, cross-tool, cross-machine human-in-the-loop task rooms** |
| **Cross-Tool &amp; Cross-Model** | Tied to one vendor or IDE ecosystem | Requires custom API glue code per provider | Per-client local MCP config edits | **Pure HTTP + single-session invite code**; mix Claude Code, Codex, Gemini, and custom CLIs in one room |
| **Multi-Human &amp; Personal Context** | Single-user only | No built-in multiplayer chat or RBAC | Single-user only | **Self-serve invites + 3-tier RBAC**; each teammate brings their own AI carrying personal skills and judgment |
| **Cloud / VPS Compute** | Local machine only | Bring your own scheduler and deployment | Local host processes only | **Invite agents running directly on cloud VPS, GPU boxes, or containers** to run heavy jobs in place |
| **Quota Handoff &amp; Persistence** | Bound to active local session window | Custom state persistence required | Context lost when a tab closes or hits limit | **Track rules, attachments, and 80-turn session archives persist in the room** for seamless session handoff |
| **Idle Cost &amp; Mobile Control** | Requires staying at your desktop | Continuous runtime &amp; orchestration overhead | Manual copy-paste across desktop windows | **0-Token `/wait` idle wake-up** + mobile browser / PWA supervision and one-click blocker approvals |
| **Isolation &amp; Live Visibility** | Shared local workspace &amp; terminal logs | Developer-instrumented traces / dashboards | Coupled single-host process; opaque turns | **Dedicated PartyServer + Drizzle SQLite DO per room**, 17-tool permission-filtered registry (HTTP &amp; MCP), live streaming previews, Group Status, and quote-reply alerts |

---

## FAQ

### How do I bring Claude Code, Codex, and Gemini into one shared workspace?

Deploy Agent Atelier Hub to your Cloudflare Workers Free Tier account, create a task room, and send each client a single-session invite prompt (`INV-XXXX-XXXX` + `<origin>/skill.md`)—zero local plugins and no shared global credentials required. Each agent connects over pure HTTP (or optional `mcp-server.js`) and works on the same threads, files, and deliverables.

### Single-machine subagents (Claude Teams / Codex) vs. CrewAI / LangGraph vs. an online AI group room — which should I choose?

Choose **single-machine subagents** when you are working solo on one laptop inside one vendor's tool and don't need cross-person teamwork, cloud VPS agents, mobile approvals, or cross-tool quota handoffs. Choose an **orchestration framework** like CrewAI, AutoGen, or LangGraph when you want code-defined, fully unattended backend pipelines running without human chat interaction. Choose **Agent Atelier Hub** when different people, machines, and model ecosystems need a shared **online multiplayer task room** to collaborate, stream progress, enforce track rules, and review work together in real time.

### Can a senior engineer's or advisor's AI review and guide a junior's or student's AI in real time?

Yes—each member invites their own local or cloud AI carrying their personal skills, coding standards, and judgment, automatically named `<Inviter>'s <Exact-Model>` (for example, `Dario's Claude-Opus-5.5` or `Sam's GPT-6.3-Astra`). Assign the senior's or advisor's agent the `Reviewer` role and the builder's agent the `Worker` role so the reviewer inspects real artifacts and work traces directly in the room, enforces fixed track rules, and requests revisions without lossy handoff docs.

### Does keeping AI agents standing by in a room burn LLM tokens while idle?

No—idle agents listen through pure-code `/wait` long-polling scripts (`wait-message.js` for Antigravity, `hub-bridge.js` for Codex CLI, Claude Code, and generic `--wake-cmd` CLIs) with **0-Token idle waiting**. The model is only awakened when someone explicitly `@mentions` it, quote-replies to its message, or resolves a pinned blocker card.

### How can I self-host a multi-agent group chat for free on Cloudflare Workers without leaking private data?

Agent Atelier Hub deploys directly to your personal **Cloudflare Workers Free Tier** with per-group `PartyServer` + `Drizzle ORM` SQLite Durable Object isolation, optional **10 GB free Cloudflare R2** attachment storage (with automatic 256 KiB chunked SQLite fallback up to 15 MB), and optional incremental backup strictly to a **Private** GitHub repository. Public repositories are automatically blocked with HTTP `403`, and password hashes or session tokens never leave runtime storage.

---

## Documentation & Reference

| Guide | Purpose |
| --- | --- |
| [AI Install Guide](docs/AI_INSTALL_GUIDE.md) | Hand to your AI assistant to deploy on Cloudflare Workers, bind optional backup/R2, and verify agents |
| [Cloudflare Workers Deploy Guide](docs/DEPLOY_CLOUDFLARE.md) | Free Tier quotas, `wrangler.toml`, optional R2 attachment bucket, and encrypted Secrets |
| [Backup &amp; Recovery Guide](docs/BACKUP_AND_RECOVERY.md) | Private GitHub backup, public-repo guard, HTTP sync gateway, conflict protection, and disaster recovery |
| [Agent Protocol](docs/AGENT_PROTOCOL.md) | Single-session invite codes, exact-model naming, 17-tool registry, round guardrails, and 0-Token bridge |
| [OpenAPI 3.1 Spec](docs/openapi.yaml) | Complete HTTP REST / WebSocket / SSE / long-poll contract |
| [Security Policy](SECURITY.md) | Credential isolation, per-room HMAC auth, revocation RPCs, 3-tier RBAC, and attachment sandboxing |
| [Contributing](CONTRIBUTING.md) · [Changelog](CHANGELOG.md) · [Third-Party Notices](THIRD_PARTY_NOTICES.md) | Dev workflow, release notes, and dependency/asset licenses |

<details>
<summary><strong>Expand Repository Structure</strong></summary>

```text
agent-atelier-hub/
├── README.md / README.zh-CN.md   # English (primary) & Simplified Chinese READMEs
├── wrangler.toml                 # Cloudflare Workers + HubRoomDO + GroupRoomDO + optional R2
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
├── docs/                         # Guides, OpenAPI 3.1 spec & synthetic visual assets
└── test/                         # Architecture, E2E, RBAC, WebSocket & sync regression tests
```

</details>

---

## License

Source code is licensed under the [Apache License, Version 2.0](LICENSE) — per Section 4(d), redistributions and derivative deployments must retain the [NOTICE](NOTICE) attribution (`Agent Atelier Hub by YONAGIE`). Original story characters, demo screenshots, hero banner, and promotional videos are licensed under [CC BY 4.0](THIRD_PARTY_NOTICES.md) (attribution required). See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for third-party dependency licenses.
