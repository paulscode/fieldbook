#!/usr/bin/env bash
# The cloud images of the clean-machine test (README.md beside this file), each pinned by its checksum: fetches one
# into a folder and checks it, or checks one that is already there, and prints its path.
#
#   test/vm/image.sh NAME DIR [--offline]
#   test/vm/image.sh --list
#   test/vm/image.sh --checksum NAME
#
# NAME is one of the names --list prints. The image is DIR/FILE (the file name the distribution's "current" or
# "latest" folder gives it); one already there is checked, not fetched again. --offline fetches nothing: an image that
# is not in DIR already is an error. An image whose checksum is not the pinned one is an error (and removed, if it was
# fetched here).
#
# Each address is a dated build's, which does not change: Ubuntu's serial folder (the serial is in the image's
# /etc/cloud/build.info), Debian's build folder (its /etc/cloud-release). The distributions remove old builds after a
# while (Ubuntu's serials after some months); a fetch then fails, and the pin must move to a newer build, after a run
# of the test on it, with the checksum the distribution publishes beside it (the file named in the last column).
set -euo pipefail

# name, processor, file, address, algorithm, checksum, the distribution's own list of checksums beside it
IMAGES='
ubuntu-24.04 x86_64 noble-server-cloudimg-amd64.img https://cloud-images.ubuntu.com/noble/20261017/noble-server-cloudimg-amd64.img sha256 04e8f2461a16a44e78a370284471f29616cdd9baf1893df25807b71f985b6c94 SHA256SUMS
ubuntu-22.04 x86_64 jammy-server-cloudimg-amd64.img https://cloud-images.ubuntu.com/jammy/20261109/jammy-server-cloudimg-amd64.img sha256 77d19e53656f87c95f1f6c6be59c789083b3f77fa08f9d88011ee04085c61f87 SHA256SUMS
debian-12 x86_64 debian-12-generic-amd64.qcow2 https://cloud.debian.org/images/cloud/bookworm/20261130-2678/debian-12-generic-amd64-20261130-2678.qcow2 sha512 2be00f35e3004397f884aa62727c6e5821a4e1977ea11fd6d981b9478c9b33244251fa9fed664b2801407757459ec6f34f48b677c602adb84facbb0b243e6159 SHA512SUMS
debian-13 x86_64 debian-13-generic-amd64.qcow2 https://cloud.debian.org/images/cloud/trixie/20261130-2678/debian-13-generic-amd64-20261130-2678.qcow2 sha512 34df5beb4e112480ee30c205083cc0890ca2b9f27471b15dcf183799c3c5a547ce0b5fa75fcf1447a353ba077a9da1fee2820ef147027a977c57ffc3f8fe7af0 SHA512SUMS
fedora-45 x86_64 Fedora-Cloud-Base-Generic-45-1.4.x86_64.qcow2 https://download.fedoraproject.org/pub/fedora/linux/releases/45/Cloud/x86_64/images/Fedora-Cloud-Base-Generic-45-1.4.x86_64.qcow2 sha256 50bdc5e70f6a24f540932d15411c1c6ae9fcfa40fb990d876d83c5cc823b2ad0 Fedora-Cloud-45-1.4-x86_64-CHECKSUM
ubuntu-24.04-arm64 aarch64 noble-server-cloudimg-arm64.img https://cloud-images.ubuntu.com/noble/20261017/noble-server-cloudimg-arm64.img sha256 50e24e1fb79e89116e939d90aa7738f7af48c442fa1bc2510131e0b39c50348e SHA256SUMS
'

usage() {
  sed -n '2,/^set -euo/p' "$0" | sed -e '$d' -e 's/^# \{0,1\}//'
}

if [ "${1:-}" = --list ]; then
  printf '%s\n' "$IMAGES" | awk 'NF { print $1, $2, $4 }'
  exit 0
fi
if [ "${1:-}" = --checksum ]; then
  printf '%s\n' "$IMAGES" | awk -v n="${2:-}" '$1 == n { print $6; found = 1 } END { exit !found }'
  exit
fi
case ${1:-} in -h | --help) usage; exit 0 ;; esac
[ $# -ge 2 ] || { usage >&2; exit 2; }
name=$1 dir=$2 offline=no
[ "${3:-}" = --offline ] && offline=yes

row=$(printf '%s\n' "$IMAGES" | awk -v n="$name" '$1 == n')
[ -n "$row" ] || { echo "image.sh: no image is named $name (--list)." >&2; exit 2; }
read -r _ _ name_of_file url algorithm sum _ <<< "$row"
file=$dir/$name_of_file
mkdir -p "$dir"

fetched=no
if [ ! -f "$file" ]; then
  if [ "$offline" = yes ]; then echo "image.sh: $file is not there, and --offline fetches nothing." >&2; exit 1; fi
  case $url in https://*) ;; *) echo "image.sh: $url is not https." >&2; exit 1 ;; esac
  echo "image.sh: fetching $url" >&2
  curl -fsSL --retry 3 --proto '=https' --tlsv1.2 -o "$file.part" "$url"
  mv "$file.part" "$file"
  fetched=yes
fi

if ! printf '%s  %s\n' "$sum" "$file" | "${algorithm}sum" -c --quiet - >&2; then
  # One fetched here goes; one that was there already is left as it was, for whoever put it there.
  if [ "$fetched" = yes ]; then rm -f "$file"; fi
  echo "image.sh: $file is not the pinned image ($algorithm $sum), from $url. Move the pin in $0 only after a run of the test on the new one." >&2
  exit 1
fi
printf '%s\n' "$file"
