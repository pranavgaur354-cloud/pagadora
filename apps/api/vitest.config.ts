import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["src/**/*.test.ts", "test/**/*.test.ts"],
    fileParallelism: false,
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      exclude: ["src/**/*.test.ts", "src/db/migrate-cli.ts", "src/server.ts"],
      thresholds: {
        "src/domain/**": { lines: 90, branches: 90 },
        "src/pricing/**": { lines: 90, branches: 90 },
        "src/tax/**": { lines: 90, branches: 90 },
        "src/ledger/**": { lines: 90, branches: 90 },
      },
    },
  },
});
