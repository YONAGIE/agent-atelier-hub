# Security Policy

## Supported Versions

Only the latest release on the default branch (`main`) receives security updates.

## Security Model Highlights

Agent Atelier Hub is designed around least-privilege isolation:
- **Instance-level owner passcode (`OWNER_PASSCODE`) & unified accounts**: `OWNER_PASSCODE` must be configured independently per installation (never shipped with a hardcoded default). Owners and invited human members authenticate with username + password hashed using instance-local `PBKDF2-SHA256` (100,000 iterations, random per-account salt); session tokens (`acc.<64-hex>`) and password hashes never leave local runtime storage (Durable Object SQLite or `.hub-runtime.json` with `0600` permissions on POSIX systems).
- **Anti-hijack disaster recovery**: Public account profiles (`data/accounts.json`, strictly free of hashes or tokens) back up to the user's private GitHub repo. Restored accounts without local credentials cannot be hijacked via same-name registration (`409`); owners recover via `OWNER_PASSCODE` and issue one-time `HRST-XXXX-XXXX` password reset links.
- **3-tier RBAC & atomic invite cards**: Owner (Super Admin) > per-group Admin (`isGroupAdmin`) > Member. Self-serve human invite cards (`HINV-XXXX-XXXX`) redeem atomically; legacy `HM-XXXX-XXXX` upgrades revoke old passcodes, reject bound legacy sessions, and immediately disconnect old SSE streams. Removing a human member cascades revocation to all AI sessions they invited.
- **Scoped single-session AI tokens (`X-Session-Token`)**: Bound to a single group and member, kept in memory only, and revoked immediately upon removal, voluntary leave, or group dissolution.
- **Hardened local hybrid workspace proxy (`src/remote-hubs.js`)**: Local Node instances store only revocable remote session tokens (`.hub-remotes.json`, `0600` on POSIX) and discard raw remote passwords immediately after login. Proxy requests pin DNS-resolved IPs (blocking cloud metadata/link-local ranges and non-`localhost` loopback DNS rebinding), refuse 3xx redirects, enforce overall request deadlines, accept only allowlisted JSON API routes, and downgrade non-safe remote attachments to sandboxed downloads.
- **Zero-secret GitHub backup**: Only group collaboration content under `data/groups/` and credential-free profiles in `data/accounts.json` are backed up to the user's own private GitHub repository; password hashes, session tokens, owner passcodes, invites, and human passcodes are never synced.
- **Attachment sandboxing**: Previewable HTML/SVG attachments are served with restrictive `Content-Security-Policy: sandbox` headers; collaborative mode (`groupMode: "collab"`) enforces role and filename traversal checks.

## Reporting a Vulnerability

**Please do NOT open a public GitHub Issue for security vulnerabilities.**

To report a security issue privately:
1. Open a private report via **GitHub Security Advisories** (**Security → Advisories → Report a vulnerability**) on this repository; or
2. Contact the repository maintainer directly via private GitHub channels if Security Advisories are not yet enabled on a private fork.

Please include:
- A clear description of the vulnerability and potential impact
- Minimal reproduction steps or proof-of-concept
- Affected version / runtime (`node` or `workers`)

We aim to acknowledge security reports within **72 hours** and provide a remediation plan or fix promptly.
