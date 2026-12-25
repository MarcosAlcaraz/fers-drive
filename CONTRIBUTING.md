# Contributing

Thanks for your interest in Fer's Drive. Issues and pull requests are welcome in English or Spanish.

## Ground rules

- **End-to-end encryption is non-negotiable.** No change may let the server or the administrator see file contents, file names or user keys. Use only audited primitives (WebCrypto, libsodium); never invent cryptography. Changes to the crypto design need an update to [docs/criptografia.md](docs/criptografia.md) and test vectors.
- **Users never reach other users' data** without explicit permission. Disk paths are never built from user input without normalising and confining them to the storage root.
- **Clean-room implementation.** Do not copy code from other file-sync or storage products, or from projects whose license is incompatible with AGPLv3. Do not use Google branding, logos, icons or assets (the layout may resemble common file managers).
- **No instance-specific values** (hostnames, paths, secrets) in code or docs; everything an operator changes is configuration.
- Keep the attribution "Fer's Drive, by Fernando Alcaraz" (license term 7(b)).
- The UI is translated: add every string to both `apps/web/src/locales/es.json` and `en.json`.

## Workflow

1. For anything beyond a small fix, open an issue first to agree on the approach.
2. Behaviour is specified with [OpenSpec](https://github.com/Fission-AI/OpenSpec): non-trivial changes add a folder under `openspec/changes/<name>/` with `proposal.md`, `design.md`, `tasks.md` and spec deltas, validated with `openspec validate <name> --strict`. Specs are written in Spanish with structural headings and SHALL/MUST in English.
3. Work on a branch, keep commits focused, and open a pull request describing what changed and how you verified it.
4. CI must be green.

Code comments and specs refer to design decisions by id (`D-0xx`). The decision log is not published yet; if a decision is unclear, ask in the issue.

## Local checks

```bash
corepack enable && pnpm install
pnpm db:up                       # development PostgreSQL (Docker)
pnpm lint && pnpm typecheck && pnpm build
FD_REQUIRE_DB=1 pnpm test
pnpm test:pool1                  # API suite with a single DB connection
pnpm exec playwright install chromium && pnpm e2e
```

Tests for security-relevant changes should include negative cases (authorization, cross-user isolation, quota limits, path traversal, tampered ciphertext).

## License

By contributing you agree that your contribution is licensed under the [GNU AGPLv3 or later](LICENSE) with the [additional terms](LICENSE-ADDITIONAL-TERMS.md) of this project. Security issues: see [SECURITY.md](SECURITY.md).
