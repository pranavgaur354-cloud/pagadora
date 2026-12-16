use anchor_lang::prelude::*;

#[error_code]
pub enum EscrowError {
    #[msg("Signer is not the configured authority")]
    Unauthorized,
    #[msg("Token mint is not the configured USDC mint")]
    WrongMint,
    #[msg("Amount must be positive")]
    ZeroAmount,
    #[msg("Quote has expired")]
    QuoteExpired,
    #[msg("Quote expiry is too far in the future")]
    QuoteExpiryTooFar,
    #[msg("Order status does not allow this transition")]
    InvalidTransition,
    #[msg("Order cannot be expired yet")]
    NotExpiredYet,
    #[msg("Destination is not the configured treasury")]
    WrongTreasury,
    #[msg("Refund destination is not owned by the order's user")]
    WrongRefundDestination,
    #[msg("Grace period must be at least 3,600 seconds")]
    InvalidGracePeriod,
}
