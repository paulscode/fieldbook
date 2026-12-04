#!/usr/bin/env bash
# Fieldbook's clean-machine test, for one distribution image (PLAN §7, "Setup" and "Sandbox"). README.md beside this
# file says how to run it; RESULTS.md, what it found.
#
# It starts a fresh VM from a cloud image with QEMU and KVM (an overlay disk: the image is not changed), with a
# cloud-init seed and an SSH key of its own, and in the VM:
#   1. installs git and bubblewrap (not with --no-bwrap) with the system's package manager, where the image lacks
#      them, and makes a project folder outside the home folder;
#   2. lists the home folder;
#   3. unpacks the release bundle and runs ./setup.sh --server URL --token-file TOKEN --yes (and --fix-sandbox when
#      asked), or with --approve, ./setup.sh --server URL --pair --yes, approving the code it prints with the program
#      given; and checks that its output says the server answered (and, paired, that it moved to HTTPS), and what it
#      says of the sandbox (--expect-sandbox);
#   4. runs fieldbook doctor, which must end with exit code 0;
#   5. runs fieldbook run "say hello" in the project folder, which must answer;
#   6. runs setup again, which must report that nothing changed;
#   7. runs fieldbook uninstall --purge --keep-token --yes (--revoke-token, paired), lists the home folder again, and
#      compares the two lists.
# Then it stops the VM and deletes its disk, seed and key (--keep keeps them). Each step's output, its time and the two
# lists go to a log folder; the last line says how it went.
#
# The token is read in the VM through a folder of this computer shared read-only over 9p (--share), never copied. The
# test user in the VM has this user's ID, so that the share's files read in the VM as they do here.
#
# --boot-only checks the image and this script's part alone, with nothing reaching out of the VM (QEMU's restrict=on):
# it boots, mounts the share, checks the token file is readable there, and stops, without setup.

# The commands given to guest() are run in the VM by its own shell, which expands what is in them: on purpose.
# shellcheck disable=SC2016,SC2029
set -euo pipefail

# The command setup installs in the VM, as the VM's shell finds it.
fieldbook='"$HOME/.local/bin/fieldbook"'

usage() {
  cat <<'EOF'
Usage: test/vm/run.sh --image IMAGE --bundle BUNDLE.tar.gz --share FOLDER (--token PATH | --approve PROGRAM)
                      --server URL --dir DIR [--name NAME] [--port PORT] [--fix-sandbox] [--no-bwrap]
                      [--expect-sandbox WHAT] [--arch x86_64 | aarch64] [--memory MB] [--cpus N]
                      [--boot-only] [--keep]

  --image IMAGE       a cloud image (qcow2) with cloud-init; it is not changed
  --bundle FILE       the release bundle, dist/fieldbook-setup-<version>-linux.tar.gz (npm run build:setup)
  --share FOLDER      a folder of this computer the VM reads, read-only, at /mnt/share
  --token PATH        the token file's path inside FOLDER
  --approve PROGRAM   pair instead of giving a token: setup runs with --pair, and PROGRAM CODE is run on this
                      computer with the code it prints, to approve it (outcrop pair approve CODE, for the server)
  --server URL        the Outcrop server as the VM reaches it; this computer is 10.0.2.2 from the VM
  --dir DIR           where the VM's disk, seed, key and the logs go
  --name NAME         a name for the run (the image's, by default)
  --port PORT         the port on 127.0.0.1 that reaches the VM's SSH (2240 by default)
  --fix-sandbox       run the first setup with --fix-sandbox (Ubuntu 24.04 and later)
  --no-bwrap          do not install bubblewrap
  --expect-sandbox W  what setup must say of the sandbox: works, apparmor, missing, or any (the default)
  --arch ARCH         the image's architecture: x86_64 (the default; with KVM), or aarch64 (emulated, much
                      slower; it needs the AAVMF firmware, /usr/share/AAVMF/AAVMF_CODE.fd and AAVMF_VARS.fd)
  --memory MB         the VM's memory (6144 by default)
  --cpus N            the VM's processors (4 by default)
  --boot-only         boot, mount the share and stop, with no network out of the VM and no setup: a check of the
                      image and of this script, with no --bundle or --server needed
  --keep              keep the VM running, with its disk, when it ends
EOF
}

