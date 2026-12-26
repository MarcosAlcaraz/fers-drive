#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
#
# Fer's Drive · instalador de la parte del host para los discos automáticos (change 20, D-039).
#
# Prepara el host UNA vez para que un disco con etiqueta FDRIVE-<nombre> se monte solo, al
# conectarlo, en <dir>/<nombre>, y aparezca en el asistente del panel (contenedor sin privilegios
# con <dir> montado en /disks con propagación rslave). Instala:
#   a) <dir> como montaje compartido: una unidad .mount que lo monta sobre sí mismo (bind,rshared),
#      para que los montajes que se hagan dentro lleguen al contenedor;
#   b) una regla udev que, para cada sistema de archivos con etiqueta FDRIVE-*, arranca
#      fd-disk-mount@<kernel>.service, que valida la etiqueta y lo monta con systemd-mount
#      (nosuid,nodev,noexec,noatime). El montaje queda ligado al dispositivo: al desconectarlo se
#      desmonta solo; y no hay nada en fstab ni en local-fs.target: el arranque nunca espera a un
#      disco que falta;
#   c) el ayudante fd-disk (listar y etiquetar discos; nunca formatea).
#
# Uso:
#   sudo ./install-disks.sh [--disks-dir /srv/fdrive-disks] [--uid 1000] [--gid 1000]
#   sudo ./install-disks.sh --status          # diagnóstico de solo lectura
#   sudo ./install-disks.sh --uninstall
#   ./install-disks.sh --dry-run              # muestra lo que haría, sin escribir nada
#   ./install-disks.sh --root /tmp/fakeroot   # escribe en una raíz falsa (pruebas), sin systemctl
#
# Idempotente: volver a ejecutarlo no cambia nada si los archivos ya están al día.
set -euo pipefail
export LC_ALL=C
umask 022

SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)

ROOT=""
DRY_RUN=0
ACTION=install
DISKS_DIR=/srv/fdrive-disks
DISK_UID=1000
DISK_GID=1000

CONF=/etc/fers-drive/disks.conf
ALLOW=/etc/fers-drive/disks.allow
RULE=/etc/udev/rules.d/99-fers-drive-disks.rules
SERVICE=/etc/systemd/system/fd-disk-mount@.service
HELPER=/usr/local/libexec/fers-drive/fd-disk-mount
TOOL=/usr/local/sbin/fd-disk

usage() {
  sed -n '3,26p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
}

