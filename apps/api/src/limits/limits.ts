import type { Db, Tx } from "../db/pool.js";
import { DomainError } from "../errors.js";

export interface LimitConfig {
  perOrderPaise: bigint;
  dailyPaise: bigint;
  monthlyPaise: bigint;
}

/** Platform defaults (config); a row in `limits` overrides per user or platform-wide. */
export interface LimitsConfig {
  default: LimitConfig;
  firstOrder: LimitConfig;
}

export interface LimitsSnapshot {
  tier: "first_order" | "default";
  perOrderPaise: bigint;
  dailyRemainingPaise: bigint;
  monthlyRemainingPaise: bigint;
  dailyLimitPaise: bigint;
  monthlyLimitPaise: bigint;
}

/** Statuses whose gross counts against limits: anything that may still move money. */
const COUNTED = ["PENDING_APPROVAL", "FUNDED", "FULFILLING", "FULFILLED", "SETTLED"];

/** Midnight IST and the first of the month IST, as UTC instants. */
export function istWindowStarts(now: Date): { dayStart: Date; monthStart: Date } {
  const offset = 330 * 60_000;
  const ist = new Date(now.getTime() + offset);
  const day = Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate()) - offset;
  const month = Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), 1) - offset;
  return { dayStart: new Date(day), monthStart: new Date(month) };
}

export class LimitsService {
  constructor(private readonly config: LimitsConfig) {}

  async snapshot(db: Db | Tx, userId: string, now: Date): Promise<LimitsSnapshot> {
    const { dayStart, monthStart } = istWindowStarts(now);
    const { rows } = await db.query<{ settled: number; day: string; month: string }>(
      `SELECT (SELECT count(*)::int FROM orders WHERE user_id = $1 AND status = 'SETTLED') AS settled,
              COALESCE(sum(q.gross_inr) FILTER (WHERE o.created_at >= $2), 0)::text AS day,
              COALESCE(sum(q.gross_inr) FILTER (WHERE o.created_at >= $3), 0)::text AS month
         FROM orders o JOIN quotes q ON q.id = o.quote_id
        WHERE o.user_id = $1 AND o.status = ANY($4::order_status[])`,
      [userId, dayStart, monthStart, COUNTED]);
    const r = rows[0]!;
    const tier = r.settled > 0 ? "default" : "first_order";
    const lim = await this.limitFor(db, userId, tier);
    const pos = (x: bigint) => (x > 0n ? x : 0n);
    return {
      tier, perOrderPaise: lim.perOrderPaise,
      dailyLimitPaise: lim.dailyPaise, monthlyLimitPaise: lim.monthlyPaise,
      dailyRemainingPaise: pos(lim.dailyPaise - BigInt(r.day)),
      monthlyRemainingPaise: pos(lim.monthlyPaise - BigInt(r.month)),
    };
  }

  async assertWithin(db: Db | Tx, userId: string, grossPaise: bigint, now: Date): Promise<void> {
    const s = await this.snapshot(db, userId, now);
    const which =
      grossPaise > s.perOrderPaise ? "per-order" :
      grossPaise > s.dailyRemainingPaise ? "daily" :
      grossPaise > s.monthlyRemainingPaise ? "monthly" : null;
    if (which) {
      throw new DomainError("LIMIT_EXCEEDED", `order exceeds the ${which} limit`, {
        limit: which, tier: s.tier,
        per_order_inr: Number(s.perOrderPaise) / 100,
        daily_remaining_inr: Number(s.dailyRemainingPaise) / 100,
        monthly_remaining_inr: Number(s.monthlyRemainingPaise) / 100,
      });
    }
  }

  private async limitFor(db: Db | Tx, userId: string, tier: "first_order" | "default"): Promise<LimitConfig> {
    const { rows } = await db.query<{ per_order_inr: string; daily_inr: string; monthly_inr: string }>(
      `SELECT per_order_inr, daily_inr, monthly_inr FROM limits
        WHERE tier = $2 AND (user_id = $1 OR user_id IS NULL)
        ORDER BY user_id NULLS LAST LIMIT 1`, [userId, tier]);
    const row = rows[0];
    if (row) return { perOrderPaise: BigInt(row.per_order_inr), dailyPaise: BigInt(row.daily_inr), monthlyPaise: BigInt(row.monthly_inr) };
    return tier === "first_order" ? this.config.firstOrder : this.config.default;
  }
}
