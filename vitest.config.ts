import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    // Every test file starts its own in-memory Postgres and loads the dataset. That takes about a second on an
    // idle laptop and much longer on a busy one, so the limits are generous instead of tight.
    hookTimeout: 120_000,
    testTimeout: 60_000,
  },
});
