# Clean-machine tests

`run.sh` installs Fieldbook from the release bundle on a fresh virtual machine of one distribution, uses it, and
removes it again, the way a person would on a new computer. `RESULTS.md` has what it found on each distribution.

For one cloud image, it starts a VM with QEMU and KVM (on an overlay disk, so the image is not changed), with a
cloud-init seed and an SSH key made for the run, and in the VM:

1. installs `git` and `bubblewrap` (not with `--no-bwrap`) with the system's package manager, where the image lacks
   them, and makes a project folder outside the home folder;
2. lists the home folder;
3. runs `./setup.sh --server URL --token-file TOKEN --yes` from the unpacked bundle (with `--fix-sandbox` when asked),
   or, with `--approve PROGRAM`, `./setup.sh --server URL --pair --yes`, running `PROGRAM CODE` here with the code it
   prints (`outcrop pair approve CODE` for the server); and checks that its output says the server answered (paired,
   that it was approved and moved to HTTPS), and what it says of the sandbox (`--expect-sandbox`);
4. runs `fieldbook doctor`, which must end with exit code 0;
5. runs `fieldbook run "say hello"` in the project folder, which must answer;
6. runs setup again, which must report that nothing changed;
7. runs `fieldbook uninstall --purge --keep-token --yes` (`--revoke-token` for a paired token), lists the home folder again, and compares the two lists; and
   checks that no process of Fieldbook's is left.

Then it stops the VM and deletes its disk, seed and key. The test user in the VM has this user's ID (where that is
1000 or above), so that the share's files, the token's mode 0600 among them, read in the VM as they do here. Each step's output and time, the console and both lists go to
a log folder under `--dir`; the last line says `PASSED` or `FAILED` and why. Its exit code is 0 when everything passed.

## What it needs

- Linux with KVM (`/dev/kvm`), `qemu-system-x86_64`, `qemu-img`, `genisoimage`, `ssh`, `scp`, `ssh-keygen`. No root.
- A cloud image with cloud-init (below).
- An Outcrop server the VM can reach. With QEMU's user networking, this computer is `10.0.2.2` from the VM, so
  Outcrop's dev stack running here at port 18188 is `http://10.0.2.2:18188`.
- A token for that server in a file, in a folder the VM reads through 9p, read-only (`--share`). It is read in the VM
  from there, never copied.
  Or, to pair, a program that approves a code on the server (`--approve`); the share is still mounted. Pairing from
  the VM needs a server that takes `10.0.2.2` as one of its names (Outcrop's `gateway.hosts`), and, for its HTTPS, a
  certificate authority whose names include it.
- The release bundle: `npm run build:setup` makes `dist/fieldbook-setup-<version>-linux.tar.gz`.

## Running it

```sh
npm run build:setup
test/vm/run.sh --image ~/vm/noble-server-cloudimg-amd64.img --name ubuntu-24.04 \
  --bundle dist/fieldbook-setup-0.1.0-linux.tar.gz \
  --share ~/fieldbook-tokens --token dev-stack-token --server http://10.0.2.2:18188 \
  --dir ~/vm/runs --expect-sandbox apparmor
```

`--port` chooses the port on 127.0.0.1 that reaches the VM's SSH (2240 by default): give each VM running at the same
time its own. `--memory MB` and `--cpus N` size the VM (6144 and 4 by default; CI gives 4096 and 2).

`--boot-only` checks an image and this script without setup and without the network: QEMU's `restrict=on` lets
nothing out of the VM but the SSH it forwards here, and the run boots, checks the test user's ID, mounts the share,
checks the token file is readable there, and stops. It needs no `--bundle` or `--server`:

```sh
test/vm/run.sh --boot-only --image "$(test/vm/image.sh debian-13 ~/vm --offline)" --share ~/fieldbook-tokens \
  --token dev-stack-token --dir ~/vm/runs
``` `--keep` leaves the VM running at the end, for a look inside (`ssh -i <dir>/run-*/key -p PORT
tester@127.0.0.1`); stop it with `kill $(cat <dir>/run-*/pid)`.

## On GitHub

The `setup-matrix` job of `.github/workflows/ci.yml` runs this script for each distribution below (Ubuntu 24.04 twice),
on request and on a release's tag, in a KVM virtual machine on the runner, against Outcrop's dev stack running beside
it (`http://10.0.2.2:18088` from the VM); each run's logs are kept as an artifact (`test/README.md`, "CI"). The
arm64 image is not among them: GitHub's arm64 runners have no KVM, and emulated it takes most of an hour.

## The images

`image.sh NAME DIR` fetches one into a folder, or finds it there, and checks it against the checksum pinned in the
script (`image.sh --list` lists them, `--checksum NAME` prints one's; `--offline` fetches nothing). Each is a dated
build, which does not change: Ubuntu's serial (in the image's `/etc/cloud/build.info`), Debian's build (its
`/etc/cloud-release`), Fedora's release. The file keeps the name the distribution's `current` or `latest` folder
gives it. The distributions remove old builds after a while (Ubuntu's serials after some months): a fetch then fails,
and the pin must move to a newer build, with the checksum the distribution publishes beside it, after a run of the
test on it. The images, each from the distribution's own site:

| Distribution | Image | Checksums |
| --- | --- | --- |
| Ubuntu 24.04 | `https://cloud-images.ubuntu.com/noble/20261017/noble-server-cloudimg-amd64.img` | `SHA256SUMS` beside it |
| Ubuntu 22.04 | `https://cloud-images.ubuntu.com/jammy/20261109/jammy-server-cloudimg-amd64.img` | `SHA256SUMS` beside it |
| Debian 12 | `https://cloud.debian.org/images/cloud/bookworm/20261130-2678/debian-12-generic-amd64-20261130-2678.qcow2` | `SHA512SUMS` beside it |
| Debian 13 | `https://cloud.debian.org/images/cloud/trixie/20261130-2678/debian-13-generic-amd64-20261130-2678.qcow2` | `SHA512SUMS` beside it |
| Fedora 45 | `https://download.fedoraproject.org/pub/fedora/linux/releases/45/Cloud/x86_64/images/Fedora-Cloud-Base-Generic-45-1.4.x86_64.qcow2` | `Fedora-Cloud-45-1.4-x86_64-CHECKSUM` beside it |
| Ubuntu 24.04, arm64 | `https://cloud-images.ubuntu.com/noble/20261017/noble-server-cloudimg-arm64.img` | `SHA256SUMS` beside it |

For Debian, the `generic` images, with Debian's full kernel (the share needs its 9p support).

## Ubuntu 24.04, twice

Stock Ubuntu 24.04 lets AppArmor refuse bwrap the user namespace it needs, so Fieldbook's sandbox cannot start there
until a profile allows it. It is run twice:

- as it comes (`--expect-sandbox apparmor`): setup must explain that, show the profile and what it costs, and still
  complete, with "Commands and the network" set to "Allowed";
- with `--fix-sandbox --expect-sandbox works`: setup applies the profile with `sudo` (the test user may use it
  without a password) and the sandbox must work.
