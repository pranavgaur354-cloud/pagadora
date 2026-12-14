# Agentic service payments

An AI agent buys vouchers, subscriptions and event tickets for an Indian user. The user pays in
USDC on Solana; the merchant is paid in INR via an FIU-registered off-ramp. Nothing settles
without the user's signature or an on-chain spending limit they set.

**Status: M1 (skeleton) done.** See `docs/architecture.md` for the milestone tracker.

## Dev

```bash
corepack enable && pnpm install
pnpm db:up            # Postgres on :5433 (asp + asp_test), Redis on :6380
pnpm db:migrate       # needs DATABASE_URL, see .env.example
pnpm test             # unit + Postgres integration tests, with coverage gates
```

Start each session by reading `/docs` and stating the milestone (working rule §9).