die() {
  echo "install-disks: $*" >&2
  exit 1
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --root)
      [[ $# -ge 2 ]] || die "--root needs a directory"
      ROOT=$2
      shift 2
      ;;
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    --uninstall)
      ACTION=uninstall
      shift
      ;;
    --status)
      ACTION=status
      shift
      ;;
    --disks-dir)
      [[ $# -ge 2 ]] || die "--disks-dir needs a path"
      DISKS_DIR=$2
      shift 2
      ;;
    --uid)
      [[ $# -ge 2 ]] || die "--uid needs a number"
      DISK_UID=$2
      shift 2
      ;;
    --gid)
      [[ $# -ge 2 ]] || die "--gid needs a number"
      DISK_GID=$2
      shift 2
      ;;
    -h | --help)
      usage
      exit 0
      ;;
    *)
      die "unknown option: $1 (see --help)"
      ;;
  esac
done

# Directorio de una instalación anterior: --uninstall y --status lo usan; al instalar con otro
# distinto, se quita la unidad del anterior (L3).
PREV_DIR=""
if [[ -f "$ROOT$CONF" ]]; then
  PREV_DIR=$(sed -n 's/^FD_DISKS_DIR=//p' "$ROOT$CONF" | head -n1)
  [[ "$PREV_DIR" =~ ^/[A-Za-z0-9._/-]+$ ]] || PREV_DIR=""
fi
if [[ -n "$PREV_DIR" && "$ACTION" != install ]]; then
  DISKS_DIR=$PREV_DIR
fi

# Validaciones: ruta absoluta normalizada sin caracteres raros y fuera de las del sistema.
[[ "$DISKS_DIR" =~ ^/[A-Za-z0-9._/-]+$ ]] || die "--disks-dir must be an absolute path (A-Z a-z 0-9 . _ - /)"
[[ "$DISKS_DIR" != *"//"* && "$DISKS_DIR" != *"/./"* && "$DISKS_DIR" != *"/../"* && "$DISKS_DIR" != */ && "$DISKS_DIR" != */. && "$DISKS_DIR" != */.. ]] ||
  die "--disks-dir must be normalised (no //, /./, /../ or trailing /)"
# Fuera de las rutas del sistema, de los montajes de otros discos (/mnt, /media), de directorios
# temporales o de usuarios y no directamente en /srv, /var, /opt o /home.
case "$DISKS_DIR" in
  / | /bin | /bin/* | /boot | /boot/* | /dev | /dev/* | /etc | /etc/* | /lib* | /proc | /proc/* | \
    /root | /root/* | /run | /run/* | /sbin | /sbin/* | /sys | /sys/* | /usr | /usr/* | \
    /var | /var/lib | /var/lib/* | /var/tmp | /var/tmp/* | /var/log | /var/log/* | \
    /tmp | /tmp/* | /home | /home/* | /mnt | /mnt/* | /media | /media/* | /srv | /opt | /snap | /snap/*)
    die "--disks-dir cannot be a system, temporary, home or other-disk path: $DISKS_DIR (e.g. /srv/fdrive-disks)"
    ;;
esac
[[ "$DISK_UID" =~ ^[0-9]+$ && "$DISK_GID" =~ ^[0-9]+$ ]] || die "--uid and --gid must be numbers"

if [[ -n "$ROOT" ]]; then
  [[ "$ROOT" == /* ]] || die "--root must be an absolute path"
  [[ "$ROOT" != / ]] || die "--root / is the real system: omit --root instead"
  ROOT=${ROOT%/}
fi

# Nombre de la unidad .mount del directorio de discos (escape de systemd para rutas).
escape_path() {
  if command -v systemd-escape >/dev/null 2>&1; then
    systemd-escape --path --suffix=mount "$1"
  else
    # Respaldo equivalente para rutas con [A-Za-z0-9._/-] (las únicas admitidas arriba).
    local p=${1#/} out="" c i
    for ((i = 0; i < ${#p}; i++)); do
      c=${p:i:1}
      case "$c" in
        /) out+="-" ;;
        [A-Za-z0-9_]) out+="$c" ;;
        .) if [[ $i -eq 0 ]]; then out+='\x2e'; else out+="."; fi ;;
        *) out+=$(printf '\\x%02x' "'$c") ;;
      esac
    done
    printf '%s.mount\n' "$out"
  fi
}
MOUNT_UNIT=$(escape_path "$DISKS_DIR")
MOUNT_UNIT_PATH=/etc/systemd/system/$MOUNT_UNIT

# Dueño que cuenta como «root»: 0 en el sistema real; con --root, el usuario que ejecuta (o
# FD_HOST_ROOT_UID en las pruebas), porque la raíz falsa es suya.
if [[ -n "$ROOT" ]]; then
  ROOT_UID=${FD_HOST_ROOT_UID:-$(id -u)}
else
  ROOT_UID=0
fi

# Directorio de confianza: no es enlace, es del dueño «root» y nadie más puede escribir en él.
safe_dir() {
  local p=$1 owner mode
  [[ -d "$p" && ! -L "$p" ]] || return 1
  owner=$(stat -c %u "$p")
  mode=$(stat -c %a "$p")
  [[ "$owner" == "$ROOT_UID" ]] && (((8#$mode & 8#022) == 0))
}

# M1: el directorio de discos (si existe) y cada ancestro que exista hasta / (o hasta la raíz
# falsa) no son enlaces, son de root y no los puede escribir nadie más. Si no, un usuario sin
# privilegios podría cambiar dónde monta el ayudante (que corre como root).
check_disks_path() {
  local p=$DISKS_DIR
  while [[ "$p" != / ]]; do
    if [[ -L "$ROOT$p" ]]; then
      die "$p is a symlink: refusing (the disks dir and its ancestors must be real directories)"
    fi
    if [[ -e "$ROOT$p" ]] && ! safe_dir "$ROOT$p"; then
      die "$p is not a root-owned directory without group/other write: refusing"
    fi
    # Nunca dentro de una instalación de la app (su .env o su Compose).
    if [[ -e "$ROOT$p/.env" || -e "$ROOT$p/docker-compose.example.yml" || -e "$ROOT$p/src/docker-compose.example.yml" ]]; then
      die "$p looks like an app installation (.env or Compose file): choose another disks dir"
    fi
    p=$(dirname "$p")
  done
}

# L4: el directorio de discos es nuevo o solo tiene subdirectorios vacíos de root (o discos ya
# montados por una instalación anterior). Así no se reutiliza un directorio con otros datos.
check_disks_content() {
  local d=$ROOT$DISKS_DIR e
  [[ -d "$d" ]] || return 0
  for e in "$d"/* "$d"/.[!.]*; do
    [[ -e "$e" || -L "$e" ]] || continue
    if [[ -L "$e" || ! -d "$e" ]]; then
      die "$DISKS_DIR contains ${e##*/}, which is not a directory: use a new, empty directory"
    fi
    if [[ -z "$ROOT" ]] && command -v findmnt >/dev/null 2>&1 && findmnt -rn --mountpoint "$e" >/dev/null 2>&1; then
      continue
    fi
    if ! safe_dir "$e" || [[ -n "$(find "$e" -mindepth 1 -maxdepth 1 -print -quit)" ]]; then
      die "$DISKS_DIR/${e##*/} is not an empty root-owned directory: use a new, empty directory"
    fi
  done
}

