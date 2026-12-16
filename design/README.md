# Pagadora UI designs

Designs live in `pagadora.pen` (pen.dev / Pencil). Agreed scope, 2026-12-16:

## Phone app (approval app, PWA)
1. **Sign in + onboarding**: wallet sign-in (Sign-In With Solana), privacy consent, KYC steps
   (PAN, Aadhaar via DigiLocker, liveness) before the first order.
2. **Home**: pending requests from agents, recent orders, remaining daily/monthly limits.
3. **Approve a purchase**: receipt (agent, item, INR lines, TDS, USDC total, price-hold timer),
   three-step progress (approve in wallet, sending to Solana, confirming), confirmation,
   rejected and expired states.
4. **Orders + voucher**: order history, order detail, revealing the voucher code once delivered.
5. **Connect an agent**: the OAuth consent page (agent name, its web address, scopes) and the
   list of connected agents with revoke.
6. **Settings + limits**: notification channels, limits, linked wallets, data export and delete (DPDP).
7. **Subscriptions (autopay)**: set an on-chain monthly spending limit, pre-debit notice, pause or cancel.

## Desktop
8. **Admin dashboard**: orders by state, KYC queue, review cases, treasury balances,
   reconciliation results, provider health, limits configuration.

## Look: v2 "wallet" (page **v2 Wallet**, current; built in apps/mobile)
Page 1 holds v1 (light paper receipt), kept for comparison; it read as stale.
v2 follows a dark loyalty-card wallet reference: each voucher is a bright card, stacked.

- Colours: night `#18181B`, surface `#26262B`, line `#35353B`, cream `#FFF4DF` (main buttons),
  text `#F6F2EA` / `#A19D95`, card ink `#1E1B16`. Card tones: mustard `#F2B544`, coral `#F4A28C`,
  mint `#B9E0C6`, sky `#A9D1F2`.
- Colour carries meaning: lavender `#A99BF0` = an agent is asking; a merchant tone = a voucher;
  coral text = can't be undone.
- Type: Outfit (self-hosted). Big radii (26px cards, pills for buttons).
- A payment is approved by sliding, never by a single tap.
- Card illustrations are generated (`generated*.png`); the app uses cropped WebP copies in
  `apps/mobile/public/art/`. Shopping, food and streaming exist; others show the badge only.
