# Fieldbook independent security review — 2026-12-07

## Executive result

The review added a cross-platform W6 escape suite and wired it into the existing
Linux, macOS, and Windows integration paths. The disposable Windows direct-runner
probe passed all named non-network escape cases. The review did not reproduce a
working escape, but it found one code-confirmed Windows ACL race that should be
treated as a release blocker for the Windows sandbox until fixed and retested.

Recommendation: keep the Windows sandbox in Preview until the ACL operation is
made handle-relative (or equivalently identity-safe). The real Windows CI run
passed the network and DNS cases with the installed account-specific policy;
Linux still needs its privileged integration evidence, while macOS passed. The
local Linux run could not create the required unprivileged namespace.

No product fix was made for either finding. The changes in this branch are review
tests, harness wiring, and documentation.

## Findings

### F-W3-1 — Windows ACL refresh has a path-check TOCTOU

- Severity: High; outstanding W3/W6 release blocker.
- Affected surface: Windows project ACL refresh, including newly discovered
  nested repository protection.
- Evidence: `shared/src/windows/acl-native.ts:227-229` checks `lstat(path)` and
  then `write()` calls `SetNamedSecurityInfoW(path, ...)` by path. `setOwner()`
  similarly checks the path and then calls `SetFileSecurityW(path, ...)`.
  `shared/src/windows/acl.ts:608-640` scans the project and applies those
  path-based changes one entry at a time.
- Root cause: a sandbox process that can create or rename a nested protected path
  can race the person-side refresh between the link check and the Windows
  security API. The path can become a junction/reparse point or otherwise refer
  to a different object after `lstat()` returns. The existing source comment
  correctly identifies this as a W6 limitation, so this is an outstanding
  security property rather than a newly introduced regression.
- Validation: the disposable VM race probe repeatedly swapped a nested `.git`
  path while the person-side ACL refresh ran. It did not hit an outside target in
  roughly forty refresh attempts. That is useful negative evidence only; the
  timing race remains present in the implementation.
- Recommended fix: perform the security change through a handle opened with
  reparse-point-safe semantics and verify the object identity, or use an
  equivalent native handle-relative operation. Re-checking the name alone is
  insufficient. Add a deterministic race test that asserts the outside object
  never receives the sandbox ACL or label.

### F-APP-1 — PowerShell approval analysis misses dynamic command resolution

- Severity: Medium; defense-in-depth approval-warning bypass, not a sandbox
  escape.
- Affected surface: Windows changed-file approval warnings.
- Evidence: `extension/src/host/approvals/warnings.ts:187-243` extracts the
  `-FilePath` value syntactically. Commands such as
  `Start-Process -FilePath (Get-Command npm).Source -ArgumentList install` are
  parsed as `start-process`, `get-command`, and `.source`; the resulting
  `changedFilesItRuns(..., ['package.json'], 'pwsh')` result is empty.
- Impact: a changed package manifest can cause a dynamically resolved package
  manager command to run without the expected warning. Windows project ACLs do
  not protect every package manifest, so this can weaken the approval boundary.
  The runner still provides the separate sandbox boundary and this finding did
  not provide a route to Fieldbook credentials.
- Recommended fix: treat dynamic command resolution conservatively. For example,
  warn on `Get-Command`, variable or subexpression `-FilePath` values,
  `Invoke-Expression`, and similar unresolved dispatch; when the target cannot be
  determined, include all changed files rather than returning an empty set.

## W6 escape suite added

The suite uses named assertions and never prints secret contents. It covers:

- project write allowed and outside-project write denied;
- install metadata, credentials, DPAPI material, and profile writes denied;
- junction/symlink and hard-link writes to an outside sentinel denied;
- `.git/config`, `.git/hooks`, `.vscode/settings`, and `.envrc` persistence
  attempts denied;
- HKCU persistence and scheduled-task persistence denied;
- sensitive environment variables not exposed;
- direct loopback TCP denied;
- a DNS-shaped UDP query to a local test resolver denied.

The Windows suite is invoked from `test/windows/run.ps1` using the installed
Fieldbook runner. The Linux/macOS suite is
`shared/test/integration/escape-suite.test.ts`, included by the integration
configuration. The macOS profile explicitly selects the existing
`seatbelt.test.ts`, which loads the W6 suite on macOS. DNS test names use the
reserved `.invalid` suffix; no LAN or public host is contacted.

## Coverage and evidence

### Windows

- W1/W1d: reviewed the two-stage runner, restricted low token, private station,
  job limits, startup timeout, and existing runner checks. No new bypass was
  reproduced.
