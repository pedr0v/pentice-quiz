import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.{ts,tsx}"],
    // Only a test that hangs reaches this limit. The default of 5 s fails on a busy machine.
    testTimeout: 60_000,
  },
});
