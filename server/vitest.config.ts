import { defineConfig } from "vitest/config";

/**
 * Three suites. Unit tests are pure. Integration and concurrency tests run against a REAL PostgreSQL:
 * the thesis of this project is database concurrency semantics, and SELECT ... FOR UPDATE against a
 * mock is a no-op. Only the payment gateway (a true external boundary) is ever stubbed.
 *
 * Database suites run files one at a time on one database (truncated between tests), never wrapped in
 * a rollback transaction: the tests spawn genuinely concurrent transactions, and a wrapping
 * transaction would serialise them and test nothing.
 */
export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: "unit",
          include: ["tests/unit/**/*.test.ts"],
          setupFiles: ["tests/setup/env.ts"],
        },
      },
      {
        test: {
          name: "integration",
          include: ["tests/integration/**/*.test.ts"],
          setupFiles: ["tests/setup/env.ts", "tests/setup/database.ts"],
          globalSetup: ["tests/setup/global.ts"],
          fileParallelism: false,
          testTimeout: 30_000,
          hookTimeout: 60_000,
        },
      },
      {
        test: {
          name: "concurrency",
          include: ["tests/concurrency/**/*.test.ts"],
          setupFiles: ["tests/setup/env.ts", "tests/setup/database.ts"],
          globalSetup: ["tests/setup/global.ts"],
          fileParallelism: false,
          testTimeout: 180_000,
          hookTimeout: 60_000,
        },
      },
    ],
  },
});
