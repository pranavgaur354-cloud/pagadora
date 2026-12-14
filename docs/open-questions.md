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
