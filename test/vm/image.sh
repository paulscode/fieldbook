#!/usr/bin/env bash
# The cloud images of the clean-machine test (README.md beside this file), each pinned by its checksum: fetches one
# into a folder and checks it, or checks one that is already there, and prints its path.
#
#   test/vm/image.sh NAME DIR [--offline]
#   test/vm/image.sh --list
#
# NAME is one of the names --list prints. The image is DIR/<its file name>; one already there is checked, not fetched
# again. --offline fetches nothing: an image that is not in DIR already is an error. An image whose checksum is not the
# pinned one is an error (and removed, if it was fetched here): the distribution published a new one at that address
# (Ubuntu's "current" and Debian's "latest" move every few weeks), and the pin below must be moved, after a run of the
# test on it, to the checksum the distribution publishes beside it (the file named in the last column).
set -euo pipefail

# name, processor, address, algorithm, checksum, the distribution's own list of checksums beside it
IMAGES='
ubuntu-24.04 x86_64 https://cloud-images.ubuntu.com/noble/current/noble-server-cloudimg-amd64.img sha256 04e8f2461a16a44e78a370284471f29616cdd9baf1893df25807b71f985b6c94 SHA256SUMS
ubuntu-22.04 x86_64 https://cloud-images.ubuntu.com/jammy/current/jammy-server-cloudimg-amd64.img sha256 77d19e53656f87c95f1f6c6be59c789083b3f77fa08f9d88011ee04085c61f87 SHA256SUMS
debian-12 x86_64 https://cloud.debian.org/images/cloud/bookworm/latest/debian-12-generic-amd64.qcow2 sha512 2be00f35e3004397f884aa62727c6e5821a4e1977ea11fd6d981b9478c9b33244251fa9fed664b2801407757459ec6f34f48b677c602adb84facbb0b243e6159 SHA512SUMS
debian-13 x86_64 https://cloud.debian.org/images/cloud/trixie/latest/debian-13-generic-amd64.qcow2 sha512 34df5beb4e112480ee30c205083cc0890ca2b9f27471b15dcf183799c3c5a547ce0b5fa75fcf1447a353ba077a9da1fee2820ef147027a977c57ffc3f8fe7af0 SHA512SUMS
fedora-45 x86_64 https://download.fedoraproject.org/pub/fedora/linux/releases/45/Cloud/x86_64/images/Fedora-Cloud-Base-Generic-45-1.4.x86_64.qcow2 sha256 50bdc5e70f6a24f540932d15411c1c6ae9fcfa40fb990d876d83c5cc823b2ad0 Fedora-Cloud-45-1.4-x86_64-CHECKSUM
ubuntu-24.04-arm64 aarch64 https://cloud-images.ubuntu.com/noble/current/noble-server-cloudimg-arm64.img sha256 50e24e1fb79e89116e939d90aa7738f7af48c442fa1bc2510131e0b39c50348e SHA256SUMS
'

usage() {
  sed -n '2,/^set -euo/p' "$0" | sed -e '$d' -e 's/^# \{0,1\}//'
}

if [ "${1:-}" = --list ]; then
  printf '%s\n' "$IMAGES" | awk 'NF { print $1, $2, $3 }'
  exit 0
fi
case ${1:-} in -h | --help) usage; exit 0 ;; esac
[ $# -ge 2 ] || { usage >&2; exit 2; }
name=$1 dir=$2 offline=no
[ "${3:-}" = --offline ] && offline=yes

row=$(printf '%s\n' "$IMAGES" | awk -v n="$name" '$1 == n')
[ -n "$row" ] || { echo "image.sh: no image is named $name (--list)." >&2; exit 2; }
read -r _ _ url algorithm sum _ <<< "$row"
file=$dir/${url##*/}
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
  echo "image.sh: $file is not the pinned image ($algorithm $sum). If the distribution published a new one at $url, move the pin in $0." >&2
  exit 1
fi
printf '%s\n' "$file"
