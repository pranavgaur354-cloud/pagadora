import { afterAll, describe, expect, it } from "vitest";
import { createPool } from "../src/db/pool.js";
import { buildApp } from "../src/app.js";
import { TEST_DB_URL } from "./helpers.js";

const db = createPool(TEST_DB_URL);
afterAll(() => db.end());

describe("health endpoints", () => {
  it("healthz and readyz return ok with a live DB", async () => {
    const app = buildApp({ db });
    expect((await app.inject("/healthz")).json()).toEqual({ ok: true });
    expect((await app.inject("/readyz")).statusCode).toBe(200);
  });

  it("readyz returns 503 when the DB is unreachable", async () => {
    const dead = createPool("postgres://x:y@127.0.0.1:1/none");
    const res = await buildApp({ db: dead }).inject("/readyz");
    expect(res.statusCode).toBe(503);
    await dead.end();
  });
});
