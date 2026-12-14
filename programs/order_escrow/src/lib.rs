//! order_escrow: holds a user's USDC for one agent-initiated order until the platform
//! settles it to the treasury (after fulfilment) or it is refunded / expired back to the user.
pub mod constants;
pub mod error;
pub mod instructions;
pub mod state;

use anchor_lang::prelude::*;
use ephemeral_rollups_sdk::anchor::ephemeral;

pub use constants::*;
pub use instructions::*;
pub use state::*;

declare_id!("AjYLJk7oBobVHFxzWTCodsiGjh3AH6KJLVLJHmFv293r");

#[ephemeral]
#[program]
pub mod order_escrow {
    use super::*;

    pub fn initialize_config(ctx: Context<InitializeConfig>, params: ConfigParams) -> Result<()> {
        instructions::config::handle_initialize_config(ctx, params)
    }

    pub fn update_config(ctx: Context<UpdateConfig>, params: ConfigParams) -> Result<()> {
        instructions::config::handle_update_config(ctx, params)
    }

    pub fn create_order(
        ctx: Context<CreateOrder>,
        order_id: [u8; 16],
        amount_usdc: u64,
        quote_hash: [u8; 32],
        quote_expiry: i64,
    ) -> Result<()> {
        instructions::create_order::handle_create_order(ctx, order_id, amount_usdc, quote_hash, quote_expiry)
    }

    pub fn set_status(ctx: Context<SetStatus>, status: FulfilmentStatus) -> Result<()> {
        instructions::status::handle_set_status(ctx, status)
    }

    pub fn settle_order(ctx: Context<Settle>) -> Result<()> {
        instructions::release::handle_settle(ctx)
    }

    pub fn refund_order(ctx: Context<Refund>) -> Result<()> {
        instructions::release::handle_refund(ctx)
    }

    pub fn expire_order(ctx: Context<Refund>) -> Result<()> {
        instructions::release::handle_expire(ctx)
    }

    pub fn delegate_order(ctx: Context<DelegateOrder>, validator: Option<Pubkey>) -> Result<()> {
        instructions::delegation::handle_delegate_order(ctx, validator)
    }

    pub fn undelegate_order(ctx: Context<UndelegateOrder>) -> Result<()> {
        instructions::delegation::handle_undelegate_order(ctx)
    }
}
