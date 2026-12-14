import { defineConfig } from "vitest/config";

export default defineConfig({
  base: "/app/",
  build: { outDir: "dist", sourcemap: true },
  server: { proxy: { "/api": "http://localhost:3000", "/pay": "http://localhost:3000", "/oauth": "http://localhost:3000" } },
  test: { environment: "jsdom" },
});
