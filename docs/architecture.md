# Architecture

See the product spec for the full picture. This file records what exists and how it fits.

## Milestones

| | Milestone | Status |
|-|-|-|
| M1 | Skeleton: repo, CI, schema, state machine, ledger | **Done** (2026-12-14) |
| M2 | Anchor escrow + SDK on devnet, MagicBlock delegation | Next |
| M3 | MCP tools, OAuth, approval app | |
| M4 | KYC, wallet screening, limits, TDS enforcement | |
| M5 | Xoxoday sandbox + off-ramp adapter | |
| M6 | Squads spending limits + scheduler | |
| M7 | Threat model, admin, monitoring, load test | |

## Money

All amounts are `bigint` minor units: INR in **paise**, USDC in **micro-USDC** (6 dp, same as the
SPL mint). No floats anywhere. Rounding is always up (`ceilDiv`), which keeps the quote covering
the INR cost and keeps TDS at least the statutory rate.

## Quote (`apps/api/src/pricing/quote.ts`)

```
fee   = item x feeBps + feeFixed
gst   = fee x gstOnFeeBps
net   = item + fee + gst                    # what the user receives
gross = ceil(net / (1 - tdsRate))           # TDS gross-up, see decisions.md D1
tds   = gross - net
usdc  = ceil(gross x 1e6 / ratePaisePerUsdc)
```

The quote hash covers every money field, user, SKU and expiry; the escrow program (M2) will check
the funded amount against it.

## Order state machine (`apps/api/src/domain/order-state-machine.ts`)

Single source of truth for legal transitions (spec §5.10). `transitionOrder` is the only write
path: it locks the order row (`FOR UPDATE`), asserts the transition, updates status, appends an
`order_events` row and writes ledger entries, all in one transaction. Concurrent duplicate
transitions (e.g. a double-submitted approval) serialise on the row lock; the second fails the
state-machine check.

## Ledger (`apps/api/src/ledger/postings.ts`)

| Entering | Postings |
|-|-|
| FUNDED | Dr escrow USDC / Cr user_payable USDC |
| FULFILLED | Dr voucher_cost INR / Cr inr_float INR (item price) |
| SETTLED | Dr vault / Cr escrow (USDC); Dr user_payable / Cr fx_clearing (USDC); Dr fx_clearing INR (gross) / Cr voucher_sales, fee_revenue, gst_payable, **tds_payable** (INR) |
| REFUNDED | Dr user_payable / Cr escrow (USDC) |

Every transaction balances per currency. `fx_clearing` USDC and INR are the two sides of the
conversion; the off-ramp (M5) clears them against `vault` and `inr_float`.

Postgres enforces this independently of app code:
- a deferred constraint trigger rejects any `txn_id` that doesn't balance per currency at COMMIT;
- `ledger_entries`, `order_events` and `audit_log` reject UPDATE and DELETE.

A TDS row (`tds_records`, with FY and quarter in IST) is written at SETTLED, never for refunded orders.

## Layout

`apps/api` holds the M1 code. `infra/migrations/*.sql` are applied in order by
`apps/api/src/db/migrate.ts` (tracked in `schema_migrations`, guarded by an advisory lock).
