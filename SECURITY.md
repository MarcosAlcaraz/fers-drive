# Security policy

Fer's Drive is end-to-end encrypted file storage: a vulnerability can expose people's files. Reports are very welcome.

## Reporting a vulnerability

- **Please do not open a public issue.** Use GitHub's private vulnerability reporting: **Security → Report a vulnerability** on this repository.
- Include the affected version or commit, the component (`packages/crypto`, API, web, deployment), steps to reproduce and the impact you see. A proof of concept against your own local instance is ideal.
- Never test against instances you do not operate, and do not access other people's data.

You can expect an acknowledgement within 7 days and a first assessment within 14 days. Fixes are released as a new version with a `CHANGELOG.md` entry and a GitHub security advisory; credit is given unless you prefer otherwise.

## Supported versions

Only the latest released version (and `main`) receives security fixes while the project is in the `0.x` series.

## Threat model (summary)

The full design is in [docs/criptografia.md](docs/criptografia.md) (§5 «Modelo de amenazas»). In short:

**Protected**

- A curious administrator or a passive, compromised server: file contents and names are encrypted in the browser; the server only stores ciphertext, wrapped keys and an Argon2id hash of a derived authentication key, never the password or key material.
- Theft of the disk or a backup (an offline dictionary attack at Argon2id cost remains: use strong passwords).
- Tampering with stored data by the server (authenticated encryption with bound AAD, end-of-file markers, signed grants and backups).
- Substitution of public keys for shares (trust on first use with visible fingerprints) and of file-request keys (key in the URL fragment).

**Not protected**

- An actively malicious server that serves modified JavaScript (as with any web-based E2EE application), or a CDN/proxy injecting scripts. Mitigations: strict CSP with Trusted Types, no third-party scripts (Turnstile isolated on its own origin), keys confined to a worker.
- XSS while a session is unlocked (mitigated by the CSP; reports are in scope).
- Rollback or hiding of data by the server, except where epoch floors and keyring counters detect it.
- Plaintext during the admin's USB import (read on the server by design).

**Metadata visible to the server**: sizes, chunk counts, tree structure, timestamps, who shares with whom, links and requests, access patterns and IPs, quotas and user names.

## Scope

In scope: this repository's code, the example Compose file and the Docker image. Out of scope: vulnerabilities in a specific operator's deployment (contact that operator), denial of service by volume against instances you do not operate, and issues requiring a compromised client device.
