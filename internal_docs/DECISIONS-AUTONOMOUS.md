# Autonomous decisions log

## Security review — 2026-12-07

- Added the cross-platform W6 escape suite to the existing integration and
  Windows end-to-end paths. It tests filesystem escapes, persistence, sensitive
  environment exposure, direct loopback access, and DNS-shaped traffic without
  printing secrets or contacting a LAN/public host.
- Kept product code unchanged. The review found an outstanding Windows ACL
  path-check TOCTOU (F-W3-1), rated High and release-blocking for the Windows
  Preview sandbox. A disposable VM race attempt did not reproduce an outside
  write, but the source-level race remains.
- Recorded a separate Medium approval-warning parser gap (F-APP-1) for dynamic
  PowerShell command resolution. It is defense-in-depth and not a sandbox escape.
- Used a disposable Windows account and machine-scoped DPAPI fixture only for
  runner-path testing because the SSH session lacked the owner’s interactive
  CurrentUser DPAPI context. Removed that account, profile, group membership,
  task, project, and scratch data after the run.
- Required real Windows CI WFP/DNS evidence and privileged Linux/macOS CI
  evidence before treating the review as complete. The detailed report is
  `internal_docs/SECURITY-REVIEW-2026-12-07.md`.
- CI run `47987762669` passed checks, Windows full setup and install-only,
  macOS, panel, and the gate. Windows reported all named W6 escapes refused.
- Explicit integration run `47991837848` then passed the Linux integration job;
  the ordinary push-policy skip is therefore covered by the requested dispatch.
