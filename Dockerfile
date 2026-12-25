# Fer's Drive: una sola imagen con la API (Fastify) y la web estática (React PWA).
# Build context: la raíz del repositorio.

# Imagen base fijada por digest (índice multi-arquitectura de node:22-alpine). Para actualizarla:
#   docker buildx imagetools inspect node:22-alpine   → «Digest:», y sustituirlo en los dos FROM
# (en el repositorio público, Dependabot lo propone solo).
FROM node:26-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33 AS build
ENV CI=true
WORKDIR /repo
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
COPY packages/shared/package.json packages/shared/
COPY packages/crypto/package.json packages/crypto/
RUN pnpm install --frozen-lockfile
COPY tsconfig.base.json ./
COPY apps ./apps
COPY packages ./packages
# Marca por defecto para el manifest PWA (opcional; en ejecución manda /api/instance).
ARG FD_BRAND_NAME=
ARG FD_BRAND_COLOR=
RUN FD_BRAND_NAME="$FD_BRAND_NAME" FD_BRAND_COLOR="$FD_BRAND_COLOR" pnpm build
# Solo dependencias de producción de la API (incluye @fers-drive/shared compilado).
RUN pnpm --filter @fers-drive/api deploy --prod --legacy /out \
  && cp -r apps/web/dist /out/web

FROM node:26-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33 AS runtime
# Metadatos OCI; el flujo de publicación (release-image.yml) añade versión, revisión y origen.
LABEL org.opencontainers.image.title="Fer's Drive" \
  org.opencontainers.image.description="Self-hosted, end-to-end encrypted file service" \
  org.opencontainers.image.licenses="AGPL-3.0-or-later"
# UV_THREADPOOL_SIZE (D-033): 8 hilos de libuv (disco, Argon2, zlib) en vez de 4.
ENV NODE_ENV=production \
  UV_THREADPOOL_SIZE=8 \
  FD_HOST=0.0.0.0 \
  FD_PORT=3000 \
  FD_WEB_DIST=/app/web \
  FD_STORAGE_ROOT=/data/storage
WORKDIR /app
COPY --from=build --chown=root:root /out /app
RUN mkdir -p /data/storage && chown -R node:node /data && chmod 700 /data/storage
USER node
VOLUME ["/data"]
EXPOSE 3000
HEALTHCHECK --interval=15s --timeout=3s --start-period=20s --retries=5 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.FD_PORT||3000)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "dist/server.js"]