image='' bundle='' share='' token='' approve='' server='' dir='' name='' port=2240 fix='' bwrap=yes expect=any arch=x86_64 keep=no
memory=6144 cpus=4 boot_only=no
while [ $# -gt 0 ]; do
  case $1 in
    --image) image=$2; shift 2 ;;
    --bundle) bundle=$2; shift 2 ;;
    --share) share=$2; shift 2 ;;
    --token) token=$2; shift 2 ;;
    --approve) approve=$2; shift 2 ;;
    --server) server=$2; shift 2 ;;
    --dir) dir=$2; shift 2 ;;
    --name) name=$2; shift 2 ;;
    --port) port=$2; shift 2 ;;
    --fix-sandbox) fix=--fix-sandbox; shift ;;
    --no-bwrap) bwrap=no; shift ;;
    --expect-sandbox) expect=$2; shift 2 ;;
    --arch) arch=$2; shift 2 ;;
    --memory) memory=$2; shift 2 ;;
    --cpus) cpus=$2; shift 2 ;;
    --boot-only) boot_only=yes; shift ;;
    --keep) keep=yes; shift ;;
    -h | --help) usage; exit 0 ;;
    *) echo "run.sh: $1 is not an option of this script." >&2; usage >&2; exit 2 ;;
  esac
done
required_options='image bundle share server dir'
[ "$boot_only" = no ] || required_options='image share dir'
for required in $required_options; do
  if [ -z "${!required}" ]; then echo "run.sh: --$required is needed." >&2; usage >&2; exit 2; fi
done
if [ "$boot_only" = no ] && [ -z "$token" ] && [ -z "$approve" ]; then echo "run.sh: --token or --approve is needed." >&2; usage >&2; exit 2; fi
[ -f "$image" ] || { echo "run.sh: there is no image $image." >&2; exit 2; }
[ "$boot_only" = yes ] || [ -f "$bundle" ] || { echo "run.sh: there is no bundle $bundle (npm run build:setup makes it)." >&2; exit 2; }
[ -z "$token" ] || [ -f "$share/$token" ] || { echo "run.sh: there is no token file $share/$token." >&2; exit 2; }
name=${name:-$(basename "$image" | sed 's/\.[^.]*$//')}
image=$(realpath "$image")
share=$(realpath "$share")

stamp=$(date -u +%Y%m%dT%H%M%SZ)
logs=$dir/logs/$name-$stamp
work=$dir/run-$name-$stamp
mkdir -p "$logs" "$work"
key=$work/key
ssh_options=(-i "$key" -p "$port" -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR -o ConnectTimeout=5 -o ServerAliveInterval=15)

note() { printf '[%s %s] %s\n' "$name" "$(date -u +%H:%M:%S)" "$*" | tee -a "$logs/summary.txt"; }

finish() {
  status=$?
  if [ "$keep" = no ]; then
    if [ -f "$work/pid" ]; then kill "$(cat "$work/pid")" 2>/dev/null || true; fi
    sleep 1
    rm -rf "$work"
  fi
  exit "$status"
}
trap finish EXIT

# The VM: an overlay on the image, a seed with this run's key, user networking with SSH forwarded, the share read-only.
ssh-keygen -q -t ed25519 -N '' -C "fieldbook-vm-test" -f "$key"
# The test user has this user's ID where that is an ordinary user's (1000 and above), for the share's files.
uid=$(id -u)
uid_line=''
[ "$uid" -ge 1000 ] && uid_line="uid: $uid"
cat > "$work/user-data" <<EOF
#cloud-config
users:
  - name: tester
    $uid_line
    sudo: ALL=(ALL) NOPASSWD:ALL
    shell: /bin/bash
    lock_passwd: true
    ssh_authorized_keys:
      - $(cat "$key.pub")
ssh_pwauth: false
package_update: false
EOF
printf 'instance-id: fieldbook-%s-%s\nlocal-hostname: fieldbook-test\n' "$name" "$stamp" > "$work/meta-data"
genisoimage -quiet -output "$work/seed.iso" -volid cidata -joliet -rock "$work/user-data" "$work/meta-data"
qemu-img create -q -f qcow2 -F qcow2 -b "$image" "$work/disk.qcow2" 24G
restrict=''
[ "$boot_only" = no ] || restrict=',restrict=on'
common=(-m "$memory" -smp "$cpus" -display none -drive "file=$work/disk.qcow2,if=virtio"
  -netdev "user,id=n0$restrict,hostfwd=tcp:127.0.0.1:$port-:22" -device "virtio-net-pci,netdev=n0"
  -virtfs "local,path=$share,mount_tag=share,security_model=none,readonly=on"
  -serial "file:$logs/console.log" -daemonize -pidfile "$work/pid")
