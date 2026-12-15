import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";

// Vitest's loader is more forgiving than Node's native ESM; scripts run under plain Node (tsx).
describe("package loads under native Node ESM", () => {
  it("imports without named-export errors", () => {
    const out = execFileSync("npx", ["tsx", "-e", "import('./src/index.ts').then(m => console.log(typeof m.EscrowClient))"],
      { cwd: new URL("..", import.meta.url).pathname, encoding: "utf8" });
    expect(out.trim()).toBe("function");
  }, 30_000);
});
