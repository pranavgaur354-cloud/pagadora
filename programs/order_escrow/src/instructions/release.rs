use anchor_lang::prelude::*;
use anchor_spl::token::{close_account, transfer_checked, CloseAccount, Mint, Token, TokenAccount, TransferChecked};

use crate::{constants::*, error::EscrowError, state::*};

/// Move the whole escrow balance to `to`, then close escrow and return its rent.
fn release<'info>(
    config: &Account<'info, Config>,
    escrow: &Account<'info, TokenAccount>,
    mint: &Account<'info, Mint>,
    to: AccountInfo<'info>,
    rent_dest: AccountInfo<'info>,
    token_program: &Program<'info, Token>,
    amount: u64,
) -> Result<()> {
    let seeds: &[&[u8]] = &[CONFIG_SEED, &[config.bump]];
    let signer = &[seeds];
    transfer_checked(
        CpiContext::new_with_signer(
            token_program.key(),
            TransferChecked {
                from: escrow.to_account_info(),
                mint: mint.to_account_info(),
                to,
                authority: config.to_account_info(),
            },
            signer,
        ),
        amount,
        mint.decimals,
    )?;
    close_account(CpiContext::new_with_signer(
        token_program.key(),
        CloseAccount { account: escrow.to_account_info(), destination: rent_dest, authority: config.to_account_info() },
        signer,
    ))
}

#[derive(Accounts)]
pub struct Settle<'info> {
    pub settle_authority: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump,
              constraint = config.settle_authority == settle_authority.key() @ EscrowError::Unauthorized)]
    pub config: Account<'info, Config>,
    /// Must be undelegated: while delegated its owner is the delegation program and this fails.
    #[account(mut, seeds = [ORDER_SEED, order.order_id.as_ref()], bump = order.bump)]
    pub order: Account<'info, Order>,
    #[account(address = config.usdc_mint @ EscrowError::WrongMint)]
    pub mint: Account<'info, Mint>,
    #[account(mut, seeds = [ESCROW_SEED, order.order_id.as_ref()], bump = order.escrow_bump)]
    pub escrow: Account<'info, TokenAccount>,
    #[account(mut, address = order.treasury_vault @ EscrowError::WrongTreasury)]
    pub treasury: Account<'info, TokenAccount>,
    /// CHECK: rent refund destination, pinned to the order's recorded payer.
    #[account(mut, address = order.rent_payer)]
    pub rent_payer: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
}

pub fn handle_settle(ctx: Context<Settle>) -> Result<()> {
    ctx.accounts.order.status.transition(OrderStatus::Settled)?;
    let a = &ctx.accounts;
    release(&a.config, &a.escrow, &a.mint, a.treasury.to_account_info(), a.rent_payer.to_account_info(),
            &a.token_program, a.escrow.amount)
}

#[derive(Accounts)]
pub struct Refund<'info> {
    /// settle_authority for refund_order; anyone for expire_order (checked in the handler).
    pub caller: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Account<'info, Config>,
    #[account(mut, seeds = [ORDER_SEED, order.order_id.as_ref()], bump = order.bump)]
    pub order: Account<'info, Order>,
    #[account(address = config.usdc_mint @ EscrowError::WrongMint)]
    pub mint: Account<'info, Mint>,
    #[account(mut, seeds = [ESCROW_SEED, order.order_id.as_ref()], bump = order.escrow_bump)]
    pub escrow: Account<'info, TokenAccount>,
    #[account(mut, token::mint = mint,
              constraint = user_token.owner == order.user @ EscrowError::WrongRefundDestination)]
    pub user_token: Account<'info, TokenAccount>,
    /// CHECK: rent refund destination, pinned to the order's recorded payer.
    #[account(mut, address = order.rent_payer)]
    pub rent_payer: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
}

fn refund_to_user(ctx: Context<Refund>, to: OrderStatus) -> Result<()> {
    ctx.accounts.order.status.transition(to)?;
    let a = &ctx.accounts;
    release(&a.config, &a.escrow, &a.mint, a.user_token.to_account_info(), a.rent_payer.to_account_info(),
            &a.token_program, a.escrow.amount)
}

/// Platform refund: fulfilment failed, or the order was funded but we will not fulfil it.
pub fn handle_refund(ctx: Context<Refund>) -> Result<()> {
    require_keys_eq!(ctx.accounts.caller.key(), ctx.accounts.config.settle_authority, EscrowError::Unauthorized);
    refund_to_user(ctx, OrderStatus::Refunded)
}

/// Permissionless: once quote expiry + grace has passed and the order is not fulfilled,
/// anyone (typically the user) can return the escrow to the user. Protects users if the
/// platform stalls.
pub fn handle_expire(ctx: Context<Refund>) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    let deadline = ctx.accounts.order.quote_expiry.saturating_add(ctx.accounts.config.grace_period_secs);
    require!(now > deadline, EscrowError::NotExpiredYet);
    refund_to_user(ctx, OrderStatus::Expired)
}
