import { defineConfig } from 'drizzle-kit';

export default defineConfig({
  dialect: 'postgresql',
  schema: './src/db/schema.ts',
  out: './drizzle',
  dbCredentials: {
    url:
      process.env.FD_DATABASE_URL ?? 'postgres://fersdrive:fersdrive_dev@127.0.0.1:55440/fersdrive',
  },
  strict: true,
  verbose: true,
});
