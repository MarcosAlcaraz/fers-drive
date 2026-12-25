# Changelog

All notable changes to this project are documented in this file. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.1.0] - 2026-12-25

First public release.

### Added

- End-to-end encryption in the browser (`packages/crypto`): Argon2id split into authentication and key-encryption keys, per-node keys, per-version content keys, chunked AES-256-GCM file format with Range support, XChaCha20-Poly1305 envelopes, X25519 sealed boxes and Ed25519 signatures, recovery keys.
- Invitation-only accounts, sessions with in-browser unlock, mandatory TOTP for admins, password change, recovery, admin account reset, editable privacy notice, strict CSP with Trusted Types.
- Encrypted file tree, storage targets with atomic writes and integrity checks, global cap and minimum free space.
- Resumable chunked uploads (≤ 50 MB per request), Range downloads, zip in the browser.
- Drive-style web explorer (PWA): light/dark themes, grid/list, drag and drop, context menu, details, multi-select, move/copy/rename/star, duplicate dialog, upload tray; Spanish and English.
- Trash (30 days), file versions, quotas and admin usage panel.
- Configurable, signed and verifiable backups of encrypted files and database, with restore.
- Sharing with users (viewer/editor) using public keys, public links (key in the URL fragment, expiry, password, revocation) and file requests.
- Name search over a locally decrypted index, Recent and Starred views, thumbnails and previews generated in the browser and stored encrypted.
- Abuse protections: live-adjustable per-user limits (concurrent uploads, bandwidth, requests), metrics, optional Cloudflare Turnstile on a dedicated origin, progressive lockouts, admin-only mode, network hardening (authentication before body, memory budget, bounded JSON).
- Read-only USB import for the admin, encrypted with the admin's public key.
- Multiple storage targets and a pool (spread, mirror, fill in order) with a setup wizard and verified migration.
- Load and abuse generator (`tools/load`).
- Docker image and example Compose file with resource limits and container hardening; self-hosting guide.
- AGPLv3 license with a visible attribution term (7(b)); the footer links to the source code (`FD_SOURCE_URL`, with an upstream fallback) and the admin status warns when it is not set.

[Unreleased]: https://github.com/MarcosAlcaraz/fers-drive/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/MarcosAlcaraz/fers-drive/releases/tag/v0.1.0
