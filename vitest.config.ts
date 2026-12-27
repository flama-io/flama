import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // The fast suite is the tests next to the code they cover, plus
    // `tests/real/pins.test.ts`, which is the fixture pins of the regression
    // suite. The rest of `tests/real/` builds tarballs, starts a registry and
    // runs git for every case: that is collected by `vitest.real.config.ts`
    // and run with `npm run test:real`, never here. The pins file is the one
    // exception because it only reads bytes: it must fail on the machine that
    // breaks a pin, not only in CI.
    include: ["src/**/*.test.ts", "tests/real/pins.test.ts"],
    // Builds the CLI when `dist/` is missing or stale, so the suites that
    // spawn the compiled binary always test current code. See the file for
    // why this is global rather than a per-suite `beforeAll`.
    globalSetup: ["./src/test-global-setup.ts"],
    // Many tests run the real TypeScript compiler, npm or git. They take seconds
    // each when the files run in parallel, so Vitest's 5 s default fails whichever
    // of them meets a busy moment.
    testTimeout: 60_000,
  },
});
