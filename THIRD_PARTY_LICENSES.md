# Third-party licenses

Inventory of the dependencies of Fer's Drive and their licenses, generated from `pnpm-lock.yaml` with `pnpm -r licenses list --prod --json` (production) and `pnpm licenses list --json` (development tooling) on 2026-12-25. Regenerate it when dependencies change.

## Compatibility with AGPL-3.0-or-later

All licenses found are permissive and compatible with distribution under AGPL-3.0-or-later: MIT (87), ISC (8), BlueOak-1.0.0 (6), BSD-3-Clause (3), Apache-2.0 (2), Unlicense (1) in production dependencies. No GPL-incompatible, copyleft-conflicting, non-commercial or unknown licenses were found.

Notes:

- **BlueOak-1.0.0** (glob, minimatch, lru-cache and related packages by the same author) is a permissive license compatible with the GPL family.
- **Unlicense** (`postgres`) is a public-domain dedication.
- Development-only tooling (not shipped in the image or the web bundle) additionally uses **MPL-2.0** (`lightningcss`, used by Vite at build time; file-level copyleft that does not extend to this project) and **CC-BY-4.0** (`caniuse-lite` browser data used at build time).
- Icons come from **Lucide** (`lucide-react`, ISC). The logo (`apps/web/public/icon.svg`) is original. No Google fonts, icons or assets are used.
- No code from other file-sync or storage products is included (clean-room implementation).
- **Apache-2.0** (`pdfjs-dist`, and others) is compatible with GPLv3-family licenses (one-way: Apache-2.0 code may be included in AGPLv3 works).

Development-only dependencies by license: MIT (190), Apache-2.0 (20), ISC (8), BSD-2-Clause (8), BSD-3-Clause (4), MPL-2.0 (2), CC-BY-4.0 (1).

## Assets bundled from pdf.js

The web build copies these files from `pdfjs-dist` to `/pdfjs/` (see `apps/web/vite.config.ts`), together with their license files (`LICENSE_*`), which are shipped next to them:

| Files | Origin | License |
| --- | --- | --- |
| `standard_fonts/LiberationSans-*.ttf` | Liberation fonts (Red Hat) | GPL-2.0 with the font embedding exception (`LICENSE_LIBERATION`). Distributed as separate, unmodified data files alongside the program (mere aggregation), not combined with AGPL code |
| `standard_fonts/Foxit*.pfb` | Foxit fonts via PDFium | BSD-3-Clause (`LICENSE_FOXIT`) |
| `wasm/jbig2.wasm` | PDFium JBIG2 decoder, built by Mozilla | BSD-3-Clause (`LICENSE_JBIG2`); build glue Apache-2.0 (`LICENSE_PDFJS_JBIG2`) |
| `wasm/openjpeg.wasm` | OpenJPEG | BSD-2-Clause (`LICENSE_OPENJPEG`); build glue BSD-2-Clause (`LICENSE_PDFJS_OPENJPEG`) |
| `wasm/qcms_bg.wasm` | qcms (Mozilla) | MIT (`LICENSE_QCMS`, `LICENSE_PDFJS_QCMS`) |
| `LICENSE_QUICKJS`, `LICENSE_PDFJS_QUICKJS` | QuickJS | MIT. Only the license files are copied: the QuickJS engine (PDF scripts) is excluded from the build |

## Platform-specific native binaries

`pnpm-lock.yaml` lists optional native packages for every platform; only the one matching the target is installed. In the Docker image (`node:22-alpine`, musl) that is `@node-rs/argon2-linux-x64-musl` on `linux/amd64` and `@node-rs/argon2-linux-arm64-musl` on `linux/arm64`, both MIT like `@node-rs/argon2`. The tables above were generated on `linux/x64` (glibc); the build-only native packages (`lightningcss-*`, `@rolldown/binding-*`, `@esbuild/*`) follow the same licenses as their parent packages on every platform.

## Android app: encryption libraries

Shipped in the APK (`apps/android`) for `arm64-v8a`, `armeabi-v7a` and `x86_64`:

