pub const CONFIG_SEED: &[u8] = b"config";
pub const ORDER_SEED: &[u8] = b"order";
pub const ESCROW_SEED: &[u8] = b"escrow";

/// Upper bound on how far ahead a quote may expire; stops a compromised quote signer
/// from issuing effectively non-expiring quotes. Off-chain default TTL is 60s.
pub const MAX_QUOTE_TTL_SECS: i64 = 600;

/// Shortest grace period after quote expiry before anyone may expire an order (REQ-03, REQ-08).
/// Must exceed the time fulfilment can take, or a user could reclaim USDC for a voucher that was
/// delivered but not yet recorded as Fulfilled (red team RT-01).
pub const MIN_GRACE_PERIOD_SECS: i64 = 3_600;
