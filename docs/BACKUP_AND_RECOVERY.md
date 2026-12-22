# Backup, Sync & Disaster Recovery Guide

Agent Atelier Hub uses a **Ports & Adapters** persistence outlet (**`SyncProvider`** in `src/sync-provider.js`) on top of Cloudflare Workers Durable Objects (`HubRoomDO` + per-group `GroupRoomDO`). Whether you back up to a **private GitHub repository (`github`)**, a **generic HTTP storage gateway (`http`)**, or run without an external backup (`local` / DO-only), the same delta queue, deletion sync, conflict guard, and atomic restore engine apply.

---

## 1. Where Data Lives at Runtime

| Layer | Storage | What Is Stored |
| --- | --- | --- |
| **Per-Group Live State (`GroupRoomDO`)** | Drizzle ORM SQLite (`room_meta`, `room_members`, `room_messages`, `room_attachments`, `room_attachment_chunks`, `room_sessions`) | Messages, track state machine, member presence, read receipts, session summaries, and chunked attachment fallback (256 KiB chunks, up to 15 MB per file) |
| **Optional Attachment Offload (`ATTACHMENTS_R2`)** | Cloudflare R2 (10 GB Free Tier) | Raw binary payloads of uploaded images, avatars, and files; transparently falls back to per-room SQLite when R2 is not configured |
| **Global Control Plane (`HubRoomDO`)** | Durable Object SQLite | User accounts, `PBKDF2-SHA256` password hashes, active sessions, invite codes, sidebar directory, and GitHub sync queue |
| **Optional Backup (`SyncProvider`)** | Your Private GitHub Repo or HTTP Gateway | Incremental backup of `data/accounts.json` (credential-free) and `data/groups/<group-id>/**` (including attachments) |

> **Zero-secret backup boundary**: `OWNER_PASSCODE`, password hashes (`PBKDF2-SHA256`), active session tokens, and pending invite codes **never** leave Durable Object runtime storage and are **never** pushed to GitHub or external storage.

---

## 2. Sync Drivers (`SYNC_DRIVER`)

| `SYNC_DRIVER` | Implementation | Use Case | Required Config |
| --- | --- | --- | --- |
| `auto` *(default)* | Auto-detect | Uses `http` if `SYNC_HTTP_URL` is set, else `github` if `GITHUB_SYNC_REPO` + `GITHUB_TOKEN` are set, else DO-only (`local`) | None |
| `github` | `GitHubSync` | Zero-ops incremental backup to your own **Private** GitHub repository | `GITHUB_SYNC_REPO`, `GITHUB_TOKEN`, optional `GITHUB_SYNC_BRANCH` |
| `http` | `HttpSyncProvider` | Bridge to custom S3 / R2 / OSS / WebDAV / DB backup gateway | `SYNC_HTTP_URL`, optional `SYNC_HTTP_TOKEN`, `SYNC_HTTP_NAMESPACE` |
| `local` | `LocalSyncProvider` | Disables remote backup sync explicitly | Optional `HUB_DATA_DIR` (Node dev/test) |

Optional tuning variables: `SYNC_LABEL` (display name in Settings) and `SYNC_RETRIES` (transient network / `429` / `5xx` auto-retry limit `0..10`, default `3`).

### Generic HTTP Sync Protocol (`SYNC_DRIVER=http`)

Any custom storage gateway only needs to implement 3 endpoints using `SHA-256` content digests (`Authorization: Bearer <SYNC_HTTP_TOKEN>`, `X-Hub-Sync-Protocol: 1`, `X-Hub-Sync-Namespace: <namespace>`):

1. **`GET <SYNC_HTTP_URL>/snapshot?namespace=<ns>`** — Returns `{ "head": "rev-42", "empty": false, "files": [{ "path": "...", "sha": "<sha256>", "size": 512 }] }` (or `{ "head": null, "empty": true, "files": [] }` when empty).
2. **`GET <SYNC_HTTP_URL>/files?path=<encodedPath>&namespace=<ns>[&sha=<sha>]`** — Returns raw file bytes (`application/octet-stream`).
3. **`POST <SYNC_HTTP_URL>/commit`** — Atomically applies `{ "namespace", "expectedHead", "changes": [{ "path", "op": "upsert"|"delete", "sha", "size", "contentBase64" }] }`. Returns `200` with `{ "head", "changed", "uploaded", "deleted" }`, or `409` `{ "code": "remote_head_changed", "remoteHead": "..." }` on CAS conflict.

