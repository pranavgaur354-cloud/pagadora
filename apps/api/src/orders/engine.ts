import { createHash } from "node:crypto";
import type { Db } from "../db/pool.js";
import { withTx } from "../db/pool.js";
import type { PricingConfig, TaxConfig } from "../config.js";
import { DomainError } from "../errors.js";
import type { CatalogService } from "../catalog/catalog.js";
import { checkedRate, type RateProvider } from "../fx/rates.js";
import type { LimitsService } from "../limits/limits.js";
import { computeQuote, isQuoteExpired } from "../pricing/quote.js";
import { financialPeriod } from "../tax/tds.js";
import { QuoteExpiredError, saveQuote, transitionOrder } from "./order-service.js";
import type { OrderStatus } from "../domain/order-state-machine.js";

export interface Notifier {
  approvalRequested(userId: string, approval: { id: string; title: string; body: string }): Promise<void>;
}
export const noopNotifier: Notifier = { async approvalRequested() {} };

export interface EngineDeps {
  db: Db;
  catalog: CatalogService;
  primaryRate: RateProvider;
  secondaryRate: RateProvider;
  limits: LimitsService;
  notifier: Notifier;
  tax: TaxConfig;
  pricing: PricingConfig;
  now: () => Date;
}

/**
 * Who is asking: the user, and the agent client acting for them through an OAuth grant.
 * The agent fields are null when the user asks for themselves in the app's shop.
 */
export interface Principal {
  userId: string;
  grantId: string | null;
  agentClientId: string | null;
  agentName: string | null;
  scopes: string[];
}

/** The user buying in the app, with no agent involved. */
export const selfPrincipal = (userId: string): Principal =>
  ({ userId, grantId: null, agentClientId: null, agentName: null, scopes: [] });

const actorOf = (p: Principal) => (p.agentClientId ? `agent:${p.agentClientId}` : `user:${p.userId}`);

const inr = (p: bigint) => Number(p) / 100;
const usdc = (m: bigint) => (Number(m) / 1e6).toFixed(6);

export interface QuoteView {
  quote_id: string;
  sku: string;
  brand: string;
  face_value_inr: number;
  lines: { item_inr: number; fee_inr: number; gst_on_fee_inr: number; tds_inr: number };
  total_inr: number;
  total_usdc: string;
  rate_inr_per_usdc: number;
  expires_at: string;
}

export interface OrderView {
  order_id: string;
  status: OrderStatus;
  approval_status: "pending" | "approved" | "rejected" | "expired" | "not_required";
  approval_expires_at?: string;
  brand: string;
  face_value_inr: number;
  total_usdc: string;
  delivery: { state: "not_started" | "delivered"; delivered_at?: string };
  next_step: string;
}

export class OrderEngine {
  constructor(private readonly d: EngineDeps) {}

  private async user(userId: string) {
    const { rows } = await this.d.db.query<{ kyc_status: string; pan_present: boolean }>(
      "SELECT kyc_status, pan_present FROM users WHERE id = $1 AND deleted_at IS NULL", [userId]);
    if (!rows[0]) throw new DomainError("NOT_FOUND", "user not found");
    return rows[0];
  }

  /** KYC before first order (constraint §3). Screening providers plug in at M4. */
  private assertKyc(u: { kyc_status: string }) {
    if (u.kyc_status !== "VERIFIED") {
      throw new DomainError("KYC_REQUIRED", "The user must complete KYC in the app before buying.", { kyc_status: u.kyc_status });
    }
  }

