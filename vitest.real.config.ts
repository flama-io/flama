import { defineConfig } from "vitest/config";

/**
 * The real-world regression suite: `npm run test:real`.
 *
 * Separate from `vitest.config.ts` so the fast unit suite stays fast. That suite
 * collects the tests under `src/` only, so `tests/real/` never runs by accident;
 * this config collects the real suite and nothing else. Both share the same
 * global setup so the checks behind a case always come from current code.
 */
export default defineConfig({
  test: {
    include: ["tests/real/**/*.test.ts"],
    // One case at a time: each starts a registry, runs git and answers for real,
    // and the whole point is what each one reaches rather than how fast it is.
    fileParallelism: false,
    testTimeout: 180_000,
    hookTimeout: 600_000,
    globalSetup: ["./src/test-global-setup.ts"],
  },
});
