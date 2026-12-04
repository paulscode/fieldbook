# Clean-machine test results

## The bundle of commit ea92b65 (after the reviews of pairing and HTTPS)

The bundle of commit ea92b65 (SHA-256 `829109c5…00e2`): Ubuntu 24.04.5 (kernel 6.8.0-147, bubblewrap 0.9.0) with
`--fix-sandbox`, paired (`--approve`) against the same dev stack, whose console authority is name-constrained to the
server's names and `10.0.2.2`: passed on 2026-12-04. Setup took the fingerprint pairing gave for that limited authority
and moved to HTTPS, saying who trusts it (setup 65 s, doctor 4 s, run 3 s, setup again 5 s, "Nothing changed",
uninstall 12 s, revoking the paired token, 126 s in all; the home folder as before).

## The bundle of commit 8180f40 (pairing, and HTTPS with the server's own certificate authority)

The bundle of commit 8180f40 (SHA-256 `5f38dc3e…443f`): Ubuntu 24.04.5 (kernel 6.8.0-147, bubblewrap 0.9.0) with
`--fix-sandbox`, paired (`--approve`, no token given) against Outcrop's dev stack of its pairing branch on the host,
with an HTTPS port and its console's certificate authority made to name `10.0.2.2` too, and `10.0.2.2` among the
gateway's names: passed on 2026-12-04. Setup printed the code, it was approved on the host, the token came to the VM,
and setup moved to `https://10.0.2.2:PORT` with the fingerprint pairing gave; doctor said HTTPS with the server's own
authority; the task was answered through the agent over it; uninstall revoked the paired token (setup 59 s, doctor 6
s, run 1 s, setup again 6 s, "Nothing changed", uninstall 11 s, 157 s in all; the home folder as before).

## The bundle of commit 9a59db4 (the sockets in a list the sandbox reads at each command's start)

The bundle of commit 9a59db4 (SHA-256 `9e76104f…2e39`): Ubuntu 24.04.5 (kernel 6.8.0-147, bubblewrap 0.9.0) with
`--fix-sandbox` passed on 2026-12-04 (setup 46 s, doctor 12 s, run 1 s, setup again 4 s, "Nothing changed",
uninstall 11 s, 103 s in all; the home folder as before).

## The bundle of commit b1eea0a (after the final review)

The bundle of commit b1eea0a (SHA-256 `9e413882…1462`), whose `--fix-sandbox` runs `/usr/bin/tee` and
`/usr/sbin/apparmor_parser` by their paths: Ubuntu 24.04.5 (kernel 6.8.0-147, bubblewrap 0.9.0) with `--fix-sandbox`
passed on 2026-12-04, the profile applied with sudo and the sandbox working (setup 56 s, doctor 4 s, run 1 s, setup
again 4 s, "Nothing changed", uninstall 9 s, 102 s in all; the home folder as before). The other changes since 7474139
are covered by the integration tests.

## The bundle of commit 7474139 (setup fixes, after the reviews of setup, doctor, update and uninstall)

`run.sh`, run on 2026-12-04 with the release bundle of Fieldbook 0.1.0 built from commit 7474139
(`fieldbook-setup-0.1.0-linux.tar.gz`, SHA-256 `238ae3ee…7ec9`), against Outcrop's dev stack on the host as below. The
share the VM reads the token from held the token alone: a first round shared a busy folder of the host, where other
programs' tests make and remove sockets all the time, and setup's search, which now looks in every file system mounted
(the share is one), found new ones on the second run, so it did not report "Nothing changed" on Ubuntu with
`--fix-sandbox` and on Debian 12. That is the search doing its work; the round below is with a quiet share.

| Distribution | Kernel | bubblewrap | The sandbox, as setup found it | Setup | Doctor | Run | Setup again | Uninstall | In all | Outcome |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Ubuntu 24.04.5, as it comes | 6.8.0-147 | 0.9.0 | AppArmor refuses bwrap a namespace: explained, "Allowed" | 55 s | 4 s | 1 s | 3 s | 7 s | 100 s | passed |
| Ubuntu 24.04.5, with `--fix-sandbox` | 6.8.0-147 | 0.9.0 | profile applied with sudo, then works | 47 s | 4 s | 0 s | 3 s | 13 s | 98 s | passed |
| Debian 12 | 6.1.0-57 | 0.8.0 | works | 63 s | 4 s | 0 s | 4 s | 5 s | 130 s | passed |
| Fedora 45 | 7.2.11 | 0.13.1 | works | 34 s | 4 s | 1 s | 4 s | 4 s | 87 s | passed |

Each as listed under "In every run" below, with `fieldbook uninstall --purge --keep-token --yes` (uninstall now needs
`--yes` where there is no terminal). Ubuntu 22.04 and Debian 13 were not run again on this bundle; their results below
are of the bundle of commit 55c0b2a.

## The bundle of commit 55c0b2a

`run.sh` (`README.md` beside it says what each step checks), run on 2026-12-03 with the release bundle of Fieldbook
0.1.0 built from commit 55c0b2a (`fieldbook-setup-0.1.0-linux.tar.gz`, SHA-256 `3b8ae261…d97d`). The server was
Outcrop's dev stack (its real gateway, with a fake engine that answers at once) on the host, which each VM reached at
`http://10.0.2.2:18188`. The host: Linux Mint 22.2, QEMU 8.2.2 with KVM; each VM had 4 vCPUs and 6 GB of memory, on
an overlay of the distribution's cloud image, checked against its published checksums before use.