  async quote(p: Principal, sku: string, faceValueInr: number): Promise<QuoteView> {
    if (!Number.isInteger(faceValueInr) || faceValueInr <= 0) throw new DomainError("INVALID_INPUT", "face_value_inr must be a positive whole number");
    const u = await this.user(p.userId);
    this.assertKyc(u);
    const item = await this.d.catalog.resolve(sku, BigInt(faceValueInr) * 100n);
    const rate = await checkedRate(this.d.primaryRate, this.d.secondaryRate, this.d.pricing.maxRateSpreadBps);
    const now = this.d.now();
    const prior = await this.priorAnnualConsideration(p.userId, now);
    const q = computeQuote({
      userId: p.userId, sku, itemPaise: BigInt(faceValueInr) * 100n, ratePaisePerUsdc: rate,
      panPresent: u.pan_present, priorAnnualConsiderationPaise: prior, now, tax: this.d.tax, pricing: this.d.pricing,
    });
    const quoteId = await saveQuote(this.d.db, q, this.d.tax);
    return {
      quote_id: quoteId, sku, brand: item.brand, face_value_inr: faceValueInr,
      lines: { item_inr: inr(q.itemPaise), fee_inr: inr(q.feePaise), gst_on_fee_inr: inr(q.gstPaise), tds_inr: inr(q.tdsPaise) },
      total_inr: inr(q.grossPaise), total_usdc: usdc(q.totalUsdc), rate_inr_per_usdc: inr(rate),
      expires_at: q.expiresAt.toISOString(),
    };
  }

  private async priorAnnualConsideration(userId: string, now: Date): Promise<bigint> {
    const { financialYear } = financialPeriod(now);
    const { rows } = await this.d.db.query<{ s: string }>(
      "SELECT COALESCE(sum(consideration_inr), 0)::text AS s FROM tds_records WHERE user_id = $1 AND financial_year = $2",
      [userId, financialYear]);
    return BigInt(rows[0]!.s);
  }

  /**
   * Create the order and its approval intent. Idempotent on (user, idempotency key).
   * The agent can never approve: approval is the user's wallet signature on the escrow tx.
   */
  async placeOrder(p: Principal, quoteId: string, idempotencyKey: string): Promise<OrderView> {
    if (!/^[\w.:-]{8,128}$/.test(idempotencyKey)) throw new DomainError("INVALID_INPUT", "idempotency_key must be 8-128 chars of [A-Za-z0-9_.:-]");
    const existing = await this.d.db.query<{ id: string }>(
      "SELECT id FROM orders WHERE user_id = $1 AND idempotency_key = $2", [p.userId, idempotencyKey]);
    if (existing.rows[0]) return this.status(p, existing.rows[0].id);

    const u = await this.user(p.userId);
    this.assertKyc(u);
    const now = this.d.now();
    const { rows: qr } = await this.d.db.query(
      `SELECT q.*, EXISTS (SELECT 1 FROM orders o WHERE o.quote_id = q.id) AS used
         FROM quotes q WHERE q.id = $1 AND q.user_id = $2`, [quoteId, p.userId]);
    const q = qr[0];
    if (!q) throw new DomainError("NOT_FOUND", "quote not found");
    if (q.used) throw new DomainError("INVALID_INPUT", "quote already used; get a new quote");
    if (isQuoteExpired(q.expires_at, now)) throw new DomainError("QUOTE_EXPIRED", "quote expired; call get_quote again");
    const item = await this.d.catalog.resolve(q.sku, BigInt(q.item_inr));

    const approvalId = await withTx(this.d.db, async (tx) => {
      await tx.query("SELECT pg_advisory_xact_lock(hashtext($1))", [p.userId]); // serialise limit checks per user
      await this.d.limits.assertWithin(tx, p.userId, BigInt(q.gross_inr), now);
      const { rows } = await tx.query<{ id: string }>(
        `INSERT INTO orders (user_id, quote_id, agent_client_id, oauth_grant_id, idempotency_key)
         VALUES ($1,$2,$3,$4,$5) RETURNING id`, [p.userId, quoteId, p.agentClientId, p.grantId, idempotencyKey]);
      const orderId = rows[0]!.id;
      await tx.query("INSERT INTO order_events (order_id, from_status, to_status, actor, detail) VALUES ($1, NULL, 'QUOTED', $2, $3)",
        [orderId, actorOf(p), JSON.stringify(p.grantId ? { grant_id: p.grantId } : {})]);

      const summary = {
        order_id: orderId, merchant: item.brand, item: `${item.brand} voucher`, face_value_inr: inr(BigInt(q.item_inr)),
        fee_inr: inr(BigInt(q.fee_inr)), gst_inr: inr(BigInt(q.gst_inr)), tds_inr: inr(BigInt(q.tds_inr)),
        total_inr: inr(BigInt(q.gross_inr)), total_usdc: usdc(BigInt(q.total_usdc)),
        expires_at: new Date(q.expires_at).toISOString(), quote_hash: Buffer.from(q.quote_hash).toString("hex"),
        agent: p.agentClientId ? { name: p.agentName, client_id: p.agentClientId, scopes: p.scopes } : null,
      };
      const intentHash = createHash("sha256").update(JSON.stringify(summary)).digest();
      const a = await tx.query<{ id: string }>(
        `INSERT INTO approvals (order_id, intent_hash, expires_at, summary) VALUES ($1,$2,$3,$4) RETURNING id`,
        [orderId, intentHash, q.expires_at, JSON.stringify(summary)]);
      return { orderId, approvalId: a.rows[0]!.id, summary };
    });

    await transitionOrder(this.d.db, { orderId: approvalId.orderId, to: "PENDING_APPROVAL", actor: actorOf(p), now });
    await this.d.notifier.approvalRequested(p.userId, {
      id: approvalId.approvalId,
      title: `Approve ${approvalId.summary.item}`,
      body: `₹${approvalId.summary.face_value_inr} for ${approvalId.summary.total_usdc} USDC${p.agentName ? `, requested by ${p.agentName}` : ""}`,
    }).catch(() => {}); // notification failure must not lose the order; the app lists pending approvals too
    return this.status(p, approvalId.orderId);
  }

