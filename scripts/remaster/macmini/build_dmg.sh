#!/bin/bash
# Build the play package straight into a compressed read-only disk image on a target folder (an SD card or external
# drive of any format, exFAT included): an APFS sparse image is created there, the package is written into it by
# pack.py (nothing is staged on the internal disk), every file is checksummed, and the image is converted to a
# compressed .dmg next to it; the sparse image is then removed and the .dmg is mounted read-only to check every
# checksum again. A Mac opens the result by double-click and keeps symlinks and permissions.
#   build_dmg.sh <target folder> <pack.py arguments without --out/--dry-run …>
# Writes only <target folder>/RA2HD-MacMini.dmg, .dmg.sha256, 首先看我.txt and, while it runs, build.sparseimage.
set -uo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
TARGET="${1:?target folder}"; shift
NAME="${PKG_NAME:-红警2高清-MacMini}"; VOLUME="${PKG_VOLUME:-RA2HD-MacMini}"  # a map add-on: PKG_NAME/PKG_VOLUME
[ -d "$TARGET" ] && [ -w "$TARGET" ] || { echo "build_dmg: $TARGET is not a writable folder"; exit 2; }
SPARSE="$TARGET/build.sparseimage"; DMG="$TARGET/$VOLUME.dmg"
[ -e "$SPARSE" ] || [ -e "$DMG" ] && { echo "build_dmg: $SPARSE or $DMG already exists; remove it first"; exit 2; }
MNT="$(mktemp -d "${TMPDIR:-/tmp}/ra2-pkg-mnt.XXXXXX")"
attached=''
cleanup() {
  [ -n "$attached" ] && hdiutil detach "$attached" -force >/dev/null 2>&1
  rmdir "$MNT" 2>/dev/null
}
trap cleanup EXIT
step() { echo "== $(date '+%H:%M:%S') $*"; }

step 'dry run'
python3 "$HERE/pack.py" --dry-run "$@" | tee "$TARGET/.dryrun.txt" || exit 1
EST="$(sed -n 's/^  total .* \([0-9.]*\) GiB (.*/\1/p' "$TARGET/.dryrun.txt")"; rm -f "$TARGET/.dryrun.txt"
SIZE_G="$(python3 -c "import math,sys; print(math.ceil(float(sys.argv[1]) * 1.25 + 3))" "${EST:-20}")"
FREE_G="$(df -g "$TARGET" | awk 'NR==2{print $4}')"
[ "$FREE_G" -ge $((SIZE_G * 2)) ] || { echo "build_dmg: $TARGET has $FREE_G GiB free; need about $((SIZE_G * 2))"; exit 2; }

step "sparse APFS image (up to ${SIZE_G} GiB) on the target"
hdiutil create -quiet -size "${SIZE_G}g" -type SPARSE -fs APFS -volname "$VOLUME" "$SPARSE" || exit 1
hdiutil attach -quiet -nobrowse -noverify -owners on -mountpoint "$MNT" "$SPARSE" || exit 1
attached="$MNT"

step 'package into the image'
python3 "$HERE/pack.py" "$@" --out "$MNT/$NAME" --floor-gib 0.5 || exit 1

if [ -n "${RA2_PKG_HOLD:-}" ]; then
  # A caller test (e.g. a short live run of the written package) before the image is sealed: the mountpoint is
  # written to that file; delete the file to continue.
  echo "$MNT/$NAME" > "$RA2_PKG_HOLD"
  step "holding for a test: package at $MNT/$NAME; delete $RA2_PKG_HOLD to continue"
  while [ -e "$RA2_PKG_HOLD" ]; do sleep 5; done
  # Leave nothing a run wrote: run folders, a Wine prefix, the session lock, self-check logs.
  rm -rf "$MNT/$NAME"/code/packages/native-host/build/play-* "$MNT/$NAME/wine-prefix" "$MNT/$NAME/session.pid" \
    "$MNT/$NAME"/自检记录-*.txt
fi

step 'checksums'
( cd "$MNT" && find "$NAME" -type f ! -name '.DS_Store' -print0 | sort -z | xargs -0 shasum -a 256 > SHA256SUMS.txt ) || exit 1
echo "$(wc -l < "$MNT/SHA256SUMS.txt") files"
hdiutil detach -quiet "$MNT" || exit 1
attached=''

step 'compressed read-only image'
hdiutil convert -quiet "$SPARSE" -format ULMO -o "$DMG" || exit 1
rm -f "$SPARSE"
( cd "$TARGET" && shasum -a 256 "$VOLUME.dmg" > "$VOLUME.dmg.sha256" )

step 'verify'
hdiutil verify -quiet "$DMG" || { echo 'build_dmg: hdiutil verify failed'; exit 1; }
hdiutil attach -quiet -nobrowse -readonly -mountpoint "$MNT" "$DMG" || exit 1
attached="$MNT"
( cd "$MNT" && shasum -a 256 -c --quiet SHA256SUMS.txt ) || { echo 'build_dmg: checksum mismatch inside the image'; exit 1; }
echo "all $(wc -l < "$MNT/SHA256SUMS.txt") checksums match"
du -sh "$MNT/$NAME"/* 2>/dev/null
cp "$HERE/首先看我.txt" "$TARGET/首先看我.txt"
ls -l "$DMG"
step done
