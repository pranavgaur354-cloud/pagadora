# Architecture

See the product spec for the full picture. This file records what exists and how it fits.

## Milestones

| | Milestone | Status |
|-|-|-|
| M1 | Skeleton: repo, CI, schema, state machine, ledger | **Done** (2026-12-14) |
| M2 | Anchor escrow + SDK on devnet, MagicBlock delegation | **Done** (2026-12-14), devnet program `AjYLJk7oBobVHFxzWTCodsiGjh3AH6KJLVLJHmFv293r` |
| M3 | MCP tools, OAuth, approval app | Built and tested locally; phone demo pending |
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

## On-chain escrow (`programs/order_escrow`, M2)

Toolchain: Anchor 1.2.2, Solana 4.1.2, Rust 1.89 (`rust-toolchain.toml`), MagicBlock
`ephemeral-rollups-sdk` 0.20.1. `source infra/scripts/env.sh` pins these without touching globals.

| Account | Seeds | Notes |
|-|-|-|
| Config | `["config"]` | admin, settle_authority, quote_signer, usdc_mint, treasury, grace period. Never delegated. |
| Order | `["order", order_id]` | order_id = the 16 bytes of the off-chain order UUID. Delegated to the ER during fulfilment. |
| Escrow | `["escrow", order_id]` | SPL token account, **authority = Config PDA**, so custody never depends on the delegated Order. |

| Instruction | Signers | Layer | Effect |
|-|-|-|-|
| create_order | payer, **user**, quote_signer | base | USDC user ATA -> escrow; order born `Funded`. User signature = approval. |
| delegate_order | settle_authority | base | Order PDA -> MagicBlock delegation program (Funded only) |
| set_status | settle_authority | ER or base | Funded -> Fulfilling -> Fulfilled / Failed |
| undelegate_order | settle_authority, or anyone after expiry+grace | ER | commit + return ownership to this program |
| settle_order | settle_authority | base | Fulfilled -> Settled; escrow -> treasury; close escrow, rent to payer |
| refund_order | settle_authority | base | Funded/Failed -> Refunded; escrow -> user's token account |
| expire_order | anyone | base | after quote_expiry + grace: Funded/Fulfilling/Failed -> Expired, escrow -> user |

Off-chain mapping: on-chain `Expired` (a refund after timeout) maps to `REFUNDING -> REFUNDED`
off-chain; off-chain `EXPIRED` is only for orders never funded.

**Quote binding.** The program cannot recompute the off-chain quote hash (it covers INR lines it
never sees), so `quote_signer` must co-sign create_order. Its signature attests that
(order_id, amount, quote_hash, expiry) come from a real, unexpired quote. The program also
enforces `now < expiry <= now + 600s`.

**Delegation lifecycle.** create (base) -> delegate (base) -> set_status x N (ER, ~ms) ->
undelegate (ER) -> wait for owner to flip back on base -> settle/refund (base). While delegated, the
Order is owned by the delegation program, so every base-layer instruction on it fails
(`AccountOwnedByWrongProgram`; tested against the real delegation program binary).

Tests: `cargo test -p order_escrow` (LiteSVM; every instruction and failure path, plus delegation
against `tests/fixtures/dlp.so` dumped from devnet). Devnet: `packages/sdk/test/devnet.e2e.test.ts`.

## SDK (`packages/sdk`)

`EscrowClient` builds instructions for both layers, `createOrderTx` for Solana Pay (platform
partially signs payer + quote_signer, the wallet adds the user's signature), order decoding,
`waitForUndelegation` and `erIdentity`. It never holds keys.

## MCP, OAuth and approvals (M3)

One Fastify process serves everything on one origin (`apps/api/src/app.ts`):

| Path | What |
|-|-|
| `POST /mcp` | MCP server (`apps/mcp`), stateless Streamable HTTP, spec 2026-07-28. GET/DELETE return 405. Foreign `Origin` → 403. |
| `/.well-known/oauth-protected-resource[/mcp]` | RFC 9728 metadata pointing at our authorization server |
| `/.well-known/oauth-authorization-server` | RFC 8414 metadata |
| `/oauth/authorize` | Consent page (needs a signed-in session); POST is CSRF-protected; redirects carry `iss` (RFC 9207) |
| `/oauth/token`, `/oauth/register`, `/oauth/revoke` | Code + PKCE (S256 only), refresh rotation, DCR; CIMD client ids are fetched and cached |
| `/api/auth/*` | Sign-In With Solana: the wallet signs a server-built message; session cookie `asp_session` |
| `/api/*` | App JSON API; writes require the `x-requested-with: agentic-pay` header (CSRF) |
| `/pay/:approvalId` | Solana Pay transaction request: GET label, POST `{account}` → create_order tx |
| `/app/*` | The approval PWA (`apps/mobile`) |

Flow: agent → `get_quote` → `create_order` (approval intent + push to the user) → user opens the
receipt → wallet fetches `/pay/:id` (only for a wallet linked to that user) → signs and sends →
funding watcher sees the on-chain order, checks amount, hash and expiry against the intent and
the block time → FUNDED. The agent never sees the approval link or the transaction.

Tokens are opaque and stored as SHA-256 hashes, bound to one user, one client and the `/mcp`
resource. Disconnecting an agent in the app revokes the grant and every token at once.
Local preview of the UI with a fake chain: `pnpm --filter @asp/api preview`.
