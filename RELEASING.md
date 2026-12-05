# Releasing Fieldbook

For the owner. A release is the setup bundle and the VS Code extension, with one version, as a GitHub release and,
when you choose, on the Visual Studio Marketplace and Open VSX. Nothing here happens by itself: a release starts only
when you push a tag, and nothing is published until you approve it.

## What a release is

| File | What it is |
| --- | --- |
| `fieldbook-setup-<version>-linux.tar.gz` | The setup bundle: `setup.sh`, the core `fieldbook.js`, the pin, the licences |
| `fieldbook-<version>.vsix` | The extension, which carries the same setup in `dist/setup/` |
| `SHA256SUMS` | The SHA-256 of both, in `sha256sum`'s format |

`npm run release:artifacts` (`scripts/release-artifacts.mjs`) makes all three in `dist/release/`. It builds each
twice and stops if the two builds differ by a byte, and checks that the `.vsix`'s setup is the bundle's, file for file.
The same commit gives the same bytes on any Linux computer with the pinned Node (`pin/pin.json`), GNU tar and gzip:
dates are the pin's date, entries are in order, modes and owners are fixed. CI runs it on every push.

## Once, before the first release

1. **The repository.** The Marketplace's page links to it, and the extension's README should link the user guide by
   its GitHub address (a TODO in `extension/README.md`). Both need the repository public; until then, those links are
   broken for everyone but you.
2. **The environment `release`.** On GitHub: Settings → Environments → New environment, named `release`.
   - **Required reviewers:** yourself. Leave "Prevent self-review" off if you are the only reviewer.
   - **Deployment branches and tags:** "Selected branches and tags", with one tag rule, `v*`.
   - The two publishing jobs wait for this approval; without the environment, GitHub creates it with no reviewers on
     the first run, and the jobs would not wait. Make it first.
3. **Open VSX.** An Eclipse account tied to your GitHub name, the Publisher Agreement signed in your Open VSX profile,
   the namespace `paulscode` (the publisher in `extension/package.json`), and a request to have it verified. Then an
   access token (open-vsx.org → your settings → Access Tokens), stored as the secret `OVSX_TOKEN` of the environment
   `release` (Settings → Environments → release → Add secret). It is the repository's only secret, and as an
   environment secret only a job that has been approved can read it.
4. **ovsx, pinned.** The Open VSX job installs ovsx from `scripts/ovsx/`, which has no version yet (it was prepared
   offline). Once, online, with the version you have checked:

   ```sh
   cd scripts/ovsx
   npm install --save-exact --package-lock-only --ignore-scripts ovsx@VERSION
   git add package.json package-lock.json && git commit -m "Pin ovsx VERSION for the release workflow"
   ```

   The job refuses to publish without both; `npm test` checks that every package in the lockfile has its integrity.
5. **The Marketplace.** The publisher `paulscode` at marketplace.visualstudio.com/manage (its ID cannot change), and
   Trusted Publishing for it: a trusted publisher for GitHub Actions naming the repository `paulscode/fieldbook`, the
   workflow `release.yml` and, if it asks, the environment `release`. The job asks GitHub for an OIDC token for the
   audience `marketplace.visualstudio.com` and trades it for a short-lived credential (`vsce publish --oidc`, vsce
   4.1.1 from the lockfile). No token is stored. (Personal access tokens were retired on 2026-12-01.)

## Cutting a release

1. **Start from master with CI green.** `scripts/ci-local.sh` runs the light jobs here; the release runs the heavy ones.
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
4. **Check:** `node scripts/version.mjs` (prints the version, or what disagrees), `npm ci --ignore-scripts` (fails if
   the lockfile does not match), `npm test`, and `npm run release:artifacts`. Keep its `SHA256SUMS`.
5. **Optionally, a dry run on GitHub:** Actions → release → Run workflow, on master, with "Dry run" ticked (it is by
   default), or `gh workflow run release --ref master -f dry_run=true`. It builds, compares and runs the whole gate,
   and makes no draft and publishes nothing.
6. **Commit, push, tag:**

   ```sh
   git commit -am "Release 0.2.0"
   git push origin master
   git tag -s v0.2.0 -m "Fieldbook 0.2.0"
   git push origin v0.2.0
   ```

   The tag must be `v` and the version: the workflow stops otherwise.

## What the workflow does

`.github/workflows/release.yml`, on the tag:

| Job | What it does | Permissions |
| --- | --- | --- |
| `artifacts` | Checks the version (every copy, the changelog, the tag), builds the artifacts twice and compares them, keeps them 30 days as the run's artifact, and passes `SHA256SUMS` on | read the repository |
| `ci` | The gate: `ci.yml` with every job (checks, panel, integration with VS Code's tests and the contract tests, privacy, the clean-machine test on each distribution); arm64 stays on request | read the repository |
| `draft` | After both: builds the artifacts again, checks them against `SHA256SUMS`, and makes a **draft** release for the tag with the three files and the changelog's entry as its notes | write to the repository's contents (releases) |
| `marketplace` | After the draft, and your approval of `release`: builds the `.vsix` again, checks it, `vsce publish --oidc` | read; an OIDC token |
| `open-vsx` | After the draft, and your approval of `release`: installs the pinned ovsx, builds the `.vsix` again, checks it, `ovsx publish` with `OVSX_TOKEN` | read |

Run by hand (Run workflow) with "Dry run" unticked on the tag, it does the same; on a branch, or with "Dry run"
ticked, the last three do not run. Every action is pinned by its commit; no script has an expression in it.

## Approving

1. Wait for the gate. A failure in `ci` stops the release before the draft; see "Rolling back".
2. Open the draft (Releases): the three files, the notes. Download them and check them (below) against the
   `SHA256SUMS` you kept from your own build.
3. In the run, **Review deployments** → tick `release` → **Approve and deploy**. Both publishing jobs start; each can be
   approved or rejected on its own. Reject, and nothing is published.
4. When the Marketplace and Open VSX show the version, **publish the draft**: Releases → the draft → Edit → Publish
   release. The workflow never does this.

## Checking the downloads

```sh
sha256sum -c SHA256SUMS
```

in the folder holding the three files: each must say `OK`. To check that a release is what its commit builds: check
out the tag, `npm ci --ignore-scripts`, `npm run release:artifacts` with the pinned Node first on `PATH`, and compare
`dist/release/SHA256SUMS` with the release's.

## Rolling back

- **Before approving:** reject the deployment (or cancel the run), then delete the draft and the tag, fix, and tag
  again with the same version, since nothing was published:

  ```sh
  gh release delete v0.2.0 --yes
  git push --delete origin v0.2.0 && git tag -d v0.2.0
  ```

- **After publishing:** neither the Marketplace nor Open VSX takes the same version twice. Release the fix as the next
  version (0.2.1) the usual way; in the meantime, people can choose "Install Specific Version…" in VS Code's
  Extensions view. A version can be taken off the Marketplace from the publisher's management page, and off Open VSX
  by asking its administrators; check their current documentation first, since it removes the version for everyone.
- **The GitHub release:** edit its notes to say what is wrong and which version to use, or delete it. A setup bundle
  already downloaded keeps working: it installs the versions it pins.
