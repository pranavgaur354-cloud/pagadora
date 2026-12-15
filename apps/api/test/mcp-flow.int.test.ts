/**
 * M3 acceptance (local): an agent connects over OAuth, requests a voucher via MCP, the user's
 * wallet fetches the Solana Pay transaction, funding lands, the agent sees it approved.
 * The chain is faked here; packages/sdk devnet tests cover the real program.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import bs58 from "bs58";
import nacl from "tweetnacl";
import { Keypair } from "@solana/web3.js";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import type { FastifyInstance } from "fastify";
import { buildPlatformApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import type { Db } from "../src/db/pool.js";
import { pkceS256, newToken } from "../src/auth/crypto.js";
import { buildPlatform, type Platform } from "../src/platform.js";
import { FakeChain } from "./fake-chain.js";
import { freshDb, TEST_DB_URL } from "./helpers.js";

const PORT = 39_000 + Math.floor(Math.random() * 1000);
const BASE = `http://127.0.0.1:${PORT}`;
const REDIRECT = "http://127.0.0.1:7777/callback";

let db: Db, app: FastifyInstance, platform: Platform;
const chain = new FakeChain();
const wallet = Keypair.generate();
let cookie = "";

beforeAll(async () => {
  db = await freshDb();
  const config = loadConfig({ DATABASE_URL: TEST_DB_URL, NODE_ENV: "test", PUBLIC_BASE_URL: BASE });
  platform = buildPlatform(config, db, { chain });
  app = await buildPlatformApp(platform, { logger: false });
  await app.listen({ port: PORT, host: "127.0.0.1" });
});
afterAll(async () => { await app.close(); await db.end(); });

const http = (path: string, init: RequestInit = {}) => fetch(`${BASE}${path}`, { redirect: "manual", ...init });
const jsonPost = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  http(path, { method: "POST", headers: { "content-type": "application/json", "x-requested-with": "pagadora", cookie, ...headers }, body: JSON.stringify(body) });

async function signIn(kp: Keypair) {
  const c = await (await http(`/api/auth/challenge?address=${kp.publicKey.toBase58()}`)).json() as { nonce: string; message: string };
  const signature = bs58.encode(nacl.sign.detached(new TextEncoder().encode(c.message), kp.secretKey));
  const res = await jsonPost("/api/auth/siws", { address: kp.publicKey.toBase58(), nonce: c.nonce, signature, consentVersion: "2026-12" });
  expect(res.status).toBe(200);
  cookie = res.headers.get("set-cookie")!.split(";")[0]!;
  return (await res.json() as { userId: string }).userId;
}

async function connectAgent(scope?: string): Promise<{ access_token: string; refresh_token: string }> {
  const reg = await (await jsonPost("/oauth/register", { client_name: "Claude (test)", redirect_uris: [REDIRECT] })).json() as { client_id: string };
  const verifier = newToken(48);
  const q = new URLSearchParams({ response_type: "code", client_id: reg.client_id, redirect_uri: REDIRECT, code_challenge: pkceS256(verifier),
    code_challenge_method: "S256", state: "st8", resource: `${BASE}/mcp`, ...(scope ? { scope } : {}) });
  const page = await http(`/oauth/authorize?${q}`, { headers: { cookie } });
  expect(page.status).toBe(200);
  const html = await page.text();
  expect(html).toContain("Claude (test)");
  expect(html).toContain("never approve a payment");
  const form = new URLSearchParams([...html.matchAll(/name="([^"]+)" value="([^"]*)"/g)].map((m) => [m[1]!, m[2]!.replace(/&amp;/g, "&")]));
  form.set("decision", "approve");
  const redirect = await http("/oauth/authorize", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", cookie }, body: form });
  expect(redirect.status).toBe(302);
  const loc = new URL(redirect.headers.get("location")!);
  expect(loc.searchParams.get("state")).toBe("st8");
  expect(loc.searchParams.get("iss")).toBe(BASE);
  const token = await http("/oauth/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code: loc.searchParams.get("code")!, client_id: reg.client_id,
      redirect_uri: REDIRECT, code_verifier: verifier, resource: `${BASE}/mcp` }) });
  expect(token.status).toBe(200);
  return token.json() as Promise<{ access_token: string; refresh_token: string }>;
}

/** `modern` negotiates the 2026-07-28 protocol, which subscriptions/listen needs; the SDK defaults to 2025-era. */
async function mcpClient(accessToken: string, era: "legacy" | "modern" = "legacy") {
  const client = new Client({ name: "test-agent", version: "1.0.0" }, era === "modern" ? { versionNegotiation: { mode: "auto" } } : {});
  await client.connect(new StreamableHTTPClientTransport(new URL(`${BASE}/mcp`), { authProvider: { token: async () => accessToken } }));
  return client;
}

