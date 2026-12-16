use anchor_lang::prelude::*;
use anchor_lang::solana_program::bpf_loader_upgradeable;
use anchor_spl::token::{Mint, TokenAccount};

use crate::{constants::*, error::EscrowError, state::Config};

#[derive(AnchorSerialize, AnchorDeserialize, Clone)]
pub struct ConfigParams {
    pub settle_authority: Pubkey,
    pub quote_signer: Pubkey,
    pub grace_period_secs: i64,
}

/// Only the program's upgrade authority may set it up (REQ-50), so nobody can front-run the
/// deployer between deploy and setup (red team RT-02).
#[derive(Accounts)]
pub struct InitializeConfig<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,
    #[account(init, payer = admin, space = 8 + Config::INIT_SPACE, seeds = [CONFIG_SEED], bump)]
    pub config: Account<'info, Config>,
    pub usdc_mint: Account<'info, Mint>,
    #[account(token::mint = usdc_mint)]
    pub treasury: Account<'info, TokenAccount>,
    #[account(constraint = program.programdata_address()? == Some(program_data.key()) @ EscrowError::Unauthorized)]
    pub program: Program<'info, crate::program::OrderEscrow>,
    #[account(seeds = [crate::ID.as_ref()], bump, seeds::program = bpf_loader_upgradeable::ID,
              constraint = program_data.upgrade_authority_address == Some(admin.key()) @ EscrowError::Unauthorized)]
    pub program_data: Account<'info, ProgramData>,
    pub system_program: Program<'info, System>,
}

pub fn handle_initialize_config(ctx: Context<InitializeConfig>, params: ConfigParams) -> Result<()> {
    require!(params.grace_period_secs >= MIN_GRACE_PERIOD_SECS, EscrowError::InvalidGracePeriod);
    ctx.accounts.config.set_inner(Config {
        admin: ctx.accounts.admin.key(),
        settle_authority: params.settle_authority,
        quote_signer: params.quote_signer,
        usdc_mint: ctx.accounts.usdc_mint.key(),
        treasury: ctx.accounts.treasury.key(),
        grace_period_secs: params.grace_period_secs,
        bump: ctx.bumps.config,
    });
    Ok(())
}

/// Rotate platform keys, treasury or grace period. The mint is fixed for the life of the config.
#[derive(Accounts)]
pub struct UpdateConfig<'info> {
    pub admin: Signer<'info>,
    #[account(mut, seeds = [CONFIG_SEED], bump = config.bump, has_one = admin @ EscrowError::Unauthorized)]
    pub config: Account<'info, Config>,
    #[account(token::mint = config.usdc_mint)]
    pub treasury: Account<'info, TokenAccount>,
}

pub fn handle_update_config(ctx: Context<UpdateConfig>, params: ConfigParams) -> Result<()> {
    require!(params.grace_period_secs >= MIN_GRACE_PERIOD_SECS, EscrowError::InvalidGracePeriod);
    let c = &mut ctx.accounts.config;
    c.settle_authority = params.settle_authority;
    c.quote_signer = params.quote_signer;
    c.grace_period_secs = params.grace_period_secs;
    c.treasury = ctx.accounts.treasury.key();
    Ok(())
}