real_system() { [[ -z "$ROOT" && $DRY_RUN -eq 0 ]]; }

# Ejecuta una orden del sistema solo en una instalación real; si no, la muestra.
run() {
  if real_system; then
    "$@"
  else
    echo "would run: $*"
  fi
}

# Escribe un archivo solo si cambia (idempotente). $1 destino, $2 modo, contenido por stdin.
CHANGED=0
put() {
  local dest=$ROOT$1 mode=$2 tmp
  tmp=$(mktemp)
  cat >"$tmp"
  if [[ -f "$dest" ]] && cmp -s "$tmp" "$dest"; then
    echo "unchanged: $1"
    rm -f "$tmp"
    return
  fi
  if [[ $DRY_RUN -eq 1 ]]; then
    echo "would write: $1 (mode $mode)"
    rm -f "$tmp"
    return
  fi
  install -d -m 0755 "$(dirname "$dest")"
  install -m "$mode" "$tmp" "$dest"
  rm -f "$tmp"
  CHANGED=1
  echo "written: $1"
}

remove() {
  local dest=$ROOT$1
  if [[ ! -e "$dest" ]]; then
    echo "absent: $1"
    return
  fi
  if [[ $DRY_RUN -eq 1 ]]; then
    echo "would remove: $1"
    return
  fi
  rm -f "$dest"
  CHANGED=1
  echo "removed: $1"
}

gen_conf() {
  cat <<EOF
# Fer's Drive · discos automáticos (generado por install-disks.sh; vuelve a ejecutarlo para cambiarlo)
FD_DISKS_DIR=$DISKS_DIR
# Dueño de la raíz de un disco nuevo y vacío al montarlo por primera vez (usuario de la app).
FD_DISKS_UID=$DISK_UID
FD_DISKS_GID=$DISK_GID
# Sistemas de archivos que se montan solos (con permisos POSIX).
FD_DISKS_FSTYPES="ext4 xfs btrfs"
EOF
}

gen_mount_unit() {
  cat <<EOF
# Fer's Drive · raíz de discos como montaje compartido (generado por install-disks.sh).
# Montada sobre sí misma con propagación compartida: los discos que se montan dentro llegan al
# contenedor, que la monta en /disks con propagación rslave.
[Unit]
Description=Fer's Drive disks root (shared bind mount)
Documentation=https://github.com/MarcosAlcaraz/fers-drive/blob/main/docs/despliegue.md
DefaultDependencies=no
Conflicts=umount.target
Before=umount.target local-fs.target docker.service
After=local-fs-pre.target

[Mount]
What=$DISKS_DIR
Where=$DISKS_DIR
Type=none
Options=bind,rshared

[Install]
WantedBy=local-fs.target
EOF
}

gen_rule() {
  cat <<'EOF'
# Fer's Drive · discos automáticos (generado por install-disks.sh).
# Solo sistemas de archivos con etiqueta FDRIVE-*: se montan con fd-disk-mount@<kernel>.service.
# El servicio va ligado al dispositivo: nada de esto interviene en el arranque.
ACTION=="remove", GOTO="fers_drive_end"
SUBSYSTEM!="block", GOTO="fers_drive_end"
KERNEL=="loop*|nbd*|zram*|ram*", GOTO="fers_drive_end"
ENV{ID_FS_USAGE}!="filesystem", GOTO="fers_drive_end"
ENV{ID_FS_LABEL}!="FDRIVE-?*", GOTO="fers_drive_end"
ENV{UDISKS_IGNORE}="1"
TAG+="systemd", ENV{SYSTEMD_WANTS}+="fd-disk-mount@%k.service"
LABEL="fers_drive_end"
EOF
}

