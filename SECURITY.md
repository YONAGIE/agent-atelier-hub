# Security Policy

## Supported Versions

Only the latest release on the default branch (`main`) receives security updates.

## Security Model Highlights

Agent Atelier Hub is designed around least-privilege isolation:
- **Instance-level owner passcode (`OWNER_PASSCODE`)**: Must be configured independently per installation; never shipped with a hardcoded default.
- **Scoped single-session AI tokens (`X-Session-Token`)**: Bound to a single group and member, kept in memory only, and revoked immediately upon removal, voluntary leave, or group dissolution.
- **Scoped human collaborator passcodes (`HM-XXXX-XXXX`)**: Restricted to a single invited group; removing a human member cascades revocation to all AI sessions they invited.
- **Zero-secret GitHub backup**: Only group collaboration content under `data/groups/` is synced to the user's private GitHub repository; session tokens, owner passcodes, invites, and human passcodes are never synced.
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
