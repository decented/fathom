import { defineConfig } from 'vitest/config';

// The notices on real builds (spec 14 §10, 16 §27 "Notices"): its own run, like test/signer-relays-build, because it makes full builds in directories of its own and must not run beside tests that read the source tree while
// the build regenerates the message modules. `npm run test:notices-build`; `npm run check:build` runs it. The desktop case runs `cargo metadata` (offline), so run it under the Cargo lock where one is kept.
export default defineConfig({
  test: {
    environment: 'node',
    include: ['test/notices-build/*.spec.ts'],
    testTimeout: 300_000,
    pool: 'forks',
    fileParallelism: false,
  },
});
