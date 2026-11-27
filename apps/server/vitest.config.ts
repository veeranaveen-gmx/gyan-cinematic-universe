import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // The database package's setup creates a throwaway database when TEST_DATABASE_URL names a local server.
    globalSetup: ['../../packages/db/src/test/global-setup.ts'],
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 120_000,
  },
});
