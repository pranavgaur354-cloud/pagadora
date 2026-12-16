# Decisions

## D1 (2026-12-14): TDS is grossed up
The user receives the full face value (a ₹500 voucher is ₹500) and pays extra USDC so that
TDS = rate x gross consideration. Rejected: deducting from the voucher value, because odd face
values surprise users and many brands only sell fixed denominations.

## D2 (2026-12-14): Fastify, pnpm workspaces, plain SQL migrations, Vitest
Fastify over NestJS for a smaller surface and easy `inject` testing. Plain SQL migrations so
triggers and constraints (ledger balance, append-only) are visible in review, not hidden in an ORM.

## D3 (2026-12-14): TDS recognised at SETTLED
The VDA transfer is complete only when escrow is released to our vault, so `tds_payable` and
`tds_records` are written then. Refunded orders carry no TDS. Needs CA confirmation (open-questions Q2).

## D4 (2026-12-14): Anchor 1.2.2 + Solana 4.1.2 for the program
MagicBlock's current SDK (0.20.1) requires anchor-lang ^1.2.2. Older SDK lines that support
Anchor 0.31 lag behind the delegation program. Both toolchains were already installed; the repo
pins them via Anchor.toml `[toolchain]` and `infra/scripts/env.sh`, leaving global defaults alone.

## D5 (2026-12-14): Escrow authority is the Config PDA, not the Order PDA
A delegated Order is owned by the delegation program and cannot sign on the base layer. Keeping
token authority on a never-delegated PDA means refunds and settlement never depend on the ER.

## D6 (2026-12-14): Quote signer co-signs create_order
Binds amount, quote hash and expiry to a platform-issued quote without putting INR pricing
on-chain. Also lets the platform pay fees and rent, so users need only USDC.

## D7 (2026-12-14): Anyone may undelegate and expire after quote expiry + grace
If the platform stalls, the user (or any keeper) can pull the order back from the ER and refund
the escrow to the user's own token account. Funds can only go to the user.

## D8 (2026-12-14): Sign in with the wallet (SIWS), not email or phone
The wallet is already the thing that approves payments, so it is the login too. No password or
OTP store, and less PII (DPDP). KYC (M4) adds the verified identity on top.

## D9 (2026-12-14): Our own OAuth authorization server, CIMD preferred, DCR kept
MCP clients discover us through RFC 9728/8414. Client ID Metadata Documents are preferred by the
current MCP spec; Dynamic Client Registration stays for clients that don't support CIMD yet.
Public clients only, PKCE S256 only, tokens audience-bound to `/mcp`.

## D10 (2026-12-14): Approval app is a PWA served from the API origin
One origin means one tunnel/cert, same-site cookies and a Solana Pay URL on the same host.
React Native can replace it later; the API it uses (`/api/*`, `/pay/*`) stays the same.
Approval links are capability URLs: anyone with the link can view the receipt, but only the
user's linked wallet can get the transaction to sign.

## D11 (2026-12-15): Agents hear about approval decisions through MCP resource subscriptions
Each order is the MCP resource `pagadora://orders/{order_id}`. `create_order` returns its
`resource_uri`; the agent subscribes with `subscriptions/listen` (MCP 2026-07-28) and gets
`notifications/resources/updated` when the user approves (escrow funded), rejects, or the request
expires. The notification carries only the URI; the agent re-reads the resource to see the new
status, and that read is authorised like `get_order_status`.
- The SDK delivers an event to every stream that named the URI, so `/mcp` checks every URI in a
  listen request belongs to the token's user (and that the token has `orders:create`) before the
  SDK sees it. Unknown and foreign orders get the same "order not found".
- Events fire from `ApprovalService.onDecision`, only after the decision is committed. A failing
  listener never undoes a decision.
- Rejected: webhooks to the agent (not MCP; most agents can't receive HTTP) and MCP tasks
  (heavier, needs a task store). Polling `get_order_status` stays for clients that can't subscribe.

## D12 (2026-12-16): One-hour minimum grace period; setup only by the upgrade authority
From the capstone program-specification red team (RT-01, RT-02), decided by the team.
- `initialize_config` and `update_config` refuse a grace period under 3,600 seconds
  (`MIN_GRACE_PERIOD_SECS`, REQ-03, REQ-08). Anyone may expire an order that is still Fulfilling
  once the deadline passes, so a grace period shorter than fulfilment would let a user reclaim
  USDC for a voucher that was delivered but not yet marked Fulfilled. Removing Fulfilling →
  Expired instead would let a stalled platform lock funds forever.
- `initialize_config` checks the program's ProgramData account: the signer must be the upgrade
  authority (REQ-50). Before, anyone could set the program up first with their own keys and
  treasury between deploy and setup. An immutable program (no upgrade authority) cannot be set up.
- The devnet program and its config predate this (10-second grace). Redeploying needs a new
  config or `update_config` to 3,600s; the devnet expiry test then waits an hour.
