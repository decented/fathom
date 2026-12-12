import { defineConfig } from 'vitest/config';

// The signer relay test on real builds (spec 01 §2, 16 §27): its own run, because it makes one full build for each case (the shipped list for each of the 3 targets, a private list, a private list
// that names the relay the project runs, and 2 lists that must fail) in directories of their own, and must not run beside tests that read the source tree while the build regenerates the message modules. `npm run test:signer-relays-build`; `npm run check:build` runs it.
export default defineConfig({
  test: {
    environment: 'node',
    include: ['test/signer-relays-build/*.spec.ts'],
    testTimeout: 300_000,
    pool: 'forks',
    fileParallelism: false,
  },
});
