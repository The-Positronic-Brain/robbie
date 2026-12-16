import js from '@eslint/js';
import tseslint from 'typescript-eslint';

/**
 * Spec §5.2 — "El dominio no importa Fastify, PostgreSQL, OpenAI, Anthropic, MCP ni Home
 * Assistant." That boundary is enforced here rather than left to reviewer discipline: a
 * domain layer that imports its infrastructure stops being a domain layer quietly.
 */
const forbiddenInDomain = [
  { name: 'fastify', message: 'Domain layer must not depend on the HTTP framework (spec §5.2).' },
  { name: 'pg', message: 'Domain layer must not depend on the database driver (spec §5.2).' },
  { name: 'kysely', message: 'Domain layer must not depend on the query builder (spec §5.2).' },
  { name: 'openai', message: 'Domain layer must not depend on a model provider SDK (spec §5.2).' },
  {
    name: '@anthropic-ai/sdk',
    message: 'Domain layer must not depend on a model provider SDK (spec §5.2).',
  },
  {
    name: '@robbie/db',
    message: 'Domain layer must not depend on persistence (spec §5.2). Define a port instead.',
  },
];

export default tseslint.config(
  {
    ignores: [
      '**/dist/**',
      '**/node_modules/**',
      '**/*.tsbuildinfo',
      'docs/openapi.json',
      'services/ai-worker/**',
      // Sibling repositories checked out inside this one; each lints itself.
      'robbie-web/**',
      'robbie-android/**',
      'robbie-ios/**',
      // The Rust side of the desktop app and everything cargo and tauri generate from it.
      '**/src-tauri/target/**',
      '**/src-tauri/gen/**',
      // Gradle's build output. Its HTML test report ships bundled JavaScript, which is not
      // this repository's code and is already gitignored.
      'apps/mobile-android/**/build/**',
      // Swift Package Manager's build products; see apps/mobile-ios/.gitignore.
      '**/.build/**',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    // TypeScript resolves globals through @types/node, so `no-undef` only produces false
    // positives here — it cannot see type-only declarations.
    files: ['**/*.ts'],
    rules: { 'no-undef': 'off' },
  },
  {
    rules: {
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
      '@typescript-eslint/consistent-type-imports': 'error',
      // `== null` is the idiomatic null-or-undefined check and is deliberate where used;
      // everything else must be strict.
      eqeqeq: ['error', 'always', { null: 'ignore' }],
      'no-console': ['warn', { allow: ['warn', 'error'] }],
    },
  },
  {
    // The domain package and every module's domain/ folder.
    files: ['packages/domain/**/*.ts', 'services/*/src/modules/*/domain/**/*.ts'],
    rules: {
      'no-restricted-imports': ['error', { paths: forbiddenInDomain }],
    },
  },
  {
    // Tooling, tests, CLIs and migration scripts may write to stdout — for a CLI that IS the
    // output, and the rule exists to keep stray logging out of long-running services.
    files: [
      '**/*.test.ts',
      'tests/**/*.ts',
      '**/cli.ts',
      'packages/cli/**/*.ts',
      'evals/**/*.ts',
      '**/*.config.ts',
      'eslint.config.js',
    ],
    rules: { 'no-console': 'off' },
  },
);
