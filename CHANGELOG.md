# Changelog

All notable changes to this project are documented in this file. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added

- Android app: update button in the header when a new version is published. The app checks when it is opened or brought back, at most every 15 minutes, and the check can be turned off in Settings. It needs both this app version and a server with this change.
- Android app: native implementation of the encryption format, checked against the same test vectors as the web app. It is the first step towards a fully native app; the download is larger because it includes libsodium.
- Android app: native sign-in screen with two-step verification. The password is typed and processed in the app and never reaches the web page, which receives the master key once, sealed. The web form stays available and is used with servers that do not have this change.
- Android app: native sign-up with an invitation link, first-time setup (with mandatory two-step verification for the administrator) and account recovery. The new password and the recovery key are created and shown in the app and never reach the web page. The link can be pasted in "Add server". The web pages stay available, and are used with servers that do not have this change.
- Videos in the viewer: every known format is tried (also MKV, 3GP, AVI and WMV, and files uploaded without a type), playback continues at the same point after a long pause, and a clear message with a download button appears when the device cannot play a file. The Android app can also open it with another app.
- Android app: native file browser, now the default screen. It can be turned off in Settings, and stays off for anyone who had turned it off. If you were already signed in, it asks for your password once and explains why; you can keep using the web page instead, and it remembers that for the account. My Drive is synchronised, decrypted and downloaded by the app's own code, with list and grid layouts, sorting, resumable downloads, "Open with" and "Send to another app". Sharing, versions and the trash still open in the web page and back returns to the browser. Opening the exact item needs a server with this change; older servers open its folder.
- Android app: the native file browser can now create folders, rename, move, copy, star and move to trash (with undo and multi-select), and upload files and folders, including what other apps share. Uploads can be paused, resume after a network cut and, when Android keeps access to the file, after the app is closed. Changes that need new keys, such as moving something out of a shared folder, open in the web page. Copying files needs a server that checks the source version; with older servers it is offered in the web page. Uploads and large downloads share one notification, which never shows file names.
- Android app: the native file browser now includes Shared with me, search with filters, Recent, Starred and thumbnails. Shared items open only from people whose keys you have accepted; accepting someone still happens in the web page. Before writing to a shared folder the app checks the current permission and keys, and never writes with outdated ones. Search runs on the phone and sends nothing to the server. Photos uploaded from the app get their encrypted thumbnail right away.
- Android app: the file browser opens instantly with the last synchronised copy of your drive and lets you look around and search without a connection. The copy is encrypted, contains no keys and is deleted when you sign out.
- Android app: the side menu of the native file browser shows the storage used and left. For an administrator without a quota, what is left on the server.
- Android app: photos, videos, audio, PDF and text open in a native viewer instead of the web page. Swipe to move through the files of the list, pinch or double-tap to zoom, and use the same actions as in the list. Videos play without downloading the whole file, and nothing decrypted is written to the phone. Images and PDF files are decoded in an isolated process with no permissions. "View on the web" stays available. The download is larger because it includes the Media3 player.
- Android app: sharing is now native. Share with people as reader or editor, compare their fingerprint, change the role or remove access; create, edit, send and revoke public links with password, expiry and download limit; and request files, whose uploads are accepted automatically. You can also accept someone who shares with you for the first time and remove items from Shared with me. Removing access, revoking a link or moving something out of a shared folder changes the keys in the app; if it is interrupted, it resumes by itself.
- Android app: native account settings: change the password, two-step verification (also opening the code directly in an authenticator app), a new recovery key, active sessions, notices about failed sign-in attempts and the data kept on the phone. If the connection drops while changing the password, the app checks which one is in use and tells you, even after being closed. App settings are now separate and include a light or dark theme; forgetting key references after a backup restore moved to the account settings and affects only that account.
- Web app: `/folders/<id>#item=<id>` opens an item of a folder and `#select=<id>` selects it. Going back or to another page closes an open preview.
- Android app: native trash. See when each item was deleted and the days left, sort, select several, restore, delete forever or empty it. Restoring something out of a folder that no longer exists changes its keys if someone would lose access. Deleting forever also removes what your key ring kept about it.
- Android app: native details panel for files, folders and selections, also from the viewer, with the versions of a file (view, download, restore or delete an old one) and, for your own items, who has access, links and file requests.
- Android app: only administration, USB imports and "View on the web" still open the web page from the file browser; administrators find Administration in the side menu.
- Android app: when space is low, the side menu says what can be freed and links to the trash.
- Android app: full-screen video. Videos stop when the app locks or you switch accounts.

### Fixed

- Security, web app: changing someone's role now checks your own signature on the existing grant before signing the new one. A malicious server could have had you sign a folder key of its own and read what that person uploaded afterwards. Key rotation also rejects older keys served for folders inside the one being rotated.
- Security, web app: when updating keys, a person whose signing key changed no longer receives the new key, even if their encryption key is the same. The update finishes without them and says why.
- Web app: updating keys no longer renames items with an unreadable name without asking. The confirmation now lists each unreadable item with its name and location, and what would happen to it, and is valid only for that list.
- Security, web app: revoked links and deleted requests are no longer forgotten when the list is full (5000). Only those that can no longer open anything are dropped; if there are none, the operation is refused.
- Web app: deleting a file request while a new file arrives no longer leaves that file impossible to accept.
- Web app: moving, restoring or writing to a shared item now tells you who lost access when its keys are updated, and why.
- The service worker could not be installed when Turnstile runs on a dedicated origin (`FD_TURNSTILE_ORIGIN`), so videos were downloaded in full before playing, and those over 256 MB did not play. Closing the viewer now also stops that download.
- Copying a file while another device uploads a new version of it could create a copy that cannot be decrypted. The copy request now names the source version and is repeated with the new key if it changed.
- Web app: the current version of a file must match the synchronised tree, so a server cannot pass off an older version as the current one.
- Android app: on Android 8 and 9, downloads with the same name can no longer overwrite each other or an existing file.
- Android app: a file waiting for "Open with" or "Share" behind the app lock is deleted, not opened, if you sign out, the session changes or the account is removed.

## [0.2.0] - 2026-12-26

### Added

- Android app (`apps/android`): a thin Kotlin/Compose shell around the server's web app, with several servers and accounts signed in side by side in isolated profiles, sharing into Fer's Drive, saving/opening/sharing decrypted files, upload notification, biometric lock and new-version notice. It needs a server running 0.2.0 or later.
- Phone layout for the web app: touch sheets, floating "New" button, long press with context menu and multi-select, 44 px targets, safe areas.
- Section index in the admin panel with the active section highlighted and status dots; sliding tabs on phones.
- Automatic disks: new disks mounted under `FD_DISKS_ROOT` are detected and offered in the storage wizard, with optional host scripts (`deploy/host`).
- Audit log retention (`FD_AUDIT_RETENTION_DAYS`, 90 days by default).

### Changed

- The recovery key confirmation ignores separators and accepts O for 0 and I or L for 1.

### Fixed

- Sign-up waits for the Cloudflare Turnstile check instead of failing with "security check not passed", and the server logs why a check was rejected.
- Horizontal scrolling on phones narrower than 392 px.
- "Details" opened from an item's menu on touch screens showed the current folder.
- Releasing a long press no longer picks the menu option under the finger on short screens.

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

[Unreleased]: https://github.com/MarcosAlcaraz/fers-drive/compare/v0.2.0...HEAD
[0.2.0]: https://github.com/MarcosAlcaraz/fers-drive/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/MarcosAlcaraz/fers-drive/releases/tag/v0.1.0
