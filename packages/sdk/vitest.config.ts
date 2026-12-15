import { defineConfig } from "vitest/config";
export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    exclude: process.env.DEVNET_E2E ? [] : ["test/**/*.e2e.test.ts"],
    testTimeout: process.env.DEVNET_E2E ? 180_000 : 5_000,
  },
});