| Library | Version | License |
| --- | --- | --- |
| [lazysodium-android](https://github.com/terl/lazysodium-android) | 5.2.0 | MPL-2.0 (file-level copyleft, compatible with AGPLv3; used unmodified) |
| [libsodium](https://github.com/jedisct1/libsodium) (inside lazysodium) | 1.0.20 | ISC |
| [JNA](https://github.com/java-native-access/jna) | 5.19.1 | Apache-2.0 or LGPL-2.1-or-later; used under Apache-2.0 |

Also in the APK:

| Library | Version | License |
| --- | --- | --- |
| [AndroidX JavaScriptEngine](https://developer.android.com/jetpack/androidx/releases/javascriptengine) | 1.1.1 | Apache-2.0 |
| [AndroidX Media3 ExoPlayer](https://github.com/androidx/media) | 1.11.2 | Apache-2.0 |
| [ZXing core](https://github.com/zxing/zxing) (QR code) | 3.6.0 | Apache-2.0 |
| [Lucide](https://lucide.dev) icons (converted to Android vector drawables, `res/drawable`) | 1.95.0 | ISC |
| zxcvbn-ts and its dictionaries (`assets/strength.js`, same versions as the web app) | see below | MIT |

Only for the unit tests: `lazysodium-java` 5.2.0 (MPL-2.0), `resource-loader` 2.1.0 (MIT) and SLF4J 2.0.17 (MIT).

## Production dependencies

Shipped in the Docker image (API) or bundled into the web app.

| Package | Version | License |
| --- | --- | --- |
| `@fastify/accept-negotiator` | 2.1.4 | MIT |
| `@fastify/ajv-compiler` | 4.0.9 | MIT |
| `@fastify/cookie` | 11.1.6 | MIT |
| `@fastify/deepmerge` | 3.2.4 | MIT |
| `@fastify/error` | 4.3.0 | MIT |
| `@fastify/fast-json-stringify-compiler` | 5.2.0 | MIT |
| `@fastify/forwarded` | 3.1.2 | MIT |
| `@fastify/merge-json-schemas` | 0.2.2 | MIT |
| `@fastify/proxy-addr` | 5.1.3 | MIT |
| `@fastify/send` | 4.2.1 | MIT |
| `@fastify/static` | 11.0.0 | MIT |
| `@isaacs/nonrecursive-glob-match` | 1.1.10 | BlueOak-1.0.0 |
| `@lukeed/ms` | 2.0.2 | MIT |
| `@napi-rs/canvas` | 1.2.1 | MIT |
| `@napi-rs/canvas-linux-x64-gnu` | 1.2.1 | MIT |
| `@noble/hashes` | 2.4.0 | MIT |
| `@node-rs/argon2` | 2.2.2 | MIT |
| `@node-rs/argon2-linux-x64-gnu` | 2.2.2 | MIT |
| `@pinojs/redact` | 0.4.0 | MIT |
| `@remix-run/route-pattern` | 0.22.1 | MIT |
| `@scure/base` | 2.5.1 | MIT |
| `@tanstack/react-virtual` | 3.15.4 | MIT |
| `@tanstack/virtual-core` | 3.22.2 | MIT |
| `@zxcvbn-ts/core` | 4.3.0 | MIT |
| `@zxcvbn-ts/dictionary-compression` | 3.0.1 | MIT |
| `@zxcvbn-ts/language-common` | 4.2.0 | MIT |
| `@zxcvbn-ts/language-en` | 4.1.2 | MIT |
| `@zxcvbn-ts/language-es-es` | 4.1.3 | MIT |
| `abstract-logging` | 2.0.1 | MIT |
| `ajv` | 8.20.0 | MIT |
| `ajv-formats` | 3.0.1 | MIT |
| `atomic-sleep` | 1.0.0 | MIT |
| `avvio` | 9.3.1 | MIT |
| `balanced-match` | 4.0.4 | MIT |
| `brace-expansion` | 5.1.6 | MIT |
| `client-zip` | 2.6.0 | MIT |
| `content-disposition` | 3.1.0 | MIT |
| `cookie` | 2.0.2 | MIT |
| `cookie-es` | 3.1.1 | MIT |
| `depd` | 2.0.0 | MIT |
| `dequal` | 2.0.3 | MIT |
| `drizzle-orm` | 0.45.4 | Apache-2.0 |
| `escape-html` | 1.0.3 | MIT |
| `fast-decode-uri-component` | 1.0.1 | MIT |
| `fast-deep-equal` | 3.1.3 | MIT |
| `fast-json-stringify` | 7.4.2 | MIT |
| `fast-querystring` | 1.1.2 | MIT |
| `fast-uri` | 3.1.9, 4.2.4 | BSD-3-Clause |
| `fastest-levenshtein` | 1.0.16 | MIT |
| `fastify` | 5.12.10 | MIT |
| `fastify-plugin` | 6.0.1 | MIT |
| `fastq` | 1.20.5 | ISC |
| `find-my-way` | 9.10.2 | MIT |
| `glob` | 14.0.9 | BlueOak-1.0.0 |
| `html-parse-stringify` | 4.0.1 | MIT |
| `http-errors` | 2.0.1 | MIT |
| `i18next` | 27.2.16 | MIT |
| `inherits` | 2.0.4 | ISC |
| `ipaddr.js` | 2.5.0 | MIT |
| `json-schema-ref-resolver` | 3.0.1 | MIT |
| `json-schema-traverse` | 1.0.0 | MIT |
| `libsodium-sumo` | 0.9.0 | ISC |
| `libsodium-wrappers-sumo` | 0.9.0 | ISC |
| `light-my-request` | 6.8.4 | BSD-3-Clause |
| `lru-cache` | 11.6.6 | BlueOak-1.0.0 |
| `lucide-react` | 1.95.0 | ISC |
| `mime` | 3.0.0 | MIT |
| `minimatch` | 11.0.22 | BlueOak-1.0.0 |
| `minipass` | 7.1.3 | BlueOak-1.0.0 |
| `on-exit-leak-free` | 2.1.2 | MIT |
| `otpauth` | 9.6.0 | MIT |
| `path-scurry` | 3.0.3 | BlueOak-1.0.0 |
| `pdfjs-dist` | 6.5.438 | Apache-2.0 |
| `pino` | 10.4.0 | MIT |
| `pino-abstract-transport` | 3.0.0 | MIT |
| `pino-std-serializers` | 7.1.0 | MIT |
| `postgres` | 4.3.0 | Unlicense |
| `process-warning` | 5.1.1 | MIT |
| `quick-format-unescaped` | 4.0.4 | MIT |
| `react` | 19.3.1 | MIT |
| `react-dom` | 19.3.1 | MIT |
| `react-i18next` | 18.0.4 | MIT |
| `react-router` | 8.5.5 | MIT |
| `real-require` | 1.0.0 | MIT |
| `require-from-string` | 2.0.2 | MIT |
| `ret` | 0.5.1 | MIT |
| `reusify` | 1.1.0 | MIT |
| `rfdc` | 1.4.1 | MIT |
| `safe-regex2` | 5.1.2 | MIT |
| `safe-stable-stringify` | 2.5.0 | MIT |
| `scheduler` | 0.28.0 | MIT |
| `secure-json-parse` | 4.1.1 | BSD-3-Clause |
| `semver` | 7.8.6 | ISC |
| `set-cookie-parser` | 4.1.1 | MIT |
| `setprototypeof` | 1.2.0 | ISC |
| `sonic-boom` | 4.2.1 | MIT |
| `split2` | 4.2.0 | ISC |
| `statuses` | 2.0.2 | MIT |
| `thread-stream` | 4.2.1 | MIT |
| `toad-cache` | 3.7.4 | MIT |
| `toidentifier` | 1.0.1 | MIT |
| `uqr` | 0.1.3 | MIT |
| `workbox-core` | 7.4.1 | MIT |
| `workbox-precaching` | 7.4.1 | MIT |
| `workbox-routing` | 7.4.1 | MIT |
| `workbox-strategies` | 7.4.1 | MIT |
| `zod` | 4.6.7 | MIT |