case $arch in
  x86_64)
    qemu-system-x86_64 -enable-kvm -cpu host "${common[@]}" -drive "file=$work/seed.iso,media=cdrom,readonly=on"
    boot_minutes=10
    ;;
  aarch64)
    # Emulated: UEFI from the AAVMF firmware, with a writable copy of its variables; the seed as a plain disk.
    cp /usr/share/AAVMF/AAVMF_VARS.fd "$work/vars.fd"
    qemu-system-aarch64 -M virt -cpu max -accel tcg,thread=multi "${common[@]}" \
      -drive if=pflash,format=raw,readonly=on,file=/usr/share/AAVMF/AAVMF_CODE.fd -drive "if=pflash,format=raw,file=$work/vars.fd" \
      -drive "file=$work/seed.iso,if=virtio,format=raw,readonly=on"
    boot_minutes=45
    ;;
  *) echo "run.sh: --arch is x86_64 or aarch64." >&2; exit 2 ;;
esac
note "started from $(basename "$image") ($arch); SSH on 127.0.0.1:$port"

guest() { ssh "${ssh_options[@]}" tester@127.0.0.1 "$@"; }

# A step: its command in the VM, its output in the log folder, its time; the exit code comes back in $code.
step() {
  local label=$1
  shift
  local started=$SECONDS
  code=0
  guest "$@" > "$logs/$label.txt" 2>&1 || code=$?
  seconds=$((SECONDS - started))
  note "$label: exit code $code, $seconds s"
}

started=$SECONDS
until guest true 2> /dev/null; do
  if [ $((SECONDS - started)) -gt $((boot_minutes * 60)) ]; then note "FAILED: the VM did not answer on SSH within $boot_minutes minutes"; exit 1; fi
  sleep 5
done
guest 'cloud-init status --wait > /dev/null 2>&1 || true'
note "up after $((SECONDS - started)) s: $(guest '. /etc/os-release && echo "$PRETTY_NAME, kernel $(uname -r)"')"

if [ "$boot_only" = yes ]; then
  step prepare "set -e
    test \"\$(id -u)\" = $uid || [ $uid -lt 1000 ]
    sudo mkdir -p /mnt/share
    sudo mount -t 9p -o trans=virtio,version=9p2000.L,ro share /mnt/share
    ${token:+test -r /mnt/share/$token}
    echo 'the share is mounted'"
  if [ "$code" = 0 ]; then note "PASSED: booted, the share mounted, as user $uid. Logs: $logs"; exit 0; fi
  note "FAILED: the VM booted, but the share or the user is not as expected (prepare.txt). Logs: $logs"
  exit 1
fi