const call = async (c: Client, name: string, args: Record<string, unknown>) => {
  const r = await c.callTool({ name, arguments: args });
  return { isError: !!r.isError, data: r.structuredContent as Record<string, any> };
};

describe("discovery and auth challenges", () => {
  it("serves RFC 9728 and RFC 8414 metadata", async () => {
    const prm = await (await http("/.well-known/oauth-protected-resource/mcp")).json();
    expect(prm).toMatchObject({ resource: `${BASE}/mcp`, authorization_servers: [BASE] });
    const as = await (await http("/.well-known/oauth-authorization-server")).json();
    expect(as).toMatchObject({ issuer: BASE, code_challenge_methods_supported: ["S256"] });
  });

  it("401s without a token, with a resource_metadata challenge", async () => {
    const r = await jsonPost("/mcp", { jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect(r.status).toBe(401);
    expect(r.headers.get("www-authenticate")).toContain(`resource_metadata="${BASE}/.well-known/oauth-protected-resource/mcp"`);
    const bad = await jsonPost("/mcp", {}, { authorization: "Bearer nope" });
    expect(bad.headers.get("www-authenticate")).toContain('error="invalid_token"');
  });

  it("rejects foreign Origins and GET", async () => {
    expect((await jsonPost("/mcp", {}, { origin: "https://evil.test" })).status).toBe(403);
    expect((await http("/mcp")).status).toBe(405);
  });

  it("sends unauthenticated users to the app login from the consent step", async () => {
    const saved = cookie; cookie = "";
    const reg = await (await jsonPost("/oauth/register", { client_name: "x", redirect_uris: [REDIRECT] })).json() as { client_id: string };
    const r = await http(`/oauth/authorize?${new URLSearchParams({ response_type: "code", client_id: reg.client_id, redirect_uri: REDIRECT, code_challenge: pkceS256(newToken(48)), code_challenge_method: "S256" })}`);
    expect(r.status).toBe(302);
    expect(r.headers.get("location")).toMatch(/^\/app\/login\?next=/);
    cookie = saved;
  });
});

describe("M3: agent requests a voucher, user approves from their wallet", () => {
  it("runs the whole flow", async () => {
    const userId = await signIn(wallet);
    // KYC provider (M4) sets these. Without a PAN the 20% no-PAN TDS rate applies.
    await db.query("UPDATE users SET kyc_status = 'VERIFIED', pan_present = true WHERE id = $1", [userId]);
    const { access_token } = await connectAgent();
    const agent = await mcpClient(access_token);

    const tools = (await agent.listTools()).tools.map((t) => t.name).sort();
    expect(tools).toEqual(["create_order", "get_limits", "get_order_status", "get_quote", "search_catalog"]);
    expect((await agent.listResourceTemplates()).resourceTemplates.map((t) => t.uriTemplate)).toEqual(["pagadora://orders/{order_id}"]);

    const search = await call(agent, "search_catalog", { query: "amazon" });
    expect(search.data.items[0]).toMatchObject({ sku: "amazon-pay", face_values_inr: expect.arrayContaining([500]) });

    const quote = await call(agent, "get_quote", { sku: "amazon-pay", face_value_inr: 500 });
    expect(quote.data).toMatchObject({ total_usdc: "5.807797", lines: { tds_inr: 5.14 } });

    const order = await call(agent, "create_order", { quote_id: quote.data.quote_id, idempotency_key: "order-key-123" });
    expect(order.data).toMatchObject({ status: "PENDING_APPROVAL", approval_status: "pending" });
    expect(order.data.user_action_required).toMatch(/cannot approve/);
    // The agent never receives an approval link or transaction.
    expect(JSON.stringify(order.data)).not.toMatch(/\/pay\/|approve\//);

    // The user's app lists it with the agent's name and scopes.
    const pending = await (await http("/api/approvals", { headers: { cookie } })).json() as Array<{ id: string; summary: any }>;
    expect(pending).toHaveLength(1);
    expect(pending[0]!.summary.agent).toMatchObject({ name: "Claude (test)", scopes: ["catalog:read", "orders:create"] });

    // Wallet (Solana Pay): GET label, POST account -> tx.
    const approvalId = pending[0]!.id;
    expect(await (await http(`/pay/${approvalId}`)).json()).toMatchObject({ label: "Pagadora", icon: expect.stringMatching(/\/app\/icon\.svg$/) });
    const stranger = await jsonPost(`/pay/${approvalId}`, { account: Keypair.generate().publicKey.toBase58() });
    expect(stranger.status).toBe(403);
    const pay = await jsonPost(`/pay/${approvalId}`, { account: wallet.publicKey.toBase58() }, { "user-agent": "Phantom/25" });
    expect(pay.status).toBe(200);
    expect(await pay.json()).toMatchObject({ transaction: expect.any(String), message: expect.stringContaining("Amazon Pay voucher ₹500") });

    // The wallet signs and sends; the chain shows the funded order; the watcher picks it up.
    const issued = chain.issued.at(-1)!;
    chain.fund(issued.orderId, { user: wallet.publicKey.toBase58(), amountUsdc: issued.amountUsdc, quoteHash: issued.quoteHash, status: "funded" }, new Date());
    await platform.approvals.sweep();

    const status = await call(agent, "get_order_status", { order_id: order.data.order_id });
    expect(status.data).toMatchObject({ status: "FUNDED", approval_status: "approved" });

    const audit = await db.query("SELECT action FROM audit_log WHERE subject = $1 ORDER BY id", [`approval:${approvalId}`]);
    expect(audit.rows.map((r) => r.action)).toEqual(["approval.presented", "approval.approved"]);
    await agent.close();
  });

  it("pushes approve and reject to a subscribed agent, and refuses other users' orders", async () => {
    const { access_token } = await connectAgent();
    const agent = await mcpClient(access_token, "modern");
    const updates: string[] = [];
    let wake: () => void = () => {};
    agent.setNotificationHandler("notifications/resources/updated", (n) => { updates.push(n.params.uri); wake(); });
    const nextUpdate = () => new Promise<void>((r) => { wake = r; });
    const readOrder = async (uri: string) =>
      JSON.parse(((await agent.readResource({ uri })).contents[0] as { text: string }).text) as Record<string, any>;

    const place = async (key: string) => {
      const q = await call(agent, "get_quote", { sku: "amazon-pay", face_value_inr: 100 });
      const o = await call(agent, "create_order", { quote_id: q.data.quote_id, idempotency_key: key });
      expect(o.data.resource_uri).toBe(`pagadora://orders/${o.data.order_id}`);
      return o.data as { order_id: string; resource_uri: string };
    };

    // Approve: the wallet funds the escrow and the watcher sees it.
    const a = await place("push-approve-1");
    const subA = await agent.listen({ resourceSubscriptions: [a.resource_uri] });
    expect(subA.honoredFilter.resourceSubscriptions).toEqual([a.resource_uri]);
    const gotA = nextUpdate();
    const [ap] = await (await http("/api/approvals", { headers: { cookie } })).json() as Array<{ id: string }>;
    expect((await jsonPost(`/pay/${ap!.id}`, { account: wallet.publicKey.toBase58() })).status).toBe(200);
    const issued = chain.issued.at(-1)!;
    expect(issued.orderId).toBe(a.order_id);
    chain.fund(issued.orderId, { user: wallet.publicKey.toBase58(), amountUsdc: issued.amountUsdc, quoteHash: issued.quoteHash, status: "funded" }, new Date());
    await platform.approvals.sweep();
    await gotA;
    expect(updates).toEqual([a.resource_uri]);
    expect(await readOrder(a.resource_uri)).toMatchObject({ status: "FUNDED", approval_status: "approved" });
    await subA.close();

    // Reject from the app.
    const b = await place("push-reject-1");
    const subB = await agent.listen({ resourceSubscriptions: [b.resource_uri] });
    const gotB = nextUpdate();
    const pending = await (await http("/api/approvals", { headers: { cookie } })).json() as Array<{ id: string }>;
    expect((await jsonPost(`/api/approvals/${pending[0]!.id}/reject`, {})).status).toBe(200);
    await gotB;
    expect(updates).toEqual([a.resource_uri, b.resource_uri]);
    expect(await readOrder(b.resource_uri)).toMatchObject({ approval_status: "rejected" });
    await subB.close();

    // Someone else's order, a made-up id and a non-order URI are all refused before the SDK sees them.
    const otherUser = await signIn(Keypair.generate());
    await db.query("UPDATE users SET kyc_status = 'VERIFIED', pan_present = true WHERE id = $1", [otherUser]);
    const { access_token: otherToken } = await connectAgent();
    const other = await mcpClient(otherToken, "modern");
    for (const [uri, why] of [
      [a.resource_uri, /order not found/],
      ["pagadora://orders/00000000-0000-4000-8000-000000000000", /order not found/],
      ["file:///etc/passwd", /not a Pagadora order URI/],
    ] as const) {
      await expect(other.listen({ resourceSubscriptions: [uri] })).rejects.toThrow(why);
    }
    // ...and they can't read it either.
    await expect(other.readResource({ uri: a.resource_uri })).rejects.toThrow();
    await other.close();
    await signIn(wallet);
    await agent.close();
  });

  it("returns typed errors the agent can act on", async () => {
    const { access_token } = await connectAgent();
    const agent = await mcpClient(access_token);
    expect(await call(agent, "get_quote", { sku: "zomato", face_value_inr: 500 })).toMatchObject({ isError: true, data: { error: { code: "OUT_OF_STOCK" } } });
    const big = await call(agent, "get_quote", { sku: "amazon-pay", face_value_inr: 5000 });
    const o = await call(agent, "create_order", { quote_id: big.data.quote_id, idempotency_key: "order-key-big" });
    expect(o).toMatchObject({ isError: true, data: { error: { code: "LIMIT_EXCEEDED", details: { tier: "first_order" } } } });
    await agent.close();
  });

  it("enforces scopes per tool", async () => {
    const { access_token } = await connectAgent("catalog:read");
    const agent = await mcpClient(access_token);
    expect((await call(agent, "search_catalog", {})).isError).toBe(false);
    expect(await call(agent, "get_quote", { sku: "amazon-pay", face_value_inr: 100 })).toMatchObject({ isError: true, data: { error: { code: "FORBIDDEN" } } });
    await agent.close();
  });

  it("a disconnected agent loses access immediately", async () => {
    const { access_token } = await connectAgent();
    const agents = await (await http("/api/agents", { headers: { cookie } })).json() as Array<{ id: string }>;
    for (const a of agents) {
      const r = await http(`/api/agents/${a.id}`, { method: "DELETE", headers: { cookie, "x-requested-with": "pagadora" } });
      expect(r.status).toBe(200);
    }
    expect((await jsonPost("/mcp", { jsonrpc: "2.0", id: 1, method: "tools/list" }, { authorization: `Bearer ${access_token}` })).status).toBe(401);
  });

  it("JSON API refuses cross-site writes without the custom header", async () => {
    const r = await http("/api/agents/00000000-0000-0000-0000-000000000000", { method: "DELETE", headers: { cookie } });
    expect(r.status).toBe(403);
  });
});
