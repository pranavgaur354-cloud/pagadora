use anchor_lang::prelude::*;

use crate::{constants::*, error::EscrowError, state::*};

/// Platform-driven fulfilment status. Runs on the ephemeral rollup while the order is
/// delegated (low latency), or on the base layer when it isn't.
#[derive(Accounts)]
pub struct SetStatus<'info> {
    pub settle_authority: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump,
              constraint = config.settle_authority == settle_authority.key() @ EscrowError::Unauthorized)]
    pub config: Account<'info, Config>,
    #[account(mut, seeds = [ORDER_SEED, order.order_id.as_ref()], bump = order.bump)]
    pub order: Account<'info, Order>,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq)]
pub enum FulfilmentStatus {
    Fulfilling,
    Fulfilled,
    Failed,
}

pub fn handle_set_status(ctx: Context<SetStatus>, status: FulfilmentStatus) -> Result<()> {
    let to = match status {
        FulfilmentStatus::Fulfilling => OrderStatus::Fulfilling,
        FulfilmentStatus::Fulfilled => OrderStatus::Fulfilled,
        FulfilmentStatus::Failed => OrderStatus::Failed,
    };
    ctx.accounts.order.status.transition(to)
}
