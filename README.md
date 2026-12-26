# Fer's Drive

A self-hosted, Google-Drive-style file service with **end-to-end encryption** and an **open-source** license (AGPLv3). Anyone can clone it, deploy it and rebrand it (name, logo, colour); a small visible credit to its author is kept.

**English** · [Español](README.es.md)

> The user interface ships in Spanish and English. Most of the detailed operator documentation is currently in Spanish ([README.es.md](README.es.md), [docs/despliegue.md](docs/despliegue.md)); translations are welcome.

## Highlights

- **End-to-end encrypted**: file contents *and* names are encrypted in the browser (Argon2id, XChaCha20-Poly1305, AES-GCM, X25519 sealed boxes and Ed25519 signatures via WebCrypto and libsodium). The server and its administrator never see plaintext or keys. Design and threat model: [docs/criptografia.md](docs/criptografia.md).
- **Drive-like web app (PWA)**: grid/list views, drag and drop, context menus, multi-select, move/copy/rename, stars, recents, search over names decrypted locally, previews and thumbnails generated in the browser and stored encrypted.
- **Android app**: a thin shell around the web app with several isolated accounts, sharing into Fer's Drive, saving and opening decrypted files and biometric lock ([docs/android.md](docs/android.md), in Spanish).
- **Sharing**: with other users (viewer/editor, public-key sealed), public links with the key in the URL fragment (expiry, password, revocation), and file requests for anonymous uploads with limits.
- **Storage**: resumable chunked uploads (≤ 50 MB per request, works behind tunnels that cap request size), Range downloads, trash (30 days), versions, quotas, multiple storage targets and a disk pool (spread, mirror, fill in order) with verified migration.
- **Operations**: invitation-only accounts, mandatory TOTP for admins, recovery keys, rate limiting and lockouts, per-user bandwidth and concurrency limits adjustable live, signed and verifiable backups with tested restore, read-only USB import for the admin, optional Cloudflare Turnstile, admin-only maintenance mode.
- **Brandable**: instance name, logo and colour are configuration; the attribution "Fer's Drive, by Fernando Alcaraz" stays (AGPLv3 §7(b), see [License](#license-and-credits)).

## Quick start (Docker Compose)

Requirements: Docker with Compose v2, a host with ~2 CPU / 2 GB available and an HTTPS reverse proxy or tunnel in front.

```bash
git clone <this repository> fers-drive && cd fers-drive
cp .env.example .env
# Edit .env: at least FD_POSTGRES_PASSWORD, FD_SERVER_SECRET (openssl rand -base64 48),
# FD_TOTP_ENC_KEY (openssl rand -hex 32) and FD_PUBLIC_URL (e.g. https://drive.example.com)
docker compose -f docker-compose.example.yml up -d --build
curl http://127.0.0.1:3000/api/health
docker compose -f docker-compose.example.yml exec app node dist/cli.js create-admin admin
```

`create-admin` prints a one-time setup link: open it, choose a password, store the recovery key and enable TOTP. Invite users from the admin panel.

The app listens on `127.0.0.1` only; put it behind your reverse proxy or tunnel and set `FD_TRUST_PROXY` to the address your proxy connects from. Full self-hosting guide (directory layout, proxy, recommended limits, Turnstile, backups, extra disks, upgrades and rollback, prebuilt images): [docs/despliegue.md](docs/despliegue.md).

**Source code offer (AGPLv3 §13).** Every page links to the source code. Set `FD_SOURCE_URL` to the source of the exact version you run; if you run a modified version you must publish it. Without it, the app links to the unmodified upstream repository and the admin status page shows a warning.

## Configuration

All settings are `FD_*` environment variables validated at startup; an invalid value stops the API naming the variable (never its value). The annotated reference is [.env.example](.env.example); the full table is in [README.es.md](README.es.md#configuración). The essentials:

| Variable | Default | Description |
| --- | --- | --- |
| `FD_DATABASE_URL` | — (required) | `postgres://` URL (the example Compose builds it from `FD_POSTGRES_*`) |
| `FD_SERVER_SECRET` | — (required, ≥ 32 chars) | Server secret (dummy prelogin salts, backup signatures). Keep an offline copy: backups cannot be restored without it |
| `FD_TOTP_ENC_KEY` | — (required) | 32-byte key (hex or base64) encrypting TOTP secrets |
| `FD_PUBLIC_URL` | — | Public URL of the instance |
| `FD_TRUST_PROXY` / `FD_CLIENT_IP_HEADER` | private ranges / — | Trusted proxy IPs/CIDRs and the header carrying the real client IP (e.g. `cf-connecting-ip`) |
| `FD_BRAND_NAME` / `FD_BRAND_COLOR` / `FD_BRAND_LOGO_URL` | `Fer's Drive` / `#0b7a6e` / — | Branding |
| `FD_SOURCE_URL` | — | Source code of this instance (AGPLv3 §13) |
| `FD_TURNSTILE_SITE_KEY` / `FD_TURNSTILE_SECRET` / `FD_TURNSTILE_ORIGIN` | — | Optional Cloudflare Turnstile, ideally on a dedicated origin |
| `FD_STORAGE_MAX_GB` / `FD_STORAGE_MIN_FREE_GB` | `150` / `50` | Global storage cap and minimum free disk space |
| `FD_DISKS_ROOT` / `FD_DISKS_DIR` | — | Automatic disks: plug in a disk labelled `FDRIVE-<name>` and it shows up in the admin wizard (one-time host setup with `deploy/host/install-disks.sh`, Compose file `deploy/compose.disks.yml`; see [docs/despliegue.md](docs/despliegue.md#discos-automáticos-recomendado)) |
| `FD_DEFAULT_QUOTA_BYTES` | 20 GB | Default per-user quota |
| `FD_AUDIT_RETENTION_DAYS` | `90` | Days security audit logs are kept before the maintenance job purges them (minimum `7`). State this number under «Retention» in the privacy notice; the admin panel shows it next to the notice editor, together with the database backup retention |
| `FD_CPU_LIMIT` / `FD_MEM_LIMIT` / `FD_CPU_SHARES` | `2` / `2g` / `512` | Container limits in the example Compose |

## Development

Requirements: Node 22+, Corepack and Docker.

```bash
corepack enable
pnpm install
pnpm db:up        # development PostgreSQL on 127.0.0.1:55440
pnpm dev          # API on :3000 (migrates on start) and web on http://localhost:5173
```

| Command | What it does |
| --- | --- |
| `pnpm lint` / `pnpm typecheck` / `pnpm build` | ESLint + Prettier, strict TypeScript, build all packages |
| `pnpm test` | Vitest unit and integration tests (DB tests are skipped without Postgres unless `FD_REQUIRE_DB=1`) |
| `pnpm test:pool1` | API suite with a one-connection pool |
| `pnpm test:browser` | Crypto vectors and worker in real browsers |
| `pnpm e2e` | Playwright end-to-end tests (needs `pnpm build` and Postgres) |

Stack: TypeScript · Node 22 · Fastify 5 · PostgreSQL + Drizzle · React 19 + Vite (PWA) · i18next · pnpm · Vitest · Playwright.

```
apps/api        Fastify API, admin CLI, migrations; serves the web build in production
apps/web        React PWA: explorer, in-browser crypto (worker), admin panel
packages/crypto End-to-end encryption (see docs/criptografia.md)
packages/shared Shared zod schemas and types
tools/load      Load and abuse generator
openspec/       Behaviour specifications
```

Code comments and specs refer to design decisions by id (`D-0xx`); the decision log itself is not published yet.

See [CONTRIBUTING.md](CONTRIBUTING.md) for the workflow and [SECURITY.md](SECURITY.md) to report vulnerabilities. Changes per release: [CHANGELOG.md](CHANGELOG.md).

## License and credits

[GNU AGPLv3](LICENSE) (`AGPL-3.0-or-later`) with an [additional term under section 7(b)](LICENSE-ADDITIONAL-TERMS.md): every instance, even when renamed or rebranded, must visibly display the attribution **"Fer's Drive, by Fernando Alcaraz"** linking to [github.com/MarcosAlcaraz](https://github.com/MarcosAlcaraz). The web app shows it in the page footer, next to the source code link. Third-party licenses: [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md). Licensing metadata: [REUSE.toml](REUSE.toml).

The interface follows common file-manager interaction patterns; it uses no Google branding, logos, icons or assets (icons: [Lucide](https://lucide.dev), ISC).

Copyright (C) 2026 Fernando Alcaraz.