  async status(p: Principal, orderId: string): Promise<OrderView> {
    const { rows } = await this.d.db.query(
      `SELECT o.id, o.status, a.status AS approval_status, a.expires_at AS approval_expires_at, q.sku, q.item_inr, q.total_usdc,
              v.delivered_at
         FROM orders o JOIN quotes q ON q.id = o.quote_id
         LEFT JOIN approvals a ON a.order_id = o.id
         LEFT JOIN vouchers v ON v.order_id = o.id
        WHERE o.id = $1 AND o.user_id = $2`, [orderId, p.userId]);
    const r = rows[0];
    if (!r) throw new DomainError("NOT_FOUND", "order not found");
    const item = await this.d.catalog.resolve(r.sku, BigInt(r.item_inr)).catch(() => ({ brand: r.sku as string }));
    const approval = (r.approval_status ?? "not_required").toLowerCase() as OrderView["approval_status"];
    const view: OrderView = {
      order_id: r.id, status: r.status, approval_status: approval,
      brand: item.brand, face_value_inr: inr(BigInt(r.item_inr)), total_usdc: usdc(BigInt(r.total_usdc)),
      delivery: r.delivered_at ? { state: "delivered", delivered_at: new Date(r.delivered_at).toISOString() } : { state: "not_started" },
      next_step: nextStep(r.status, approval),
    };
    if (r.approval_expires_at) view.approval_expires_at = new Date(r.approval_expires_at).toISOString();
    return view;
  }

  async limits(p: Principal) {
    const s = await this.d.limits.snapshot(this.d.db, p.userId, this.d.now());
    return {
      tier: s.tier, per_order_inr: inr(s.perOrderPaise),
      daily_remaining_inr: inr(s.dailyRemainingPaise), monthly_remaining_inr: inr(s.monthlyRemainingPaise),
      daily_limit_inr: inr(s.dailyLimitPaise), monthly_limit_inr: inr(s.monthlyLimitPaise),
    };
  }
}

function nextStep(status: OrderStatus, approval: OrderView["approval_status"]): string {
  if (status === "PENDING_APPROVAL" && approval === "pending") {
    return "Waiting for the user to approve on their phone in the Pagadora app. You cannot approve it. Check again with get_order_status.";
  }
  if (status === "EXPIRED") return approval === "rejected" ? "The user rejected this order." : "The approval window passed. Get a new quote if the user still wants it.";
  if (status === "FUNDED" || status === "FULFILLING") return "Approved and paid. The voucher is being issued.";
  if (status === "FULFILLED" || status === "SETTLED") return "Delivered to the user's app and email.";
  if (status === "REFUNDING" || status === "REFUNDED" || status === "FAILED") return "Fulfilment failed; the user is being refunded in USDC.";
  return "No action needed.";
}