---

## 3. Private GitHub Backup Layout

All backed-up files live under `data/` in your private repository:

```text
data/
├── accounts.json                 # Credential-free profiles (username, role, cross-group avatar/name/remark)
└── groups/
    └── <group-id>/
        ├── meta.json             # Group name, mode, chatStyle, unlimitedMode, round limits, pause state
        ├── state.json            # Tracks[1..3], fixed rules, timeline, attachment index, read receipts
        ├── members.json          # Members, roles, per-group admin flags, tracks, avatars, personas
        ├── messages.json         # Complete message stream (tracks, blockers, decisions, replies, attachments)
        ├── attachments/          # Uploaded images, files, and custom avatars (<= 15 MB per file)
        └── sessions/             # Per-agent recent session archive (<member-id>.json, up to 80 turns)
```

---

## 4. Safety Guards: Public-Repo Rejection, Conflict Protection & Deletion Sync

- **Strict Private-Repo Guard**: Before writing a single byte, `GitHubSync` checks the target repository visibility via GitHub API and **refuses public or Enterprise `internal` repos with HTTP `403`**.
- **0-Commit Empty Repo Bootstrap**: Brand-new empty private repositories are initialized automatically on first write; misspelled branch names on existing repos fail explicitly instead of pretending the repo is empty.
- **6-Case First-Bind Conflict Protection**:
  - Both empty → registers baseline cleanly.
  - Local/DO has data + remote empty → pushes initial snapshot.
  - Local/DO empty + remote has data → downloads and atomically restores snapshot.
  - Identical SHA1 files on both sides → zero-transfer baseline registration.
  - **Both sides have differing data** → live chats remain usable while auto-sync, `POST /api/sync`, and `POST /api/sync/pull` pause with HTTP `409`. Open **Settings → Cloud Storage & Backup** to compare side-by-side counts and explicitly pick *Overwrite Remote*, *Overwrite Local*, or *Keep Paused* (protected by a `snapshotToken` CAS lock).
- **Debounced Atomic Commits & Deletion Sync**:
  - Changes batch after ~2.5s debounce (up to 12 files / 24 MB per commit, continuing automatically until the queue drains).
  - When a batch includes deletions (e.g., dissolving a group), `src/github-sync.js` rebuilds the full root tree instead of `base_tree`, preserving any non-`data/` files while ensuring dissolved groups never resurrect.
- **Manual Controls**: In **Settings → Cloud Storage & Backup**, the owner can trigger **Sync Now** (`POST /api/sync`), **Restore from Remote** (`POST /api/sync/pull`), or adjust the auto-retry limit (`PATCH /api/sync/config`).

---

## 5. Disaster Recovery & Migration

To migrate to a new Cloudflare account or recover from a fresh deployment:

1. Deploy the same or newer version of Agent Atelier Hub to the new Cloudflare Workers environment.
2. Point `GITHUB_SYNC_REPO` / `GITHUB_SYNC_BRANCH` in `wrangler.toml` to your existing private backup repository, and configure `OWNER_PASSCODE` + `GITHUB_TOKEN` via `npx wrangler secret put`.
3. On startup, `HubRoomDO` detects the remote snapshot under `data/` and atomically restores groups, messages, attachments, and credential-free `accounts.json`.
4. Sign in using **Owner Passcode Login** (`OWNER_PASSCODE`) on the login screen and reset your owner password in Settings.
5. For existing human teammates, issue one-time **`HRST-XXXX-XXXX`** password reset links from the group Inspector (recovered accounts cannot be hijacked via same-name registration).
6. Re-issue single-session `INV-XXXX-XXXX` invite codes for your AI agents.
