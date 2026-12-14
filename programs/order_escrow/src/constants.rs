pub const CONFIG_SEED: &[u8] = b"config";
pub const ORDER_SEED: &[u8] = b"order";
pub const ESCROW_SEED: &[u8] = b"escrow";

/// Upper bound on how far ahead a quote may expire; stops a compromised quote signer
/// from issuing effectively non-expiring quotes. Off-chain default TTL is 60s.
pub const MAX_QUOTE_TTL_SECS: i64 = 600;
