#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
#
# Pruebas de los scripts del host (change 20, D-039) sin tocar el sistema: el instalador contra una
# raíz falsa y en --dry-run; fd-disk con un lsblk y un /etc falsos (label siempre en --dry-run);
# fd-disk-mount con blkid, findmnt, systemd-mount, stat y chown sustituidos en el PATH. Nunca
# ejecuta systemctl, udevadm, mount, e2label ni chown reales.  Uso: deploy/host/test-host.sh
set -euo pipefail
export LC_ALL=C
umask 022

HERE=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
WORK=$(mktemp -d)
chmod 0755 "$WORK"
trap 'rm -rf "$WORK"' EXIT
FAILS=0
ME=$(id -u)
pass() { echo "ok   - $*"; }
fail() {
  echo "FAIL - $*"
  FAILS=$((FAILS + 1))
}
check() { # descripción, orden...
  local what=$1
  shift
  if "$@" >/dev/null 2>&1; then pass "$what"; else fail "$what"; fi
}
refuses() { # descripción, orden... (debe fallar)
  local what=$1
  shift
  if "$@" >/dev/null 2>&1; then fail "$what"; else pass "$what"; fi
}

INSTALL=("$HERE/install-disks.sh")
UNIT='srv-fdrive\x2ddisks.mount'
newroot() {
  local r
  r=$(mktemp -d "$WORK/root.XXXXXX")
  chmod 0755 "$r"
  printf '%s\n' "$r"
}

# --- Instalador ------------------------------------------------------------------------------
ROOT=$(newroot)
out=$("${INSTALL[@]}" --dry-run --root "$ROOT")
check "dry-run writes nothing" test -z "$(find "$ROOT" -mindepth 1 -print -quit)"
check "dry-run says what it would write" grep -q "would write: /etc/udev/rules.d/99-fers-drive-disks.rules" <<<"$out"

out=$("${INSTALL[@]}" --root "$ROOT")
check "disks dir created 0755" test "$(stat -c %a "$ROOT/srv/fdrive-disks")" == 755
check "mount unit name escaped" test -f "$ROOT/etc/systemd/system/$UNIT"
check "mount unit: bind onto itself" grep -qx "What=/srv/fdrive-disks" "$ROOT/etc/systemd/system/$UNIT"
check "mount unit: Where" grep -qx "Where=/srv/fdrive-disks" "$ROOT/etc/systemd/system/$UNIT"
check "mount unit: shared propagation" grep -qx "Options=bind,rshared" "$ROOT/etc/systemd/system/$UNIT"
check "mount unit: before docker" grep -q "^Before=.*docker.service" "$ROOT/etc/systemd/system/$UNIT"
RULE=$ROOT/etc/udev/rules.d/99-fers-drive-disks.rules
check "rule: only FDRIVE- labels" grep -q 'ENV{ID_FS_LABEL}!="FDRIVE-?\*", GOTO="fers_drive_end"' "$RULE"
check "rule: only filesystems" grep -q 'ENV{ID_FS_USAGE}!="filesystem"' "$RULE"
check "rule: skips virtual devices (N6)" grep -qx 'KERNEL=="loop\*|nbd\*|zram\*|ram\*", GOTO="fers_drive_end"' "$RULE"
check "rule: systemd service per device" grep -q 'ENV{SYSTEMD_WANTS}+="fd-disk-mount@%k.service"' "$RULE"
refuses "rule: no RUN+= (long jobs go through systemd)" grep -q 'RUN+=' "$RULE"
SVC=$ROOT/etc/systemd/system/fd-disk-mount@.service
check "service passes the raw kernel name (%i, not %I)" grep -qx "ExecStart=/usr/local/libexec/fers-drive/fd-disk-mount add %i" "$SVC"
refuses "service never unescapes (%I)" grep -q '%I' "$SVC"
check "service allows a long fsck" grep -qx "TimeoutStartSec=2h" "$SVC"
refuses "service not wanted by boot targets" grep -q "WantedBy" "$SVC"
check "helper installed executable" test -x "$ROOT/usr/local/libexec/fers-drive/fd-disk-mount"
check "fd-disk installed executable" test -x "$ROOT/usr/local/sbin/fd-disk"
check "conf records the disks dir" grep -qx "FD_DISKS_DIR=/srv/fdrive-disks" "$ROOT/etc/fers-drive/disks.conf"
check "config dir root 0755" test "$(stat -c %a "$ROOT/etc/fers-drive")" == 755
check "empty allowlist created 0644" test "$(stat -c %a "$ROOT/etc/fers-drive/disks.allow")" == 644
check "never touches fstab" test ! -e "$ROOT/etc/fstab"
check "fake root never runs systemctl" grep -qF "would run: systemctl enable --now $UNIT" <<<"$out"
check "helper: safe mount options" grep -q -- "--options=nosuid,nodev,noexec,noatime,nofail" "$HERE/fd-disk-mount"
check "helper: lazy unmount on unplug" grep -q -- "--property=LazyUnmount=yes" "$HERE/fd-disk-mount"

