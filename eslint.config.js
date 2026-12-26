import js from '@eslint/js';
import globals from 'globals';
import reactHooks from 'eslint-plugin-react-hooks';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    ignores: [
      '**/node_modules/**',
      '**/dist/**',
      '**/coverage/**',
      'playwright-report/**',
      'test-results/**',
      'apps/api/drizzle/**',
      // App Android (Gradle, fuera del workspace de pnpm)
      'apps/android/**',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    languageOptions: {
      ecmaVersion: 2023,
      sourceType: 'module',
      globals: { ...globals.node },
    },
    rules: {
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
      '@typescript-eslint/consistent-type-imports': 'error',
    },
  },
  {
    files: ['apps/web/**/*.{ts,tsx}'],
    plugins: { 'react-hooks': reactHooks },
    languageOptions: {
      globals: { ...globals.browser },
    },
    rules: {
      ...reactHooks.configs.recommended.rules,
    },
  },
  {
    // El RNG determinista solo puede usarse en pruebas (D-017/D-018).
    files: ['**/*.{ts,tsx}'],
    ignores: [
      '**/test/**',
      '**/*.test.{ts,tsx}',
      '**/test-vectors/**',
      'packages/crypto/src/testing.ts',
    ],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            {
              name: '@fers-drive/crypto/testing',
              message: 'Solo para pruebas: sustituye el RNG.',
            },
          ],
          patterns: [
            {
              group: ['**/crypto/src/testing', '**/crypto/src/testing.js'],
              message: 'Solo para pruebas: sustituye el RNG.',
            },
          ],
        },
      ],
    },
  },
);
