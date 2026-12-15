import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";

/**
 * Vitest resolves CJS/ESM interop more leniently than Node. Load the server's whole module graph
 * under plain Node so an import that only works in tests fails here, not at deploy time.
 */
describe("module graph under native Node ESM", () => {
  it("imports app and platform", () => {
    const out = execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e",
      "await import('./src/app.ts'); await import('./src/platform.ts'); console.log('ok')"], { cwd: new URL("..", import.meta.url), encoding: "utf8" });
    expect(out.trim()).toBe("ok");
  }, 30_000);
});