sums() { find "$1" -type f -exec sha256sum {} + | sort; }
chmod 0775 "$ROOT/etc/fers-drive"
"${INSTALL[@]}" --root "$ROOT" >/dev/null
check "re-install resets an existing config dir to 0755 (N4)" test "$(stat -c %a "$ROOT/etc/fers-drive")" == 755
echo "UUID-KEEP keep" >>"$ROOT/etc/fers-drive/disks.allow"
before=$(sums "$ROOT")
out=$("${INSTALL[@]}" --root "$ROOT")
check "idempotent: same files (allowlist kept)" test "$before" == "$(sums "$ROOT")"
refuses "idempotent: writes nothing" grep -q '^written:' <<<"$out"
check "re-install still enables the unit (L2)" grep -qF "would run: systemctl enable --now $UNIT" <<<"$out"

# L3: otro directorio de discos quita la unidad del anterior.
out=$("${INSTALL[@]}" --root "$ROOT" --disks-dir /data/fd-disks --uid 1001 --gid 1001)
check "new dir: unit name" test -f "$ROOT/etc/systemd/system/data-fd\\x2ddisks.mount"
check "new dir: old unit removed (L3)" test ! -e "$ROOT/etc/systemd/system/$UNIT"
check "new dir: old unit disabled" grep -qF "would run: systemctl disable --now $UNIT" <<<"$out"
check "custom uid in conf" grep -qx "FD_DISKS_UID=1001" "$ROOT/etc/fers-drive/disks.conf"

R=$(newroot)
refuses "rejects relative disks dir" "${INSTALL[@]}" --root "$R" --disks-dir rel/dir
for bad in /etc/disks /srv /mnt/data /mnt/backup-disk/x /home/user/disks /tmp/disks /var/lib/x /media/usb; do
  refuses "rejects disks dir $bad (L4)" "${INSTALL[@]}" --root "$R" --disks-dir "$bad"
done
refuses "rejects un-normalised disks dir" "${INSTALL[@]}" --root "$R" --disks-dir /srv/../etc
refuses "rejects --root /" "${INSTALL[@]}" --root /
refuses "rejects odd uid" "${INSTALL[@]}" --root "$R" --uid abc

# M1: enlaces, dueños y permisos del directorio de discos y sus ancestros.
R=$(newroot)
mkdir -p "$R/srv" "$R/elsewhere"
ln -s "$R/elsewhere" "$R/srv/fdrive-disks"
refuses "rejects a symlinked disks dir (M1)" "${INSTALL[@]}" --root "$R"
R=$(newroot)
mkdir -p "$R/real"
ln -s "$R/real" "$R/srv"
refuses "rejects a symlinked ancestor (M1)" "${INSTALL[@]}" --root "$R"
check "symlinked ancestor: nothing written" test -z "$(find "$R/real" -mindepth 1 -print -quit)"
R=$(newroot)
mkdir -p "$R/srv/fdrive-disks"
refuses "rejects a disks dir not owned by root (M1)" env FD_HOST_ROOT_UID=4242 "${INSTALL[@]}" --root "$R"
chmod 0777 "$R/srv/fdrive-disks"
refuses "rejects a world-writable disks dir (M1)" "${INSTALL[@]}" --root "$R"
chmod 0755 "$R/srv/fdrive-disks"
chmod 0775 "$R/srv"
refuses "rejects a group-writable ancestor (M1)" "${INSTALL[@]}" --root "$R"
chmod 0755 "$R/srv"
# L4: contenido del directorio de discos.
mkdir "$R/srv/fdrive-disks/vacio"
check "accepts empty root-owned subdirs (L4)" "${INSTALL[@]}" --root "$R"
touch "$R/srv/fdrive-disks/vacio/dato"
refuses "rejects a non-empty subdir (L4)" "${INSTALL[@]}" --root "$R"
rm "$R/srv/fdrive-disks/vacio/dato"
touch "$R/srv/fdrive-disks/archivo"
refuses "rejects a file in the disks dir (L4)" "${INSTALL[@]}" --root "$R"
R=$(newroot)
mkdir -p "$R/srv/app"
touch "$R/srv/app/.env"
refuses "rejects a disks dir inside an app installation" "${INSTALL[@]}" --root "$R" --disks-dir /srv/app/disks

check "status is read-only on a fake root" "${INSTALL[@]}" --status --root "$ROOT"
before=$(sums "$ROOT")
"${INSTALL[@]}" --uninstall --dry-run --root "$ROOT" >/dev/null
check "uninstall dry-run removes nothing" test "$before" == "$(sums "$ROOT")"
"${INSTALL[@]}" --uninstall --root "$ROOT" >/dev/null
check "uninstall leaves no files" test -z "$(find "$ROOT" -type f -print -quit)"
check "uninstall keeps the disks dir" test -d "$ROOT/data/fd-disks"
out=$("${INSTALL[@]}" --uninstall --root "$ROOT")
check "uninstall is idempotent" grep -q "absent: /etc/udev/rules.d/99-fers-drive-disks.rules" <<<"$out"

