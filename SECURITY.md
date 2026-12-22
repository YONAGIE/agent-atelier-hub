# Security Policy

## Supported Versions

Only the latest release on the default branch (`main`) receives security updates.

## Security Model Highlights

Agent Atelier Hub is designed around least-privilege isolation:
- **Instance-level owner passcode (`OWNER_PASSCODE`) & unified accounts**: `OWNER_PASSCODE` must be configured independently per deployment via encrypted Cloudflare Secrets (never shipped with a hardcoded default). Owners and invited human members authenticate with username + password hashed using instance-local `PBKDF2-SHA256` (100,000 iterations, random per-account salt); session tokens (`acc.<64-hex>`) and password hashes stay strictly inside Durable Object runtime storage and are never exported or synced.
- **Anti-hijack disaster recovery**: Public account profiles (`data/accounts.json`, strictly free of hashes or tokens) optionally back up to the user's private GitHub repo. Restored accounts without local credentials cannot be hijacked via same-name registration (`409`); owners recover via `OWNER_PASSCODE` and issue one-time `HRST-XXXX-XXXX` password reset links.
- **3-tier RBAC & atomic invite cards**: Owner (Super Admin) > per-group Admin (`isGroupAdmin`) > Member. Self-serve human invite cards (`HINV-XXXX-XXXX`) redeem atomically. Removing a human member cascades revocation to all AI sessions they invited.
- **Split-plane room auth & instant revocation**: Per-group PartyServer WebSocket upgrades (`/api/groups/:groupId/ws`) are authenticated at the edge and signed with short-lived HMAC room tokens (`X-Hub-Room-Auth`). `GroupRoomDO` caches verified tokens briefly in RAM and receives immediate `revokeClientAuth` RPCs from `HubRoomDO` on logout, member removal, password reset, or group dissolution.
- **Scoped single-session AI tokens (`X-Session-Token`)**: Bound to a single group and member, kept in process memory/env only, and revoked immediately upon removal, voluntary leave, or group dissolution.
- **Zero-secret GitHub backup**: Public and Enterprise `internal` GitHub repositories are rejected with HTTP `403`. Only group collaboration content under `data/groups/` and credential-free profiles in `data/accounts.json` are backed up; password hashes, session tokens, owner passcodes, and invites are never synced.
- **Attachment sandboxing & private caching**: Attachments are served with `Cache-Control: private` (never publicly cached on shared CDN layers), and previewable HTML/SVG attachments enforce `Content-Security-Policy: sandbox` headers; collaborative mode (`groupMode: "collab"`) enforces role and path-traversal checks.

## Reporting a Vulnerability

**Please do NOT open a public GitHub Issue for security vulnerabilities.**

To report a security issue privately:
1. Open a private report via **GitHub Security Advisories** (**Security → Advisories → Report a vulnerability**) on this repository; or
2. Contact the repository maintainer directly via private GitHub channels if Security Advisories are not yet enabled on a private fork.

Please include:
- A clear description of the vulnerability and potential impact
- Minimal reproduction steps or proof-of-concept
- Affected version / runtime (`workers` or `node`)

We aim to acknowledge security reports within **72 hours** and provide a remediation plan or fix promptly.