gen_service() {
  cat <<EOF
# Fer's Drive · monta un disco con etiqueta FDRIVE-* (generado por install-disks.sh).
[Unit]
Description=Fer's Drive: mount labelled disk %i
After=$MOUNT_UNIT
Requires=$MOUNT_UNIT

[Service]
Type=oneshot
# Incluye un fsck del disco si hace falta (un disco grande puede tardar); si se corta, el siguiente
# arranque del servicio (al reconectar) completa el dueño de un disco nuevo.
TimeoutStartSec=2h
# %i: el nombre del núcleo tal cual (sdb1, dm-0), sin desescapar («-» seguiría siendo «-»).
ExecStart=$HELPER add %i
EOF
}

do_install() {
  if real_system && [[ $EUID -ne 0 ]]; then
    die "run as root (or use --dry-run / --root)"
  fi
  [[ -f "$SCRIPT_DIR/fd-disk" && -f "$SCRIPT_DIR/fd-disk-mount" ]] ||
    die "fd-disk and fd-disk-mount must be next to this script"
  if real_system; then
    for cmd in systemctl udevadm systemd-mount blkid findmnt lsblk; do
      command -v "$cmd" >/dev/null 2>&1 || die "missing command: $cmd (systemd + util-linux)"
    done
  fi

  echo "disks dir: $DISKS_DIR (unit $MOUNT_UNIT)"
  check_disks_path
  check_disks_content
  local d=$ROOT$DISKS_DIR
  if [[ $DRY_RUN -eq 1 ]]; then
    [[ -d "$d" ]] || echo "would create: $DISKS_DIR (root:root 0755)"
  else
    if [[ ! -d "$d" ]]; then
      mkdir -p "$(dirname "$d")"
      mkdir -m 0755 "$d"
      CHANGED=1
      echo "created: $DISKS_DIR"
    else
      echo "exists: $DISKS_DIR"
    fi
    # Siempre root:root 0755 (M1): con un disco sin montar, el contenedor (uid sin privilegios)
    # no puede escribir ni en la raíz ni en el punto de montaje vacío.
    if [[ -z "$ROOT" ]]; then chown root:root "$d"; fi
    chmod 0755 "$d"
    check_disks_path
  fi
  remove_previous_unit
  secure_etc_dir
  gen_conf | put "$CONF" 0644
  gen_mount_unit | put "$MOUNT_UNIT_PATH" 0644
  gen_service | put "$SERVICE" 0644
  gen_rule | put "$RULE" 0644
  put "$HELPER" 0755 <"$SCRIPT_DIR/fd-disk-mount"
  put "$TOOL" 0755 <"$SCRIPT_DIR/fd-disk"
  # Lista de discos autorizados: se crea vacía una vez y nunca se sobrescribe (la gestiona fd-disk).
  if [[ -e "$ROOT$ALLOW" ]]; then
    echo "kept: $ALLOW"
  else
    printf '%s\n' "# Fer's Drive · discos autorizados (UUID nombre); los gestiona fd-disk label/allow/forget." |
      put "$ALLOW" 0644
  fi

  if [[ $CHANGED -eq 1 ]]; then
    run systemctl daemon-reload
    run udevadm control --reload-rules
  else
    echo "no file changed"
  fi
  # Siempre (idempotente, L2): la unidad habilitada y activa, y los discos ya conectados montados.
  run systemctl enable --now "$MOUNT_UNIT"
  run udevadm trigger --action=add --subsystem-match=block "--property-match=ID_FS_LABEL=FDRIVE-*"
  cat <<EOF

Siguiente paso (una vez): en el .env de Fer's Drive
  FD_DISKS_DIR=$DISKS_DIR
  COMPOSE_FILE=docker-compose.example.yml:deploy/compose.disks.yml
y recrea el contenedor de la app. Luego etiqueta cada disco (sudo fd-disk list; sudo fd-disk label
/dev/sdX1 disco1, que también lo autoriza; si ya tiene etiqueta FDRIVE-: sudo fd-disk allow /dev/sdX1)
y conéctalo: aparece en Admin → Almacenamiento → Asistente.
EOF
}

