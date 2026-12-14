use anchor_lang::prelude::*;
use ephemeral_rollups_sdk::anchor::{commit, delegate};
use ephemeral_rollups_sdk::cpi::DelegateConfig;
use ephemeral_rollups_sdk::ephem::{FoldableIntentBuilder, MagicIntentBundleBuilder};

use crate::{constants::*, error::EscrowError, state::*};

/// Base layer: hand the Order PDA to an ephemeral rollup for the fulfilment window.
/// Token custody (escrow) is untouched; only order state moves.
#[delegate]
#[derive(Accounts)]
pub struct DelegateOrder<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump,
              constraint = config.settle_authority == payer.key() @ EscrowError::Unauthorized)]
    pub config: Account<'info, Config>,
    /// CHECK: the Order PDA; deserialized and checked in the handler. Unchecked because
    /// ownership moves to the delegation program inside this instruction.
    #[account(mut, del)]
    pub pda: UncheckedAccount<'info>,
}

pub fn handle_delegate_order(ctx: Context<DelegateOrder>, validator: Option<Pubkey>) -> Result<()> {
    let order = {
        let data = ctx.accounts.pda.try_borrow_data()?;
        Order::try_deserialize(&mut &data[..])?
    };
    require!(*ctx.accounts.pda.owner == crate::ID, EscrowError::InvalidTransition);
    let (expected, _) = Pubkey::find_program_address(&[ORDER_SEED, order.order_id.as_ref()], &crate::ID);
    require_keys_eq!(expected, ctx.accounts.pda.key(), EscrowError::InvalidTransition);
    require!(order.status == OrderStatus::Funded, EscrowError::InvalidTransition);

    ctx.accounts.delegate_pda(
        &ctx.accounts.payer,
        &[ORDER_SEED, order.order_id.as_ref()],
        DelegateConfig { validator, ..Default::default() },
    )?;
    Ok(())
}

/// Ephemeral rollup: commit order state to the base layer and return ownership to this program.
/// The settle authority may do this any time; anyone may after quote expiry + grace, so a
/// stalled platform cannot keep an order (and its escrow) locked.
#[commit]
#[derive(Accounts)]
pub struct UndelegateOrder<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Account<'info, Config>,
    #[account(mut, seeds = [ORDER_SEED, order.order_id.as_ref()], bump = order.bump)]
    pub order: Account<'info, Order>,
}

pub fn handle_undelegate_order(ctx: Context<UndelegateOrder>) -> Result<()> {
    let a = &ctx.accounts;
    if a.payer.key() != a.config.settle_authority {
        let now = Clock::get()?.unix_timestamp;
        require!(now > a.order.quote_expiry.saturating_add(a.config.grace_period_secs), EscrowError::Unauthorized);
    }
    a.order.exit(&crate::ID)?;
    MagicIntentBundleBuilder::new(
        a.payer.to_account_info(),
        a.magic_context.to_account_info(),
        a.magic_program.to_account_info(),
    )
    .commit_and_undelegate(&[a.order.to_account_info()])
    .build_and_invoke()?;
    Ok(())
}
