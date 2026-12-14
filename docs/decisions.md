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