# /etc/fers-drive (configuración y lista de autorizados): siempre root:root 0755, también si ya
# existía; nunca un enlace. El ayudante no confía en archivos de un directorio escribible por otros.
secure_etc_dir() {
  local d=$ROOT${CONF%/*}
  [[ ! -L "$d" ]] || die "${CONF%/*} is a symlink: refusing"
  [[ ! -e "$d" || -d "$d" ]] || die "${CONF%/*} is not a directory: refusing"
  if [[ $DRY_RUN -eq 1 ]]; then
    echo "would ensure: ${CONF%/*} (root:root 0755)"
    return
  fi
  mkdir -p "$d"
  if [[ -z "$ROOT" ]]; then chown root:root "$d"; fi
  chmod 0755 "$d"
}

# L3: si la instalación anterior usaba otro directorio de discos, se quita su unidad (los discos
# montados dentro se desmontan; sus datos no se tocan).
remove_previous_unit() {
  [[ -n "$PREV_DIR" && "$PREV_DIR" != "$DISKS_DIR" ]] || return 0
  local old_unit
  old_unit=$(escape_path "$PREV_DIR")
  echo "previous disks dir: $PREV_DIR (unit $old_unit): removing it"
  if real_system; then
    while IFS= read -r target; do
      [[ -n "$target" && "$target" != "$PREV_DIR" ]] || continue
      run systemctl stop "$(escape_path "$target")" || true
    done < <(findmnt -rn -o TARGET | awk -v d="$PREV_DIR/" 'index($0, d) == 1')
    run systemctl disable --now "$old_unit" || true
  else
    run systemctl disable --now "$old_unit"
  fi
  remove "/etc/systemd/system/$old_unit"
}

do_uninstall() {
  if real_system && [[ $EUID -ne 0 ]]; then
    die "run as root (or use --dry-run / --root)"
  fi
  if real_system; then
    # Primero los discos montados dentro (se desmontan; los datos de los discos no se tocan).
    while IFS= read -r target; do
      [[ -n "$target" && "$target" != "$DISKS_DIR" ]] || continue
      run systemctl stop "$(escape_path "$target")" || true
    done < <(findmnt -rn -o TARGET | awk -v d="$DISKS_DIR/" 'index($0, d) == 1')
    run systemctl disable --now "$MOUNT_UNIT" || true
  else
    echo "would run: systemctl stop <mounts under $DISKS_DIR>"
    run systemctl disable --now "$MOUNT_UNIT"
  fi
  remove "$RULE"
  remove "$SERVICE"
  remove "$MOUNT_UNIT_PATH"
  remove "$HELPER"
  remove "$TOOL"
  remove "$CONF"
  remove "$ALLOW"
  if [[ $DRY_RUN -eq 0 ]]; then
    rmdir "$ROOT/usr/local/libexec/fers-drive" 2>/dev/null || true
    rmdir "$ROOT/etc/fers-drive" 2>/dev/null || true
  fi
  run systemctl daemon-reload
  run udevadm control --reload-rules
  echo "El directorio $DISKS_DIR y sus puntos de montaje vacíos se conservan (bórralos a mano si quieres)."
  echo "Quita FD_DISKS_DIR y deploy/compose.disks.yml del .env y recrea el contenedor."
}

# Diagnóstico de solo lectura: no cambia nada.
do_status() {
  echo "disks dir: $DISKS_DIR (unit $MOUNT_UNIT)"
  for f in "$CONF" "$ALLOW" "$MOUNT_UNIT_PATH" "$SERVICE" "$RULE" "$HELPER" "$TOOL"; do
    if [[ -e "$ROOT$f" ]]; then echo "present: $f"; else echo "missing: $f"; fi
  done
  if [[ -n "$ROOT" ]]; then
    echo "(--root: no system state is read)"
    return
  fi
  if command -v findmnt >/dev/null 2>&1; then
    echo "--- propagation of the disks dir and of / (needs shared):"
    findmnt -o TARGET,SOURCE,FSTYPE,PROPAGATION --target "$DISKS_DIR" 2>/dev/null || echo "$DISKS_DIR does not exist"
    findmnt -o TARGET,PROPAGATION / || true
    echo "--- mounts under the disks dir:"
    findmnt -rn -o TARGET,SOURCE,FSTYPE,OPTIONS | awk -v d="$DISKS_DIR/" 'index($1, d) == 1' || true
  fi
  if command -v systemctl >/dev/null 2>&1; then
    echo "--- units:"
    echo "$MOUNT_UNIT: $(systemctl is-enabled "$MOUNT_UNIT" 2>/dev/null || true) / $(systemctl is-active "$MOUNT_UNIT" 2>/dev/null || true)"
    systemctl list-units --all --no-legend 'fd-disk-mount@*' 2>/dev/null || true
  fi
}

case "$ACTION" in
  install) do_install ;;
  uninstall) do_uninstall ;;
  status) do_status ;;
esac
