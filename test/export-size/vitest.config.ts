import { defineConfig } from 'vitest/config';

// The export size test (spec 05 §9): its own run, because it wants a small heap and a gigabyte of disk. `npm run test:export-size`.
export default defineConfig({
  test: {
    environment: 'node',
    include: ['test/export-size/*.spec.ts'],
    testTimeout: 900_000,
    pool: 'forks',
    fileParallelism: false,
    execArgv: ['--max-old-space-size=256', '--expose-gc'],
  },
});