| Distribution | Kernel | bubblewrap | The sandbox, as setup found it | Setup | Doctor | Run | Setup again | Uninstall | In all | Outcome |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Ubuntu 24.04.5, as it comes | 6.8.0-147 | 0.9.0 | AppArmor refuses bwrap a namespace: explained, profile and cost shown, "Allowed" | 53 s | 2 s | 1 s | 2 s | 9 s | 106 s | passed |
| Ubuntu 24.04.5, with `--fix-sandbox` | 6.8.0-147 | 0.9.0 | profile applied with sudo, then works; commands ask | 49 s | 2 s | 1 s | 2 s | 7 s | 99 s | passed |
| Ubuntu 22.04.5 | 5.15.0-203 | 0.6.1 | works; commands ask | 50 s | 2 s | 1 s | 2 s | 10 s | 102 s | passed |
| Debian 12 | 6.1.0-57 | 0.8.0 | works; commands ask | 40 s | 2 s | 2 s | 2 s | 7 s | 83 s | passed |
| Debian 13 | 6.12.118 | 0.12.0 | works; commands ask | 119 s | 2 s | 1 s | 2 s | 3 s | 220 s | passed |
| Fedora 45 | 7.2.11 | 0.13.1 | works; commands ask | 48 s | 3 s | 0 s | 2 s | 5 s | 105 s | passed |
| Ubuntu 24.04.5, without bubblewrap (`--no-bwrap`) | 6.8.0-147 | none | not installed: the package named, "Allowed" | 52 s | 2 s | 0 s | 2 s | 7 s | 105 s | passed |

Times are wall-clock. Setup's include downloading Node (about 30 MB, from nodejs.org) and DeepSeek Harness (about
300 MB, from registry.npmjs.org) into an empty cache: its install took 26 to 44 s, and 111 s on Debian 13, where
every download of that run was the slowest. "In all" adds the VM's start (16 to 21 s) and the preparation
(bubblewrap and git with the system's package manager, 13 to 75 s). The first question's answer took 1 to 3 s
because the dev stack's engine answers at once; a real server reads the session's beginning first (20 s or more on
the slowest).

## In every run

- setup ended with exit code 0, and its output said "Your server answered in N s";
- `fieldbook doctor` ended with exit code 0;
- `fieldbook run "say hello"`, in a project folder outside the home folder, printed the engine's answer;
- setup run again ended with "Nothing changed: Fieldbook was already set up like this.";
- after `fieldbook uninstall --purge --keep-token`, the home folder's listing (every name, its type and mode) was the
  same as before setup, including the folders setup had made on the way (`~/.local` and those in it, `~/.config`,
  and `~/.cache` where the image had none: Debian and Fedora), and no process of Fieldbook's was left.

## Notes

- **Ubuntu 24.04 as it comes** (`kernel.apparmor_restrict_unprivileged_userns = 1`): setup said that AppArmor stops
  bwrap, showed the profile, the two commands and what the fix costs, set "Commands and the network" to "Allowed", and
  completed; doctor marked the sandbox `!`, not `✗`, and ended with 0.
- **With `--fix-sandbox`**: setup showed the same, ran the two commands with sudo (the test user's sudo needs no
  password), tried the sandbox again ("Applied: bwrap can make its sandbox now"), and it worked in both settings.
  The profile is a change to the system, and stays after uninstall, which says how to remove it.
- **Without bubblewrap**: setup said it is not installed, named the command to install it (`sudo apt install
  bubblewrap`), and that on this system an AppArmor profile would follow.
- Ubuntu 22.04's bubblewrap 0.6.1 ran Fieldbook's script in both settings of the network; none of the images has the
  bubblewrap 0.4 of Debian 11 and RHEL 8 and 9, which cannot run the "Allowed" one (that case has a unit test).
- An earlier round on the bundle of commit 2eb0805 passed on the same six; the times above are from the round on
  the final bundle.

## arm64, emulated (optional)

Ubuntu 24.04.5 for arm64, under QEMU's full-system emulation (no KVM; 4 threads), with `--arch aarch64` and the
same bundle as the runs above. It did not pass, for want of speed, in two tries:

- The first try, with bubblewrap, spent over 20 minutes in the image's own `apt-get update` (the test's
  preparation, not Fieldbook) and was stopped there.
- The second, without bubblewrap (so no packages to install), started in 700 s. `setup.sh` downloaded Node for
  arm64, checked it against the pinned arm64 SHA-256 and unpacked it; setup's first five steps passed (npm installed
  DeepSeek Harness, with its arm64 packages, in 982 s) and so did the privacy check, with dsh's own configuration
  dump on arm64. Then the agent was not ready within setup's two-minute wait, so setup stopped with exit code 15, and
  again when run a second time; the `fieldbook` command (step 7) was not installed, so doctor, run and uninstall could
  not run. The run took 39 minutes.

So the arm64 parts of the bootstrap and the install work under emulation; whether the agent starts, and everything
after it, is still to be run on arm64 hardware.

## Not covered here

- A real Outcrop server: HTTPS, the status endpoint (preset and speeds) and a token revoking itself. The dev stack
  offers none of them; unit tests cover each against a stand-in server.
- A person at the terminal (the server's name asked, the token typed hidden, yes or no): driven once through a
  pseudo-terminal on the host, not in these runs, which are unattended (`--yes`).
