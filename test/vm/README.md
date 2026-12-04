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

Then it stops the VM and deletes its disk, seed and key. Each step's output and time, the console and both lists go to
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
time its own. `--keep` leaves the VM running at the end, for a look inside (`ssh -i <dir>/run-*/key -p PORT
tester@127.0.0.1`); stop it with `kill $(cat <dir>/run-*/pid)`.

## The images

Each from the distribution's own site, checked against the checksums published beside it before use:

| Distribution | Image | Checksums |
| --- | --- | --- |
| Ubuntu 24.04 | `https://cloud-images.ubuntu.com/noble/current/noble-server-cloudimg-amd64.img` | `SHA256SUMS` beside it |
| Ubuntu 22.04 | `https://cloud-images.ubuntu.com/jammy/current/jammy-server-cloudimg-amd64.img` | `SHA256SUMS` beside it |
| Debian 12 | `https://cloud.debian.org/images/cloud/bookworm/latest/debian-12-generic-amd64.qcow2` | `SHA512SUMS` beside it |
| Debian 13 | `https://cloud.debian.org/images/cloud/trixie/latest/debian-13-generic-amd64.qcow2` | `SHA512SUMS` beside it |
| Fedora 45 | `https://download.fedoraproject.org/pub/fedora/linux/releases/45/Cloud/x86_64/images/Fedora-Cloud-Base-Generic-45-1.4.x86_64.qcow2` | `Fedora-Cloud-45-1.4-x86_64-CHECKSUM` beside it |

For Debian, the `generic` images, with Debian's full kernel (the share needs its 9p support).

## Ubuntu 24.04, twice

Stock Ubuntu 24.04 lets AppArmor refuse bwrap the user namespace it needs, so Fieldbook's sandbox cannot start there
until a profile allows it. It is run twice:

- as it comes (`--expect-sandbox apparmor`): setup must explain that, show the profile and what it costs, and still
  complete, with "Commands and the network" set to "Allowed";
- with `--fix-sandbox --expect-sandbox works`: setup applies the profile with `sudo` (the test user may use it
  without a password) and the sandbox must work.