# --- fd-disk-mount: nombres a partir de etiquetas ---------------------------------------------
M=$HERE/fd-disk-mount
check "name-of FDRIVE-disco1" test "$("$M" name-of FDRIVE-disco1)" == disco1
check "name-of FDRIVE-pool_2" test "$("$M" name-of FDRIVE-pool_2)" == pool_2
refuses "name-of rejects other labels" "$M" name-of DATA
refuses "name-of rejects uppercase names" "$M" name-of FDRIVE-Disco
refuses "name-of rejects path tricks" "$M" name-of "FDRIVE-../etc"
refuses "name-of rejects empty name" "$M" name-of FDRIVE-
refuses "name-of rejects names over 9 characters (L7)" "$M" name-of FDRIVE-abcdefghij
refuses "add refuses without root" env -u FD_DISKS_TEST_ROOT_UID "$M" add sdb1

# --- fd-disk-mount add con sustitutos en el PATH ----------------------------------------------
S=$WORK/stubs
F=$WORK/fake
mkdir -p "$S" "$F/etc/fers-drive" "$F/etc/systemd/system" "$F/dev/disk/by-uuid" "$F/dev/disk/by-id" "$F/blkid" "$F/disks"
chmod 0755 "$F" "$F/etc" "$F/etc/fers-drive" "$F/disks"
: >"$F/mounts"
: >"$F/calls"
: >"$F/owners"
: >"$F/units"
: >"$F/unitshow"
cat >"$F/etc/fers-drive/disks.conf" <<EOF
FD_DISKS_DIR=$F/disks
FD_DISKS_UID=2000
FD_DISKS_GID=2000
FD_DISKS_FSTYPES="ext4 xfs btrfs"
EOF
chmod 0644 "$F/etc/fers-drive/disks.conf"
printf '# test\n' >"$F/etc/fers-drive/disks.allow"
chmod 0644 "$F/etc/fers-drive/disks.allow"

cat >"$S/blkid" <<'EOF'
#!/usr/bin/env bash
# -o export escapa los espacios (como blkid); -s CLAVE -o value da el valor tal cual.
key=""
while [[ $# -gt 1 ]]; do
  [[ "$1" == -s ]] && key=$2
  shift
done
f="$FAKE/blkid/$(basename "$1")"
[[ -f "$f" ]] || exit 2
if [[ -n "$key" ]]; then
  sed -n "s/^$key=//p" "$f"
else
  sed 's/ /\\ /g' "$f"
fi
EOF
cat >"$S/findmnt" <<'EOF'
#!/usr/bin/env bash
# Tabla falsa: SOURCE TARGET UUID por línea.
cols=SOURCE mp="" src=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    -o) cols=$2; shift 2 ;;
    --mountpoint) mp=$2; shift 2 ;;
    -S) src=$2; shift 2 ;;
    *) shift ;;
  esac
done
found=1
while read -r s t u; do
  [[ -n "$mp" && "$t" != "$mp" ]] && continue
  [[ -n "$src" && "$s" != "$src" ]] && continue
  case "$cols" in SOURCE) echo "$s" ;; TARGET) echo "$t" ;; UUID) echo "$u" ;; esac
  found=0
done <"$FAKE/mounts"
exit $found
EOF
cat >"$S/systemd-mount" <<'EOF'
#!/usr/bin/env bash
echo "systemd-mount $*" >>"$FAKE/calls"
[[ -n "${STUB_NOMOUNT:-}" ]] && exit 0
n=$#
prev=$((n - 1))
dev=${!prev}
mp=${!n}
uuid=$(sed -n 's/^UUID=//p' "$FAKE/blkid/$(basename "$dev")")
echo "${STUB_SRC:-$dev} $mp $uuid" >>"$FAKE/mounts"
EOF
cat >"$S/stat" <<'EOF'
#!/usr/bin/env bash
# st_dev distinto para los puntos de montaje de la tabla falsa; dueños falsos de $FAKE/owners.
if [[ "$1" == -c && "$2" == %d && -z "${STUB_SAME_DEV:-}" ]] && awk -v p="$3" '$2 == p { f = 1 } END { exit !f }' "$FAKE/mounts"; then
  echo 4242
  exit 0
fi
if [[ "$1" == -c && "$2" == %u ]]; then
  o=$(awk -v p="$3" '$1 == p { print $2 }' "$FAKE/owners")
  if [[ -n "$o" ]]; then
    echo "$o"
    exit 0
  fi
fi
exec /usr/bin/stat "$@"
EOF
cat >"$S/chown" <<'EOF'
#!/usr/bin/env bash
echo "chown $*" >>"$FAKE/calls"
# Simula que el disco se desmonta justo tras el cambio de dueño.
if [[ -n "${STUB_UNMOUNT_ON_CHOWN:-}" && "$*" == *2000:2000* ]]; then
  awk -v p="${!#}" '$2 != p' "$FAKE/mounts" >"$FAKE/mounts.new"
  mv "$FAKE/mounts.new" "$FAKE/mounts"
fi
EOF
cat >"$S/systemctl" <<'EOF'
#!/usr/bin/env bash
# Solo lectura y falso: list-units lee $FAKE/units; show, $FAKE/unitshow.
case "$1" in
  list-units) sed 's/$/ loaded active mounted x/' "$FAKE/units" ;;
  show) cat "$FAKE/unitshow" ;;
  *) echo "systemctl $*" >>"$FAKE/calls"; exit 1 ;;
