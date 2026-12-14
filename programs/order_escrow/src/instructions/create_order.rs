use anchor_lang::prelude::*;
use anchor_spl::token::{transfer_checked, Mint, Token, TokenAccount, TransferChecked};

use crate::{constants::*, error::EscrowError, state::*};

#[derive(Accounts)]
#[instruction(order_id: [u8; 16])]
pub struct CreateOrder<'info> {
    /// Pays rent and fees (the platform, so users need no SOL); refunded rent on close.
    #[account(mut)]
    pub payer: Signer<'info>,
    /// The user's signature is the approval (spec §5.3).
    pub user: Signer<'info>,
    /// Platform co-signature attests amount, quote hash and expiry came from a real quote.
    pub quote_signer: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump,
              constraint = config.quote_signer == quote_signer.key() @ EscrowError::Unauthorized)]
    pub config: Account<'info, Config>,
    #[account(address = config.usdc_mint @ EscrowError::WrongMint)]
    pub mint: Account<'info, Mint>,
    #[account(mut, token::mint = mint, token::authority = user)]
    pub user_token: Account<'info, TokenAccount>,
    #[account(init, payer = payer, space = 8 + Order::INIT_SPACE, seeds = [ORDER_SEED, order_id.as_ref()], bump)]
    pub order: Account<'info, Order>,
    /// Escrow is owned by the config PDA, not the order PDA: the order may be delegated to an
    /// ephemeral rollup, while token custody must stay on the base layer.
    #[account(init, payer = payer, seeds = [ESCROW_SEED, order_id.as_ref()], bump,
              token::mint = mint, token::authority = config)]
    pub escrow: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

pub fn handle_create_order(
    ctx: Context<CreateOrder>,
    order_id: [u8; 16],
    amount_usdc: u64,
    quote_hash: [u8; 32],
    quote_expiry: i64,
) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    require!(amount_usdc > 0, EscrowError::ZeroAmount);
    require!(now < quote_expiry, EscrowError::QuoteExpired);
    require!(quote_expiry - now <= MAX_QUOTE_TTL_SECS, EscrowError::QuoteExpiryTooFar);

    let a = &ctx.accounts;
    transfer_checked(
        CpiContext::new(
            a.token_program.key(),
            TransferChecked {
                from: a.user_token.to_account_info(),
                mint: a.mint.to_account_info(),
                to: a.escrow.to_account_info(),
                authority: a.user.to_account_info(),
            },
        ),
        amount_usdc,
        a.mint.decimals,
    )?;

    let treasury = ctx.accounts.config.treasury;
    ctx.accounts.order.set_inner(Order {
        order_id,
        user: ctx.accounts.user.key(),
        amount_usdc,
        quote_hash,
        quote_expiry,
        status: OrderStatus::Funded,
        treasury_vault: treasury,
        rent_payer: ctx.accounts.payer.key(),
        bump: ctx.bumps.order,
        escrow_bump: ctx.bumps.escrow,
    });
    emit!(OrderFunded { order_id, user: ctx.accounts.user.key(), amount_usdc, quote_hash });
    Ok(())
}

#[event]
pub struct OrderFunded {
    pub order_id: [u8; 16],
    pub user: Pubkey,
    pub amount_usdc: u64,
    pub quote_hash: [u8; 32],
}
