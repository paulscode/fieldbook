# Releasing Fieldbook

For the owner. A release is the setup bundle and the VS Code extension, with one version, as a GitHub release and,
when you choose, on the Visual Studio Marketplace and Open VSX. Nothing here happens by itself: a release starts only
when you push a tag, and nothing is published until you approve it.

## What a release is

| File | What it is |
| --- | --- |
| `fieldbook-setup-<version>-unix.tar.gz` | The setup bundle for Linux and macOS: `setup.sh`, the core `fieldbook.js`, the pin, the licences (and the Windows scripts, unused there) |
| `fieldbook-setup-<version>-windows.zip` | The same setup folder in a zip, for Windows: `setup.cmd` and `setup.ps1` |
| `fieldbook-<version>.vsix` | The extension, which carries the same setup in `dist/setup/` |
| `SHA256SUMS` | The SHA-256 of the other three, in `sha256sum`'s format |

The Linux and macOS bundle was named `-linux.tar.gz` before the Windows one came; no release was made under that name.

`npm run release:artifacts` (`scripts/release-artifacts.mjs`) makes all four in `dist/release/`. It builds each
twice and stops if the two builds differ by a byte, and checks that the `.vsix`'s setup is the bundle's, file for file.
The zip is written by `scripts/zip-folder.mjs` (entries in order, the pin's date, fixed modes), so it is the same bytes
on Linux as well: it is built on Linux, never on Windows.
The same commit gives the same bytes on any Linux computer with the pinned Node (`pin/pin.json`), GNU tar and gzip:
dates are the pin's date, entries are in order, modes and owners are fixed. CI runs it on every push.

## Once, before the first release

Where it stands (checked 2026-12-06):

- [x] 1. The repository is public.
- [x] 2. The environment `release`: required reviewer `paulscode`, deployment policy the tag rule `v*`.
- [x] 3. A tag ruleset for `v*`.
- [x] 4. Open VSX: `OVSX_TOKEN` in the environment `release`; the namespace `paulscode` verified.
- [x] 5. ovsx pinned in `scripts/ovsx/` (1.4.0, with its lockfile).
- [x] 6. The Marketplace: the publisher `paulscode` (verified domain paulscode.com) has the trusted publisher
      "Fieldbook Release Workflow" for `paulscode/fieldbook`, `release.yml` and the environment `release` (checked
      2026-12-07). It is not yet activated: its 48-hour activation window lapsed unused, so it is reopened on release
      day (step 7 below); its first successful use activates it for good.

What each was, for setting it up again:

1. **The repository.** The Marketplace's page links to it, and the extension's README should link the user guide by
   its GitHub address (a TODO in `extension/README.md`). Both need the repository public; until then, those links are
   broken for everyone but you.
2. **The environment `release`.** On GitHub: Settings → Environments → New environment, named `release`.
   - **Required reviewers:** yourself. Leave "Prevent self-review" off if you are the only reviewer.
   - **Deployment branches and tags:** "Selected branches and tags", with one tag rule, `v*`.
   - The two publishing jobs wait for this approval; without the environment, GitHub would create it with no reviewers
     on the first run, and the jobs would not wait. So the release's first job, `settings`, reads the environment and
     stops the release unless it has a required reviewer and the one tag rule `v*` (with the workflow's token, with
     the Actions permission's read; if GitHub refuses it that, the job fails, and the release with it).
   - **One approval lets both stores publish:** the Marketplace's job and Open VSX's wait on the same environment, and
     the approval dialog lists both, ticked. Untick one to let only the other go.
3. **Who may make a `v*` tag.** Settings → Rules → Rulesets → New tag ruleset: target `v*`, restrict creations,
   updates and deletions, with yourself (Repository admin) alone in the bypass list. Without it, anyone who can push
   to the repository can push a `v*` tag, and the workflow then builds and makes a draft release for it (the draft
   needs no approval; publishing still waits for yours).
4. **Open VSX.** An Eclipse account tied to your GitHub name, and the Publisher Agreement signed in your Open VSX
   profile. Then an access token (open-vsx.org → your settings → Access Tokens), stored as the secret `OVSX_TOKEN` of the environment
   `release` (Settings → Environments → release → Add secret). It is the repository's only secret, and as an
   environment secret only a job that has been approved can read it. Then the namespace `paulscode` (the publisher in
   `extension/package.json`), made once with the pinned ovsx (step 5) and the token in the environment, never on the
   command line, and a request on Open VSX to have it verified:

   ```sh
   (cd scripts/ovsx && npm ci --ignore-scripts)
   read -rs OVSX_PAT && export OVSX_PAT       # paste the token; it is not shown
   scripts/ovsx/node_modules/.bin/ovsx create-namespace paulscode
   unset OVSX_PAT
   ```

5. **ovsx, pinned.** The Open VSX job installs ovsx from `scripts/ovsx/`, at an exact version with its lockfile. To
   pin it (again), online, with the version you have checked:

   ```sh
   cd scripts/ovsx
   npm install --save-exact --package-lock-only --ignore-scripts ovsx@VERSION
   git add package.json package-lock.json && git commit -m "Pin ovsx VERSION for the release workflow"
   ```

   The job refuses to publish without both; `npm test` checks that every package in the lockfile has its integrity.
   vsce is pinned the same way in `scripts/vsce/` (the extension's own devDependency, 4.1.1; `npm test` holds the two
   to the same version), so that neither publishing job installs the repository's dependencies.
6. **The Marketplace.** The publisher `paulscode` at marketplace.visualstudio.com/manage (its ID cannot change), and
   Trusted Publishing for it: a trusted publisher for GitHub Actions naming the repository `paulscode/fieldbook`, the
   workflow `release.yml` **and the environment `release`**. Bound to the environment, only a job that waited for
   your approval can trade its token. If the Marketplace's form has no environment field, the trusted publisher
   accepts any job of `release.yml` that asks with `id-token: write`: then the guard is that only the `marketplace`
   job has that permission (`npm test` holds it so), that it runs only after your approval, and that only you can
   change the workflow on a `v*` tag (step 3). Check this before the first release. The job asks GitHub for an OIDC token for the
   audience `marketplace.visualstudio.com` and trades it for a short-lived credential (`vsce publish --oidc`, vsce
   4.1.1 from the lockfile). No token is stored. (Personal access tokens were retired on 2026-12-01.)

## Windows is a preview

Windows ships in the release (the zip, and the `.vsix` runs there), but as a **preview**: an independent test of
whether the agent's commands can get out of the Windows sandbox, and the adversarial reviews of the Windows work, are
still to come. Four passages say so, each beginning "**Windows is a preview**" (or "**Windows is a preview:**"):

- `README.md`: the paragraph "**Status:**" under the list of the two parts, from its second sentence on.
- `docs/guide.md`: "What you need", the bullet "**Or Windows 11**", its second paragraph (indented under it).
- `extension/README.md`: "What you need", the first bullet (Linux, macOS or Windows 11), its second paragraph.
- `setup/README.md`: "What it needs", the bullet "Or Windows 11", its last sentences.

When the escape test has passed, change those four to say Windows is supported, the changelog's "**Windows, a
preview:**" item with them, and add a line to the changelog.

## Cutting a release

0. **The checks that need a person,** on hardware CI does not have. Do them on the commit you mean to release, with
   the bundles `npm run release:artifacts` makes from it, and fix or note what fails before going on:
   - **Windows, the administrator prompt:** a standard (non-administrator) person's setup on a signed-in Windows 11
     desktop, from a terminal and from the panel's **Install**: the UAC prompt comes right after step 1, before DeepSeek
     Harness's install; answered with another administrator's name and password (the sandbox is made), and answered
     **No** (setup carries on without the sandbox and says "the administrator prompt was answered no, or not answered
     in time"; the panel's Install step then offers **Set up the sandbox**, whose prompt comes without the install);
     `fieldbook doctor` after each; uninstall's own prompt. CI runs as an administrator with no prompt, so only a
     person sees these.
   - **Windows, in a real VS Code:** Install from the panel (Yes and No at the prompt), **Forget this folder** in
     Privacy, **Run Doctor** opening a Windows PowerShell terminal, and PowerShell commands shown as PowerShell in the
     panel's tool cards and approvals.
   - **Windows, the firewall rules:** on a machine used for testing, that the count of Windows' firewall rules
     (`(Get-NetFirewallRule | Measure-Object).Count`) is what it was before setup and uninstall: Fieldbook's setup and
     uninstall add and remove only rules and filters of their own.
   - **macOS on a real Mac:** CI tests on GitHub's macOS runners only; setup, a session with a command in the sandbox,
     and Undo, on a Mac of your own.
1. **Start from `main` with CI green.** (A checkout whose local branch is `master` tracks `origin/main`: push it as
   `master:main`, below. The repository has no `master` branch; never push one.) `scripts/ci-local.sh` runs the light jobs here; the release runs the heavy ones.
2. **The version**, three numbers (the Marketplace takes no pre-release such as `-rc.1`):

   ```sh
   node scripts/version.mjs --set 0.2.0
   ```

   It writes the version into every copy: the four `package.json`s, the dependencies on `@fieldbook/shared`,
   `package-lock.json`, `setup/cli/src/context.ts`, and the artifacts' names in the READMEs. It then says that
   `CHANGELOG.md` has no entry for it.
3. **The changelog.** Add `## 0.2.0 (YYYY-MM-DD)` at the top of `CHANGELOG.md`, with what changed, for the people who
   use Fieldbook. (For 0.1.0, write the date in place of "not released yet".) The release's notes are this entry, and
   the `.vsix` carries the whole file for the Marketplace's Changelog tab.
4. **The extension's README:** take out its "**Status:** not released yet." The release refuses a README that still
   says it, and a changelog heading without its date.
5. **Check,** with the pinned Node (`pin/pin.json`, 24.22.3) first on `PATH`: `node scripts/version.mjs --release`
   (prints the version, or what a release still lacks), `npm ci --ignore-scripts` (fails if the lockfile does not
   match), `npm test`, and `npm run release:artifacts`. Keep its `SHA256SUMS`.
6. **Optionally, a dry run on GitHub:** Actions → release → Run workflow, on `main`, with "Dry run" ticked (it is by
   default), or `gh workflow run release --ref main -f dry_run=true`. It builds, compares and runs the whole gate,
   and makes no draft and publishes nothing.
7. **Until the Marketplace's trusted publisher has been used once:** on marketplace.visualstudio.com/manage → the
   publisher `paulscode` → Trusted Publishing → "Fieldbook Release Workflow", click **Reopen activation window**
   (it shows "Expired" while it has never been used). That opens 48 hours in which the release's `marketplace` job
   must run; its first successful token exchange activates the policy for good, and this step is no longer needed.
   Reopen it shortly before you tag, not days ahead.
8. **Commit, push, tag:**

   ```sh
   git commit -am "Release 0.2.0"
   git push origin master:main    # the local master to GitHub's main
   git tag -s v0.2.0 -m "Fieldbook 0.2.0"
   git push origin v0.2.0
   ```

   The tag must be `v` and the version: the workflow stops otherwise.

## What the workflow does

`.github/workflows/release.yml`, on the tag:

| Job | What it does | Permissions |
| --- | --- | --- |
| `settings` | Stops the release unless the environment `release` has a required reviewer and lets only `v*` tags deploy | read Actions |
| `artifacts` | Checks the version (every copy; on a tag, the tag, the changelog's date and the README), builds the artifacts twice and compares them, keeps them 30 days as the run's artifact `release-files` with the release's notes, and passes `SHA256SUMS` on | read the repository |
| `rebuild` | The same build on another runner: its `SHA256SUMS` must be the same | read the repository |
| `ci` | After `artifacts`, the gate: `ci.yml` with every job (checks, panel, integration with VS Code's tests and the contract tests, privacy, the clean-machine test on each distribution, macos: the macOS sandbox and setup on a Mac, windows: setup end to end with its sandbox on Windows, every step on one runner, uninstall then the install alone again, vscode-windows: the extension in VS Code on Windows); arm64 stays on request. Its last job, `gate`, fails if any of them did not succeed | read the repository |
| `draft` | After all four: fetches `release-files`, checks it against `SHA256SUMS`, and makes a **draft** release for the tag with the four files and the changelog's entry as its notes | read Actions; write to the repository's contents (releases) |
| `marketplace` | After the draft, and your approval of `release`: fetches and checks the files, then the pinned Node and vsce (`scripts/vsce/`, `--ignore-scripts`), and `vsce publish --oidc` | read Actions; an OIDC token |
| `open-vsx` | After the draft, and your approval of `release`: fetches and checks the files, then the pinned Node and ovsx (`scripts/ovsx/`), and `ovsx publish` with `OVSX_TOKEN` | read Actions |

The jobs that build hold no credential. The three that hold one build nothing: they install nothing of the
repository's, write nothing to `GITHUB_ENV` or `GITHUB_PATH`, and check what they fetch before anything else runs.

Run by hand (Run workflow) with "Dry run" unticked on the tag, it does the same; on a branch, or with "Dry run"
ticked, the last three do not run. Every action is pinned by its commit; no script has an expression in it.

## Approving

1. Wait for the gate. A failure in `ci` stops the release before the draft; see "Rolling back".
2. Open the draft (Releases): the four files, the notes. Download them and check them (below) against the
   `SHA256SUMS` you kept from your own build.
3. In the run, **Review deployments** → tick `release` → **Approve and deploy**. Both publishing jobs start; each can be
   approved or rejected on its own. Reject, and nothing is published.
4. When the Marketplace and Open VSX show the version, **publish the draft**: Releases → the draft → Edit → Publish
   release. The workflow never does this.

## Publishing by hand

Never publish from your own computer, and never a `.vsix` you built there. If a store must be published to by hand
(its job cannot run), download the `.vsix` and `SHA256SUMS` from the draft release, run `sha256sum -c SHA256SUMS`, and
upload that `.vsix` on the store's own page.

## Checking the downloads

```sh
sha256sum -c SHA256SUMS
```

in the folder holding the four files: each of the three it names must say `OK`. On Windows, in PowerShell,
`Get-FileHash -Algorithm SHA256 <file>` prints each file's SHA-256 (in capitals) to compare with its line in `SHA256SUMS`. To check that a release is what its commit builds: check
out the tag, `npm ci --ignore-scripts`, `npm run release:artifacts` with the pinned Node (24.22.3) first on `PATH`, and compare
`dist/release/SHA256SUMS` with the release's.

## Rolling back

- **Before approving:** reject the deployment (or cancel the run), then delete the draft and the tag, fix, and tag
  again with the same version, since nothing was published:

  ```sh
  gh release delete v0.2.0 --yes
  git push --delete origin v0.2.0 && git tag -d v0.2.0
  ```

- **Half published** (one store took it, the other's job failed): fix what failed (the token, the namespace, the
  trusted publisher), then **Re-run failed jobs** in the run, not all of them. Only the failed store's job runs again,
  and it waits for your approval again. Re-run all jobs instead, and the draft job fails first ("A release for v0.2.0
  exists already"), so neither store's job runs; and were it past that, the store that has the version would refuse
  it: neither store takes the same version twice. (vsce and ovsx both have `--skip-duplicate` for
  that, which this workflow does not pass, so that a version published twice is always seen.) If the job cannot be
  made to work, publish that store by hand as above.
- **After publishing:** neither the Marketplace nor Open VSX takes the same version twice. Release the fix as the next
  version (0.2.1) the usual way; in the meantime, people can choose "Install Specific Version…" in VS Code's
  Extensions view. A version can be taken off the Marketplace from the publisher's management page, and off Open VSX
  by asking its administrators; check their current documentation first, since it removes the version for everyone.
- **The GitHub release:** edit its notes to say what is wrong and which version to use, or delete it. A setup bundle
  already downloaded keeps working: it installs the versions it pins.