esac
EOF
chmod 0755 "$S"/*
[[ -x /usr/bin/stat ]] || sed -i 's|exec /usr/bin/stat|exec /bin/stat|' "$S/stat"

dev() { # nombre tipo etiqueta uuid [partuuid] [partlabel]
  touch "$F/dev/$1"
  printf 'TYPE=%s\nLABEL=%s\nUUID=%s\nPART_ENTRY_UUID=%s\nPART_ENTRY_NAME=%s\n' "$2" "$3" "$4" "${5:-}" "${6:-}" >"$F/blkid/$1"
}
allow() { echo "$1 $2" >>"$F/etc/fers-drive/disks.allow"; }
add() {
  PATH="$S:$PATH" FAKE=$F FD_DISKS_TEST_ROOT_UID=$ME FD_DISKS_ETC="$F/etc" \
    FD_DISKS_DEV_DIR="$F/dev" "$M" add "$@"
}
mounts() { grep -c "systemd-mount" "$F/calls" || true; }
chowns() { grep -c '^chown' "$F/calls" || true; }

dev sdb1 ext4 FDRIVE-disco1 1111-aaaa
out=$(add sdb1 2>&1)
check "add: not authorized → ignored (M3)" grep -q "is not authorized" <<<"$out"
check "add: not authorized → no mount" test "$(mounts)" == 0

allow 1111-AAAA disco1
out=$(add sdb1 2>&1)
check "add: authorized (UUID case-insensitive) → systemd-mount" test "$(mounts)" == 1
check "add: mount options" grep -q -- "--options=nosuid,nodev,noexec,noatime,nofail --property=LazyUnmount=yes" "$F/calls"
check "add: filesystem type pinned (N3)" grep -q -- "--type=ext4" "$F/calls"
check "add: new disk root set to 0750 after mounting" test "$(stat -c %a "$F/disks/disco1")" == 750
check "add: new empty disk chowned without following links (M4)" grep -qx "chown --no-dereference 2000:2000 $F/disks/disco1" "$F/calls"
# Su propia unidad transitoria (Where= bajo el directorio de discos) no cuenta como «del sistema».
echo "disks-disco1.mount" >"$F/units"
printf 'Where=%s\nWhat=%s\n\n' "$F/disks/disco1" "$F/dev/sdb1" >"$F/unitshow"
out=$(add sdb1 2>&1)
check "add again: already mounted, no second mount" test "$(mounts)" == 1
check "add again: says so (own unit ignored)" grep -q "already has this filesystem mounted" <<<"$out"
: >"$F/units"
: >"$F/unitshow"

# Etiqueta repetida en otro disco autorizado: no se monta encima.
dev sdc1 ext4 FDRIVE-disco1 2222-bbbb
allow 2222-bbbb disco1
refuses "add: duplicate label refused" add sdc1
check "add: duplicate label → no mount" test "$(mounts)" == 1

# fstab, crypttab y unidades .mount (M2, N1, N2).
dev sdd1 ext4 FDRIVE-pool1 3333-cccc p-3333 "pool part"
allow 3333-cccc pool1
skipped() { # descripción
  local out
  out=$(add sdd1 2>&1)
  if grep -q "referenced in" <<<"$out"; then pass "$1"; else fail "$1"; fi
}
echo "UUID=3333-cccc /mnt/backup ext4 defaults,nofail 0 2" >"$F/etc/fstab"
skipped "add: fstab by UUID → skipped (M2)"
printf 'UUID="3333-CCCC"\t/mnt/backup\text4\tdefaults\t0\t2\n' >"$F/etc/fstab"
skipped "add: fstab with tabs, quotes and an uppercase UUID → skipped (N1)"
ln -s ../../sdd1 "$F/dev/disk/by-uuid/3333-cccc"
echo "$F/dev/disk/by-uuid/3333-cccc /mnt/x ext4 defaults 0 2" >"$F/etc/fstab"
skipped "add: fstab by /dev/disk/by-* link → skipped (M2)"
echo "LABEL=FDRIVE-pool1 /mnt/x ext4 defaults 0 2" >"$F/etc/fstab"
skipped "add: fstab by LABEL → skipped (M2)"
printf '%s\n' 'PARTLABEL=pool\040part /mnt/x ext4 defaults 0 2' >"$F/etc/fstab"
skipped "add: fstab PARTLABEL with \\040 → skipped (N1)"
ln -s ../../sdd1 "$F/dev/disk/by-id/usb-Disk_1-part1"
echo "ID=usb-Disk_1-part1 /mnt/x ext4 defaults 0 2" >"$F/etc/fstab"
skipped "add: fstab by ID= → skipped (N1)"
rm "$F/etc/fstab"
echo "secreto PARTUUID=p-3333 none luks" >"$F/etc/crypttab"
skipped "add: crypttab by PARTUUID → skipped (M2)"
rm "$F/etc/crypttab"
printf '[Mount]\nWhat=%s\nWhere=/mnt/x\n' "$F/dev/disk/by-uuid/3333-cccc" >"$F/etc/systemd/system/mnt-x.mount"
skipped "add: systemd mount unit What= → skipped (N2)"
rm "$F/etc/systemd/system/mnt-x.mount"
mkdir -p "$F/etc/systemd/system/mnt-y.mount.d"
printf '[Mount]\n  What=LABEL=FDRIVE-pool1\n' >"$F/etc/systemd/system/mnt-y.mount.d/override.conf"
skipped "add: systemd mount drop-in What= → skipped (N2)"
rm -r "$F/etc/systemd/system/mnt-y.mount.d"
echo "mnt-z.mount" >"$F/units"
printf 'Where=/mnt/z\nWhat=%s\n\n' "$F/dev/sdd1" >"$F/unitshow"
skipped "add: loaded systemd mount unit → skipped (N2)"
: >"$F/units"
: >"$F/unitshow"
check "add: fstab/crypttab/units → no mount" test "$(mounts)" == 1

# Punto de montaje enlace, ajeno o con contenido (M1, N7).
dev sdf1 ext4 FDRIVE-evil 5555-eeee
allow 5555-eeee evil
mkdir -p "$WORK/target"
ln -s "$WORK/target" "$F/disks/evil"
refuses "add: symlinked mount point refused (M1)" add sdf1
rm "$F/disks/evil"
mkdir "$F/disks/evil"
touch "$F/disks/evil/x"
refuses "add: non-empty mount point refused (M1)" add sdf1
rm "$F/disks/evil/x"
echo "$F/disks/evil 4242" >"$F/owners"
out=$(add sdf1 2>&1 || true)
check "add: existing mount point owned by another uid refused (M1)" grep -q "evil is not a root-owned directory" <<<"$out"
: >"$F/owners"
rmdir "$F/disks/evil"
echo "$F/etc/fers-drive/disks.conf 4242" >"$F/owners"
out=$(add sdf1 2>&1 || true)
check "add: config not owned by root refused" grep -q "disks.conf is not a root-owned" <<<"$out"
: >"$F/owners"
chmod 0777 "$F/disks"
refuses "add: world-writable disks dir refused (M1)" add sdf1
chmod 0755 "$F/disks"
chmod 0777 "$F/etc/fers-drive"
out=$(add sdf1 2>&1 || true)
check "add: config in a writable dir refused (N4)" grep -q "disks.conf is not a root-owned" <<<"$out"
chmod 0755 "$F/etc/fers-drive"
mkdir -p "$WORK/realdisks"
chmod 0755 "$WORK/realdisks"
ln -s "$WORK/realdisks" "$WORK/linkdisks"
sed -i "s|^FD_DISKS_DIR=.*|FD_DISKS_DIR=$WORK/linkdisks/sub|" "$F/etc/fers-drive/disks.conf"
mkdir -m 0755 "$WORK/realdisks/sub"
refuses "add: symlinked ancestor of the disks dir refused (M1)" add sdf1
sed -i "s|^FD_DISKS_DIR=.*|FD_DISKS_DIR=$F/disks|" "$F/etc/fers-drive/disks.conf"
check "add: refusals → no mount" test "$(mounts)" == 1

# Lista de autorizados escribible por otros o que no es un archivo normal: no cuenta (N4).
chmod 0666 "$F/etc/fers-drive/disks.allow"
out=$(add sdf1 2>&1)
check "add: writable allowlist ignored (M3)" grep -q "not authorized" <<<"$out"
chmod 0644 "$F/etc/fers-drive/disks.allow"
mv "$F/etc/fers-drive/disks.allow" "$F/allow.real"
mkfifo "$F/etc/fers-drive/disks.allow"
out=$(timeout 10 bash -c "$(declare -f add); M=$M S=$S F=$F ME=$ME; add sdf1" 2>&1 || true)
check "add: allowlist that is a FIFO ignored, no hang (N4)" grep -q "not authorized" <<<"$out"
rm "$F/etc/fers-drive/disks.allow"
mv "$F/allow.real" "$F/etc/fers-drive/disks.allow"

# M4/N5: el dueño solo cambia si en el punto está montado este disco, y se revierte si deja de estarlo.
: >"$F/calls"
STUB_NOMOUNT=1 add sdf1 >/dev/null 2>&1 || true
check "add: nothing mounted → no chown (M4)" test "$(chowns)" == 0
: >"$F/calls"
out=$(STUB_SRC="$F/dev/otro" add sdf1 2>&1 || true)
check "add: other mounted source → no chown (N7)" test "$(chowns)" == 0
check "add: other mounted source → says so" grep -q "mounted source .*otro is not" <<<"$out"
sed -i "\\| $F/disks/evil |d" "$F/mounts"
: >"$F/calls"
out=$(STUB_SAME_DEV=1 add sdf1 2>&1 || true)
check "add: same st_dev as the disks dir → no chown (N7)" test "$(chowns)" == 0
check "add: same st_dev → says so" grep -q "same filesystem as" <<<"$out"
sed -i "\\| $F/disks/evil |d" "$F/mounts"
: >"$F/calls"
STUB_UNMOUNT_ON_CHOWN=1 add sdf1 >/dev/null 2>&1 && st=0 || st=$?
check "add: unmounted right after chown → reverted to root (N5)" grep -qx "chown --no-dereference $ME:$(id -g) $F/disks/evil" "$F/calls"
check "add: reverted mount point is 0755 (N5)" test "$(stat -c %a "$F/disks/evil")" == 755
check "add: revert reports failure (N5)" test "$st" != 0

# Ya montado en otra parte: no se monta otra vez.
dev sdk1 ext4 FDRIVE-otra 9999-1111
allow 9999-1111 otra
echo "$F/dev/sdk1 /elsewhere 9999-1111" >>"$F/mounts"
: >"$F/calls"
out=$(add sdk1 2>&1)
check "add: device mounted elsewhere → not mounted again (N7)" grep -q "already mounted elsewhere" <<<"$out"
check "add: mounted elsewhere → no systemd-mount" test "$(mounts)" == 0

# Ancestro con el bit pegajoso y escritura para todos (como /tmp): se admite si es de root.
mkdir -m 1777 "$WORK/sticky"
mkdir -m 0755 "$WORK/sticky/disks"
sed -i "s|^FD_DISKS_DIR=.*|FD_DISKS_DIR=$WORK/sticky/disks|" "$F/etc/fers-drive/disks.conf"
dev sdl1 ext4 FDRIVE-st 9999-2222
allow 9999-2222 st
add sdl1 >/dev/null 2>&1
check "add: sticky world-writable ancestor accepted (N7)" test "$(mounts)" == 1
chmod 0777 "$WORK/sticky"
dev sdm1 ext4 FDRIVE-st2 9999-3333
allow 9999-3333 st2
refuses "add: world-writable ancestor without sticky bit refused" add sdm1
sed -i "s|^FD_DISKS_DIR=.*|FD_DISKS_DIR=$F/disks|" "$F/etc/fers-drive/disks.conf"

# L1: nombres dm-* (con «-») tal cual; L10: btrfs de varios discos con el mismo UUID.
: >"$F/calls"
dev dm-0 btrfs FDRIVE-big 6666-ffff
dev dm-1 btrfs FDRIVE-big 6666-ffff
allow 6666-ffff big
add dm-0 >/dev/null 2>&1
check "add: dm-0 uses /dev/dm-0 (L1)" grep -q " $F/dev/dm-0 $F/disks/big$" "$F/calls"
out=$(add dm-1 2>&1)
check "add: second btrfs member succeeds without remounting (L10)" test "$(mounts)" == 1
check "add: second btrfs member says it is mounted" grep -q "already has this filesystem mounted" <<<"$out"

# Dispositivos virtuales: la regla udev los salta y el ayudante también (N6).
dev loop0 ext4 FDRIVE-lp 9999-4444
allow 9999-4444 lp
: >"$F/calls"
out=$(add loop0 2>&1)
check "add: loop device ignored (N6)" grep -q "virtual device" <<<"$out"
check "add: loop device → no mount" test "$(mounts)" == 0

dev sdg1 ntfs FDRIVE-win 7777-0000
allow 7777-0000 win
check "add: unsupported filesystem ignored (exit 0)" add sdg1
dev sdh1 ext4 DATOS 8888-0000
check "add: other labels ignored (exit 0)" add sdh1
refuses "add: invalid kernel name" add "../etc"
check "add: never calls systemctl to change anything" test "$(grep -c '^systemctl' "$F/calls" || true)" == 0

# --- fd-disk con un lsblk y un /etc falsos ------------------------------------------------------
E=$WORK/etc2
mkdir -p "$E/fers-drive"
printf '# test\n' >"$E/fers-drive/disks.allow"
FAKE_LSBLK=$WORK/lsblk.txt
cat >"$FAKE_LSBLK" <<'EOF'
NAME="vda" PATH="/dev/vda" TYPE="disk" SIZE="256060514304" FSTYPE="" LABEL="" UUID="" PARTUUID="" PARTLABEL="" MOUNTPOINT="" PKNAME="" RM="0" TRAN="" MODEL="Virtual disk"
NAME="vda1" PATH="/dev/vda1" TYPE="part" SIZE="1073741824" FSTYPE="vfat" LABEL="" UUID="AAAA-0001" PARTUUID="p-0001" PARTLABEL="" MOUNTPOINT="/boot/efi" PKNAME="vda" RM="0" TRAN="" MODEL=""
NAME="vda2" PATH="/dev/vda2" TYPE="part" SIZE="254000000000" FSTYPE="ext4" LABEL="" UUID="aaaa-0002" PARTUUID="p-0002" PARTLABEL="" MOUNTPOINT="/" PKNAME="vda" RM="0" TRAN="" MODEL=""
NAME="sda" PATH="/dev/sda" TYPE="disk" SIZE="4000787030016" FSTYPE="" LABEL="" UUID="" PARTUUID="" PARTLABEL="" MOUNTPOINT="" PKNAME="" RM="0" TRAN="usb" MODEL="USB HDD"
NAME="sda1" PATH="/dev/sda1" TYPE="part" SIZE="4000785960960" FSTYPE="ext4" LABEL="backup" UUID="bbbb-0001" PARTUUID="p-0003" PARTLABEL="" MOUNTPOINT="/mnt/backup" PKNAME="sda" RM="0" TRAN="" MODEL=""
NAME="sdb" PATH="/dev/sdb" TYPE="disk" SIZE="2000398934016" FSTYPE="" LABEL="" UUID="" PARTUUID="" PARTLABEL="" MOUNTPOINT="" PKNAME="" RM="0" TRAN="usb" MODEL="Disk 2TB"
NAME="sdb1" PATH="/dev/sdb1" TYPE="part" SIZE="2000397868544" FSTYPE="ext4" LABEL="" UUID="cccc-0001" PARTUUID="p-0004" PARTLABEL="" MOUNTPOINT="" PKNAME="sdb" RM="0" TRAN="" MODEL=""
NAME="sdc" PATH="/dev/sdc" TYPE="disk" SIZE="2000398934016" FSTYPE="" LABEL="" UUID="" PARTUUID="" PARTLABEL="" MOUNTPOINT="" PKNAME="" RM="0" TRAN="usb" MODEL="Disk 2TB"
NAME="sdc1" PATH="/dev/sdc1" TYPE="part" SIZE="2000397868544" FSTYPE="xfs" LABEL="FDRIVE-disco2" UUID="dddd-0001" PARTUUID="p-0005" PARTLABEL="" MOUNTPOINT="" PKNAME="sdc" RM="0" TRAN="" MODEL=""
NAME="sdd" PATH="/dev/sdd" TYPE="disk" SIZE="1000204886016" FSTYPE="" LABEL="" UUID="" PARTUUID="" PARTLABEL="" MOUNTPOINT="" PKNAME="" RM="0" TRAN="usb" MODEL="New"
NAME="sdd1" PATH="/dev/sdd1" TYPE="part" SIZE="1000203837440" FSTYPE="" LABEL="" UUID="" PARTUUID="" PARTLABEL="" MOUNTPOINT="" PKNAME="sdd" RM="0" TRAN="" MODEL=""
NAME="sde1" PATH="/dev/sde1" TYPE="part" SIZE="1000203837440" FSTYPE="ntfs" LABEL="" UUID="eeee" PARTUUID="" PARTLABEL="" MOUNTPOINT="" PKNAME="" RM="1" TRAN="" MODEL=""
NAME="sdf1" PATH="/dev/sdf1" TYPE="part" SIZE="2000397868544" FSTYPE="ext4" LABEL="pool3" UUID="ffff-0001" PARTUUID="p-0006" PARTLABEL="" MOUNTPOINT="" PKNAME="" RM="0" TRAN="" MODEL=""
NAME="sdg1" PATH="/dev/sdg1" TYPE="part" SIZE="2000397868544" FSTYPE="ext4" LABEL="pool4" UUID="ffff-0002" PARTUUID="p-0007" PARTLABEL="pool4part" MOUNTPOINT="" PKNAME="" RM="0" TRAN="" MODEL=""
NAME="sdh1" PATH="/dev/sdh1" TYPE="part" SIZE="2000397868544" FSTYPE="ext4" LABEL="FDRIVE-pool5" UUID="ffff-0003" PARTUUID="p-0008" PARTLABEL="" MOUNTPOINT="" PKNAME="" RM="0" TRAN="" MODEL=""
NAME="sdi1" PATH="/dev/sdi1" TYPE="part" SIZE="2000397868544" FSTYPE="ext4" LABEL="" UUID="gggg-0001" PARTUUID="p-0009" PARTLABEL="" MOUNTPOINT="" PKNAME="" RM="0" TRAN="" MODEL=""
NAME="sdj1" PATH="/dev/sdj1" TYPE="part" SIZE="2000397868544" FSTYPE="ext4" LABEL="otro" UUID="hhhh-0001" PARTUUID="p-0010" PARTLABEL="" MOUNTPOINT="" PKNAME="" RM="0" TRAN="" MODEL=""
NAME="sdk1" PATH="/dev/sdk1" TYPE="part" SIZE="2000397868544" FSTYPE="ext4" LABEL="" UUID="iiii-0001" PARTUUID="p-0011" PARTLABEL="pool 6" MOUNTPOINT="" PKNAME="" RM="0" TRAN="" MODEL=""
EOF
# fstab con discos del pool de respaldo (por LABEL y PARTLABEL) y crypttab con otro.
cat >"$E/fstab" <<'EOF'
# /etc/fstab de prueba
UUID=aaaa-0002 / ext4 defaults 0 1
LABEL=pool3 /mnt/pool3 ext4 defaults,nofail 0 2
PARTLABEL=pool4part /mnt/pool4 ext4 defaults,nofail 0 2
UUID="FFFF-0003"	/mnt/pool5	ext4	defaults,nofail	0	2
PARTLABEL=pool\0406 /mnt/pool6 ext4 defaults,nofail 0 2
EOF
mkdir -p "$E/systemd/system"
printf '[Mount]\nWhat=/dev/sdi1\nWhere=/mnt/extra\n' >"$E/systemd/system/mnt-extra.mount"
echo "cifrado /dev/sde1 none luks" >"$E/crypttab"
export FD_DISK_LSBLK_FILE=$FAKE_LSBLK FD_DISKS_ETC=$E
D=$HERE/fd-disk
out=$("$D" list)
check "list marks the system disk" grep -Eq '^/dev/vda2 .* system ' <<<"$out"
check "list marks mounted disks" grep -Eq '^/dev/sda1 .* mounted .*at /mnt/backup' <<<"$out"
check "list shows Fer's Drive disks" grep -q "Fer's Drive disk 'disco2'" <<<"$out"
check "list flags missing filesystems" grep -Eq '^/dev/sdd1 .*no filesystem' <<<"$out"
check "list shows sizes" grep -Eq '^/dev/sda +disk +4\.0 TB' <<<"$out"

out=$("$D" label /dev/sdb1 disco1 --dry-run)
check "label ext4 uses e2label" grep -q "Command: e2label /dev/sdb1 FDRIVE-disco1" <<<"$out"
check "label also authorizes the UUID (M3)" grep -q "Authorize: cccc-0001 disco1" <<<"$out"
check "label dry-run executes nothing" grep -q "dry run: nothing executed" <<<"$out"
check "label dry-run writes no allowlist entry" test "$(grep -vc '^#' "$E/fers-drive/disks.allow" || true)" == 0
check "xfs command" grep -q "xfs_admin -L FDRIVE-d3 /dev/sdc1" <<<"$("$D" label /dev/sdc1 d3 --dry-run)"
refuses "label refuses the system disk" "$D" label /dev/vda2 disco1 --dry-run
refuses "label refuses the system disk's other partitions" "$D" label /dev/vda1 disco1 --dry-run
refuses "label refuses a mounted device" "$D" label /dev/sda1 disco1 --dry-run
refuses "label refuses no filesystem (never formats)" "$D" label /dev/sdd1 disco1 --dry-run
refuses "label refuses a whole disk with partitions" "$D" label /dev/sdb disco1 --dry-run
refuses "label refuses a duplicate name" "$D" label /dev/sdb1 disco2 --dry-run
refuses "label refuses too long for xfs" "$D" label /dev/sdc1 disco1 --dry-run
refuses "label refuses names over 9 characters (L7)" "$D" label /dev/sdb1 abcdefghij --dry-run
refuses "label refuses bad names" "$D" label /dev/sdb1 "Disco Uno" --dry-run
refuses "label refuses unknown devices" "$D" label /dev/sdz1 disco1 --dry-run
refuses "label refuses fstab by LABEL (M2)" "$D" label /dev/sdf1 disco3 --dry-run
refuses "label refuses fstab by PARTLABEL (M2)" "$D" label /dev/sdg1 disco4 --dry-run
refuses "label refuses fstab by quoted uppercase UUID with tabs (M2, N1)" "$D" label /dev/sdh1 disco5 --dry-run
refuses "label refuses fstab PARTLABEL with octal escape (N1)" "$D" label /dev/sdk1 disco7 --dry-run
refuses "label refuses a systemd mount unit What= (N2)" "$D" label /dev/sdi1 disco8 --dry-run
refuses "label refuses a foreign label without --force (N2)" "$D" label /dev/sdj1 disco9 --dry-run
check "label with --force replaces a foreign label" "$D" label /dev/sdj1 disco9 --dry-run --force
refuses "label refuses crypttab by path (M2)" "$D" label /dev/sde1 disco6 --dry-run
refuses "fake lsblk never runs for real" "$D" label /dev/sdb1 disco1 --yes

# allow / forget en el /etc falso (solo escriben la lista; ninguna orden del sistema).
out=$("$D" allow /dev/sdc1)
check "allow writes the UUID (M3)" grep -qx "dddd-0001 disco2" "$E/fers-drive/disks.allow"
check "allowlist stays 0644" test "$(stat -c %a "$E/fers-drive/disks.allow")" == 644
check "allow is idempotent" grep -q "already authorized" <<<"$("$D" allow /dev/sdc1)"
refuses "allow refuses an unlabelled disk" "$D" allow /dev/sdb1
refuses "allow refuses fstab-referenced disks (M2)" "$D" allow /dev/sdh1
refuses "allow refuses the system disk" "$D" allow /dev/vda2
"$D" forget /dev/sdc1 >/dev/null
refuses "forget removes the UUID" grep -q "dddd-0001" "$E/fers-drive/disks.allow"
check "forget keeps the header" grep -q "^# " "$E/fers-drive/disks.allow"
refuses "forget refuses an unknown UUID" "$D" forget 1234-5678
"$D" allow /dev/sdc1 >/dev/null
"$D" forget dddd-0001 >/dev/null
refuses "forget by UUID" grep -q "dddd-0001" "$E/fers-drive/disks.allow"

if [[ $FAILS -gt 0 ]]; then
  echo "$FAILS check(s) failed"
  exit 1
fi
echo "all host script checks passed"