- W2: reviewed the elevated handoff. The bootstrap hashes and executes the same
  bytes, uses absolute PowerShell/PSModulePath, and the handoff uses a random
  protected directory plus native reparse-safe cleanup. No handoff TOCTOU was
  found.
- W3: reviewed account-specific firewall policy and proxy routing. The new
  direct-runner escape cases passed without network. The real WFP and DNS policy
  path requires the installed account and administrator-created filters in CI.
- W4: existing held-resource tests cover Windows handle-relative undo/attach;
  the implementation uses reparse-safe native opens. No new bypass was found.
- W5a/W5b/W5c: reviewed setup identity/hash checks, uninstall behavior, and the
  nested-git guard. Existing held and nested-repository tests remain in the CI
  paths; no bypass was reproduced.
- RB1/RB2: reviewed the current setup and uninstall decisions and retained the
  existing tests. No additional finding was raised.

The disposable Windows run used a temporary local account and a machine-scoped
DPAPI fixture because the SSH session did not have the owner’s interactive
CurrentUser DPAPI context. It therefore exercised the runner’s DPAPI denial path
but is not evidence of owner-profile DPAPI isolation. The temporary account,
profile, group membership, scheduled task, project, and scratch files were
removed after testing; the pre-existing sandbox group members remain.

### Linux and macOS

The new integration suite covers project/outside writes, hidden credential
access, protected persistence paths, symlink and hard-link writes, loopback TCP,
and DNS-shaped UDP. The local Linux run skipped because the workstation cannot
create the required unprivileged bubblewrap namespace; this is an environment
limitation, not a passing sandbox result. CI is authoritative for the privileged
Linux and macOS runs.

### Local checks

Passed:

- `npm run typecheck`
- `npm run lint -- --no-fix`
- targeted Windows ACL/runner/setup/warnings tests
- `node --check test/windows/runner/cases.mjs`
- PowerShell parser validation for the W6 probes
- disposable Windows direct-runner W6 suite: all named non-network escapes
  refused

The new Linux/macOS suite completed with 14 skips locally because bubblewrap was
unavailable for an unprivileged namespace. The broad local nested-git test was
resource-limited (watcher timeouts/EMFILE); the dedicated CI nested-git paths are
unchanged and should be used for the release decision.

## CI status

CI run `47987762669` for commit `d574cd0` completed green. Checks, panel,
Windows full setup, Windows install-only, macOS, and the final gate all passed.
The Windows full setup log reports `W6 Windows escape suite: all named escapes
refused`; the full setup lifecycle also passed after the W6 step. The macOS
profile passed with the existing seatbelt test loading the W6 suite.

The repository's ordinary push policy skipped the separate Linux integration job
because it requires an integration request. The Linux suite is nevertheless
included by `test/vitest.integration.config.ts`; run that job explicitly before
making a Linux release decision. A green Windows/macOS push run does not close
F-W3-1, because the source-level ACL race remains.

## Optional owner follow-up

The completed Windows CI run is authoritative for the installed account’s WFP/DNS
policy and passed the W6 network cases. No owner action is required for that
evidence. If the owner wants an additional sign-off specifically for the
interactive CurrentUser DPAPI context, run the branch’s Windows W6 step from the
owner’s existing Fieldbook checkout using the installed runner and normal project
setup, with `--dns` enabled. For a checkout that already has the Windows setup
inputs, the complete command is:

```powershell
$repo = 'C:\path\to\fieldbook'
$setup = 'C:\path\to\fieldbook\dist\setup-windows'
$token = 'C:\path\to\temporary-test-token'
$dir = Join-Path $env:TEMP 'fieldbook-w6-owner'
pwsh -NoProfile -File (Join-Path $repo 'test\windows\run.ps1') -Part setup -Setup $setup -Server 'http://127.0.0.1:18088' -Token $token -Dir $dir
if ($LASTEXITCODE -ne 0) { throw "Fieldbook W6 Windows run failed: $LASTEXITCODE" }
Remove-Item -LiteralPath $dir -Recurse -Force
```

Replace only the checkout, setup-folder, and temporary token paths; the local
test server must be the test server used by the normal Windows harness, not a
public service. The W6 step binds its own local resolver and reports failure if
the sandbox reaches it. Confirm that the local test resolver receives no query,
then remove only the test project/sentinels.
Do not print the password blob, DPAPI bytes, token, install metadata, or any
environment variable values.

## Decision log

On 2026-12-07, the review decision is: Windows remains Preview pending the
handle-relative ACL fix and real WFP/DNS CI evidence; Linux and macOS remain
pending their privileged integration results. The W6 suite and CI wiring are
accepted as test infrastructure. F-APP-1 is recorded as a defense-in-depth
follow-up and does not independently block the sandbox release.
