use anchor_lang::prelude::*;

use crate::error::EscrowError;

#[account]
#[derive(InitSpace)]
pub struct Config {
    pub admin: Pubkey,
    /// Platform key (KMS) that drives fulfilment status, settles and refunds.
    pub settle_authority: Pubkey,
    /// Platform key (KMS) that co-signs create_order, attesting amount + quote hash + expiry.
    pub quote_signer: Pubkey,
    pub usdc_mint: Pubkey,
    /// USDC token account of the Squads treasury vault.
    pub treasury: Pubkey,
    /// Seconds after quote expiry before anyone may expire (refund) an unsettled order.
    pub grace_period_secs: i64,
    pub bump: u8,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, Debug, InitSpace)]
pub enum OrderStatus {
    Funded,
    Fulfilling,
    Fulfilled,
    Failed,
    Settled,
    Refunded,
    /// Refunded by the permissionless expiry path.
    Expired,
}

impl OrderStatus {
    /// On-chain slice of spec §5.10 (QUOTED/PENDING_APPROVAL live off-chain; the user's
    /// signature on create_order is the approval, so an order is born Funded).
    pub fn can_transition(self, to: OrderStatus) -> bool {
        use OrderStatus::*;
        matches!(
            (self, to),
            (Funded, Fulfilling)
                | (Fulfilling, Fulfilled)
                | (Fulfilling, Failed)
                | (Fulfilled, Settled)
                | (Funded, Refunded)
                | (Failed, Refunded)
                | (Funded, Expired)
                | (Fulfilling, Expired)
                | (Failed, Expired)
        )
    }

    pub fn transition(&mut self, to: OrderStatus) -> Result<()> {
        require!(self.can_transition(to), EscrowError::InvalidTransition);
        *self = to;
        Ok(())
    }
}

#[account]
#[derive(InitSpace)]
pub struct Order {
    pub order_id: [u8; 16],
    pub user: Pubkey,
    pub amount_usdc: u64,
    pub quote_hash: [u8; 32],
    pub quote_expiry: i64,
    pub status: OrderStatus,
    pub treasury_vault: Pubkey,
    /// Receives rent back when the escrow token account closes (platform fee payer).
    pub rent_payer: Pubkey,
    pub bump: u8,
    pub escrow_bump: u8,
}

#[cfg(test)]
mod tests {
    use super::OrderStatus::{self, *};

    const ALL: [OrderStatus; 7] = [Funded, Fulfilling, Fulfilled, Failed, Settled, Refunded, Expired];
    const ALLOWED: [(OrderStatus, OrderStatus); 9] = [
        (Funded, Fulfilling), (Fulfilling, Fulfilled), (Fulfilling, Failed), (Fulfilled, Settled),
        (Funded, Refunded), (Failed, Refunded), (Funded, Expired), (Fulfilling, Expired), (Failed, Expired),
    ];

    #[test]
    fn allows_exactly_the_listed_transitions() {
        for from in ALL {
            for to in ALL {
                assert_eq!(from.can_transition(to), ALLOWED.contains(&(from, to)), "{from:?} -> {to:?}");
            }
        }
    }

    #[test]
    fn settled_refunded_expired_are_terminal() {
        for s in [Settled, Refunded, Expired] {
            assert!(ALL.iter().all(|t| !s.can_transition(*t)));
        }
    }
}
