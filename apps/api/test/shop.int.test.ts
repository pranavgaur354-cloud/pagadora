/**
 * The in-app shop: a signed-in user browses the catalogue, prices a voucher and asks to buy it
 * with no agent involved. Buying still ends in the same wallet approval as an agent's request.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import bs58 from "bs58";
import nacl from "tweetnacl";
import { Keypair } from "@solana/web3.js";
import type { FastifyInstance } from "fastify";
import { buildPlatformApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import type { Db } from "../src/db/pool.js";
import { buildPlatform } from "../src/platform.js";
import { FakeChain } from "./fake-chain.js";
import { freshDb, TEST_DB_URL } from "./helpers.js";

const BASE = "http://127.0.0.1:39999";
let db: Db, app: FastifyInstance;

beforeAll(async () => {
  db = await freshDb();
  const config = loadConfig({ DATABASE_URL: TEST_DB_URL, NODE_ENV: "test", PUBLIC_BASE_URL: BASE });
  app = await buildPlatformApp(buildPlatform(config, db, { chain: new FakeChain() }), { logger: false });
});
afterAll(async () => { await app.close(); await db.end(); });

const get = (url: string, cookie = "") => app.inject({ method: "GET", url, headers: cookie ? { cookie } : {} });
const post = (url: string, payload: unknown, cookie = "", csrf = true) =>
  app.inject({ method: "POST", url, payload: payload as object, headers: { ...(cookie ? { cookie } : {}), ...(csrf ? { "x-requested-with": "pagadora" } : {}) } });

async function signIn(kyc = "VERIFIED"): Promise<{ cookie: string; userId: string }> {
  const kp = Keypair.generate();
  const c = (await get(`/api/auth/challenge?address=${kp.publicKey.toBase58()}`)).json() as { nonce: string; message: string };
  const signature = bs58.encode(nacl.sign.detached(new TextEncoder().encode(c.message), kp.secretKey));
  const res = await post("/api/auth/siws", { address: kp.publicKey.toBase58(), nonce: c.nonce, signature, consentVersion: "2026-12" });
  expect(res.statusCode).toBe(200);
  const { userId } = res.json() as { userId: string };
  await db.query("UPDATE users SET kyc_status = $2, pan_present = true WHERE id = $1", [userId, kyc]);
  const raw = res.headers["set-cookie"];
  return { cookie: String(Array.isArray(raw) ? raw[0] : raw).split(";")[0]!, userId };
}

describe("shop: browse", () => {
  it("lists the catalogue to a signed-in user, filtered by category", async () => {
    const { cookie } = await signIn();
    const all = (await get("/api/catalog", cookie)).json() as { sku: string; in_stock: boolean; face_values_inr: number[] }[];
    expect(all.map((i) => i.sku)).toContain("amazon-pay");
    expect(all.find((i) => i.sku === "zomato")?.in_stock).toBe(false);
    const food = (await get("/api/catalog?category=food", cookie)).json() as { category: string }[];
    expect(food.length).toBeGreaterThan(0);
    expect(food.every((i) => i.category === "food")).toBe(true);
  });

  it("includes the streaming supplier's codes", async () => {
    const { cookie } = await signIn();
    const items = (await get("/api/catalog?category=streaming", cookie)).json() as { sku: string }[];
    expect(items.map((i) => i.sku)).toEqual(expect.arrayContaining(["netflix", "google-play"]));
  });

  it("refuses to show the catalogue without a session", async () => {
    expect((await get("/api/catalog")).statusCode).toBe(401);
  });
});

describe("shop: buy", () => {
  it("prices a voucher, then creates an order the user approves in their wallet", async () => {
    const { cookie, userId } = await signIn();
    const q = await post("/api/shop/quote", { sku: "amazon-pay", face_value_inr: 500 }, cookie);
    expect(q.statusCode).toBe(200);
    expect(q.json()).toMatchObject({ brand: "Amazon Pay", total_usdc: "5.807797", lines: { tds_inr: 5.14 } });

    const o = await post("/api/shop/orders", { quote_id: q.json().quote_id, idempotency_key: "shop-key-0001" }, cookie);
    expect(o.statusCode).toBe(200);
    const order = o.json() as { order_id: string; approval_id: string; status: string };
    expect(order).toMatchObject({ status: "PENDING_APPROVAL" });
    expect(order.approval_id).toMatch(/^[0-9a-f-]{36}$/);

    const row = await db.query("SELECT user_id, agent_client_id FROM orders WHERE id = $1", [order.order_id]);
    expect(row.rows[0]).toEqual({ user_id: userId, agent_client_id: null });
    const view = (await get(`/api/approvals/${order.approval_id}`)).json() as { summary: { agent: unknown; merchant: string } };
    expect(view.summary).toMatchObject({ merchant: "Amazon Pay", agent: null });
    const ev = await db.query("SELECT actor FROM order_events WHERE order_id = $1 ORDER BY id LIMIT 1", [order.order_id]);
    expect(ev.rows[0].actor).toBe(`user:${userId}`);
  });

  it("is idempotent on the key", async () => {
    const { cookie } = await signIn();
    const q = (await post("/api/shop/quote", { sku: "swiggy", face_value_inr: 250 }, cookie)).json();
    const a = (await post("/api/shop/orders", { quote_id: q.quote_id, idempotency_key: "shop-key-0002" }, cookie)).json();
    const b = (await post("/api/shop/orders", { quote_id: q.quote_id, idempotency_key: "shop-key-0002" }, cookie)).json();
    expect(b.order_id).toBe(a.order_id);
    expect(b.approval_id).toBe(a.approval_id);
  });

  it("will not let one user order from another user's quote", async () => {
    const alice = await signIn(), bob = await signIn();
    const q = (await post("/api/shop/quote", { sku: "amazon-pay", face_value_inr: 500 }, alice.cookie)).json();
    expect((await post("/api/shop/orders", { quote_id: q.quote_id, idempotency_key: "shop-key-0003" }, bob.cookie)).statusCode).toBe(404);
  });

  it("requires KYC, a session and the CSRF header", async () => {
    const pending = await signIn("PENDING");
    expect((await post("/api/shop/quote", { sku: "amazon-pay", face_value_inr: 500 }, pending.cookie)).json().error).toBe("KYC_REQUIRED");
    const { cookie } = await signIn();
    expect((await post("/api/shop/quote", { sku: "amazon-pay", face_value_inr: 500 })).statusCode).toBe(401);
    expect((await post("/api/shop/quote", { sku: "amazon-pay", face_value_inr: 500 }, cookie, false)).statusCode).toBe(403);
  });

  it("returns typed errors for a bad item or amount", async () => {
    const { cookie } = await signIn();
    expect((await post("/api/shop/quote", { sku: "zomato", face_value_inr: 500 }, cookie)).json().error).toBe("OUT_OF_STOCK");
    expect((await post("/api/shop/quote", { sku: "amazon-pay", face_value_inr: 333 }, cookie)).json().error).toBe("INVALID_INPUT");
  });
});