# 1. What the test needs that is not Fieldbook's: bubblewrap and git, the share, a project folder outside the home.
# Each as its program and its package; only those missing are installed, so an image that has them needs no package
# manager at all.
if [ "$bwrap" = yes ]; then wanted='git:git bwrap:bubblewrap'; else wanted='git:git'; fi
step prepare "set -e
  need=''
  for pair in $wanted; do
    command -v \"\${pair%%:*}\" > /dev/null || need=\"\$need \${pair#*:}\"
  done
  if [ -n \"\$need\" ] && command -v apt-get > /dev/null; then
    sudo DEBIAN_FRONTEND=noninteractive apt-get -o DPkg::Lock::Timeout=600 update -qq
    sudo DEBIAN_FRONTEND=noninteractive apt-get -o DPkg::Lock::Timeout=600 install -y -qq \$need
  elif [ -n \"\$need\" ] && command -v dnf > /dev/null; then
    sudo dnf install -y -q \$need
  fi
  sudo mkdir -p /mnt/share /srv/fieldbook-project
  sudo mount -t 9p -o trans=virtio,version=9p2000.L,ro share /mnt/share
  sudo chown tester /srv/fieldbook-project
  ${token:+test -r /mnt/share/$token}
  bwrap --version 2> /dev/null || echo 'no bwrap'
  sysctl kernel.apparmor_restrict_unprivileged_userns 2> /dev/null || true"
[ "$code" = 0 ] || { note 'FAILED: the VM could not be prepared'; exit 1; }
scp -q -P "$port" -i "$key" -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR "$bundle" tester@127.0.0.1:/tmp/bundle.tar.gz
guest 'mkdir -p /tmp/bundle && tar -xzf /tmp/bundle.tar.gz -C /tmp/bundle'

# 2. The home folder before.
list='find "$HOME" -mindepth 1 -printf "%P %y %m\n" | LC_ALL=C sort'
guest "$list" > "$logs/home-before.txt"

failed=''
fail() { failed="$failed; $*"; note "FAILED: $*"; }

# 3. Setup: with the token file, or by pairing, the code it prints approved here by --approve's program.
if [ -n "$approve" ]; then
  setup="cd /tmp/bundle/fieldbook-setup-*-linux && ./setup.sh --server '$server' --pair --yes"
  (
    for _ in $(seq 1 1200); do
      paired_code=$(grep -m1 -oE '^Pairing code: [A-Z0-9]{4}-[A-Z0-9]{4}' "$logs/setup.txt" 2> /dev/null | cut -d' ' -f3 || true)
      if [ -n "$paired_code" ]; then
        sleep 2
        "$approve" "$paired_code" > "$logs/approve.txt" 2>&1 || true
        break
      fi
      sleep 1
    done
  ) &
  approver=$!
else
  setup="cd /tmp/bundle/fieldbook-setup-*-linux && ./setup.sh --server '$server' --token-file '/mnt/share/$token' --yes"
fi
step setup "$setup $fix"
setup_code=$code setup_seconds=$seconds
if [ -n "$approve" ]; then
  kill "$approver" 2> /dev/null || true
  wait "$approver" 2> /dev/null || true
  grep -q '^   ✓ Approved: the server made a token for this computer' "$logs/setup.txt" || fail 'setup did not say that the pairing was approved'
  grep -q '^   ✓ HTTPS: https://' "$logs/setup.txt" || fail "setup did not move to the server's HTTPS"
fi
[ "$setup_code" = 0 ] || fail "setup ended with exit code $setup_code"
grep -q 'Your server answered in' "$logs/setup.txt" || fail 'setup did not say that the server answered'
case $expect in
  works) grep -q 'The sandbox works' "$logs/setup.txt" || fail 'setup did not say that the sandbox works' ;;
  apparmor) grep -q 'AppArmor stops bwrap' "$logs/setup.txt" || fail 'setup did not explain the AppArmor restriction' ;;
  missing) grep -q 'bwrap, from the package bubblewrap, is not installed' "$logs/setup.txt" || fail 'setup did not say that bwrap is missing' ;;
  any) ;;
  *) fail "--expect-sandbox $expect is not one of works, apparmor, missing, any" ;;
esac
note "sandbox: $(grep -m1 -oE '^   [✓!] The sandbox (works|cannot start|cannot be used)[^:(]*' "$logs/setup.txt" || echo 'not said')"

# 4. Doctor.
step doctor "$fieldbook doctor"
doctor_code=$code doctor_seconds=$seconds
[ "$doctor_code" = 0 ] || fail "doctor ended with exit code $doctor_code"

# 5. A task.
step run "cd /srv/fieldbook-project && $fieldbook run 'say hello' < /dev/null"
run_code=$code run_seconds=$seconds
[ "$run_code" = 0 ] || fail "fieldbook run ended with exit code $run_code"
[ -s "$logs/run.txt" ] || fail 'fieldbook run printed no answer'

# 6. Setup again: nothing to change.
step setup-again "$setup"
again_code=$code again_seconds=$seconds
[ "$again_code" = 0 ] || fail "setup, run again, ended with exit code $again_code"
grep -q 'Nothing changed' "$logs/setup-again.txt" || fail 'setup, run again, did not report that nothing changed'

# 7. Uninstall, and the home folder after.
step uninstall "$fieldbook uninstall --purge $([ -n "$approve" ] && echo --revoke-token || echo --keep-token) --yes"
uninstall_code=$code uninstall_seconds=$seconds
[ "$uninstall_code" = 0 ] || fail "uninstall ended with exit code $uninstall_code"
guest "$list" > "$logs/home-after.txt"
if diff "$logs/home-before.txt" "$logs/home-after.txt" > "$logs/home-diff.txt"; then
  note 'the home folder holds what it held before setup'
else
  fail "the home folder is not as it was before setup: $(tr '\n' ' ' < "$logs/home-diff.txt")"
fi
left=$(guest 'pgrep -af "fieldbook|dsh/lib/bin.js" | grep -v pgrep || true')
[ -z "$left" ] || fail "processes left running: $left"

total=$((SECONDS))
times="setup $setup_seconds s, doctor $doctor_seconds s, run $run_seconds s, setup again $again_seconds s, uninstall $uninstall_seconds s, $total s in all"
if [ -z "$failed" ]; then
  note "PASSED: $times. Logs: $logs"
else
  note "FAILED${failed}. $times. Logs: $logs"
  exit 1
fi
