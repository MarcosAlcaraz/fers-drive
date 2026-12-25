#!/usr/bin/env bash
# Despliegue de Fer's Drive desde un clon local del repositorio (ejemplo genérico).
#
# Estructura esperada en FD_DEPLOY_DIR (por defecto, el directorio de este script):
#   src/                   clon del repositorio (se despliega con `git checkout --detach <ref>`)
#   .env                   configuración y secretos (chmod 600; ver .env.example)
#   compose.override.yml   opcional: tus volúmenes extra (disco de respaldo, más destinos…)
#
# Uso:
#   ./deploy.sh            despliega origin/main
#   ./deploy.sh <ref>      despliega una rama, etiqueta o commit (también para volver atrás)
#
# Guarda el commit desplegado antes en .previous-commit; si la app no queda sana, indica el comando
# para volver a él. No borra datos ni volúmenes.
set -euo pipefail

DEPLOY_DIR="${FD_DEPLOY_DIR:-$(cd "$(dirname "$0")" && pwd)}"
PROJECT="${FD_COMPOSE_PROJECT:-fers-drive}"
REF="${1:-origin/main}"
cd "$DEPLOY_DIR"

# Puerto del host publicado (FD_HTTP_PORT del .env, 3000 por defecto).
PORT="$(sed -n 's/^FD_HTTP_PORT=//p' .env | tail -n1)"
PORT="${PORT:-3000}"
HEALTH_URL="${FD_HEALTH_URL:-http://127.0.0.1:${PORT}/api/health}"

compose_files=(-f src/docker-compose.example.yml)
[[ -f compose.override.yml ]] && compose_files+=(-f compose.override.yml)
compose() { docker compose -p "$PROJECT" --env-file .env "${compose_files[@]}" "$@"; }

prev="$(git -C src rev-parse HEAD)"
git -C src fetch --prune origin
git -C src checkout --detach "$REF"
new="$(git -C src rev-parse HEAD)"
echo "Desplegando $new (antes: $prev)"

compose build app
compose up -d

echo -n "Esperando a $HEALTH_URL "
for _ in $(seq 1 60); do
  if curl -fsS --max-time 3 "$HEALTH_URL" >/dev/null 2>&1; then
    echo " OK"
    [[ "$prev" != "$new" ]] && echo "$prev" > .previous-commit
    curl -fsS "$HEALTH_URL"; echo
    exit 0
  fi
  echo -n "."
  sleep 2
done
echo
echo "La app no responde sana. Revisa: docker compose -p $PROJECT logs --tail=200 app" >&2
echo "Para volver al commit anterior: $0 $prev" >&2
exit 1
