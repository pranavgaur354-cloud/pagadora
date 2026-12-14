import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { PlatformPorts, Principal } from "./ports.js";

const ERROR_CODES = ["KYC_REQUIRED", "LIMIT_EXCEEDED", "QUOTE_EXPIRED", "OUT_OF_STOCK", "NOT_FOUND", "INVALID_INPUT", "RATE_UNAVAILABLE", "FORBIDDEN"] as const;

export type ToolErrorCode = (typeof ERROR_CODES)[number];

/** The token lacks a scope this tool needs. */
export class ForbiddenError extends Error {
  readonly code = "FORBIDDEN";
  constructor(readonly details: { required_scope: string }) {
    super(`this agent was not granted ${details.required_scope}; reconnect it with that permission`);
  }
}

/** Every tool returns structured content; errors are typed so the agent can act on them. */
async function run(ports: PlatformPorts, fn: () => Promise<unknown>) {
  try {
    const out = (await fn()) as Record<string, unknown>;
    return { content: [{ type: "text" as const, text: JSON.stringify(out, null, 2) }], structuredContent: out };
  } catch (e) {
    if (!(e instanceof ForbiddenError) && !ports.isCodedError(e)) throw e;
    const body = { error: { code: e.code, message: e.message, ...(e.details && Object.keys(e.details).length ? { details: e.details } : {}) } };
    return { isError: true, content: [{ type: "text" as const, text: JSON.stringify(body, null, 2) }], structuredContent: body };
  }
}

function requireScope(p: Principal, scope: string) {
  if (!p.scopes.includes(scope)) throw new ForbiddenError({ required_scope: scope });
}

export function buildServer(ports: PlatformPorts, p: Principal): McpServer {
  const server = new McpServer(
    { name: "agentic-pay", version: "0.1.0" },
    {
      instructions:
        "Agentic Pay buys Indian gift vouchers for the user, paid in USDC on Solana. Flow: search_catalog -> get_quote -> " +
        "create_order -> get_order_status. You can only REQUEST a purchase: the user approves every order by signing in their " +
        "wallet on their phone, and you cannot do that for them. Quotes expire after about 60 seconds, so call create_order " +
        "right after get_quote, and tell the user to open the Agentic Pay app to approve.",
    },
  );
  const scoped = (scope: string, fn: () => Promise<unknown>) => run(ports, async () => { requireScope(p, scope); return fn(); });

  server.registerTool("search_catalog", {
    title: "Search vouchers",
    description: "Search Indian brand gift vouchers by brand name, category or maximum face value in INR. Returns SKUs and the face values each is sold in. Use the sku and one of face_values_inr with get_quote.",
    inputSchema: z.object({
      query: z.string().max(100).optional().describe("Brand or keyword, e.g. 'amazon', 'swiggy'"),
      category: z.enum(["shopping", "food", "entertainment", "travel"]).optional(),
      max_face_value_inr: z.number().int().positive().optional().describe("Only items sold at or below this face value"),
    }),
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, async (args) => scoped("catalog:read", async () => ({ items: await ports.searchCatalog(args) })));

  server.registerTool("get_quote", {
    title: "Get a price quote",
    description: "Price a voucher for this user: face value, platform fee, GST on the fee, 1% TDS (Indian tax on crypto spends), the total in INR and the USDC amount the user will pay. Valid for about 60 seconds (see expires_at). Returns quote_id for create_order.",
    inputSchema: z.object({
      sku: z.string().describe("From search_catalog"),
      face_value_inr: z.number().int().positive().describe("One of the item's face_values_inr"),
    }),
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, async ({ sku, face_value_inr }) => scoped("orders:create", () => ports.getQuote(p, sku, face_value_inr)));

  server.registerTool("create_order", {
    title: "Request a purchase",
    description: "Create an order from a fresh quote_id. This does NOT spend money: it sends an approval request to the user's phone, and the purchase happens only if they sign it in their wallet before the quote expires. Always returns approval_status: pending first. Tell the user to approve in the Agentic Pay app, then poll get_order_status. Reuse the same idempotency_key when retrying the same purchase.",
    inputSchema: z.object({
      quote_id: z.uuid(),
      idempotency_key: z.string().min(8).max(128).regex(/^[\w.:-]+$/).describe("Unique per intended purchase, e.g. a UUID you generate"),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  }, async ({ quote_id, idempotency_key }) => scoped("orders:create", async () => ({
    ...(await ports.createOrder(p, quote_id, idempotency_key)),
    user_action_required: "The user must approve this order on their phone in the Agentic Pay app. You cannot approve it.",
  })));

  server.registerTool("get_order_status", {
    title: "Check an order",
    description: "Status of an order: approval_status (pending, approved, rejected, expired), order status and voucher delivery state. Voucher codes are delivered to the user's app and email, never to you.",
    inputSchema: z.object({ order_id: z.uuid() }),
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, async ({ order_id }) => scoped("orders:create", () => ports.getOrderStatus(p, order_id)));

  server.registerTool("get_limits", {
    title: "Spending limits",
    description: "The user's remaining spend in INR: per-order cap, and what is left today and this month (IST). First-time users have lower caps.",
    inputSchema: z.object({}),
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, async () => scoped("orders:create", () => ports.getLimits(p)));

  return server;
}
