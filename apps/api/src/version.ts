import { readFileSync } from 'node:fs';

// src/version.ts y dist/version.js están a la misma profundidad respecto a package.json.
const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
  version: string;
};

export const APP_VERSION: string = pkg.version;
