# Open questions

Questions to resolve with partners or advisers. Code is stubbed behind an interface meanwhile.

| # | Question | Owner | Blocks |
|-|-|-|-|
| Q1 | s.194S threshold: once a user's annual total crosses it, is TDS due on the whole crossing order (current impl) or only the excess? Is the user a "specified person" (₹50k) or not (₹10k)? Default config is threshold 0 = always deduct. | CA | M4 |
| Q2 | Is TDS triggered at funding (USDC enters escrow) or at settlement (current impl)? | CA | M4 |
| Q3 | No-PAN rate: 20% under s.206AA (current default), or does s.206AB apply? | CA | M4 |
| Q4 | GST: is GST due on the voucher itself (vouchers are typically taxed on redemption) or only on our fee (current impl)? | CA | M5 |
| Q5 | Off-ramp partner (GSX / Onramp.money): API access, rate-quote validity window, payout SLA. | Partnerships | M5 |
| Q6 | Xoxoday Plum sandbox access and webhook signature scheme. | Partnerships | M5 |
| Q7 | Card issuer for phase 2: will an issuer fund per-user virtual cards from crypto-derived INR? | Partnerships | M6 |
| Q8 | ER liveness: if the MagicBlock validator holding a delegated order is down, undelegation cannot happen and escrow stays locked until it recovers. Does the delegation program offer a timeout or forced undelegation? Until answered, keep the delegation window short and alert on orders delegated > N minutes. | Eng / MagicBlock | M7 |
| Q9 | `initialize_config` is first-come: deploy and initialise in one script run so nobody front-runs it, or gate it on the program upgrade authority (needs a BPF-upgradeable loader in tests). | Eng | M7 |
| Q10 | Treasury is a plain token account on devnet; switch to the Squads v4 vault ATA in M6 (`update_config`). | Eng | M6 |
| Q11 | Devnet USDC: we use our own 6-dp test mint; Circle's devnet USDC (4zMMC9...) can't be minted freely. | Eng | — |
| Q12 | 60-second quotes vs phone approval: a push, unlock, open wallet and sign can take longer than 60s. Options: longer TTL for the approval window with a re-quote check at funding (the price check already uses block time), or a "refresh quote" button in the app. Needs a product call. | Product | M4 |
| Q13 | Agent names are self-declared at registration (DCR) or in the CIMD document. The consent and approval screens show the client's host to help, but a malicious client can still call itself "Claude". Consider a verified-client list. | Product / Eng | M7 |
| Q14 | Testing on a phone needs public HTTPS (Solana Pay and wallets refuse plain http). Pick a tunnel for dev (cloudflared or ngrok) and a staging domain. | Eng | M3 |
| Q15 | Agent push needs MCP 2026-07-28. Clients on the 2025 protocol (the SDK's default; possibly Claude Code today) can't subscribe, because our stateless server has no GET stream, so they poll. Re-check client support before M7. | Eng | M7 |
| Q16 | Push uses the SDK's in-memory event bus, so the funding watcher and the agent's stream must be in the same process. Before running more than one API instance, back the bus with Postgres LISTEN/NOTIFY or Redis pub/sub. | Eng | M7 |
| Q17 | Revoking an agent stops new requests, but a subscription it already opened stays open until it disconnects. It only ever receives URIs of orders it could already see, and can't read them after revocation. Close open streams on revoke in M7. | Eng | M7 |
